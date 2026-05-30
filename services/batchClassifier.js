import { classifyWithHeuristics, deriveSourceKey } from "./classifier.js";
import { classifyBatchWithOpenAICompatibleClient } from "./ai.js";
import { buildMessageContext } from "./messageContent.js";
import { listJournalFolderChoices } from "./folders.js";
import {
  applyRule,
  createOrUpdateRule,
  rememberPendingClassification
} from "./organizer.js";
import { getState, recordProcessedMessage } from "../shared/storage.js";
import { sanitizeFolderName, truncate } from "../shared/text.js";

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
      if (existingRule?.enabled) {
        const applied = await applyRule(message, sourceFolder || message.folder, existingRule, settings);
        const status = applied.copyError ? "copy-failed" : "rule-applied";
        await recordProcessedMessage(message, {
          status,
          sourceKey: source.sourceKey,
          journalName: existingRule.journalName,
          copied: applied.copied,
          targetFolderId: applied.targetFolderId
        });
        summary[status] += 1;
        continue;
      }

      const heuristic = classifyWithHeuristics(context);
      candidates.push({
        message,
        context,
        source,
        heuristic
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

  const candidateGroups = groupCandidatesBySource(candidates);
  const batchSize = Math.max(1, Math.min(Number(settings.aiBatchSize) || 20, 50));
  const existingFolders = await listJournalFolderChoices(settings);
  const existingRules = Object.values(state.journalRules || {}).map((rule) => ({
    sourceKey: rule.sourceKey,
    journalName: rule.journalName,
    folderId: rule.folderId,
    enabled: rule.enabled
  }));

  for (let index = 0; index < candidateGroups.length; index += batchSize) {
    if (await shouldCancel(onProgress)) {
      summary.cancelled = true;
      break;
    }

    const batch = candidateGroups.slice(index, index + batchSize);
    summary["ai-batches"] += 1;
    let aiResponse;
    try {
      aiResponse = await classifyBatchWithOpenAICompatibleClient({
        candidates: batch.map((group) => buildCandidateMetadata(group.representative, settings, group.items.length)),
        existingFolders,
        existingRules
      }, settings);
    } catch (error) {
      console.warn("Batch AI classification failed; falling back to local heuristic decisions.", error);
      for (const group of batch) {
        for (const candidate of group.items) {
          if (await shouldCancel(onProgress)) {
            summary.cancelled = true;
            break;
          }
          await applyFallbackDecision(candidate, sourceFolder, settings, summary);
        }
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
        batchesTotal: Math.ceil(candidateGroups.length / batchSize)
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

  for (const group of batch) {
    try {
      const decision = byMessageId.get(String(group.representative.message.id));
      if (!decision) {
        for (const candidate of group.items) {
          await applyFallbackDecision(candidate, sourceFolder, settings, summary);
        }
        continue;
      }

      const classification = normalizeDecision(group.representative, decision, existingFolderIds);
      if (!classification.isJournal) {
        for (const candidate of group.items) {
          await recordProcessedMessage(candidate.message, {
            status: "ignored-ai",
            sourceKey: classification.sourceKey,
            journalName: classification.journalName
          });
          summary["ignored-ai"] += 1;
        }
        continue;
      }

      if (classification.confidence < settings.classificationThreshold) {
        for (const candidate of group.items) {
          await rememberPendingClassification(candidate.context, classification);
          await recordProcessedMessage(candidate.message, {
            status: "pending",
            sourceKey: classification.sourceKey,
            journalName: classification.journalName,
            pending: true
          });
          summary.pending += 1;
        }
        continue;
      }

      const firstCandidate = group.items[0];
      const rule = await createOrUpdateRule({
        messageHeader: firstCandidate.message,
        sourceFolder: sourceFolder || firstCandidate.message.folder,
        settings,
        classification
      });

      for (const candidate of group.items) {
        const applied = await applyRule(candidate.message, sourceFolder || candidate.message.folder, rule, settings);
        const status = applied.copyError ? "copy-failed" : "created-rule";
        await recordProcessedMessage(candidate.message, {
          status,
          sourceKey: classification.sourceKey,
          journalName: rule.journalName,
          copied: applied.copied,
          targetFolderId: applied.targetFolderId
        });
        summary[status] += 1;
      }
    } catch (error) {
      console.warn("Failed to apply one AI batch decision; falling back for this source.", error);
      for (const candidate of group.items) {
        await applyFallbackDecision(candidate, sourceFolder, settings, summary);
      }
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

  const rule = await createOrUpdateRule({
    messageHeader: candidate.message,
    sourceFolder: sourceFolder || candidate.message.folder,
    settings,
    classification
  });
  const applied = await applyRule(candidate.message, sourceFolder || candidate.message.folder, rule, settings);
  const status = applied.copyError ? "copy-failed" : "created-rule";
  await recordProcessedMessage(candidate.message, {
    status,
    sourceKey: classification.sourceKey,
    journalName: rule.journalName,
    copied: applied.copied,
    targetFolderId: applied.targetFolderId
  });
  summary[status] += 1;
}

function buildCandidateMetadata(candidate, settings, sampleCount = 1) {
  return {
    messageId: candidate.message.id,
    sampleCount,
    subject: candidate.message.subject || "",
    author: candidate.message.author || "",
    date: candidate.message.date ? new Date(candidate.message.date).toISOString() : "",
    sourceKey: candidate.source.sourceKey,
    sourceType: candidate.source.sourceType,
    heuristicJournalName: candidate.heuristic.journalName,
    heuristicConfidence: candidate.heuristic.confidence,
    heuristicReason: candidate.heuristic.reason,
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
    folderId: targetMode === "existing" ? target.folderId || "" : "",
    targetMode,
    createFolderName: targetMode === "create" ? journalName : ""
  };
}

function clampConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(0, Math.min(1, Number(number.toFixed(2))));
}

function groupCandidatesBySource(candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const key = candidate.source.sourceKey;
    if (!groups.has(key)) {
      groups.set(key, {
        sourceKey: key,
        representative: candidate,
        items: []
      });
    }
    const group = groups.get(key);
    group.items.push(candidate);
    if (candidate.heuristic.confidence > group.representative.heuristic.confidence) {
      group.representative = candidate;
    }
  }
  return [...groups.values()];
}

async function shouldCancel(onProgress) {
  if (!onProgress) {
    return false;
  }
  const result = await onProgress({ checkCancel: true });
  return Boolean(result?.cancelled);
}
