const state = await messenger.runtime.sendMessage({ type: "get-state" });
const stats = state.stats || {};
let activeScanJobId = null;
let activeDigestJobId = null;
let scanProgressTimer = null;
let digestProgressTimer = null;

setText("processed", stats.processed ?? 0);
setText("copied", stats.copied ?? 0);
setText("pending", Object.keys(state.pendingConfirmations || {}).length);
setText("digestGenerated", stats.digestGenerated ?? 0);
renderLastError(stats.lastError || "");
restoreActiveScan(state);
restoreActiveDigest(state);

document.getElementById("open-options").addEventListener("click", () => {
  messenger.runtime.openOptionsPage();
});

document.getElementById("clear-error").addEventListener("click", async () => {
  try {
    await messenger.runtime.sendMessage({ type: "clear-last-error" });
    renderLastError("");
  } catch (error) {
    setText("status", `清除错误失败：${error.message || error}`);
  }
});

document.getElementById("run-digest").addEventListener("click", async () => {
  if (activeDigestJobId) {
    startDigestProgressPolling(activeDigestJobId);
    return;
  }

  setText("status", "正在生成...");
  const jobId = `digest-${Date.now()}`;
  activeDigestJobId = jobId;
  setDigestRunning(true);
  startDigestProgressPolling(jobId);
  try {
    const result = await messenger.runtime.sendMessage({
      type: "run-digest-now",
      jobId,
      targetDate: document.getElementById("digest-date").value
    });
    stopDigestProgressPolling();
    setDigestRunning(false);
    activeDigestJobId = null;
    if (result.status === "generated" || result.status === "already-generated" || result.status === "skipped-empty") {
      renderLastError("");
    }
    setText("status", renderDigestResult(result));
  } catch (error) {
    stopDigestProgressPolling();
    setDigestRunning(false);
    activeDigestJobId = null;
    setText("status", `失败：${error.message || error}`);
  }
});

document.getElementById("cancel-digest").addEventListener("click", async () => {
  if (!activeDigestJobId) {
    return;
  }
  setText("status", "正在中断简报...");
  try {
    await messenger.runtime.sendMessage({
      type: "cancel-digest",
      jobId: activeDigestJobId
    });
  } catch (error) {
    setText("status", `中断简报失败：${error.message || error}`);
  }
});

document.getElementById("cancel-scan").addEventListener("click", async () => {
  if (!activeScanJobId) {
    return;
  }
  setText("status", "正在中断扫描...");
  try {
    await messenger.runtime.sendMessage({
      type: "cancel-scan",
      jobId: activeScanJobId
    });
  } catch (error) {
    setText("status", `中断失败：${error.message || error}`);
  }
});

document.getElementById("scan-folder").addEventListener("click", async () => {
  if (activeScanJobId) {
    startScanProgressPolling(activeScanJobId);
    return;
  }

  setText("status", "正在扫描当前文件夹...");
  const jobId = `scan-${Date.now()}`;
  activeScanJobId = jobId;
  setScanRunning(true);
  startScanProgressPolling(jobId);

  try {
    const tabs = await messenger.tabs.query({ active: true, currentWindow: true });
    const result = await messenger.runtime.sendMessage({
      type: "scan-current-folder",
      tabId: tabs[0]?.id,
      jobId
    });
    stopScanProgressPolling();
    setScanRunning(false);
    activeScanJobId = null;
    renderLastError("");
    setText(
      "status",
      `${result.cancelled ? "扫描已中断" : "扫描完成"}：${result.folderName}，共 ${result.scanned} 封，AI批次 ${result["ai-batches"] || 0}，AI忽略 ${result["ignored-ai"] || 0}，新规则 ${result["created-rule"]}，按规则 ${result["rule-applied"]}，待确认 ${result.pending}，复制失败 ${result["copy-failed"]}，失败 ${result.failed}`
    );
  } catch (error) {
    stopScanProgressPolling();
    setScanRunning(false);
    activeScanJobId = null;
    setText("status", `扫描失败：${error.message || error}`);
  }
});

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function renderLastError(value) {
  setText("lastError", value || "");
  document.getElementById("error-row").hidden = !value;
}

function setScanRunning(running) {
  document.getElementById("scan-folder").disabled = running;
  document.getElementById("cancel-scan").hidden = !running;
}

function setDigestRunning(running) {
  document.getElementById("run-digest").disabled = running;
  document.getElementById("cancel-digest").hidden = !running;
}

function restoreActiveScan(state) {
  const job = findLatestActiveScanJob(state.scanJobs || {});
  if (!job) {
    return;
  }
  activeScanJobId = job.jobId;
  setScanRunning(true);
  renderScanJobStatus(job);
  startScanProgressPolling(job.jobId);
}

