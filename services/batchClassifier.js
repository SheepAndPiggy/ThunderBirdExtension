import { classifyWithHeuristics, deriveSourceKey } from "./classifier.js";
import {
  classifyBatchWithOpenAICompatibleClient,
  reviewLowConfidenceWithOpenAICompatibleClient
} from "./ai.js";
import { buildMessageContext } from "./messageContent.js";
import { listJournalFolderChoices } from "./folders.js";
import {
  applyRule,
  createOrUpdateRule,
  rememberPendingClassification
} from "./organizer.js";
import { getState, recordProcessedMessage } from "../shared/storage.js";
import { normalizeSpace, sanitizeFolderName, truncate } from "../shared/text.js";

export async function processMessagesWithBatchAI(messages, sourceFolder, settings, onProgress = null) {
  const summary = {
    scanned: messages.length,
    "rule-applied": 0,
    "created-rule": 0,
    pending: 0,
    blacklisted: 0,
    "copy-failed": 0,
    "ignored-ai": 0,
    "ai-batches": 0,
    failed: 0
  };
  const state = await getState();
  const candidates = [];
  let prepared = 0;

  for (const message of messages) {
    try {
      if (await shouldCancel(onProgress)) {
        summary.cancelled = true;
        break;
      }

      const context = await buildMessageContext(message, settings);
      const source = deriveSourceKey(context);

      if (state.blacklist[source.sourceKey]) {
        await recordProcessedMessage(message, {
          status: "blacklisted",
          sourceKey: source.sourceKey,
          blacklisted: true
        });
        summary.blacklisted += 1;
        continue;
      }

      const existingRule = state.journalRules[source.sourceKey];
      const heuristic = classifyWithHeuristics(context);
      candidates.push({
        message,
        context,
        source,
        heuristic,
        existingRule: existingRule?.enabled ? existingRule : null
      });
    } catch (error) {
      summary.failed += 1;
      console.error("Failed to prepare message for batch classification", message, error);
    } finally {
      prepared += 1;
      if (onProgress && prepared % 10 === 0) {
        await onProgress({ phase: "prepare", scanned: prepared, total: messages.length });
      }
    }
  }

  const batchSize = Math.max(1, Math.min(Number(settings.aiBatchSize) || 20, 50));
  const existingFolders = await listJournalFolderChoices(settings);
  const existingRules = Object.values(state.journalRules || {}).map((rule) => ({
    sourceKey: rule.sourceKey,
    journalName: rule.journalName,
    folderId: rule.folderId,
    enabled: rule.enabled
  }));

  for (let index = 0; index < candidates.length; index += batchSize) {
    if (await shouldCancel(onProgress)) {
      summary.cancelled = true;
      break;
    }

    const batch = candidates.slice(index, index + batchSize);
    summary["ai-batches"] += 1;
    let aiResponse;
    try {
      aiResponse = await classifyBatchWithOpenAICompatibleClient({
        candidates: batch.map((candidate) => buildCandidateMetadata(candidate, settings)),
        existingFolders,
        existingRules
      }, settings);
    } catch (error) {
      console.warn("Batch AI classification failed; falling back to local heuristic decisions.", error);
      for (const candidate of batch) {
        if (await shouldCancel(onProgress)) {
          summary.cancelled = true;
          break;
        }
        await applyFallbackDecision(candidate, sourceFolder, settings, summary);
      }
      continue;
    }
    await applyBatchDecisions(batch, aiResponse?.decisions || [], existingFolders, sourceFolder, settings, summary);
    if (onProgress) {
      await onProgress({
        phase: "ai",
        scanned: messages.length,
        total: messages.length,
        batchesDone: Math.ceil((index + batch.length) / batchSize),
        batchesTotal: Math.ceil(candidates.length / batchSize)
      });
    }
  }

  return summary;
}

export function shouldUseBatchAI(settings) {
  return settings.aiProvider === "openai-compatible" && settings.allowRemoteAI;
}

