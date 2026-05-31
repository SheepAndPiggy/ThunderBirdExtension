export const DEFAULT_AI_MODEL_ROUTING = {
  default: "deepseek-v4-flash",
  batchClassification: "deepseek-v4-flash",
  singleClassification: "deepseek-v4-flash",
  ruleVerification: "deepseek-v4-flash",
  lowConfidenceReview: "deepseek-v4-pro",
  paperExtraction: "deepseek-v4-pro",
  paperSummary: "deepseek-v4-flash",
  importantPaperSummary: "deepseek-v4-pro",
  digestOverview: "deepseek-v4-pro",
  digestGlossary: "deepseek-v4-pro"
};

export const DEFAULT_SETTINGS = {
  autoOrganizeEnabled: true,
  monitorScope: "inbox",
  rootFolderName: "学术论文",
  rootParentFolderId: "",
  digestFolderName: "每日简报",
  digestTargetFolderId: "",
  digestTime: "08:00",
  digestWindow: "yesterday",
  digestPeriodDays: 1,
  digestScheduleIntervalDays: 1,
  classificationThreshold: 0.62,
  autoCreateRules: true,
  autoCopyMessages: true,
  autoMoveMessages: true,
  markAsUnread: true,
  addTag: true,
  flagged: false,
  createJournalTags: true,
  createAcademicTopicTags: true,
  createImportanceTags: true,
  generateEmptyDigest: false,
  aiProvider: "mock",
  aiBaseUrl: "https://api.deepseek.com",
  aiModel: DEFAULT_AI_MODEL_ROUTING.default,
  aiModelRouting: DEFAULT_AI_MODEL_ROUTING,
  aiApiKey: "",
  allowRemoteAI: false,
  allowBodySnippetForAI: false,
  aiBatchSize: 20,
  maxCharsPerEmail: 3000,
  interestsText: "我关注大语言模型、推荐系统、生物医学 NLP、知识图谱、科研智能体。",
  positiveKeywords: ["large language model", "llm", "recommendation", "biomedical nlp", "knowledge graph", "agent"],
  negativeKeywords: [],
  preferredPaperTypes: ["review", "dataset", "benchmark", "method", "application"],
  maxProcessedMessageRecords: 5000,
  updatedAt: ""
};

export const DEFAULT_STORAGE = {
  settings: DEFAULT_SETTINGS,
  journalRules: {},
  blacklist: {},
  digestExclusions: {},
  pendingConfirmations: {},
  processedMessages: {},
  generatedDigests: {},
  scanJobs: {},
  digestJobs: {},
  stats: {
    processed: 0,
    copied: 0,
    pending: 0,
    blacklisted: 0,
    digestGenerated: 0,
    lastScheduledDigestAt: "",
    lastRunAt: "",
    lastError: ""
  }
};

export function deepMerge(base, value) {
  if (!isPlainObject(base)) {
    return value ?? base;
  }

  const result = { ...base };
  const incoming = isPlainObject(value) ? value : {};
  for (const [key, nextValue] of Object.entries(incoming)) {
    if (isPlainObject(base[key])) {
      result[key] = deepMerge(base[key], nextValue);
    } else if (nextValue !== undefined) {
      result[key] = nextValue;
    }
  }
  return result;
}

export async function getState() {
  const stored = await messenger.storage.local.get(DEFAULT_STORAGE);
  return deepMerge(DEFAULT_STORAGE, stored);
}

export async function getReconciledState() {
  const state = await getState();
  const stats = buildStatsFromProcessedMessages(
    state.processedMessages,
    state.stats,
    state.stats.lastRunAt || new Date().toISOString(),
    state.pendingConfirmations
  );

  if (!statsEqual(stats, state.stats)) {
    await messenger.storage.local.set({ stats });
    return { ...state, stats };
  }

  return state;
}

export async function getSettings() {
  const state = await getState();
  return state.settings;
}

export async function setSettings(partialSettings) {
  const state = await getState();
  const settings = {
    ...state.settings,
    ...partialSettings,
    updatedAt: new Date().toISOString()
  };
  await messenger.storage.local.set({ settings });
  return settings;
}

export async function patchStorage(partial) {
  const state = await getState();
  const next = { ...state, ...partial };
  await messenger.storage.local.set(next);
  return next;
}

