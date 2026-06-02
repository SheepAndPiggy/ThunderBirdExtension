import {
  buildStatsFromProcessedMessages,
  DEFAULT_AI_MODEL_ROUTING,
  DEFAULT_SETTINGS,
  getState,
  setSettings,
  patchStorage
} from "../shared/storage.js";
import { escapeHtml } from "../shared/text.js";

let folderOptions = [];

await init();

async function init() {
  try {
    folderOptions = await loadFolderOptions();
  } catch (error) {
    folderOptions = [];
    console.warn("Unable to load folder options; settings page will still be usable.", error);
  }

  await render();
  addListener("settings-form", "submit", saveSettings);
  addListener("run-digest", "click", runDigestNow);
  addListener("restore-ai-routing", "click", restoreRecommendedAIRouting);
  addListener("rules", "click", handleRulesClick);
  addListener("rules", "change", handleRulesChange);
  addListener("blacklist", "click", handleBlacklistClick);
  addListener("pending", "click", handlePendingClick);
}

async function render() {
  const state = await getState();
  fillSettings(state.settings);
  renderRules(state.journalRules);
  renderBlacklist(state.blacklist);
  renderPending(state.pendingConfirmations);
}

function fillSettings(settings) {
  setChecked("autoOrganizeEnabled", settings.autoOrganizeEnabled);
  setValue("monitorScope", settings.monitorScope);
  setValue("rootFolderName", settings.rootFolderName);
  const rootParentSelect = document.getElementById("rootParentFolderId");
  rootParentSelect.innerHTML = `<option value="">默认：Local Folders/本地文件夹</option>${renderFolderOptions(settings.rootParentFolderId)}`;
  rootParentSelect.value = settings.rootParentFolderId || "";
  setValue("classificationThreshold", settings.classificationThreshold);
  setChecked("autoCreateRules", settings.autoCreateRules);
  setChecked("autoCopyMessages", settings.autoCopyMessages ?? settings.autoMoveMessages);
  setChecked("markAsUnread", settings.markAsUnread);
  setChecked("addTag", settings.addTag);
  setChecked("createJournalTags", settings.createJournalTags);
  setChecked("createAcademicTopicTags", settings.createAcademicTopicTags);
  setChecked("createImportanceTags", settings.createImportanceTags);
  setChecked("flagged", settings.flagged);
  setValue("maxProcessedMessageRecords", settings.maxProcessedMessageRecords);
  setValue("digestTime", settings.digestTime);
  setValue("digestPeriodDays", settings.digestPeriodDays || 1);
  setValue("digestScheduleIntervalDays", settings.digestScheduleIntervalDays || settings.digestPeriodDays || 1);
  setValue("digestFolderName", settings.digestFolderName);
  setChecked("generateEmptyDigest", settings.generateEmptyDigest);
  setValue("aiProvider", settings.aiProvider);
  setValue("aiBaseUrl", DEFAULT_SETTINGS.aiBaseUrl);
  setValue("aiModel", settings.aiModel || DEFAULT_AI_MODEL_ROUTING.default);
  fillAIRouting(settings.aiModelRouting || {});
  setValue("aiApiKey", settings.aiApiKey);
  setChecked("allowRemoteAI", settings.allowRemoteAI);
  setChecked("allowBodySnippetForAI", settings.allowBodySnippetForAI);
  setValue("aiBatchSize", settings.aiBatchSize);
  setValue("maxCharsPerEmail", settings.maxCharsPerEmail);
  setValue("interestsText", settings.interestsText);
  setValue("positiveKeywords", (settings.positiveKeywords || []).join("\n"));
  setValue("negativeKeywords", (settings.negativeKeywords || []).join("\n"));
  setMultiValue("preferredPaperTypes", settings.preferredPaperTypes || []);

  const digestSelect = document.getElementById("digestTargetFolderId");
  digestSelect.innerHTML = `<option value="">自动：根文件夹/每日简报</option>${renderFolderOptions(settings.digestTargetFolderId)}`;
  digestSelect.value = settings.digestTargetFolderId || "";
}

