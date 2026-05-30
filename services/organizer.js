import { deriveSourceKey, classifyMessage } from "./classifier.js";
import { ensureJournalFolder, ensureTag } from "./folders.js";
import { buildMessageContext } from "./messageContent.js";
import { getMessageRecordKey, getState, patchStorage, recordProcessedMessage } from "../shared/storage.js";
import { sanitizeFolderName } from "../shared/text.js";

export async function processIncomingMessage(messageHeader, sourceFolder, settings) {
  const context = await buildMessageContext(messageHeader, settings);
  const state = await getState();
  const source = deriveSourceKey(context);

  if (state.blacklist[source.sourceKey]) {
    await recordProcessedMessage(messageHeader, {
      status: "blacklisted",
      sourceKey: source.sourceKey,
      blacklisted: true
    });
    return { status: "blacklisted", sourceKey: source.sourceKey };
  }

  const existingRule = state.journalRules[source.sourceKey];
  if (existingRule?.enabled) {
    const applied = await applyRule(messageHeader, sourceFolder || messageHeader.folder, existingRule, settings);
    const status = applied.copyError ? "copy-failed" : "rule-applied";
    await recordProcessedMessage(messageHeader, {
      status,
      sourceKey: source.sourceKey,
      journalName: existingRule.journalName,
      copied: applied.copied,
      targetFolderId: applied.targetFolderId
    });
    return { status, sourceKey: source.sourceKey, rule: existingRule, copyError: applied.copyError };
  }

  const classification = await classifyMessage(context, settings);
  if (!classification.isJournal || classification.confidence < settings.classificationThreshold) {
    await rememberPendingClassification(context, classification);
    await recordProcessedMessage(messageHeader, {
      status: "pending",
      sourceKey: source.sourceKey,
      journalName: classification.journalName,
      pending: true
    });
    return { status: "pending", sourceKey: source.sourceKey, classification };
  }

  if (!settings.autoCreateRules) {
    await rememberPendingClassification(context, classification);
    await recordProcessedMessage(messageHeader, {
      status: "pending-auto-rule-disabled",
      sourceKey: source.sourceKey,
      journalName: classification.journalName,
      pending: true
    });
    return { status: "pending-auto-rule-disabled", sourceKey: source.sourceKey, classification };
  }

  const rule = await createOrUpdateRule({
    messageHeader,
    sourceFolder: sourceFolder || messageHeader.folder,
    settings,
    classification
  });
  const applied = await applyRule(messageHeader, sourceFolder || messageHeader.folder, rule, settings);
  const status = applied.copyError ? "copy-failed" : "created-rule";
  await recordProcessedMessage(messageHeader, {
    status,
    sourceKey: source.sourceKey,
    journalName: rule.journalName,
    copied: applied.copied,
    targetFolderId: applied.targetFolderId
  });

  return { status, sourceKey: source.sourceKey, rule, copyError: applied.copyError };
}

export async function markMessageAsJournal(messageHeader, sourceFolder, settings, journalName = "") {
  const context = await buildMessageContext(messageHeader, settings);
  const source = deriveSourceKey(context);
  const classification = {
    isJournal: true,
    confidence: 0.95,
    journalName: journalName || context.header.subject || "Unknown Journal",
    sourceKey: source.sourceKey,
    sourceType: source.sourceType,
    reason: "用户手动标记"
  };
  const rule = await createOrUpdateRule({
    messageHeader,
    sourceFolder: sourceFolder || messageHeader.folder,
    settings,
    classification
  });
  const applied = await applyRule(messageHeader, sourceFolder || messageHeader.folder, rule, settings);
  const status = applied.copyError ? "copy-failed" : "manual-journal";
  await recordProcessedMessage(messageHeader, {
    status,
    sourceKey: source.sourceKey,
    journalName: rule.journalName,
    copied: applied.copied,
    targetFolderId: applied.targetFolderId
  });
  return rule;
}

