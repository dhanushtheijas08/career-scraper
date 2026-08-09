const PIPELINE_STEPS = ["discover", "scrape", "extract"];

const STEP_NAMES = {
  discover: "Discover Jobs",
  scrape: "Scrape Pages",
  extract: "Extract with AI",
};

let currentRunId = null;
let pollTimer = null;
let liveRunId = null;
let liveAutoScroll = true;

/** Parse a log line like `[2026-08-09T12:00:00.000Z] [INFO] message` */
function parseLogLine(line) {
  const match = line.match(/^\[([^\]]+)\]\s*\[([^\]]+)\]\s*(.*)$/);
  if (!match) {
    return { raw: line, ts: "", level: "", msg: line };
  }
  return { ts: match[1], level: match[2].toLowerCase(), msg: match[3], raw: line };
}

function buildLogLineElement(line) {
  if (!line.trim()) {
    const br = document.createElement("br");
    return br;
  }

  const parsed = parseLogLine(line);
  const div = document.createElement("div");
  div.className = "log-line";

  if (parsed.ts) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = `[${parsed.ts}] `;
    div.appendChild(ts);

    const level = document.createElement("span");
    level.className = `level-${parsed.level || "log"}`;
    level.textContent = `[${parsed.level.toUpperCase()}] `;
    div.appendChild(level);

    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = parsed.msg;
    div.appendChild(msg);
  } else {
    div.textContent = parsed.raw;
  }

  return div;
}

function renderLogContent(text, container, options = {}) {
  const { preserveScroll = false } = options;
  const prevScrollTop = container.scrollTop;
  const prevScrollHeight = container.scrollHeight;
  const wasAtBottom =
    prevScrollHeight - container.clientHeight - prevScrollTop < 40;

  container.innerHTML = "";

  if (!text || !text.trim()) {
    container.innerHTML = `<div class="empty-state">Waiting for logs…</div>`;
    return;
  }

  const lines = text.split("\n");
  const fragment = document.createDocumentFragment();
  for (const line of lines) {
    fragment.appendChild(buildLogLineElement(line));
  }
  container.appendChild(fragment);

  if (preserveScroll && !wasAtBottom) {
    container.scrollTop = prevScrollTop;
  } else if (liveAutoScroll || !preserveScroll) {
    container.scrollTop = container.scrollHeight;
  }
}

function formatTime(iso) {
  return new Date(iso).toLocaleString();
}

function statusBadge(outcome) {
  return `<span class="status-badge status-${outcome}">${outcome}</span>`;
}

function typePill(type) {
  return `<span class="type-pill type-${type}">${type}</span>`;
}

