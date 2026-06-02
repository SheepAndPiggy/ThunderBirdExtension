import { buildSourceGroupKey, deriveSourceGroupKey, deriveSourceKey, classifyMessage } from "./classifier.js";
import { ensureJournalFolder, ensureTag } from "./folders.js";
import { buildMessageContext } from "./messageContent.js";
import { collectFolderMessages } from "./messageLists.js";
import { getMessageRecordKey, getState, patchStorage, recordProcessedMessage } from "../shared/storage.js";
import { extractDomain, sanitizeFolderName } from "../shared/text.js";

const targetFolderMessageCache = new Map();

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

  let existingRule = state.journalRules[source.sourceKey];
  let existingRuleMatchedByGroup = false;
  if (!existingRule?.enabled) {
    const heuristicGroupKey = deriveSourceGroupKey(context);
    existingRule = findRuleBySourceGroup(state.journalRules, heuristicGroupKey);
    existingRuleMatchedByGroup = Boolean(existingRule?.enabled);
  }
  if (existingRule?.enabled && !shouldVerifyExistingRuleWithAI(settings)) {
    let rule = existingRule;
    if (existingRuleMatchedByGroup) {
      const groupClassification = await classifyMessage(context, settings, { existingRule });
      if (!groupClassification.isJournal || groupClassification.confidence < settings.classificationThreshold) {
        await rememberPendingClassification(context, {
          ...groupClassification,
          sourceKey: source.sourceKey,
          sourceType: source.sourceType,
          sourceGroupKey: existingRule.sourceGroupKey || groupClassification.sourceGroupKey,
          journalName: existingRule.journalName || groupClassification.journalName,
          folderId: existingRule.folderId || ""
        });
        await recordProcessedMessage(messageHeader, {
          status: "pending",
          sourceKey: source.sourceKey,
          journalName: existingRule.journalName,
          pending: true
        });
        return { status: "pending", sourceKey: source.sourceKey, classification: groupClassification };
      }
      rule = await createAliasRuleFromGroupMatch({
        existingRule,
        messageHeader,
        sourceFolder: sourceFolder || messageHeader.folder,
        settings,
        source,
        context,
        classification: groupClassification
      });
    }
    const applied = await applyRule(messageHeader, sourceFolder || messageHeader.folder, rule, settings);
    const status = applied.copyError ? "copy-failed" : "rule-applied";
    await recordProcessedMessage(messageHeader, {
      status,
      sourceKey: source.sourceKey,
      journalName: rule.journalName,
      copied: applied.copied,
      targetFolderId: applied.targetFolderId
    });
    return { status, sourceKey: source.sourceKey, rule, copyError: applied.copyError };
  }

  const classification = await classifyMessage(context, settings, { existingRule });
  if (!classification.isJournal) {
    const status = shouldVerifyExistingRuleWithAI(settings) ? "ignored-ai" : "pending";
    if (status === "pending") {
      await rememberPendingClassification(context, classification);
    }
    await recordProcessedMessage(messageHeader, {
      status,
      sourceKey: source.sourceKey,
      journalName: classification.journalName,
      pending: status === "pending"
    });
    return { status, sourceKey: source.sourceKey, classification };
  }

  if (classification.confidence < settings.classificationThreshold) {
    await rememberPendingClassification(context, classification);
    await recordProcessedMessage(messageHeader, {
      status: "pending",
      sourceKey: source.sourceKey,
      journalName: classification.journalName,
      pending: true
    });
    return { status: "pending", sourceKey: source.sourceKey, classification };
  }

  if (existingRule?.enabled) {
    const runtimeRule = mergeRuleWithClassification(existingRule, classification);
    const rule = existingRuleMatchedByGroup
      ? await createOrUpdateRule({
        messageHeader,
        sourceFolder: sourceFolder || messageHeader.folder,
        settings,
        classification: {
          ...classification,
          journalName: runtimeRule.journalName,
          sourceGroupKey: existingRule.sourceGroupKey || classification.sourceGroupKey,
          folderId: runtimeRule.folderId,
          createFolderName: runtimeRule.journalName
        }
      })
      : runtimeRule;
    const applied = await applyRule(messageHeader, sourceFolder || messageHeader.folder, rule, settings);
    const status = applied.copyError ? "copy-failed" : "rule-applied";
    await recordProcessedMessage(messageHeader, {
      status,
      sourceKey: source.sourceKey,
      journalName: rule.journalName,
      copied: applied.copied,
      targetFolderId: applied.targetFolderId
    });
    return { status, sourceKey: source.sourceKey, rule, copyError: applied.copyError };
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

function shouldVerifyExistingRuleWithAI(settings) {
  return settings.aiProvider === "openai-compatible" && settings.allowRemoteAI;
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
    sourceGroupKey: deriveSourceGroupKey(context, journalName || context.header.subject || "Unknown Journal"),
    reason: "用户手动标记",
    academicTags: ["手动标记"],
    importance: "medium",
    importanceReason: "用户手动标记为期刊来源"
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
  const tagKeys = settings.addTag
    ? await buildTagKeys(journalName, classification, settings)
    : [];

  const now = new Date().toISOString();
  const existing = state.journalRules[classification.sourceKey];
  const rule = {
    sourceKey: classification.sourceKey,
    sourceType: classification.sourceType,
    sourceGroupKey: classification.sourceGroupKey || deriveSourceGroupKey(
      { header: messageHeader || {}, headers: {} },
      journalName
    ),
    journalName,
    folderId: folderInfo.journal.id,
    tagKey: tagKeys[tagKeys.length - 1] || "",
    tagKeys,
    enabled: true,
    confidence: classification.confidence,
    reason: classification.reason,
    academicTags: normalizeAcademicTags(classification.academicTags || classification.topicTags || classification.tags),
    importance: normalizeImportance(classification.importance, classification.confidence),
    importanceReason: classification.importanceReason || "",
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
    sourceGroupKey: item.sourceGroupKey || "",
    journalName: item.journalName || item.createFolderName || "Unknown Journal",
    folderId: item.folderId || "",
    createFolderName: item.createFolderName || item.journalName || "",
    reason: item.reason ? `用户接受待确认：${item.reason}` : "用户接受待确认",
    academicTags: normalizeAcademicTags(item.academicTags || item.topicTags || item.tags),
    importance: normalizeImportance(item.importance, item.confidence),
    importanceReason: item.importanceReason || ""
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
  const tagKeys = settings.addTag
    ? await buildTagKeys(journalName, classification, settings)
    : [];

  const now = new Date().toISOString();
  const existing = state.journalRules[classification.sourceKey];
  const rule = {
    sourceKey: classification.sourceKey,
    sourceType: classification.sourceType,
    sourceGroupKey: classification.sourceGroupKey || deriveSourceGroupKey(
      { header: item.sourceFolder || {}, headers: {} },
      journalName
    ),
    journalName,
    folderId: folderInfo.journal.id,
    tagKey: tagKeys[tagKeys.length - 1] || "",
    tagKeys,
    enabled: true,
    confidence: classification.confidence,
    reason: classification.reason,
    academicTags: classification.academicTags,
    importance: classification.importance,
    importanceReason: classification.importanceReason,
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
  const actions = {
    copyToJournalFolder: settings.autoCopyMessages ?? settings.autoMoveMessages,
    markAsUnread: settings.markAsUnread,
    addTag: settings.addTag,
    flagged: settings.flagged,
    ...(rule.actions || {})
  };
  actions.copyToJournalFolder = settings.autoCopyMessages ?? settings.autoMoveMessages;
  actions.markAsUnread = settings.markAsUnread;
  actions.addTag = settings.addTag;
  actions.flagged = settings.flagged;
  const updateProperties = {};

  if (actions.addTag) {
    try {
      const tagKeys = await resolveTagKeys(rule, settings);
      if (tagKeys.length) {
        updateProperties.tags = tagKeys;
      }
    } catch (error) {
      console.warn("Unable to prepare message tags; copy will still be attempted.", {
        messageId: messageHeader.id,
        subject: messageHeader.subject,
        journalName: rule.journalName,
        error
      });
    }
  }
  if (actions.markAsUnread) {
    updateProperties.read = false;
  }
  if (actions.flagged) {
    updateProperties.flagged = true;
  }

  let updateError = "";
  if (Object.keys(updateProperties).length) {
    try {
      await messenger.messages.update(messageHeader.id, updateProperties);
    } catch (error) {
      updateError = error.message || String(error);
      console.warn("Message matched a journal rule, but updating tags/read/star failed; copy will still be attempted.", {
        messageId: messageHeader.id,
        subject: messageHeader.subject,
        updateProperties,
        error
      });
    }
  }

  if ((settings.autoCopyMessages ?? settings.autoMoveMessages) && (actions.copyToJournalFolder ?? actions.moveToJournalFolder) && rule.folderId) {
    const currentFolderId = sourceFolder?.id || messageHeader.folder?.id;
    if (currentFolderId === rule.folderId) {
      return { copied: false, targetFolderId: rule.folderId, skippedCopy: "already-in-target-folder", updateError };
    }

    const state = await getState();
    const record = state.processedMessages[getMessageRecordKey(messageHeader)];
    if (record?.copied && record.targetFolderId === rule.folderId) {
      return { copied: true, targetFolderId: rule.folderId, skippedCopy: "already-copied", updateError };
    }

    try {
      if (await folderAlreadyContainsMessage(rule.folderId, messageHeader)) {
        return { copied: true, targetFolderId: rule.folderId, skippedCopy: "duplicate-in-target-folder", updateError };
      }
      await copyWithRetry(messageHeader.id, rule.folderId);
      rememberTargetFolderMessage(rule.folderId, messageHeader);
      return { copied: true, targetFolderId: rule.folderId, updateError };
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
          skippedCopy: "message-not-found",
          updateError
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
        copyError: error.message || String(error),
        updateError
      };
    }
  }

  return { copied: false, updateError };
}

async function folderAlreadyContainsMessage(folderId, messageHeader) {
  const key = messageConflictKey(messageHeader);
  if (!key) {
    return false;
  }
  try {
    const keys = await getTargetFolderMessageKeys(folderId);
    return keys.has(key);
  } catch (error) {
    console.warn("Unable to inspect target folder before copying; continuing with copy attempt.", {
      messageId: messageHeader.id,
      subject: messageHeader.subject,
      folderId,
      error
    });
    return false;
  }
}

async function getTargetFolderMessageKeys(folderId) {
  if (targetFolderMessageCache.has(folderId)) {
    return targetFolderMessageCache.get(folderId);
  }

  const folder = await messenger.folders.get(folderId, false);
  const messages = await collectFolderMessages(folder);
  const keys = new Set(messages.map(messageConflictKey).filter(Boolean));
  targetFolderMessageCache.set(folderId, keys);
  return keys;
}

function rememberTargetFolderMessage(folderId, messageHeader) {
  const key = messageConflictKey(messageHeader);
  if (!key || !targetFolderMessageCache.has(folderId)) {
    return;
  }
  targetFolderMessageCache.get(folderId).add(key);
}

function messageConflictKey(messageHeader) {
  if (messageHeader.headerMessageId) {
    return `header:${normalizeMessageId(messageHeader.headerMessageId)}`;
  }
  const subject = normalizeCompareText(messageHeader.subject);
  const author = normalizeCompareText(messageHeader.author);
  const date = normalizeMessageDate(messageHeader.date);
  return subject && author && date ? `fallback:${subject}|${author}|${date}` : "";
}

function normalizeMessageId(value) {
  return String(value || "").trim().replace(/^<|>$/g, "").toLowerCase();
}

function normalizeCompareText(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeMessageDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? String(date.getTime()) : "";
}

async function resolveTagKeys(rule, settings) {
  const tagKeys = await buildTagKeys(rule.journalName, rule, settings);
  if (!tagKeys.length && rule.tagKeys?.length) {
    tagKeys.push(...rule.tagKeys.filter(Boolean));
  }
  if (!tagKeys.length && rule.tagKey) {
    tagKeys.push(rule.tagKey);
  }
  return [...new Set(tagKeys.filter(Boolean))];
}

function mergeRuleWithClassification(rule, classification) {
  return {
    ...rule,
    academicTags: normalizeAcademicTags(classification.academicTags || classification.topicTags || classification.tags || rule.academicTags),
    importance: normalizeImportance(classification.importance || rule.importance, classification.confidence ?? rule.confidence),
    importanceReason: classification.importanceReason || rule.importanceReason || "",
    confidence: classification.confidence ?? rule.confidence,
    reason: classification.reason || rule.reason
  };
}

function findRuleBySourceGroup(journalRules, sourceGroupKey) {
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

async function createAliasRuleFromGroupMatch({ existingRule, messageHeader, sourceFolder, settings, source, context, classification = {} }) {
  return createOrUpdateRule({
    messageHeader,
    sourceFolder,
    settings,
    classification: {
      isJournal: true,
      confidence: classification.confidence || existingRule.confidence || 0.9,
      sourceKey: source.sourceKey,
      sourceType: source.sourceType,
      sourceGroupKey: existingRule.sourceGroupKey || classification.sourceGroupKey || deriveSourceGroupKey(context, existingRule.journalName),
      journalName: existingRule.journalName,
      folderId: existingRule.folderId,
      createFolderName: existingRule.journalName,
      reason: classification.reason
        ? `${classification.reason}；同一期刊来源组复用`
        : `同一期刊来源组复用：${existingRule.reason || existingRule.sourceKey}`,
      academicTags: classification.academicTags || existingRule.academicTags || [],
      importance: classification.importance || existingRule.importance || "medium",
      importanceReason: classification.importanceReason || existingRule.importanceReason || ""
    }
  });
}

async function buildTagKeys(journalName, classification, settings) {
  const tagKeys = [];
  tagKeys.push(await ensureTag("学术论文", "#2f7d32"));

  if (settings.createJournalTags && journalName) {
    tagKeys.push(await ensureTag(`Journal: ${journalName}`, "#2662a6"));
  }

  if (settings.createAcademicTopicTags) {
    tagKeys.push(await ensureTag("学术: 期刊推送", "#2f7d32"));
    for (const label of normalizeAcademicTags(classification.academicTags || classification.topicTags || classification.tags)) {
      tagKeys.push(await ensureTag(`学术: ${label}`, topicTagColor(label)));
    }
  }

  if (settings.createImportanceTags) {
    const importance = normalizeImportance(classification.importance, classification.confidence);
    tagKeys.push(await ensureTag(`重要程度: ${importanceLabel(importance)}`, importanceTagColor(importance)));
  }

  return [...new Set(tagKeys.filter(Boolean))];
}

function normalizeAcademicTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,;，；]/);
  return [...new Set(raw
    .map((item) => sanitizeTagLabel(item))
    .filter(Boolean)
    .slice(0, 5))];
}