async function saveSettings(event) {
  event.preventDefault();
  setStatus("正在保存...");
  try {
    const digestPeriodDays = clampNumber(getValue("digestPeriodDays"), 1, 30, 1);
    const settings = await setSettings({
      autoOrganizeEnabled: getChecked("autoOrganizeEnabled"),
      monitorScope: getValue("monitorScope") || DEFAULT_SETTINGS.monitorScope,
      rootParentFolderId: getValue("rootParentFolderId"),
      rootFolderName: getValue("rootFolderName") || DEFAULT_SETTINGS.rootFolderName,
      classificationThreshold: clampNumber(getValue("classificationThreshold"), 0, 1, DEFAULT_SETTINGS.classificationThreshold),
      autoCreateRules: getChecked("autoCreateRules"),
      autoCopyMessages: getChecked("autoCopyMessages"),
      autoMoveMessages: getChecked("autoCopyMessages"),
      markAsUnread: getChecked("markAsUnread"),
      addTag: getChecked("addTag"),
      createJournalTags: getChecked("createJournalTags"),
      createAcademicTopicTags: getChecked("createAcademicTopicTags"),
      createImportanceTags: getChecked("createImportanceTags"),
      flagged: getChecked("flagged"),
      maxProcessedMessageRecords: clampNumber(getValue("maxProcessedMessageRecords"), 100, 50000, 5000),
      digestTime: getValue("digestTime") || "08:00",
      digestPeriodDays,
      digestScheduleIntervalDays: clampNumber(getValue("digestScheduleIntervalDays"), 1, 30, digestPeriodDays),
      digestFolderName: getValue("digestFolderName") || "每日简报",
      digestTargetFolderId: getValue("digestTargetFolderId"),
      generateEmptyDigest: getChecked("generateEmptyDigest"),
      aiProvider: getValue("aiProvider") || DEFAULT_SETTINGS.aiProvider,
      aiBaseUrl: DEFAULT_SETTINGS.aiBaseUrl,
      aiModel: getValue("aiModel") || DEFAULT_AI_MODEL_ROUTING.default,
      aiModelRouting: readAIRouting(),
      aiApiKey: getValue("aiApiKey"),
      allowRemoteAI: getChecked("allowRemoteAI"),
      allowBodySnippetForAI: getChecked("allowBodySnippetForAI"),
      aiBatchSize: clampNumber(getValue("aiBatchSize"), 1, 50, 20),
      maxCharsPerEmail: clampNumber(getValue("maxCharsPerEmail"), 300, 200000, 3000),
      interestsText: getValue("interestsText"),
      positiveKeywords: splitLines(getValue("positiveKeywords")),
      negativeKeywords: splitLines(getValue("negativeKeywords")),
      preferredPaperTypes: getMultiValue("preferredPaperTypes")
    });
    await messenger.runtime.sendMessage({ type: "reschedule-digest" });
    setStatus(`已保存：${settings.updatedAt}`);
  } catch (error) {
    console.error("Failed to save settings", error);
    setStatus(`保存失败：${error.message || error}`);
  }
}

function fillAIRouting(routing) {
  const merged = {
    ...DEFAULT_AI_MODEL_ROUTING,
    ...routing
  };
  for (const key of Object.keys(DEFAULT_AI_MODEL_ROUTING)) {
    setValue(modelRouteElementId(key), merged[key] || "");
  }
}

function readAIRouting() {
  const routing = {};
  for (const key of Object.keys(DEFAULT_AI_MODEL_ROUTING)) {
    routing[key] = getValue(modelRouteElementId(key)) || DEFAULT_AI_MODEL_ROUTING[key];
  }
  return routing;
}

function restoreRecommendedAIRouting() {
  setValue("aiModel", DEFAULT_AI_MODEL_ROUTING.default);
  fillAIRouting(DEFAULT_AI_MODEL_ROUTING);
  setStatus("已填入推荐模型路由，点击“保存设置”后生效");
}

function modelRouteElementId(key) {
  return `aiModelRoute_${key}`;
}

function addListener(id, eventName, handler) {
  const element = document.getElementById(id);
  if (!element) {
    console.warn(`Missing options element: ${id}`);
    return;
  }
  element.addEventListener(eventName, handler);
}

