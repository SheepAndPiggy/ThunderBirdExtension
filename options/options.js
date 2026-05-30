import { buildStatsFromProcessedMessages, getState, setSettings, patchStorage } from "../shared/storage.js";
import { escapeHtml } from "../shared/text.js";

let folderOptions = [];

await init();

async function init() {
  folderOptions = await loadFolderOptions();
  await render();
  document.getElementById("settings-form").addEventListener("submit", saveSettings);
  document.getElementById("run-digest").addEventListener("click", runDigestNow);
  document.getElementById("rules").addEventListener("click", handleRulesClick);
  document.getElementById("rules").addEventListener("change", handleRulesChange);
  document.getElementById("blacklist").addEventListener("click", handleBlacklistClick);
  document.getElementById("pending").addEventListener("click", handlePendingClick);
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
  setValue("classificationThreshold", settings.classificationThreshold);
  setChecked("autoCreateRules", settings.autoCreateRules);
  setChecked("autoCopyMessages", settings.autoCopyMessages ?? settings.autoMoveMessages);
  setChecked("markAsUnread", settings.markAsUnread);
  setChecked("addTag", settings.addTag);
  setChecked("createJournalTags", settings.createJournalTags);
  setChecked("flagged", settings.flagged);
  setValue("maxProcessedMessageRecords", settings.maxProcessedMessageRecords);
  setValue("digestTime", settings.digestTime);
  setValue("digestFolderName", settings.digestFolderName);
  setChecked("generateEmptyDigest", settings.generateEmptyDigest);
  setValue("aiProvider", settings.aiProvider);
  setValue("aiBaseUrl", settings.aiBaseUrl);
  setValue("aiModel", settings.aiModel);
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
  const settings = await setSettings({
    autoOrganizeEnabled: getChecked("autoOrganizeEnabled"),
    monitorScope: getValue("monitorScope"),
    rootFolderName: getValue("rootFolderName"),
    classificationThreshold: Number(getValue("classificationThreshold")),
    autoCreateRules: getChecked("autoCreateRules"),
    autoCopyMessages: getChecked("autoCopyMessages"),
    autoMoveMessages: getChecked("autoCopyMessages"),
    markAsUnread: getChecked("markAsUnread"),
    addTag: getChecked("addTag"),
    createJournalTags: getChecked("createJournalTags"),
    flagged: getChecked("flagged"),
    maxProcessedMessageRecords: clampNumber(getValue("maxProcessedMessageRecords"), 100, 50000, 5000),
    digestTime: getValue("digestTime") || "08:00",
    digestFolderName: getValue("digestFolderName") || "每日简报",
    digestTargetFolderId: getValue("digestTargetFolderId"),
    generateEmptyDigest: getChecked("generateEmptyDigest"),
    aiProvider: getValue("aiProvider"),
    aiBaseUrl: getValue("aiBaseUrl"),
    aiModel: getValue("aiModel"),
    aiApiKey: getValue("aiApiKey"),
    allowRemoteAI: getChecked("allowRemoteAI"),
    allowBodySnippetForAI: getChecked("allowBodySnippetForAI"),
    aiBatchSize: clampNumber(getValue("aiBatchSize"), 1, 50, 20),
    maxCharsPerEmail: Number(getValue("maxCharsPerEmail")) || 3000,
    interestsText: getValue("interestsText"),
    positiveKeywords: splitLines(getValue("positiveKeywords")),
    negativeKeywords: splitLines(getValue("negativeKeywords")),
    preferredPaperTypes: getMultiValue("preferredPaperTypes")
  });
  await messenger.runtime.sendMessage({ type: "reschedule-digest" });
  setStatus(`已保存：${settings.updatedAt}`);
}