function sanitizeTagLabel(value) {
  const cleaned = String(value || "")
    .replace(/^学术[:：]\s*/i, "")
    .replace(/^重要程度[:：]\s*/i, "")
    .replace(/[\/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
  return translateAcademicTag(cleaned);
}

function translateAcademicTag(label) {
  const normalized = String(label || "").toLowerCase();
  return {
    review: "综述",
    survey: "综述",
    dataset: "数据集",
    benchmark: "基准",
    method: "方法",
    application: "应用",
    preprint: "预印本",
    "table-of-contents": "期刊目录",
    toc: "期刊目录",
    "special-issue": "专刊",
    ai: "人工智能",
    nlp: "NLP",
    physics: "物理",
    mathematics: "数学",
    medicine: "医学"
  }[normalized] || label;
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

function importanceLabel(value) {
  return {
    high: "高",
    medium: "中",
    low: "低"
  }[value] || "中";
}

function importanceTagColor(value) {
  return {
    high: "#b3261e",
    medium: "#b06000",
    low: "#5f6368"
  }[value] || "#b06000";
}

function topicTagColor(label) {
  if (/综述|review|survey/i.test(label)) {
    return "#7b1fa2";
  }
  if (/数据|基准|dataset|benchmark/i.test(label)) {
    return "#0b57d0";
  }
  if (/人工智能|NLP|知识图谱|AI|llm|language/i.test(label)) {
    return "#006a6a";
  }
  if (/生物|医学|clinical|medicine/i.test(label)) {
    return "#146c2e";
  }
  return "#5f6368";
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
        sourceGroupKey: classification.sourceGroupKey || "",
        journalName: classification.journalName,
        folderId: classification.folderId || "",
        createFolderName: classification.createFolderName || "",
        targetMode: classification.targetMode || "",
        confidence: classification.confidence,
        reason: classification.reason,
        academicTags: normalizeAcademicTags(classification.academicTags || classification.topicTags || classification.tags),
        importance: normalizeImportance(classification.importance, classification.confidence),
        importanceReason: classification.importanceReason || "",
        sampleSubject: context.header.subject || "",
        sampleAuthor: context.header.author || "",
        createdAt: new Date().toISOString()
      }
    }
  });
}