async function api(path, options = {}) {
  const { headers: extraHeaders, body, ...rest } = options;
  const headers = { ...extraHeaders };

  // Only set JSON content-type when sending a body (avoids CORS preflight issues)
  if (body != null && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, { ...rest, headers, ...(body != null ? { body } : {}) });

  let data = {};
  try {
    data = await res.json();
  } catch {
    throw new Error(
      res.status === 404
        ? `API not found (${path}) — restart UI: bun run ui on port ${window.location.port || "3000"}`
        : res.statusText,
    );
  }

  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function setButtonsDisabled(disabled) {
  document.getElementById("run-pipeline-btn").disabled = disabled;
  document.querySelectorAll(".trigger-btn").forEach((btn) => {
    btn.disabled = disabled;
  });

  const stopBtn = document.getElementById("stop-btn");
  const liveStopBtn = document.getElementById("live-stop-btn");
  if (stopBtn) stopBtn.hidden = !disabled;
  if (liveStopBtn) liveStopBtn.hidden = !disabled;
}

function updateLiveSection(live, activeRun) {
  const section = document.getElementById("live-section");
  const stepLabel = document.getElementById("live-step-label");
  const lineCount = document.getElementById("live-line-count");
  const viewer = document.getElementById("live-log-viewer");

  if (!live?.isRunning) {
    section.hidden = true;
    if (!liveRunId) return;

    // Keep showing final logs briefly after completion
    if (activeRun && activeRun.outcome !== "running") {
      stepLabel.textContent = `Finished — ${STEP_NAMES[activeRun.service_type] ?? activeRun.service_type} (${activeRun.outcome})`;
      lineCount.textContent = `${activeRun.line_count} lines`;
      renderLogContent(activeRun.log_content, viewer, { preserveScroll: true });
    }
    return;
  }

  section.hidden = false;
  liveRunId = live.serviceRunId;

  if (live.inPipeline && live.stepNumber) {
    stepLabel.textContent = `Step ${live.stepNumber} of ${live.totalSteps} — ${live.serviceLabel ?? live.stepLabel}`;
  } else {
    stepLabel.textContent = `Running — ${live.serviceLabel ?? live.serviceType ?? "service"}`;
  }

  const logText = activeRun?.log_content ?? "";
  const lines = activeRun?.line_count ?? 0;
  lineCount.textContent = `${lines} line${lines === 1 ? "" : "s"}`;

  renderLogContent(logText, viewer, { preserveScroll: true });
}

function updatePipelineSteps(activePipeline, steps, live) {
  const stepEls = document.querySelectorAll(".pipeline-steps .step");
  const statusText = document.getElementById("pipeline-status-text");
  const headerLive = document.getElementById("live-indicator");

  stepEls.forEach((el) => {
    el.classList.remove("active", "done", "failed");
    const statusEl = el.querySelector(".step-status");
    if (statusEl) statusEl.textContent = "";
  });

  const isPipelineRunning = live?.inPipeline && live?.isRunning;

  if (headerLive) {
    headerLive.style.display = isPipelineRunning ? "inline-flex" : "none";
  }

  if (!activePipeline && !isPipelineRunning) {
    statusText.textContent = "";
    return;
  }

  if (activePipeline?.status === "running" || isPipelineRunning) {
    const stepNum = live?.stepNumber ?? PIPELINE_STEPS.indexOf(activePipeline?.current_step) + 1;
    const stepName = live?.stepLabel ?? activePipeline?.current_step ?? "…";
    statusText.textContent = `Pipeline running — Step ${stepNum} of 3: ${stepName}`;
  } else if (activePipeline) {
    statusText.textContent = `Last pipeline: ${activePipeline.status}${activePipeline.error ? ` — ${activePipeline.error}` : ""}`;
  }

  if (activePipeline?.status === "cancelled") {
    statusText.textContent = "Pipeline stopped by user";
  }

  for (const step of PIPELINE_STEPS) {
    const el = document.querySelector(`.step[data-step="${step}"]`);
    if (!el) continue;

    const run = steps?.find((s) => s.service_type === step);
    const statusEl = el.querySelector(".step-status");
    const currentStep = live?.currentStep ?? activePipeline?.current_step;
    const pipelineActive = activePipeline?.status === "running" || isPipelineRunning;

    if (currentStep === step && pipelineActive) {
      el.classList.add("active");
      if (statusEl) statusEl.textContent = "● running";
    } else if (run?.outcome === "success") {
      el.classList.add("done");
      if (statusEl) statusEl.textContent = "✓ done";
    } else if (run?.outcome === "failed") {
      el.classList.add("failed");
      if (statusEl) statusEl.textContent = "✗ failed";
    } else if (run?.outcome === "running") {
      el.classList.add("active");
      if (statusEl) statusEl.textContent = "● running";
    }
  }
}

async function loadRuns() {
  const tbody = document.getElementById("runs-tbody");
  try {
    const { runs } = await api("/api/runs?limit=50");

    if (!runs.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty-state">No runs yet. Trigger a service to get started.</td></tr>`;
      return;
    }

    tbody.innerHTML = runs
      .map(
        (run) => `
      <tr class="${run.outcome === "running" ? "row-running" : ""}">
        <td>${formatTime(run.started_at)}</td>
        <td>${typePill(run.service_type)}</td>
        <td>${statusBadge(run.outcome)}</td>
        <td>${run.line_count}</td>
        <td>
          <button class="btn-secondary btn-sm open-log-btn" data-id="${run.id}">${run.outcome === "running" ? "Live" : "Open"}</button>
          <a href="/api/runs/${run.id}/download" class="btn-secondary btn-sm" style="text-decoration:none;display:inline-block;margin-left:4px">Download</a>
        </td>
      </tr>`,
      )
      .join("");

    tbody.querySelectorAll(".open-log-btn").forEach((btn) => {
      btn.addEventListener("click", () => openLog(btn.dataset.id));
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">Error loading runs: ${err.message}</td></tr>`;
  }
}

async function openLog(runId) {
  currentRunId = runId;
  const modal = document.getElementById("log-modal");
  const title = document.getElementById("modal-title");

  try {
    const { run } = await api(`/api/runs/${runId}`);
    title.textContent = `${run.service_type} — ${formatTime(run.started_at)} (${run.outcome})`;
    renderLogContent(run.log_content || "(empty log)", document.getElementById("log-viewer"));
    modal.classList.add("open");
  } catch (err) {
    alert(`Failed to load log: ${err.message}`);
  }
}

async function pollStatus() {
  try {
    const { runner, activePipeline, pipelineSteps, activeRun, live } =
      await api("/api/status");

    const isBusy = live?.isRunning;
    setButtonsDisabled(isBusy);

    updatePipelineSteps(activePipeline, pipelineSteps, live);
    updateLiveSection(live, activeRun);

    await loadRuns();

    if (currentRunId) {
      const { run } = await api(`/api/runs/${currentRunId}`);
      if (run.outcome === "running") {
        renderLogContent(
          run.log_content || "(waiting for logs…)",
          document.getElementById("log-viewer"),
          { preserveScroll: true },
        );
      }
    }

    // Faster polling while something is running
    const interval = isBusy ? 1000 : 3000;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(pollStatus, interval);
  } catch {
    // silent on poll errors
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollStatus();
}

async function stopRunningJob() {
  const stopBtn = document.getElementById("stop-btn");
  const liveStopBtn = document.getElementById("live-stop-btn");
  if (stopBtn) stopBtn.disabled = true;
  if (liveStopBtn) liveStopBtn.disabled = true;

  try {
    const result = await api("/api/stop", { method: "POST" });
    document.getElementById("live-step-label").textContent = result.message;
    startPolling();
  } catch (err) {
    alert(err.message);
  } finally {
    if (stopBtn) stopBtn.disabled = false;
    if (liveStopBtn) liveStopBtn.disabled = false;
  }
}

document.getElementById("stop-btn").addEventListener("click", stopRunningJob);
document.getElementById("live-stop-btn").addEventListener("click", stopRunningJob);

document.getElementById("run-pipeline-btn").addEventListener("click", async () => {
  try {
    liveRunId = null;
    liveAutoScroll = true;
    const { pipelineRunId } = await api("/api/pipeline/run", { method: "POST" });
    document.getElementById("live-section").hidden = false;
    startPolling();
  } catch (err) {
    alert(err.message);
  }
});

document.querySelectorAll(".trigger-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const service = btn.dataset.service;
    try {
      liveRunId = null;
      liveAutoScroll = true;
      const { serviceRunId } = await api(`/api/services/${service}`, { method: "POST" });
      liveRunId = serviceRunId;
      document.getElementById("live-section").hidden = false;
      startPolling();
    } catch (err) {
      alert(err.message);
    }
  });
});

document.getElementById("live-log-viewer").addEventListener("scroll", (e) => {
  const el = e.target;
  const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
  liveAutoScroll = atBottom;
});

document.getElementById("modal-close").addEventListener("click", () => {
  document.getElementById("log-modal").classList.remove("open");
  currentRunId = null;
});

document.getElementById("modal-download").addEventListener("click", () => {
  if (currentRunId) {
    window.open(`/api/runs/${currentRunId}/download`, "_blank");
  }
});

document.getElementById("log-modal").addEventListener("click", (e) => {
  if (e.target.id === "log-modal") {
    document.getElementById("log-modal").classList.remove("open");
    currentRunId = null;
  }
});

document.getElementById("server-info").textContent =
  `Connected to ${window.location.origin} — use this exact URL`;

startPolling();