export async function addMessageSourceToBlacklist(messageHeader, settings, reason = "用户手动加入黑名单") {
  const context = await buildMessageContext(messageHeader, settings);
  const source = deriveSourceKey(context);
  const state = await getState();
  const journalRules = { ...state.journalRules };

  if (journalRules[source.sourceKey]) {
    journalRules[source.sourceKey] = {
      ...journalRules[source.sourceKey],
      enabled: false,
      updatedAt: new Date().toISOString()
    };
  }

  await patchStorage({
    journalRules,
    blacklist: {
      ...state.blacklist,
      [source.sourceKey]: {
        sourceKey: source.sourceKey,
        reason,
        createdAt: new Date().toISOString(),
        sampleSubject: messageHeader.subject || "",
        sampleAuthor: messageHeader.author || ""
      }
    }
  });
  await recordProcessedMessage(messageHeader, {
    status: "blacklisted",
    sourceKey: source.sourceKey,
    blacklisted: true
  });

  return source.sourceKey;
}

export async function excludeMessageSourceFromDigest(messageHeader, settings) {
  const context = await buildMessageContext(messageHeader, settings);
  const source = deriveSourceKey(context);
  const state = await getState();
  await patchStorage({
    digestExclusions: {
      ...state.digestExclusions,
      [source.sourceKey]: {
        sourceKey: source.sourceKey,
        createdAt: new Date().toISOString(),
        sampleSubject: messageHeader.subject || ""
      }
    }
  });
  return source.sourceKey;
}

export async function reclassifyMessage(messageHeader, sourceFolder, settings) {
  const context = await buildMessageContext(messageHeader, settings);
  const classification = await classifyMessage(context, settings);
  await rememberPendingClassification(context, classification);
  return classification;
}

export async function createOrUpdateRule({ messageHeader, sourceFolder, settings, classification }) {
  const state = await getState();
  const journalName = sanitizeFolderName(classification.journalName);
  const folderInfo = await resolveJournalFolder({
    messageHeader,
    sourceFolder,
    settings,
    classification,
    journalName
  });
  const tagKeys = [];
  if (settings.addTag) {
    tagKeys.push(await ensureTag("学术论文", "#2f7d32"));
    if (settings.createJournalTags) {
      tagKeys.push(await ensureTag(`Journal: ${journalName}`, "#2662a6"));
    }
  }

  const now = new Date().toISOString();
  const existing = state.journalRules[classification.sourceKey];
  const rule = {
    sourceKey: classification.sourceKey,
    sourceType: classification.sourceType,
    journalName,
    folderId: folderInfo.journal.id,
    tagKey: tagKeys[tagKeys.length - 1] || "",
    tagKeys,
    enabled: true,
    confidence: classification.confidence,
    reason: classification.reason,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    actions: {
      copyToJournalFolder: settings.autoCopyMessages ?? settings.autoMoveMessages,
      markAsUnread: settings.markAsUnread,
      addTag: settings.addTag,
      flagged: settings.flagged
    }
  };

  await patchStorage({
    journalRules: {
      ...state.journalRules,
      [rule.sourceKey]: rule
    }
  });

  return rule;
}

export async function createRuleFromPendingItem(item, settings) {
  const classification = {
    isJournal: true,
    confidence: Number(item.confidence) || 1,
    sourceKey: item.sourceKey,
    sourceType: item.sourceType || inferSourceTypeFromKey(item.sourceKey),
    journalName: item.journalName || item.createFolderName || "Unknown Journal",
    folderId: item.folderId || "",
    createFolderName: item.createFolderName || item.journalName || "",
    reason: item.reason ? `用户接受待确认：${item.reason}` : "用户接受待确认"
  };
  const state = await getState();
  const journalName = sanitizeFolderName(classification.journalName);
  const folderInfo = await resolveJournalFolder({
    messageHeader: { folder: item.sourceFolder || null },
    sourceFolder: item.sourceFolder || null,
    settings,
    classification,
    journalName
  });
  const tagKeys = [];
  if (settings.addTag) {
    tagKeys.push(await ensureTag("学术论文", "#2f7d32"));
    if (settings.createJournalTags) {
      tagKeys.push(await ensureTag(`Journal: ${journalName}`, "#2662a6"));
    }
  }

  const now = new Date().toISOString();
  const existing = state.journalRules[classification.sourceKey];
  const rule = {
    sourceKey: classification.sourceKey,
    sourceType: classification.sourceType,
    journalName,
    folderId: folderInfo.journal.id,
    tagKey: tagKeys[tagKeys.length - 1] || "",
    tagKeys,
    enabled: true,
    confidence: classification.confidence,
    reason: classification.reason,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    actions: {
      copyToJournalFolder: settings.autoCopyMessages ?? settings.autoMoveMessages,
      markAsUnread: settings.markAsUnread,
      addTag: settings.addTag,
      flagged: settings.flagged
    }
  };

  await patchStorage({
    journalRules: {
      ...state.journalRules,
      [rule.sourceKey]: rule
    }
  });

  return rule;
}