async function applyBatchDecisions(batch, decisions, existingFolders, sourceFolder, settings, summary) {
  const byMessageId = new Map(decisions.map((decision) => [String(decision.messageId), decision]));
  const existingFolderIds = new Set(existingFolders.map((folder) => folder.folderId));

  for (const candidate of batch) {
    try {
      const decision = byMessageId.get(String(candidate.message.id));
      if (!decision) {
        await applyFallbackDecision(candidate, sourceFolder, settings, summary);
        continue;
      }

      let classification = normalizeDecision(candidate, decision, existingFolderIds);
      if (shouldReviewLowConfidence(classification, settings)) {
        classification = await reviewLowConfidenceBatchDecision(candidate, classification, settings);
      }
      if (!classification.isJournal) {
        await recordProcessedMessage(candidate.message, {
          status: "ignored-ai",
          sourceKey: classification.sourceKey,
          journalName: classification.journalName
        });
        summary["ignored-ai"] += 1;
        continue;
      }

      if (classification.confidence < settings.classificationThreshold) {
        await rememberPendingClassification(candidate.context, classification);
        await recordProcessedMessage(candidate.message, {
          status: "pending",
          sourceKey: classification.sourceKey,
          journalName: classification.journalName,
          pending: true
        });
        summary.pending += 1;
        continue;
      }

      const rule = await createOrUpdateRule({
        messageHeader: candidate.message,
        sourceFolder: sourceFolder || candidate.message.folder,
        settings,
        classification
      });

      const applied = await applyRule(candidate.message, sourceFolder || candidate.message.folder, rule, settings);
      const status = applied.copyError ? "copy-failed" : candidate.existingRule ? "rule-applied" : "created-rule";
      await recordProcessedMessage(candidate.message, {
        status,
        sourceKey: classification.sourceKey,
        journalName: rule.journalName,
        copied: applied.copied,
        targetFolderId: applied.targetFolderId
      });
      summary[status] += 1;
    } catch (error) {
      console.warn("Failed to apply one AI batch decision; falling back for this message.", error);
      await applyFallbackDecision(candidate, sourceFolder, settings, summary);
    }
  }
}

async function applyFallbackDecision(candidate, sourceFolder, settings, summary) {
  const classification = {
    ...candidate.heuristic,
    sourceKey: candidate.source.sourceKey,
    sourceType: candidate.source.sourceType
  };

  if (!classification.isJournal || classification.confidence < settings.classificationThreshold) {
    await rememberPendingClassification(candidate.context, classification);
    await recordProcessedMessage(candidate.message, {
      status: "pending",
      sourceKey: classification.sourceKey,
      journalName: classification.journalName,
      pending: true
    });
    summary.pending += 1;
    return;
  }

  const rule = candidate.existingRule || (await createOrUpdateRule({
    messageHeader: candidate.message,
    sourceFolder: sourceFolder || candidate.message.folder,
    settings,
    classification
  }));
  const applied = await applyRule(candidate.message, sourceFolder || candidate.message.folder, rule, settings);
  const status = applied.copyError ? "copy-failed" : candidate.existingRule ? "rule-applied" : "created-rule";
  await recordProcessedMessage(candidate.message, {
    status,
    sourceKey: classification.sourceKey,
    journalName: rule.journalName,
    copied: applied.copied,
    targetFolderId: applied.targetFolderId
  });
  summary[status] += 1;
}

function buildCandidateMetadata(candidate, settings) {
  return {
    messageId: candidate.message.id,
    subject: candidate.message.subject || "",
    author: candidate.message.author || "",
    date: candidate.message.date ? new Date(candidate.message.date).toISOString() : "",
    sourceKey: candidate.source.sourceKey,
    sourceType: candidate.source.sourceType,
    heuristicJournalName: candidate.heuristic.journalName,
    heuristicConfidence: candidate.heuristic.confidence,
    heuristicReason: candidate.heuristic.reason,
    existingRule: candidate.existingRule ? {
      sourceKey: candidate.existingRule.sourceKey,
      journalName: candidate.existingRule.journalName,
      folderId: candidate.existingRule.folderId,
      confidence: candidate.existingRule.confidence,
      reason: candidate.existingRule.reason
    } : null,
    headersSummary: candidate.context.headersSummary,
    textExcerpt: settings.allowBodySnippetForAI ? truncate(candidate.context.textExcerpt, 900) : ""
  };
}