export async function updateStats(patch) {
  const state = await getState();
  const stats = {
    ...state.stats,
    ...patch,
    lastRunAt: new Date().toISOString()
  };
  await messenger.storage.local.set({ stats });
  return stats;
}

export async function recordProcessedMessage(messageHeader, outcome) {
  const state = await getState();
  const key = getMessageRecordKey(messageHeader);
  const previous = state.processedMessages[key] || {};
  const now = new Date().toISOString();
  let processedMessages = {
    ...state.processedMessages,
    [key]: {
      key,
      messageId: messageHeader.id,
      headerMessageId: messageHeader.headerMessageId || "",
      subject: messageHeader.subject || "",
      author: messageHeader.author || "",
      sourceKey: outcome.sourceKey || previous.sourceKey || "",
      journalName: outcome.journalName || previous.journalName || "",
      status: outcome.status,
      copied: outcome.copied ?? previous.copied ?? false,
      targetFolderId: outcome.targetFolderId || previous.targetFolderId || "",
      pending: Boolean(outcome.pending),
      blacklisted: Boolean(outcome.blacklisted),
      firstSeenAt: previous.firstSeenAt || now,
      updatedAt: now
    }
  };
  processedMessages = pruneProcessedMessages(
    processedMessages,
    state.settings.maxProcessedMessageRecords || DEFAULT_SETTINGS.maxProcessedMessageRecords
  );
  const stats = buildStatsFromProcessedMessages(processedMessages, state.stats, now, state.pendingConfirmations);
  await messenger.storage.local.set({ processedMessages, stats });
  return stats;
}

export function getMessageRecordKey(messageHeader) {
  return messageHeader.headerMessageId
    ? `header:${messageHeader.headerMessageId}`
    : `message:${messageHeader.id}`;
}

export function buildStatsFromProcessedMessages(processedMessages, previousStats = {}, now = new Date().toISOString(), pendingConfirmations = {}) {
  const records = Object.values(processedMessages || {});
  return {
    ...previousStats,
    processed: records.length,
    copied: records.filter((record) => record.copied).length,
    pending: Object.keys(pendingConfirmations || {}).length,
    blacklisted: records.filter((record) => record.blacklisted).length,
    lastRunAt: now
  };
}

export async function updateScanJob(jobId, patch) {
  const state = await getState();
  let scanJobs = {
    ...state.scanJobs,
    [jobId]: {
      ...(state.scanJobs[jobId] || {}),
      ...patch,
      updatedAt: new Date().toISOString()
    }
  };
  scanJobs = Object.fromEntries(
    Object.entries(scanJobs)
      .sort(([, a], [, b]) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, 20)
  );
  await messenger.storage.local.set({ scanJobs });
  return scanJobs[jobId];
}

export async function updateDigestJob(jobId, patch) {
  const state = await getState();
  let digestJobs = {
    ...state.digestJobs,
    [jobId]: {
      ...(state.digestJobs[jobId] || {}),
      ...patch,
      updatedAt: new Date().toISOString()
    }
  };
  digestJobs = Object.fromEntries(
    Object.entries(digestJobs)
      .sort(([, a], [, b]) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, 20)
  );
  await messenger.storage.local.set({ digestJobs });
  return digestJobs[jobId];
}

export async function rememberGeneratedDigest(dateKey, details) {
  const state = await getState();
  const generatedDigests = {
    ...state.generatedDigests,
    [dateKey]: {
      dateKey,
      ...details,
      generatedAt: new Date().toISOString()
    }
  };
  await messenger.storage.local.set({ generatedDigests });
  return generatedDigests[dateKey];
}

function pruneProcessedMessages(processedMessages, maxRecords) {
  const entries = Object.entries(processedMessages || {});
  if (entries.length <= maxRecords) {
    return processedMessages;
  }

  return Object.fromEntries(
    entries
      .sort(([, a], [, b]) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, maxRecords)
  );
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function statsEqual(left, right) {
  return left.processed === right.processed
    && left.copied === right.copied
    && left.pending === right.pending
    && left.blacklisted === right.blacklisted
    && left.digestGenerated === right.digestGenerated
    && left.lastError === right.lastError;
}