function findLatestActiveScanJob(scanJobs) {
  return Object.entries(scanJobs)
    .map(([jobId, job]) => ({ jobId, ...job }))
    .filter((job) => job.status === "running" || job.status === "cancelling")
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0] || null;
}

function startScanProgressPolling(jobId) {
  stopScanProgressPolling();
  scanProgressTimer = setInterval(async () => {
    try {
      const state = await messenger.runtime.sendMessage({ type: "get-state" });
      const job = state.scanJobs?.[jobId];
      if (!job) {
        return;
      }
      renderScanJobStatus(job);
      if (job.status !== "running" && job.status !== "cancelling") {
        stopScanProgressPolling();
        activeScanJobId = null;
        setScanRunning(false);
      }
    } catch (error) {
      stopScanProgressPolling();
    }
  }, 1000);
}

function stopScanProgressPolling() {
  if (scanProgressTimer) {
    clearInterval(scanProgressTimer);
    scanProgressTimer = null;
  }
}

function renderScanJobStatus(job) {
  if (job.status === "cancelling") {
    setText("status", "正在中断扫描...");
    return;
  }
  if (job.status === "running") {
    const phase = job.phase === "ai" ? ` AI ${job.batchesDone || 0}/${job.batchesTotal || "?"}` : "";
    setText("status", `正在扫描：${job.folderName || ""} ${job.scanned || 0}/${job.total || "?"}${phase}`);
    return;
  }
  if (job.status === "cancelled") {
    setText("status", `扫描已中断：${job.folderName || ""}，已处理 ${job.scanned || 0}/${job.total || "?"}`);
    return;
  }
  if (job.status === "completed") {
    setText("status", `扫描完成：${job.folderName || ""}`);
  }
}

function restoreActiveDigest(state) {
  const job = findLatestActiveDigestJob(state.digestJobs || {});
  if (!job) {
    return;
  }
  activeDigestJobId = job.jobId;
  setDigestRunning(true);
  renderDigestJobStatus(job);
  startDigestProgressPolling(job.jobId);
}

function findLatestActiveDigestJob(digestJobs) {
  return Object.entries(digestJobs)
    .map(([jobId, job]) => ({ jobId, ...job }))
    .filter((job) => job.status === "running" || job.status === "cancelling")
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0] || null;
}

function startDigestProgressPolling(jobId) {
  stopDigestProgressPolling();
  digestProgressTimer = setInterval(async () => {
    try {
      const state = await messenger.runtime.sendMessage({ type: "get-state" });
      const job = state.digestJobs?.[jobId];
      if (!job) {
        return;
      }
      renderDigestJobStatus(job);
      if (job.status !== "running" && job.status !== "cancelling") {
        stopDigestProgressPolling();
        activeDigestJobId = null;
        setDigestRunning(false);
      }
    } catch (error) {
      stopDigestProgressPolling();
    }
  }, 1000);
}

function stopDigestProgressPolling() {
  if (digestProgressTimer) {
    clearInterval(digestProgressTimer);
    digestProgressTimer = null;
  }
}

function renderDigestJobStatus(job) {
  if (job.status === "cancelling") {
    setText("status", "正在中断简报...");
    return;
  }
  if (job.status === "running") {
    const phase = digestPhaseText(job.phase);
    const paperText = job.paperCount ? `，论文 ${job.paperCount}` : "";
    setText("status", `正在生成简报：${phase} ${job.processed || 0}/${job.total || "?"}${paperText}`);
    return;
  }
  if (job.status === "cancelled") {
    setText("status", `简报已中断：${job.dateKey || ""}`);
    return;
  }
  if (job.status === "completed") {
    setText("status", renderDigestResult(job));
  }
  if (job.status === "failed") {
    setText("status", `简报失败：${job.error || ""}`);
  }
}

function digestPhaseText(phase) {
  const labels = {
    prepare: "准备",
    collect: "收集邮件",
    extract: "解析论文",
    summarize: "生成摘要",
    overview: "生成概览",
    glossary: "生成术语表",
    import: "导入简报"
  };
  return labels[phase] || "处理中";
}

function renderDigestResult(result) {
  if (result.cancelled || result.status === "cancelled") {
    return `简报已中断：${result.dateKey || ""}`;
  }
  if (result.status === "generated") {
    return `简报完成：${result.dateKey || ""}，邮件 ${result.messageCount || 0}，论文 ${result.paperCount || 0}`;
  }
  if (result.status === "skipped-empty") {
    return `简报跳过：${result.dateKey || ""} 没有可生成内容`;
  }
  if (result.status === "already-generated") {
    return `简报已存在：${result.dateKey || ""}`;
  }
  return `简报完成：${result.status || "completed"}`;
}
