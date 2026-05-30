import { buildStatsFromProcessedMessages, getReconciledState, getSettings, getState, updateScanJob, updateStats } from "../shared/storage.js";
import { collectFolderMessages, collectMessageList } from "../services/messageLists.js";
import { processMessagesWithBatchAI, shouldUseBatchAI } from "../services/batchClassifier.js";
import {
  addMessageSourceToBlacklist,
  excludeMessageSourceFromDigest,
  markMessageAsJournal,
  processIncomingMessage,
  reclassifyMessage,
  createRuleFromPendingItem
} from "../services/organizer.js";
import { nextDigestDelayMinutes, runDailyDigest } from "../services/digest.js";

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
  try {
    await runDailyDigest(await getSettings());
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
    return getSettings().then((settings) => runDailyDigest(settings));
  }
  if (message?.type === "scan-current-folder") {
    return scanCurrentFolder(message.tabId, message.jobId);
  }
  if (message?.type === "cancel-scan") {
    return cancelScan(message.jobId);
  }
  if (message?.type === "accept-pending") {
    return acceptPending(message.pendingKey);
  }
  if (message?.type === "reschedule-digest") {
    return scheduleDigestAlarm().then(() => ({ ok: true }));
  }
  return undefined;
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

async function acceptPending(pendingKey) {
  if (!pendingKey) {
    throw new Error("Missing pending key.");
  }
  const state = await getState();
  const item = state.pendingConfirmations[pendingKey];
  if (!item) {
    throw new Error("Pending item not found.");
  }

  const rule = await createRuleFromPendingItem(item, await getSettings());
  const pendingConfirmations = { ...state.pendingConfirmations };
  delete pendingConfirmations[pendingKey];
  const stats = buildStatsFromProcessedMessages(
    state.processedMessages,
    state.stats,
    new Date().toISOString(),
    pendingConfirmations
  );
  await messenger.storage.local.set({ pendingConfirmations, stats });
  return { ok: true, rule };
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
    folder?.type,
    ...(folder?.specialUse || [])
  ].join(" ").toLowerCase();
  return value.includes("inbox");
}
