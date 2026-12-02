let lastValidSnapshot = null;

function safeServerDetail(payload, fallback) {
  const serverCandidate =
    payload && typeof payload === "object"
      ? [payload.error, payload.message, payload.detail].find(
          (value) => typeof value === "string" && value.trim(),
        )
      : null;
  const candidate = typeof serverCandidate === "string" ? serverCandidate : fallback;
  if (typeof candidate !== "string") return "";
  return candidate
    .replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replaceAll(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[redacted]")
    .replaceAll(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)[A-Z0-9_]*)(\s*[=:]\s*)[^\s"',;]+/gi,
      "$1$2[redacted]",
    )
    .replaceAll(/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .slice(0, 280);
}

function renderMutationFeedback(target, state, safeMessage) {
  renderAsyncState(target, state, safeMessage);
  if (target !== els.actionStatus) {
    renderAsyncState(els.actionStatus, state, safeMessage);
  }
}

async function responsePayload(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

async function renderMutationResponse(target, action, res) {
  const payload = await responsePayload(res);
  if (res.ok) {
    const detail =
      payload && typeof payload === "object" && typeof payload.message === "string"
        ? safeServerDetail(payload, "")
        : "";
    renderAsyncState(
      target,
      "ready",
      action + " accepted (HTTP " + res.status + ")." + (detail ? " " + detail : ""),
    );
    return;
  }
  const detail = safeServerDetail(payload, "The server rejected the request.");
  renderAsyncState(target, "error", action + " failed (HTTP " + res.status + "): " + detail);
}

async function renderResponseFailure(target, res, safeMessage, options = {}) {
  if (res.status === 401) {
    renderAsyncState(target, "unauthorized", "Dashboard authorization required.", options);
    return;
  }
  const payload = await responsePayload(res);
  const detail = safeServerDetail(payload, safeMessage);
  renderAsyncState(
    target,
    "error",
    detail === safeMessage ? detail : safeMessage + " " + detail,
    options,
  );
}

async function renderBootstrapFailure(res) {
  // #120: one assertive announcement for the whole failure. The remaining panels still show
  // their own error state, but politely, so a screen reader hears the outage once.
  const targets = [
    [els.sseText, "Unable to load runtime status."],
    [els.usage, "Unable to load token usage."],
    [els.backups, "Unable to load backups."],
    [els.audit, "Unable to load audit history."],
    [els.cfgFeedback, "Unable to load runtime config."],
    [els.ocStatus, "Unable to load OpenCode auth status."],
  ];
  let first = true;
  for (const [target, message] of targets) {
    const options = first ? {} : { quiet: true };
    first = false;
    if (res) {
      await renderResponseFailure(target, res, message, options);
    } else {
      renderAsyncState(target, "error", message, options);
    }
  }
}

function setKv(dl, rows) {
  dl.textContent = "";
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = String(v);
    dl.append(dt, dd);
  }
}

// #126: wedged sessions arrive with the session snapshot, not with /api/status, so the
// Attention summary is rendered from both and re-applied when either updates.
let wedgedSessions = 0;
let lastStatusView = null;

function applyAttention() {
  if (!lastStatusView) return;
  const wedged =
    wedgedSessions > 0
      ? " " +
        wedgedSessions +
        (wedgedSessions === 1 ? " wedged session" : " wedged sessions") +
        " (idle, no tool in flight)."
      : "";
  const trailingSpace = lastStatusView.crashLogAvailable ? " " : "";
  els.attentionSummary.textContent = lastStatusView.attention + wedged + trailingSpace;
  // #120: "a crash log is available" is an action, not prose — link straight to it.
  if (lastStatusView.crashLogAvailable) {
    const link = document.createElement("a");
    link.textContent = "A crash log is available on Runtime";
    link.setAttribute("href", "#route-runtime");
    link.dataset.route = "runtime";
    els.attentionSummary.append(link);
  }
}

function fmtMs(ms) {
  if (ms < 1000) return ms + "ms";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return sec + "s";
  const min = Math.floor(sec / 60);
  return min + "m " + (sec % 60) + "s";
}

function buildSnapshotView(snap) {
  if (
    !snap ||
    !snap.deployState ||
    !snap.process ||
    !snap.slots?.blue ||
    !snap.slots?.green ||
    !["blue", "green"].includes(snap.deployState.activeSlot) ||
    !["blue", "green"].includes(snap.deployState.lastKnownGoodSlot) ||
    !Number.isFinite(snap.deployState.generation) ||
    !(
      snap.deployState.lastSwapReason === undefined ||
      typeof snap.deployState.lastSwapReason === "string"
    ) ||
    typeof snap.process.healthy !== "boolean" ||
    !(snap.process.pid === null || Number.isFinite(snap.process.pid)) ||
    !Number.isFinite(snap.process.uptimeMs) ||
    !Number.isFinite(snap.process.consecutiveCrashes) ||
    !(snap.heartbeat === null || (snap.heartbeat && Number.isFinite(snap.heartbeat.ageMs))) ||
    typeof snap.slots.blue.exists !== "boolean" ||
    typeof snap.slots.green.exists !== "boolean" ||
    !(snap.lastCrashLog === null || typeof snap.lastCrashLog === "string") ||
    !Array.isArray(snap.recentLogs) ||
    !snap.recentLogs.every((line) => typeof line === "string")
  ) {
    throw new Error("Invalid runtime snapshot");
  }

  const { deployState, process: proc, heartbeat, slots, lastCrashLog, recentLogs } = snap;
  const activeSlot = deployState.activeSlot;
  const lastKnownGoodSlot = deployState.lastKnownGoodSlot;

  const attention = [];
  if (!proc.healthy) {
    attention.push(proc.pid === null ? "Runtime is restarting" : "Runtime is still booting");
  }
  if (proc.consecutiveCrashes > 0) {
    attention.push(proc.consecutiveCrashes + " consecutive crash(es)");
  }
  if (!heartbeat) {
    attention.push("No heartbeat received");
  }
  if (!slots[lastKnownGoodSlot].exists) {
    attention.push("Last-known-good slot is not ready");
  }

  // #120: the Context and Runtime Inspector rails were static placeholder text in a 15rem
  // column. They now carry the same snapshot the page uses, so they are worth the width.
  const contextRows = [
    ["Active slot", activeSlot],
    ["Last known good", lastKnownGoodSlot],
    ["Generation", deployState.generation],
    ["Last swap", deployState.lastSwapReason ?? "-"],
  ];
  const inspectorRows = [
    ["PID", proc.pid ?? "none"],
    ["Uptime", proc.pid !== null ? fmtMs(proc.uptimeMs) : "-"],
    ["Heartbeat", heartbeat ? fmtMs(heartbeat.ageMs) + " ago" : "none"],
    ["Crashes", proc.consecutiveCrashes],
  ];

  return {
    snapshot: snap,
    generation: "gen " + deployState.generation,
    badgeLkg: "LKG: " + lastKnownGoodSlot,
    healthDotClass: proc.healthy ? "dot ok" : proc.pid !== null ? "dot warn" : "dot err",
    healthText: proc.healthy
      ? "healthy (" + activeSlot + ")"
      : proc.pid !== null
        ? "booting (" + activeSlot + ")"
        : "restarting",
    cardBlueClass: "card" + (activeSlot === "blue" ? " active-blue" : ""),
    cardGreenClass: "card" + (activeSlot === "green" ? " active-green" : ""),
    badgeBlue: activeSlot === "blue" ? "ACTIVE" : "STAGING",
    badgeGreen: activeSlot === "green" ? "ACTIVE" : "STAGING",
    blueRows: [
      ["Ready", slots.blue.exists ? "yes" : "no"],
      ["LKG", lastKnownGoodSlot === "blue" ? "yes" : "no"],
    ],
    greenRows: [
      ["Ready", slots.green.exists ? "yes" : "no"],
      ["LKG", lastKnownGoodSlot === "green" ? "yes" : "no"],
    ],
    runtimeRows: [
      ["PID", proc.pid ?? "none"],
      ["Uptime", proc.pid !== null ? fmtMs(proc.uptimeMs) : "-"],
      ["Heartbeat", heartbeat ? fmtMs(heartbeat.ageMs) + " ago" : "none"],
      ["Crashes", proc.consecutiveCrashes],
      ["Last swap", deployState.lastSwapReason ?? "-"],
    ],
    attention:
      attention.length > 0 ? attention.join(". ") + "." : "No operator attention required.",
    contextRows,
    inspectorRows,
    crashLogAvailable: Boolean(lastCrashLog),
    recentLogs: recentLogs.slice(-200),
    lastCrashLog,
  };
}

function handleLiveLogEvent(data) {
  const line = parseLogEvent(data);
  if (line === null) return false;
  logLines = appendLiveLogLine(logLines, line);
  // #118: one DOM update per animation frame instead of one per line. A burst of output used to
  // rewrite all 200 lines and force a layout per event.
  scheduleLogRender();
  return true;
}

function renderSnapshot(snap) {
  const view = buildSnapshotView(snap);
  els.genPill.textContent = view.generation;
  els.badgeLkg.textContent = view.badgeLkg;
  els.healthDot.className = view.healthDotClass;
  els.healthText.textContent = view.healthText;
  els.cardBlue.className = view.cardBlueClass;
  els.cardGreen.className = view.cardGreenClass;
  els.badgeBlue.textContent = view.badgeBlue;
  els.badgeGreen.textContent = view.badgeGreen;
  setKv(els.kvBlue, view.blueRows);
  setKv(els.kvGreen, view.greenRows);
  setKv(els.kvRuntime, view.runtimeRows);
  setKv(els.contextKv, view.contextRows);
  setKv(els.inspectorKv, view.inspectorRows);
  if (els.inspectorCrash) els.inspectorCrash.hidden = !view.crashLogAvailable;
  lastStatusView = view;
  applyAttention();
  logLines = mergeReconnectLogLines(logLines, view.recentLogs);
  renderLogs();
  if (view.lastCrashLog) {
    els.crashSection.hidden = false;
    els.crashView.textContent = view.lastCrashLog;
  } else {
    els.crashSection.hidden = true;
  }
  lastValidSnapshot = view.snapshot;
}

function renderLiveStatus() {
  els.sseDot.className = "dot ok";
  els.sseText.removeAttribute("title");
  renderAsyncState(els.sseText, "ready", "SSE live");
}

function renderLiveSnapshot(snap) {
  renderSnapshot(snap);
  renderLiveStatus();
}

async function bootstrap() {
  cancelBootstrapRetry();
  renderAsyncState(els.sseText, "loading", "Connecting to live stream...");
  let statusRes;
  try {
    statusRes = await apiFetch("/api/status");
  } catch {
    await renderBootstrapFailure();
    scheduleBootstrapRetry();
    return;
  }
  if (!statusRes.ok) {
    // 401/403 is a credential problem, not a transient one: stop retrying and let the token
    // form be the way out, instead of re-failing every 30 s forever (#121 review).
    bootstrapAuthFailed = statusRes.status === 401 || statusRes.status === 403;
    await renderBootstrapFailure(statusRes);
    scheduleBootstrapRetry();
    return;
  }
  if (authBanner) authBanner.hidden = true;
  if (els.authError) els.authError.textContent = "";
  try {
    renderSnapshot(await statusRes.json());
  } catch {
    await renderBootstrapFailure();
    scheduleBootstrapRetry();
    return;
  }
  bootstrapAttempts = 0;

  await Promise.all([
    loadOpenCodeAuth(),
    loadBehaviorConfig(),
    loadUsage(),
    loadBackups(),
    loadAudit(),
  ]);

  if (activeEventSource) {
    activeEventSource.close();
  }
  const es = new EventSource(withTokenQuery("/api/events"));
  activeEventSource = es;
  es.onopen = () => {
    renderLiveStatus();
  };
  es.onerror = () => {
    els.sseDot.className = "dot warn";
    renderAsyncState(els.sseText, "loading", "Live stream reconnecting");
    if (lastValidSnapshot) {
      els.sseText.title = "Showing the last valid runtime snapshot";
    } else {
      els.sseText.removeAttribute("title");
    }
  };
  es.addEventListener("status", (e) => {
    try {
      const snapshot = JSON.parse(e.data);
      renderLiveSnapshot(snapshot);
    } catch {
      els.sseDot.className = "dot warn";
      renderAsyncState(els.sseText, "error", "Ignored invalid live status update.");
    }
  });
  es.addEventListener("log", (e) => {
    handleLiveLogEvent(e.data);
  });
}
