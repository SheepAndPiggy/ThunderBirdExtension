import {
  buildSourceGroupKey,
  classifyWithHeuristics,
  deriveSourceGroupKey,
  deriveSourceKey,
  normalizeJournalNameForContext,
  recoverAIRejectedJournalClassification
} from "./classifier.js";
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
import { extractDomain, normalizeSpace, sanitizeFolderName, truncate } from "../shared/text.js";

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

      const heuristic = classifyWithHeuristics(context);
      const existingRule = findExistingRuleForCandidate(state.journalRules, source.sourceKey, heuristic.sourceGroupKey);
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
    sourceGroupKey: rule.sourceGroupKey || "",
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
  const folderIndex = buildFolderIndex(existingFolders);

  for (const candidate of batch) {
    try {
      const decision = byMessageId.get(String(candidate.message.id));
      if (!decision) {
        await applyFallbackDecision(candidate, sourceFolder, settings, summary);
        continue;
      }

      let classification = normalizeDecision(candidate, decision, folderIndex);
      if (shouldReviewLowConfidence(classification, settings)) {
        classification = await reviewLowConfidenceBatchDecision(candidate, classification, settings);
      }
      classification = recoverAIRejectedJournalClassification(candidate.context, classification, candidate.heuristic);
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
    sourceType: candidate.source.sourceType,
    sourceGroupKey: candidate.heuristic.sourceGroupKey || deriveSourceGroupKey(candidate.context, candidate.heuristic.journalName)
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

  const rule = candidate.existingRule
    ? await createRuleForExistingGroupCandidate(candidate, sourceFolder, settings, classification)
    : await createOrUpdateRule({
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
      sourceGroupKey: candidate.existingRule.sourceGroupKey || "",
      journalName: candidate.existingRule.journalName,
      folderId: candidate.existingRule.folderId,
      confidence: candidate.existingRule.confidence,
      reason: candidate.existingRule.reason
    } : null,
    headersSummary: candidate.context.headersSummary,
    sourceGroupKey: candidate.heuristic.sourceGroupKey || deriveSourceGroupKey(candidate.context, candidate.heuristic.journalName),
    textExcerpt: settings.allowBodySnippetForAI ? truncate(candidate.context.textExcerpt, 900) : ""
  };
}

function normalizeDecision(candidate, decision, folderIndex) {
  const target = decision.target || {};
  let targetMode = String(target.mode || "").toLowerCase();
  targetMode = ["existing", "create", "none"].includes(targetMode) ? targetMode : "create";
  let targetFolder = targetMode === "existing"
    ? findExistingFolderForDecision(target, decision, candidate, folderIndex)
    : null;
  if (targetMode === "existing" && !targetFolder) {
    targetMode = "create";
  }
  if (targetMode === "none") {
    targetFolder = null;
  }
  const rawJournalName = sanitizeFolderName(
    targetMode === "existing"
      ? targetFolder.name || decision.journalName || candidate.heuristic.journalName
      : target.createFolderName || decision.journalName || candidate.heuristic.journalName
  );
  const journalName = normalizeJournalNameForContext(candidate.context, rawJournalName);
  if (targetMode === "create") {
    const existingFolder = findFolderByName(journalName, folderIndex);
    if (existingFolder) {
      targetMode = "existing";
      targetFolder = existingFolder;
    }
  }

  return {
    isJournal: Boolean(decision.isJournal) && targetMode !== "none",
    confidence: clampConfidence(decision.confidence),
    journalName,
    sourceKey: candidate.source.sourceKey,
    sourceType: candidate.source.sourceType,
    sourceGroupKey: deriveSourceGroupKey(candidate.context, journalName),
    reason: decision.reason || "AI 批量分类",
    academicTags: normalizeAcademicTags(decision.topicTags || decision.academicTags || decision.tags || candidate.heuristic.academicTags),
    importance: normalizeImportance(decision.importance, decision.confidence ?? candidate.heuristic.confidence),
    importanceReason: decision.importanceReason || "",
    folderId: targetMode === "existing" ? targetFolder.folderId : "",
    targetMode,
    createFolderName: targetMode === "create" ? journalName : ""
  };
}

function findExistingRuleForCandidate(journalRules, sourceKey, sourceGroupKey) {
  const exactRule = journalRules[sourceKey];
  if (exactRule?.enabled) {
    return exactRule;
  }
  if (!sourceGroupKey) {
    return null;
  }
  return Object.values(journalRules || {})
    .filter((rule) => rule.enabled && ruleSourceGroupKey(rule) === sourceGroupKey)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0] || null;
}