async function resolveJournalFolder({ messageHeader, sourceFolder, settings, classification, journalName }) {
  if (classification.folderId) {
    try {
      return { journal: await messenger.folders.get(classification.folderId, false) };
    } catch (error) {
      console.warn("Configured or AI-selected folder is unavailable; creating a replacement folder.", {
        folderId: classification.folderId,
        journalName,
        error
      });
    }
  }

  return ensureJournalFolder(
    sourceFolder || messageHeader.folder,
    settings,
    classification.createFolderName || journalName
  );
}

export async function applyRule(messageHeader, sourceFolder, rule, settings) {
  const actions = { ...rule.actions };
  const updateProperties = {};

  if (actions.addTag) {
    const tagKeys = rule.tagKeys?.length ? rule.tagKeys : [rule.tagKey].filter(Boolean);
    if (tagKeys.length) {
      updateProperties.tags = tagKeys;
    }
  }
  if (actions.markAsUnread) {
    updateProperties.read = false;
  }
  if (actions.flagged) {
    updateProperties.flagged = true;
  }

  if (Object.keys(updateProperties).length) {
    await messenger.messages.update(messageHeader.id, updateProperties);
  }

  if ((settings.autoCopyMessages ?? settings.autoMoveMessages) && (actions.copyToJournalFolder ?? actions.moveToJournalFolder) && rule.folderId) {
    const currentFolderId = sourceFolder?.id || messageHeader.folder?.id;
    if (currentFolderId === rule.folderId) {
      return { copied: false, targetFolderId: rule.folderId, skippedCopy: "already-in-target-folder" };
    }

    const state = await getState();
    const record = state.processedMessages[getMessageRecordKey(messageHeader)];
    if (record?.copied && record.targetFolderId === rule.folderId) {
      return { copied: true, targetFolderId: rule.folderId, skippedCopy: "already-copied" };
    }

    try {
      await copyWithRetry(messageHeader.id, rule.folderId);
      return { copied: true, targetFolderId: rule.folderId };
    } catch (error) {
      if (isMessageNotFoundError(error)) {
        console.info("Message disappeared before it could be copied; treating it as already handled.", {
          messageId: messageHeader.id,
          subject: messageHeader.subject,
          sourceFolderId: currentFolderId,
          targetFolderId: rule.folderId
        });
        return {
          copied: false,
          targetFolderId: rule.folderId,
          skippedCopy: "message-not-found"
        };
      }
      console.warn("Message matched a journal rule, but copying it failed.", {
        messageId: messageHeader.id,
        subject: messageHeader.subject,
        sourceFolderId: currentFolderId,
        targetFolderId: rule.folderId,
        error
      });
      return {
        copied: false,
        targetFolderId: rule.folderId,
        copyError: error.message || String(error)
      };
    }
  }

  return { copied: false };
}

async function copyWithRetry(messageId, folderId) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await messenger.messages.copy([messageId], folderId);
      return;
    } catch (error) {
      lastError = error;
      if (isMessageNotFoundError(error)) {
        throw error;
      }
      if (attempt < 2) {
        await sleep(350 * (attempt + 1));
      }
    }
  }
  throw lastError;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMessageNotFoundError(error) {
  return /message not found/i.test(error?.message || String(error));
}

function inferSourceTypeFromKey(sourceKey = "") {
  return String(sourceKey).split(":")[0] || "heuristic";
}

export async function rememberPendingClassification(context, classification) {
  const state = await getState();
  const key = `${classification.sourceKey}:${context.header.id}`;
  await patchStorage({
    pendingConfirmations: {
      ...state.pendingConfirmations,
      [key]: {
        messageId: context.header.id,
        sourceKey: classification.sourceKey,
        sourceType: classification.sourceType,
        journalName: classification.journalName,
        folderId: classification.folderId || "",
        createFolderName: classification.createFolderName || "",
        targetMode: classification.targetMode || "",
        confidence: classification.confidence,
        reason: classification.reason,
        sampleSubject: context.header.subject || "",
        sampleAuthor: context.header.author || "",
        createdAt: new Date().toISOString()
      }
    }
  });
}
