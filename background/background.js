import {
  buildStatsFromProcessedMessages,
  getReconciledState,
  getSettings,
  getState,
  recordProcessedMessage,
  updateDigestJob,
  updateScanJob,
  updateStats
} from "../shared/storage.js";
import { collectFolderMessages, collectMessageList } from "../services/messageLists.js";
import { processMessagesWithBatchAI, shouldUseBatchAI } from "../services/batchClassifier.js";
import {
  addMessageSourceToBlacklist,
  excludeMessageSourceFromDigest,
  markMessageAsJournal,
  processIncomingMessage,
  reclassifyMessage,
  createRuleFromPendingItem,
  applyRule
} from "../services/organizer.js";
import { nextDigestDelayMinutes, runDailyDigest } from "../services/digest.js";
import { reconstructRulesFromJournalFolders } from "../services/ruleReconstruction.js";

const DIGEST_ALARM = "academic-journal-daily-digest";

await initialize();

async function initialize() {
  await createMenus();
  await scheduleDigestAlarm();
  messenger.messages.onNewMailReceived.addListener(handleNewMail, true);
  messenger.alarms.onAlarm.addListener(handleAlarm);
  messenger.menus.onClicked.addListener(handleMenuClick);
  messenger.runtime.onMessage.addListener(handleRuntimeMessage);

  if (messenger.runtime.onInstalled) {
    messenger.runtime.onInstalled.addListener(scheduleDigestAlarm);
  }
  if (messenger.runtime.onStartup) {
    messenger.runtime.onStartup.addListener(scheduleDigestAlarm);
  }
  if (messenger.storage?.onChanged) {
    messenger.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && changes.settings) {
        scheduleDigestAlarm();
      }
    });
  }
  reconstructRulesOnLoad();
}

async function reconstructRulesOnLoad() {
  try {
    const settings = await getSettings();
    const result = await reconstructRulesFromJournalFolders(settings);
    if (!result.skipped && result.created > 0) {
      console.info("Reconstructed journal rules from existing folders.", result);
    }
  } catch (error) {
    console.warn("Rule reconstruction on load failed.", error);
    await updateStats({ lastError: error.message || String(error) });
  }
}

async function handleNewMail(folder, messageList) {
  const settings = await getSettings();
  if (!settings.autoOrganizeEnabled) {
    return;
  }
  if (settings.monitorScope === "inbox" && !isInboxFolder(folder)) {
    return;
  }

  const messages = await collectMessageList(messageList);
  for (const message of messages) {
    try {
      await processIncomingMessage(message, folder, settings);
    } catch (error) {
      console.error("Failed to process new message", message, error);
      await updateStats({ lastError: error.message || String(error) });
    }
  }
}

async function createMenus() {
  try {
    await messenger.menus.removeAll();
  } catch (error) {
    console.warn("Unable to remove existing menus", error);
  }

  messenger.menus.create({
    id: "academic-assistant",
    title: "学术论文助手",
    contexts: ["message_list"]
  });
  messenger.menus.create({
    id: "mark-journal",
    parentId: "academic-assistant",
    title: "标记为期刊来源",
    contexts: ["message_list"]
  });
  messenger.menus.create({
    id: "blacklist-source",
    parentId: "academic-assistant",
    title: "标记为不是期刊/加入黑名单",
    contexts: ["message_list"]
  });
  messenger.menus.create({
    id: "reclassify-message",
    parentId: "academic-assistant",
    title: "重新识别此邮件",
    contexts: ["message_list"]
  });
  messenger.menus.create({
    id: "exclude-digest-source",
    parentId: "academic-assistant",
    title: "从简报中排除此来源",
    contexts: ["message_list"]
  });
}

async function handleMenuClick(info) {
  const settings = await getSettings();
  const selectedMessages = info.selectedMessages
    ? await collectMessageList(info.selectedMessages)
    : [];

  for (const message of selectedMessages) {
    try {
      if (info.menuItemId === "mark-journal") {
        await markMessageAsJournal(message, info.displayedFolder || message.folder, settings);
      } else if (info.menuItemId === "blacklist-source") {
        await addMessageSourceToBlacklist(message, settings);
      } else if (info.menuItemId === "reclassify-message") {
        await reclassifyMessage(message, info.displayedFolder || message.folder, settings);
      } else if (info.menuItemId === "exclude-digest-source") {
        await excludeMessageSourceFromDigest(message, settings);
      }
    } catch (error) {
      console.error("Menu action failed", info.menuItemId, message, error);
      await updateStats({ lastError: error.message || String(error) });
    }
  }
}