function ruleSourceGroupKey(rule) {
  return rule.sourceGroupKey || buildSourceGroupKey(rule.journalName, extractDomain(rule.sourceKey || ""));
}

async function createRuleForExistingGroupCandidate(candidate, sourceFolder, settings, classification) {
  if (candidate.existingRule.sourceKey === candidate.source.sourceKey) {
    return candidate.existingRule;
  }
  return createOrUpdateRule({
    messageHeader: candidate.message,
    sourceFolder: sourceFolder || candidate.message.folder,
    settings,
    classification: {
      ...classification,
      journalName: candidate.existingRule.journalName || classification.journalName,
      folderId: candidate.existingRule.folderId || classification.folderId || "",
      createFolderName: candidate.existingRule.journalName || classification.journalName,
      sourceGroupKey: candidate.existingRule.sourceGroupKey || classification.sourceGroupKey,
      reason: classification.reason
        ? `${classification.reason}；同一期刊来源组复用`
        : "同一期刊来源组复用"
    }
  });
}

function buildFolderIndex(existingFolders) {
  const byId = new Map();
  const byName = new Map();
  for (const folder of existingFolders || []) {
    byId.set(folder.folderId, folder);
    for (const key of folderNameKeys(folder)) {
      if (!byName.has(key)) {
        byName.set(key, folder);
      }
    }
  }
  return { byId, byName };
}

function findExistingFolderForDecision(target, decision, candidate, folderIndex) {
  if (target.folderId && folderIndex.byId.has(target.folderId)) {
    return folderIndex.byId.get(target.folderId);
  }

  const names = [
    target.folderName,
    target.createFolderName,
    decision.journalName,
    candidate.existingRule?.journalName,
    candidate.heuristic?.journalName
  ];
  for (const name of names) {
    const key = normalizeFolderMatchKey(name);
    if (key && folderIndex.byName.has(key)) {
      return folderIndex.byName.get(key);
    }
  }
  if (candidate.existingRule?.folderId && folderIndex.byId.has(candidate.existingRule.folderId)) {
    return folderIndex.byId.get(candidate.existingRule.folderId);
  }
  return null;
}

function findFolderByName(name, folderIndex) {
  const key = normalizeFolderMatchKey(name);
  return key ? folderIndex.byName.get(key) || null : null;
}

function folderNameKeys(folder) {
  return [
    folder.name,
    folder.path,
    String(folder.path || "").split("/").pop()
  ].map(normalizeFolderMatchKey).filter(Boolean);
}

function normalizeFolderMatchKey(value) {
  return normalizeSpace(String(value || ""))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

async function reviewLowConfidenceBatchDecision(candidate, classification, settings) {
  try {
    const reviewed = await reviewLowConfidenceWithOpenAICompatibleClient(
      candidate.context,
      classification,
      settings,
      { existingRule: candidate.existingRule }
    );
    const journalName = normalizeJournalNameForContext(candidate.context, reviewed.journalName || classification.journalName);
    return {
      ...classification,
      isJournal: Boolean(reviewed.isJournal),
      confidence: clampConfidence(reviewed.confidence),
      journalName,
      sourceGroupKey: deriveSourceGroupKey(candidate.context, journalName),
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
