const state = await messenger.runtime.sendMessage({ type: "get-state" });
const stats = state.stats || {};
let activeScanJobId = null;

setText("processed", stats.processed ?? 0);
setText("copied", stats.copied ?? 0);
setText("pending", Object.keys(state.pendingConfirmations || {}).length);
setText("digestGenerated", stats.digestGenerated ?? 0);
setText("lastError", stats.lastError || "");

document.getElementById("open-options").addEventListener("click", () => {
  messenger.runtime.openOptionsPage();
});

document.getElementById("run-digest").addEventListener("click", async () => {
  setText("status", "正在生成...");
  try {
    const result = await messenger.runtime.sendMessage({ type: "run-digest-now" });
    setText("status", `完成：${result.status}`);
  } catch (error) {
    setText("status", `失败：${error.message || error}`);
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
  setText("status", "正在扫描当前文件夹...");
  const jobId = `scan-${Date.now()}`;
  activeScanJobId = jobId;
  setScanRunning(true);
  const progressTimer = setInterval(async () => {
    try {
      const state = await messenger.runtime.sendMessage({ type: "get-state" });
      const job = state.scanJobs?.[jobId];
      if (job?.status === "running") {
        const phase = job.phase === "ai" ? ` AI ${job.batchesDone || 0}/${job.batchesTotal || "?"}` : "";
        setText("status", `正在扫描：${job.folderName || ""} ${job.scanned || 0}/${job.total || "?"}${phase}`);
      } else if (job?.status === "cancelling") {
        setText("status", "正在中断扫描...");
      }
    } catch (error) {
      clearInterval(progressTimer);
    }
  }, 1000);

  try {
    const tabs = await messenger.tabs.query({ active: true, currentWindow: true });
    const result = await messenger.runtime.sendMessage({
      type: "scan-current-folder",
      tabId: tabs[0]?.id,
      jobId
    });
    clearInterval(progressTimer);
    setScanRunning(false);
    activeScanJobId = null;
    setText(
      "status",
      `${result.cancelled ? "扫描已中断" : "扫描完成"}：${result.folderName}，共 ${result.scanned} 封，AI批次 ${result["ai-batches"] || 0}，AI忽略 ${result["ignored-ai"] || 0}，新规则 ${result["created-rule"]}，按规则 ${result["rule-applied"]}，待确认 ${result.pending}，复制失败 ${result["copy-failed"]}，失败 ${result.failed}`
    );
  } catch (error) {
    clearInterval(progressTimer);
    setScanRunning(false);
    activeScanJobId = null;
    setText("status", `扫描失败：${error.message || error}`);
  }
});

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function setScanRunning(running) {
  document.getElementById("scan-folder").disabled = running;
  document.getElementById("cancel-scan").hidden = !running;
}