async function scheduleDigestAlarm() {
  const settings = await getSettings();
  await messenger.alarms.clear(DIGEST_ALARM);
  await messenger.alarms.create(DIGEST_ALARM, {
    delayInMinutes: nextDigestDelayMinutes(settings.digestTime),
    periodInMinutes: 24 * 60
  });
}

async function handleAlarm(alarm) {
  if (alarm.name !== DIGEST_ALARM) {
    return;
  }
  const settings = await getSettings();
  const state = await getState();
  if (!shouldRunScheduledDigest(settings, state)) {
    return;
  }
  try {
    await runDailyDigest(settings);
    await updateStats({
      lastScheduledDigestAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("Failed to generate daily digest", error);
    await updateStats({ lastError: error.message || String(error) });
  }
}

function handleRuntimeMessage(message) {
  if (message?.type === "get-state") {
    return getReconciledState();
  }
  if (message?.type === "run-digest-now") {
    return runDigestJob(message.jobId, message.targetDate);
  }
  if (message?.type === "scan-current-folder") {
    return scanCurrentFolder(message.tabId, message.jobId);
  }
  if (message?.type === "cancel-scan") {
    return cancelScan(message.jobId);
  }
  if (message?.type === "cancel-digest") {
    return cancelDigest(message.jobId);
  }
  if (message?.type === "clear-last-error") {
    return updateStats({ lastError: "" }).then(() => ({ ok: true }));
  }
  if (message?.type === "accept-pending") {
    return acceptPending(message.pendingKey);
  }
  if (message?.type === "reschedule-digest") {
    return scheduleDigestAlarm().then(() => ({ ok: true }));
  }
  return undefined;
}

async function runDigestJob(jobId = `digest-${Date.now()}`, targetDateValue = "") {
  const settings = await getSettings();
  const targetDate = parseDigestTargetDate(targetDateValue);
  await updateDigestJob(jobId, {
    status: "running",
    phase: "prepare",
    targetDate: targetDateValue || "",
    processed: 0,
    total: 0,
    cancelRequested: false
  });
  try {
    const result = await runDailyDigest(settings, targetDate, (progress) => handleDigestProgress(jobId, progress));
    await updateDigestJob(jobId, {
      ...result,
      status: result.cancelled ? "cancelled" : "completed"
    });
    return result;
  } catch (error) {
    await updateDigestJob(jobId, {
      status: "failed",
      error: error.message || String(error)
    });
    throw error;
  }
}

async function scanCurrentFolder(tabId, jobId = `scan-${Date.now()}`) {
  const settings = await getSettings();
  const folder = await getCurrentFolder(tabId);
  const messages = await collectFolderMessages(folder);
  await updateScanJob(jobId, {
    status: "running",
    folderName: folder.name,
    scanned: 0,
    total: messages.length,
    cancelRequested: false
  });
  if (shouldUseBatchAI(settings)) {
    const result = {
      folderName: folder.name,
      ...await processMessagesWithBatchAI(messages, folder, settings, (progress) => handleScanProgress(jobId, folder.name, progress))
    };
    await updateScanJob(jobId, { ...result, status: result.cancelled ? "cancelled" : "completed" });
    return result;
  }

  const summary = {
    folderName: folder.name,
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

  let processedCount = 0;
  for (const message of messages) {
    try {
      if (await isScanCancelled(jobId)) {
        summary.cancelled = true;
        break;
      }
      const result = await processIncomingMessage(message, folder, settings);
      if (summary[result.status] === undefined) {
        summary[result.status] = 0;
      }
      summary[result.status] += 1;
      processedCount += 1;
      if (processedCount % 10 === 0) {
        await updateScanJob(jobId, {
          status: "running",
          folderName: folder.name,
          scanned: processedCount,
          total: messages.length
        });
      }
    } catch (error) {
      summary.failed += 1;
      processedCount += 1;
      console.error("Failed to scan message", message, error);
      await updateStats({ lastError: error.message || String(error) });
    }
  }

  await updateScanJob(jobId, { ...summary, status: summary.cancelled ? "cancelled" : "completed" });
  return summary;
}

async function handleScanProgress(jobId, folderName, progress) {
  const state = await getState();
  const existing = state.scanJobs?.[jobId];
  if (existing?.cancelRequested) {
    return { cancelled: true };
  }
  if (progress.checkCancel) {
    return { cancelled: false };
  }
  return updateScanJob(jobId, {
    status: "running",
    folderName,
    ...progress
  });
}

async function isScanCancelled(jobId) {
  const state = await getState();
  return Boolean(state.scanJobs?.[jobId]?.cancelRequested);
}

async function cancelScan(jobId) {
  if (!jobId) {
    throw new Error("Missing scan job id.");
  }
  await updateScanJob(jobId, {
    cancelRequested: true,
    status: "cancelling"
  });
  return { ok: true };
}

async function handleDigestProgress(jobId, progress) {
  const state = await getState();
  const existing = state.digestJobs?.[jobId];
  if (existing?.cancelRequested) {
    return { cancelled: true };
  }
  if (progress.checkCancel) {
    return { cancelled: false };
  }
  return updateDigestJob(jobId, {
    status: "running",
    ...progress
  });
}

async function cancelDigest(jobId) {
  if (!jobId) {
    throw new Error("Missing digest job id.");
  }
  await updateDigestJob(jobId, {
    cancelRequested: true,
    status: "cancelling"
  });
  return { ok: true };
}

async function acceptPending(pendingKey) {
  if (!pendingKey) {
    throw new Error("Missing pending key.");
  }
  const state = await getState();
  const item = state.pendingConfirmations[pendingKey];
  if (!item) {
    throw new Error("Pending item not found.");
  }

  const settings = await getSettings();
  const rule = await createRuleFromPendingItem(item, settings);
  let applied = { copied: false };
  let messageHeader = null;
  try {
    messageHeader = await messenger.messages.get(item.messageId);
    applied = await applyRule(messageHeader, messageHeader.folder || item.sourceFolder, rule, settings);
    await recordProcessedMessage(messageHeader, {
      status: applied.copyError ? "copy-failed" : "accepted-pending",
      sourceKey: item.sourceKey,
      journalName: rule.journalName,
      copied: applied.copied,
      targetFolderId: applied.targetFolderId,
      pending: false
    });
  } catch (error) {
    console.warn("Pending item was accepted, but the original message could not be updated/copied.", {
      pendingKey,
      messageId: item.messageId,
      error
    });
    await updateStats({ lastError: error.message || String(error) });
  }

  const latestState = await getState();
  const pendingConfirmations = { ...latestState.pendingConfirmations };
  delete pendingConfirmations[pendingKey];
  const stats = buildStatsFromProcessedMessages(
    latestState.processedMessages,
    latestState.stats,
    new Date().toISOString(),
    pendingConfirmations
  );
  await messenger.storage.local.set({ pendingConfirmations, stats });
  return { ok: true, rule, copied: applied.copied, targetFolderId: applied.targetFolderId, messageFound: Boolean(messageHeader) };
}

async function getCurrentFolder(tabId) {
  if (!tabId && tabId !== 0) {
    const tabs = await messenger.tabs.query({ active: true, currentWindow: true });
    tabId = tabs[0]?.id;
  }

  if (!tabId && tabId !== 0) {
    throw new Error("无法确定当前 Thunderbird 标签页。");
  }

  const folders = await messenger.mailTabs.getSelectedFolders(tabId);
  if (!folders.length) {
    throw new Error("当前标签页没有选中的邮件文件夹。");
  }

  return folders[0];
}

function isInboxFolder(folder) {
  const value = [
    folder?.name,
    folder?.path,
    folder?.type,
    ...normalizeSpecialUse(folder?.specialUse)
  ].join(" ").toLowerCase();
  return value.includes("inbox") || value.includes("收件箱");
}

function normalizeSpecialUse(specialUse) {
  if (Array.isArray(specialUse)) {
    return specialUse;
  }
  return specialUse ? [specialUse] : [];
}

function shouldRunScheduledDigest(settings, state) {
  const intervalDays = Math.max(
    1,
    Math.min(Number(settings.digestScheduleIntervalDays || settings.digestPeriodDays) || 1, 30)
  );
  const lastRunAt = state.stats?.lastScheduledDigestAt;
  if (!lastRunAt) {
    return true;
  }

  const lastRun = new Date(lastRunAt);
  if (Number.isNaN(lastRun.getTime())) {
    return true;
  }

  const elapsedMs = Date.now() - lastRun.getTime();
  const intervalMs = intervalDays * 24 * 60 * 60 * 1000;
  return elapsedMs >= intervalMs - 60 * 1000;
}

function parseDigestTargetDate(value) {
  if (!value) {
    return undefined;
  }
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error("指定简报日期格式无效，应为 YYYY-MM-DD。");
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (
    Number.isNaN(date.getTime())
    || date.getFullYear() !== Number(match[1])
    || date.getMonth() !== Number(match[2]) - 1
    || date.getDate() !== Number(match[3])
  ) {
    throw new Error("指定简报日期无效。");
  }
  return date;
}