function renderRules(rules) {
  const entries = Object.values(rules || {});
  const groups = groupRules(entries);
  const container = document.getElementById("rules");
  document.getElementById("rules-count").textContent = entries.length
    ? `${groups.length} 个期刊组 / ${entries.length} 个来源`
    : "";
  if (!entries.length) {
    container.innerHTML = `<p class="empty">暂无规则。新期刊来源达到阈值后会自动出现在这里。</p>`;
    return;
  }

  container.innerHTML = `<div class="toolbar">
    <label><input id="select-all-rule-groups" type="checkbox" data-action="select-all-rule-groups"> 全选期刊组</label>
    <button class="secondary" type="button" data-action="bulk-enable-groups">启用所选组</button>
    <button class="secondary" type="button" data-action="bulk-disable-groups">禁用所选组</button>
    <button class="danger" type="button" data-action="bulk-delete-groups">删除所选组</button>
  </div>
  <div class="rule-groups">
    ${groups.map(renderRuleGroup).join("")}
  </div>`;
  bindRuleGroupSelectionGuards(container);
}

function renderRuleGroup(group) {
  const enabledCount = group.rules.filter((rule) => rule.enabled).length;
  const avgConfidence = average(group.rules.map((rule) => Number(rule.confidence)).filter(Number.isFinite));
  return `<details class="rule-group" data-group-key="${escapeHtml(group.groupKey)}">
    <summary>
      <input type="checkbox" class="rule-group-select" data-group-key="${escapeHtml(group.groupKey)}" title="选择期刊组">
      <span class="rule-group-title">${escapeHtml(group.journalName)}</span>
      <span class="pill">${enabledCount}/${group.rules.length} 来源启用</span>
      <span class="pill">置信度 ${escapeHtml(avgConfidence || "-")}</span>
    </summary>
    <div class="rule-group-body">
      <label>期刊名 <input type="text" data-field="groupJournalName" data-group-key="${escapeHtml(group.groupKey)}" value="${escapeHtml(group.journalName)}"></label>
      <label>目标文件夹 <select data-field="groupFolderId" data-group-key="${escapeHtml(group.groupKey)}">${renderFolderOptions(group.folderId)}</select></label>
      <div class="inline-actions">
        <button type="button" data-action="save-group" data-group-key="${escapeHtml(group.groupKey)}">保存组</button>
        <button class="secondary" type="button" data-action="enable-group" data-group-key="${escapeHtml(group.groupKey)}">启用组</button>
        <button class="secondary" type="button" data-action="disable-group" data-group-key="${escapeHtml(group.groupKey)}">禁用组</button>
        <button class="danger" type="button" data-action="delete-group" data-group-key="${escapeHtml(group.groupKey)}">删除组</button>
      </div>
      <div class="rule-source-list">
        ${group.rules.map(renderRuleSource).join("")}
      </div>
    </div>
  </details>`;
}

function renderRuleSource(rule) {
  return `<div class="rule-source">
    <label><input type="checkbox" data-action="toggle-rule" data-key="${escapeHtml(rule.sourceKey)}" ${rule.enabled ? "checked" : ""}> 启用</label>
    <code>${escapeHtml(rule.sourceKey)}</code>
    ${rule.sourceGroupKey ? `<div class="reason">来源组：<code>${escapeHtml(rule.sourceGroupKey)}</code></div>` : ""}
    <span class="pill">${escapeHtml(String(rule.confidence ?? "-"))}</span>
    <div class="reason">${escapeHtml(rule.reason || "")}</div>
    <div class="inline-actions">
      <button class="danger" type="button" data-action="delete-rule" data-key="${escapeHtml(rule.sourceKey)}">删除来源</button>
    </div>
  </div>`;
}