function renderRules(rules) {
  const entries = Object.values(rules || {}).sort((a, b) => {
    if (a.enabled !== b.enabled) {
      return a.enabled ? -1 : 1;
    }
    return String(a.journalName || a.sourceKey).localeCompare(String(b.journalName || b.sourceKey));
  });
  const container = document.getElementById("rules");
  document.getElementById("rules-count").textContent = entries.length ? `${entries.length} 条规则` : "";
  if (!entries.length) {
    container.innerHTML = `<p class="empty">暂无规则。新期刊来源达到阈值后会自动出现在这里。</p>`;
    return;
  }

  container.innerHTML = `<div class="toolbar">
    <label><input id="select-all-rules" type="checkbox" data-action="select-all-rules"> 全选</label>
    <button class="secondary" type="button" data-action="bulk-enable-rules">启用所选</button>
    <button class="secondary" type="button" data-action="bulk-disable-rules">禁用所选</button>
    <button class="danger" type="button" data-action="bulk-delete-rules">删除所选</button>
  </div>
  <div class="table-wrap">
  <table class="rules-table">
    <thead>
      <tr>
        <th></th>
        <th>启用</th>
        <th>来源</th>
        <th>期刊名</th>
        <th>文件夹</th>
        <th>置信度</th>
        <th>操作</th>
      </tr>
    </thead>
    <tbody>
      ${entries.map((rule) => `<tr>
        <td><input type="checkbox" class="rule-select" data-key="${escapeHtml(rule.sourceKey)}"></td>
        <td><input type="checkbox" data-action="toggle-rule" data-key="${escapeHtml(rule.sourceKey)}" ${rule.enabled ? "checked" : ""}></td>
        <td><code>${escapeHtml(rule.sourceKey)}</code><div class="reason">${escapeHtml(rule.reason || "")}</div></td>
        <td><input type="text" data-field="journalName" data-key="${escapeHtml(rule.sourceKey)}" value="${escapeHtml(rule.journalName)}"></td>
        <td><select data-field="folderId" data-key="${escapeHtml(rule.sourceKey)}">${renderFolderOptions(rule.folderId)}</select></td>
        <td>${escapeHtml(String(rule.confidence ?? ""))}</td>
        <td><div class="inline-actions">
          <button type="button" data-action="save-rule" data-key="${escapeHtml(rule.sourceKey)}">保存</button>
          <button class="danger" type="button" data-action="delete-rule" data-key="${escapeHtml(rule.sourceKey)}">删除</button>
        </div></td>
      </tr>`).join("")}
    </tbody>
  </table>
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
        <td>${escapeHtml(item.journalName || "")}${renderPendingTarget(item)}</td>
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

async function handleRulesClick(event) {
  const action = event.target.dataset.action;
  if (!action) {
    return;
  }

  if (action === "bulk-enable-rules" || action === "bulk-disable-rules" || action === "bulk-delete-rules") {
    await handleBulkRuleAction(action);
    return;
  }

  const key = event.target.dataset.key;
  if (!key) {
    return;
  }

  const state = await getState();
  const journalRules = { ...state.journalRules };
  const rule = journalRules[key];
  if (!rule && action !== "delete-rule") {
    return;
  }

  if (action === "toggle-rule") {
    rule.enabled = event.target.checked;
    rule.updatedAt = new Date().toISOString();
  } else if (action === "save-rule") {
    const row = event.target.closest("tr");
    rule.journalName = row.querySelector('[data-field="journalName"]').value.trim() || rule.journalName;
    rule.folderId = row.querySelector('[data-field="folderId"]').value || rule.folderId;
    rule.updatedAt = new Date().toISOString();
  } else if (action === "delete-rule") {
    if (!confirm(`删除规则？\n${key}`)) {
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

function handleRulesChange(event) {
  if (event.target.dataset.action !== "select-all-rules") {
    return;
  }
  const checked = event.target.checked;
  for (const checkbox of document.querySelectorAll(".rule-select")) {
    checkbox.checked = checked;
  }
}

async function handleBulkRuleAction(action) {
  const keys = getSelectedRuleKeys();
  if (!keys.length) {
    setStatus("请先选择规则");
    return;
  }

  const state = await getState();
  const journalRules = { ...state.journalRules };
  const now = new Date().toISOString();

  if (action === "bulk-delete-rules" && !confirm(`删除选中的 ${keys.length} 条规则？`)) {
    return;
  }

  for (const key of keys) {
    if (action === "bulk-delete-rules") {
      delete journalRules[key];
    } else if (journalRules[key]) {
      journalRules[key] = {
        ...journalRules[key],
        enabled: action === "bulk-enable-rules",
        updatedAt: now
      };
    }
  }

  await patchStorage({ journalRules });
  setStatus(action === "bulk-delete-rules" ? `已删除 ${keys.length} 条规则` : `已更新 ${keys.length} 条规则`);
  await render();
}

function getSelectedRuleKeys() {
  return Array.from(document.querySelectorAll(".rule-select:checked"))
    .map((checkbox) => checkbox.dataset.key)
    .filter(Boolean);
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
      setStatus(`已接受并创建规则：${result.rule?.journalName || item.journalName || item.sourceKey}`);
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
    const result = await messenger.runtime.sendMessage({ type: "run-digest-now" });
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
  document.getElementById(id).value = value ?? "";
}

function getValue(id) {
  return document.getElementById(id).value;
}

function setChecked(id, value) {
  document.getElementById(id).checked = Boolean(value);
}

function getChecked(id) {
  return document.getElementById(id).checked;
}

function setMultiValue(id, values) {
  const selected = new Set(values);
  for (const option of document.getElementById(id).options) {
    option.selected = selected.has(option.value);
  }
}

function getMultiValue(id) {
  return Array.from(document.getElementById(id).selectedOptions).map((option) => option.value);
}

function setStatus(value) {
  document.getElementById("status").textContent = value;
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}