function normalizeDecision(candidate, decision, existingFolderIds) {
  const target = decision.target || {};
  let targetMode = ["existing", "create", "none"].includes(target.mode) ? target.mode : "create";
  if (targetMode === "existing" && !existingFolderIds.has(target.folderId)) {
    targetMode = "create";
  }
  const journalName = sanitizeFolderName(
    targetMode === "existing"
      ? target.folderName || decision.journalName || candidate.heuristic.journalName
      : target.createFolderName || decision.journalName || candidate.heuristic.journalName
  );

  return {
    isJournal: Boolean(decision.isJournal) && targetMode !== "none",
    confidence: clampConfidence(decision.confidence),
    journalName,
    sourceKey: candidate.source.sourceKey,
    sourceType: candidate.source.sourceType,
    reason: decision.reason || "AI 批量分类",
    academicTags: normalizeAcademicTags(decision.topicTags || decision.academicTags || decision.tags || candidate.heuristic.academicTags),
    importance: normalizeImportance(decision.importance, decision.confidence ?? candidate.heuristic.confidence),
    importanceReason: decision.importanceReason || "",
    folderId: targetMode === "existing" ? target.folderId || "" : "",
    targetMode,
    createFolderName: targetMode === "create" ? journalName : ""
  };
}

async function reviewLowConfidenceBatchDecision(candidate, classification, settings) {
  try {
    const reviewed = await reviewLowConfidenceWithOpenAICompatibleClient(
      candidate.context,
      classification,
      settings,
      { existingRule: candidate.existingRule }
    );
    return {
      ...classification,
      isJournal: Boolean(reviewed.isJournal),
      confidence: clampConfidence(reviewed.confidence),
      journalName: sanitizeFolderName(reviewed.journalName || classification.journalName),
      sourceKey: classification.sourceKey,
      sourceType: classification.sourceType,
      academicTags: normalizeAcademicTags(reviewed.topicTags || reviewed.academicTags || reviewed.tags || classification.academicTags),
      importance: normalizeImportance(reviewed.importance, reviewed.confidence ?? classification.confidence),
      importanceReason: reviewed.importanceReason || classification.importanceReason || "",
      reason: reviewed.reason ? `AI 复核：${reviewed.reason}` : classification.reason
    };
  } catch (error) {
    console.warn("Low-confidence AI batch review failed; keeping first-pass decision.", error);
    return classification;
  }
}

function shouldReviewLowConfidence(classification, settings) {
  const threshold = Number(settings.classificationThreshold) || 0.62;
  return classification.confidence < threshold
    && classification.confidence >= Math.max(0, threshold - 0.2);
}

function normalizeAcademicTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,;，；]/);
  return [...new Set(raw
    .map((item) => normalizeSpace(item).replace(/^学术[:：]\s*/i, ""))
    .filter((item) => item && item.length <= 32)
    .slice(0, 5))];
}

function normalizeImportance(value, confidence = 0) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["high", "medium", "low"].includes(normalized)) {
    return normalized;
  }
  const score = Number(confidence) || 0;
  if (score >= 0.82) {
    return "high";
  }
  if (score >= 0.6) {
    return "medium";
  }
  return "low";
}

function clampConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(0, Math.min(1, Number(number.toFixed(2))));
}

async function shouldCancel(onProgress) {
  if (!onProgress) {
    return false;
  }
  const result = await onProgress({ checkCancel: true });
  return Boolean(result?.cancelled);
}