function renderBlacklist(blacklist) {
  const entries = Object.values(blacklist || {});
  const container = document.getElementById("blacklist");
  if (!entries.length) {
    container.innerHTML = `<p class="empty">暂无黑名单来源。</p>`;
    return;
  }

  container.innerHTML = `<table>
    <thead>
      <tr>
        <th>来源</th>
        <th>样例</th>
        <th>原因</th>
        <th>加入时间</th>
        <th>操作</th>
      </tr>
    </thead>
    <tbody>
      ${entries.map((item) => `<tr>
        <td><code>${escapeHtml(item.sourceKey)}</code></td>
        <td>${escapeHtml(item.sampleSubject || "")}<br>${escapeHtml(item.sampleAuthor || "")}</td>
        <td>${escapeHtml(item.reason || "")}</td>
        <td>${escapeHtml(item.createdAt || "")}</td>
        <td><button class="danger" type="button" data-action="remove-blacklist" data-key="${escapeHtml(item.sourceKey)}">移除</button></td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

function renderPending(pendingConfirmations) {
  const entries = Object.values(pendingConfirmations || {})
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .slice(0, 200);
  const container = document.getElementById("pending");
  if (!entries.length) {
    container.innerHTML = `<p class="empty">暂无待确认邮件。</p>`;
    return;
  }

  container.innerHTML = `<div class="table-wrap">
  <table>
    <thead>
      <tr>
        <th>来源</th>
        <th>样例</th>
        <th>建议期刊</th>
        <th>置信度</th>
        <th>操作</th>
      </tr>
    </thead>
    <tbody>
      ${entries.map((item) => `<tr>
        <td><code>${escapeHtml(item.sourceKey)}</code><div class="reason">${escapeHtml(item.reason || "")}</div></td>
        <td>${escapeHtml(item.sampleSubject || "")}<br>${escapeHtml(item.sampleAuthor || "")}</td>
        <td>${escapeHtml(item.journalName || "")}${renderPendingTarget(item)}${renderPendingTags(item)}</td>
        <td>${escapeHtml(String(item.confidence ?? ""))}</td>
        <td><div class="inline-actions">
          <button type="button" data-action="accept-pending" data-key="${escapeHtml(item.sourceKey)}:${escapeHtml(String(item.messageId))}">接受</button>
          <button class="secondary" type="button" data-action="ignore-pending" data-key="${escapeHtml(item.sourceKey)}:${escapeHtml(String(item.messageId))}">忽略</button>
          <button class="danger" type="button" data-action="blacklist-pending" data-key="${escapeHtml(item.sourceKey)}:${escapeHtml(String(item.messageId))}">加入黑名单</button>
        </div></td>
      </tr>`).join("")}
    </tbody>
  </table>
  </div>`;
}

function renderPendingTarget(item) {
  if (item.targetMode === "create" && item.createFolderName) {
    return `<div class="reason">将创建：${escapeHtml(item.createFolderName)}</div>`;
  }
  if (item.targetMode === "existing" && item.folderId) {
    return `<div class="reason">将使用已有文件夹</div>`;
  }
  return "";
}

function renderPendingTags(item) {
  const parts = [];
  if (item.importance) {
    parts.push(`重要程度：${item.importance}`);
  }
  if (item.academicTags?.length) {
    parts.push(`标签：${item.academicTags.join("、")}`);
  }
  return parts.length ? `<div class="reason">${escapeHtml(parts.join("；"))}</div>` : "";
}

async function handleRulesClick(event) {
  const action = event.target.dataset.action;
  if (!action) {
    return;
  }

  if (action === "bulk-enable-groups" || action === "bulk-disable-groups" || action === "bulk-delete-groups") {
    await handleBulkGroupAction(action);
    return;
  }

  const state = await getState();
  const journalRules = { ...state.journalRules };
  const groups = groupRules(Object.values(journalRules));
  const groupKey = event.target.dataset.groupKey;
  if (groupKey) {
    const group = groups.find((item) => item.groupKey === groupKey);
    if (!group) {
      return;
    }

    if (action === "save-group") {
      const container = event.target.closest(".rule-group");
      const journalName = container.querySelector('[data-field="groupJournalName"]').value.trim() || group.journalName;
      const folderId = container.querySelector('[data-field="groupFolderId"]').value || group.folderId;
      for (const rule of group.rules) {
        journalRules[rule.sourceKey] = {
          ...journalRules[rule.sourceKey],
          journalName,
          folderId,
          updatedAt: new Date().toISOString()
        };
      }
    } else if (action === "enable-group" || action === "disable-group") {
      setGroupEnabled(journalRules, group.rules, action === "enable-group");
    } else if (action === "delete-group") {
      if (!confirm(`删除期刊组及其 ${group.rules.length} 个来源？\n${group.journalName}`)) {
        return;
      }
      for (const rule of group.rules) {
        delete journalRules[rule.sourceKey];
      }
    }

    await patchStorage({ journalRules });
    setStatus("规则组已更新");
    await render();
    return;
  }

  const key = event.target.dataset.key;
  if (!key) {
    return;
  }

  const rule = journalRules[key];
  if (!rule && action !== "delete-rule") {
    return;
  }

  if (action === "toggle-rule") {
    rule.enabled = event.target.checked;
    rule.updatedAt = new Date().toISOString();
  } else if (action === "delete-rule") {
    if (!confirm(`删除来源规则？\n${key}`)) {
      return;
    }
    delete journalRules[key];
  }

  await patchStorage({
    journalRules: action === "delete-rule"
      ? journalRules
      : {
        ...journalRules,
        [key]: rule
      }
  });
  setStatus(action === "delete-rule" ? "规则已删除" : "规则已更新");
  await render();
}

function stopRuleGroupCheckboxToggle(event) {
  event.stopPropagation();
}

function bindRuleGroupSelectionGuards(container) {
  for (const checkbox of container.querySelectorAll(".rule-group-select")) {
    checkbox.addEventListener("click", stopRuleGroupCheckboxToggle);
  }
}

function handleRulesChange(event) {
  if (event.target.dataset.action !== "select-all-rule-groups") {
    return;
  }
  const checked = event.target.checked;
  for (const checkbox of document.querySelectorAll(".rule-group-select")) {
    checkbox.checked = checked;
  }
}

async function handleBulkGroupAction(action) {
  const groupKeys = getSelectedGroupKeys();
  if (!groupKeys.length) {
    setStatus("请先选择期刊组");
    return;
  }

  const state = await getState();
  const journalRules = { ...state.journalRules };
  const groups = groupRules(Object.values(journalRules));
  const selectedGroups = groups.filter((group) => groupKeys.includes(group.groupKey));

  if (action === "bulk-delete-groups" && !confirm(`删除选中的 ${selectedGroups.length} 个期刊组？`)) {
    return;
  }

  for (const group of selectedGroups) {
    if (action === "bulk-delete-groups") {
      for (const rule of group.rules) {
        delete journalRules[rule.sourceKey];
      }
    } else {
      setGroupEnabled(journalRules, group.rules, action === "bulk-enable-groups");
    }
  }

  await patchStorage({ journalRules });
  setStatus(action === "bulk-delete-groups" ? `已删除 ${selectedGroups.length} 个期刊组` : `已更新 ${selectedGroups.length} 个期刊组`);
  await render();
}

function getSelectedGroupKeys() {
  return Array.from(document.querySelectorAll(".rule-group-select:checked"))
    .map((checkbox) => checkbox.dataset.groupKey)
    .filter(Boolean);
}

function groupRules(rules) {
  const map = new Map();
  for (const rule of rules) {
    const groupKey = rule.folderId || `journal:${rule.journalName || "Unknown Journal"}`;
    if (!map.has(groupKey)) {
      map.set(groupKey, {
        groupKey,
        journalName: rule.journalName || "Unknown Journal",
        folderId: rule.folderId || "",
        rules: []
      });
    }
    map.get(groupKey).rules.push(rule);
  }

  return [...map.values()]
    .map((group) => ({
      ...group,
      rules: group.rules.sort((a, b) => String(a.sourceKey).localeCompare(String(b.sourceKey)))
    }))
    .sort((a, b) => String(a.journalName).localeCompare(String(b.journalName)));
}

function setGroupEnabled(journalRules, rules, enabled) {
  const now = new Date().toISOString();
  for (const rule of rules) {
    journalRules[rule.sourceKey] = {
      ...journalRules[rule.sourceKey],
      enabled,
      updatedAt: now
    };
  }
}

function average(values) {
  if (!values.length) {
    return "";
  }
  return (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2);
}

async function handleBlacklistClick(event) {
  if (event.target.dataset.action !== "remove-blacklist") {
    return;
  }
  const key = event.target.dataset.key;
  const state = await getState();
  const blacklist = { ...state.blacklist };
  delete blacklist[key];
  await patchStorage({ blacklist });
  setStatus("黑名单已更新");
  await render();
}

async function handlePendingClick(event) {
  const action = event.target.dataset.action;
  if (!action) {
    return;
  }

  const key = event.target.dataset.key;
  const state = await getState();
  const pendingConfirmations = { ...state.pendingConfirmations };
  const item = pendingConfirmations[key];
  if (!item) {
    return;
  }

  if (action === "accept-pending") {
    try {
      const result = await messenger.runtime.sendMessage({
        type: "accept-pending",
        pendingKey: key
      });
      const copiedText = result.copied ? "，已复制原邮件" : result.messageFound ? "，原邮件已更新" : "，原邮件未找到";
      setStatus(`已接受并创建规则：${result.rule?.journalName || item.journalName || item.sourceKey}${copiedText}`);
      await render();
    } catch (error) {
      setStatus(`接受失败：${error.message || error}`);
    }
    return;
  }

  delete pendingConfirmations[key];
  const processedMessages = markPendingRecordResolved(state.processedMessages, item, action);
  const patch = {
    pendingConfirmations,
    processedMessages,
    stats: buildStatsFromProcessedMessages(processedMessages, state.stats, new Date().toISOString(), pendingConfirmations)
  };
  if (action === "blacklist-pending") {
    patch.blacklist = {
      ...state.blacklist,
      [item.sourceKey]: {
        sourceKey: item.sourceKey,
        reason: "从待确认加入黑名单",
        createdAt: new Date().toISOString(),
        sampleSubject: item.sampleSubject || "",
        sampleAuthor: item.sampleAuthor || ""
      }
    };
    const journalRules = { ...state.journalRules };
    if (journalRules[item.sourceKey]) {
      journalRules[item.sourceKey] = {
        ...journalRules[item.sourceKey],
        enabled: false,
        updatedAt: new Date().toISOString()
      };
      patch.journalRules = journalRules;
    }
  }

  await patchStorage(patch);
  setStatus(action === "blacklist-pending" ? "已加入黑名单" : "已忽略待确认项");
  await render();
}

function markPendingRecordResolved(processedMessages, item, action) {
  const next = { ...(processedMessages || {}) };
  for (const [recordKey, record] of Object.entries(next)) {
    if (record.messageId === item.messageId && record.sourceKey === item.sourceKey) {
      next[recordKey] = {
        ...record,
        status: action === "blacklist-pending" ? "blacklisted" : "ignored-pending",
        pending: false,
        blacklisted: action === "blacklist-pending",
        updatedAt: new Date().toISOString()
      };
    }
  }
  return next;
}

async function runDigestNow() {
  setStatus("正在生成简报...");
  try {
    const result = await messenger.runtime.sendMessage({
      type: "run-digest-now",
      targetDate: getValue("digestTargetDate")
    });
    setStatus(`简报任务完成：${result.status}`);
  } catch (error) {
    setStatus(`简报生成失败：${error.message || error}`);
  }
}

async function loadFolderOptions() {
  const accounts = await messenger.accounts.list();
  const options = [];
  for (const account of accounts) {
    const folders = await messenger.folders.getSubFolders(account, true);
    for (const folder of flattenFolders(folders)) {
      options.push({
        id: folder.id,
        label: `${account.name || account.id}/${folder.path || folder.name}`
      });
    }
  }
  return options;
}

function renderFolderOptions(selectedId) {
  return folderOptions.map((folder) => {
    const selected = folder.id === selectedId ? " selected" : "";
    return `<option value="${escapeHtml(folder.id)}"${selected}>${escapeHtml(folder.label)}</option>`;
  }).join("");
}

function flattenFolders(folders, prefix = "") {
  const result = [];
  for (const folder of folders || []) {
    const path = prefix ? `${prefix}/${folder.name}` : folder.name;
    result.push({ ...folder, path });
    result.push(...flattenFolders(folder.subFolders || [], path));
  }
  return result;
}

function splitLines(value) {
  return String(value || "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function setValue(id, value) {
  const element = document.getElementById(id);
  if (element) {
    element.value = value ?? "";
  }
}

function getValue(id) {
  return document.getElementById(id)?.value ?? "";
}

function setChecked(id, value) {
  const element = document.getElementById(id);
  if (element) {
    element.checked = Boolean(value);
  }
}

function getChecked(id) {
  return Boolean(document.getElementById(id)?.checked);
}

function setMultiValue(id, values) {
  const selected = new Set(values);
  const element = document.getElementById(id);
  if (!element) {
    return;
  }
  for (const option of element.options) {
    option.selected = selected.has(option.value);
  }
}

function getMultiValue(id) {
  return Array.from(document.getElementById(id)?.selectedOptions || []).map((option) => option.value);
}

function setStatus(value) {
  const element = document.getElementById("status");
  if (element) {
    element.textContent = value;
  }
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}
