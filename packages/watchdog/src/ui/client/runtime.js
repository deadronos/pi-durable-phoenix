const els = {
  // Only the entries whose element subtype matters to the compiler are cast; the rest are plain
  // HTMLElement because the client only sets text, classes and hidden on them.
  genPill: document.getElementById("gen-pill"),
  healthDot: document.getElementById("health-dot"),
  healthText: document.getElementById("health-text"),
  sseDot: document.getElementById("sse-dot"),
  sseText: document.getElementById("sse-text"),
  cardBlue: document.getElementById("card-blue"),
  cardGreen: document.getElementById("card-green"),
  badgeBlue: document.getElementById("badge-blue"),
  badgeGreen: document.getElementById("badge-green"),
  badgeLkg: document.getElementById("badge-lkg"),
  kvBlue: document.getElementById("kv-blue"),
  kvGreen: document.getElementById("kv-green"),
  kvRuntime: document.getElementById("kv-runtime"),
  attentionSummary: document.getElementById("attention-summary"),
  logsView: document.getElementById("logs-view"),
  autoscroll: /** @type {HTMLInputElement} */ (document.getElementById("autoscroll")),
  crashSection: document.getElementById("crash-section"),
  crashView: document.getElementById("crash-view"),
  dialog: /** @type {HTMLDialogElement} */ (document.getElementById("confirm-dialog")),
  dialogTitle: document.getElementById("confirm-title"),
  dialogMessage: document.getElementById("confirm-message"),
  dialogOk: document.getElementById("confirm-ok-btn"),
  newChatDialog: document.getElementById("new-chat-dialog"),
  newChatName: document.getElementById("new-chat-name"),
  contextKv: document.getElementById("context-kv"),
  inspectorKv: document.getElementById("inspector-kv"),
  inspectorCrash: document.getElementById("inspector-crash"),
  authError: document.getElementById("auth-error"),
  retryButton: document.getElementById("btn-bootstrap-retry"),
  logsFilter: /** @type {HTMLInputElement} */ (document.getElementById("logs-filter")),
  logsNote: document.getElementById("logs-note"),
  ocStatus: document.getElementById("opencode-status"),
  ocModel: /** @type {HTMLSelectElement} */ (document.getElementById("oc-model")),
  ocKey: /** @type {HTMLInputElement} */ (document.getElementById("oc-key")),
  ocFeedback: document.getElementById("oc-feedback"),
  cfgEditor: /** @type {HTMLTextAreaElement} */ (document.getElementById("config-editor")),
  cfgFeedback: document.getElementById("config-feedback"),
  actionStatus: document.getElementById("action-status"),
  usage: document.getElementById("kv-usage"),
  backups: document.getElementById("backups-list"),
  audit: document.getElementById("audit-list"),
};

let pendingAction = null;
let pendingSpec = null;
let confirmationRequested = false;
let logLines = [];
// What the <pre> currently shows, in order, plus the lines waiting for the next frame. Keeping
// the rendered list is what lets an update append instead of rebuilding (#118).
let renderedLogLines = [];
let logRenderPending = false;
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

function mergeReconnectLogLines(current, incoming) {
  const existing = current.filter((line) => typeof line === "string");
  const recent = incoming.filter((line) => typeof line === "string");
  if (recent.length === 0) return existing.slice(-200);
  if (existing.length === 0) return recent.slice(-200);

  const maxOverlap = Math.min(existing.length, recent.length);
  let overlap = 0;
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (existing.slice(-length).every((line, index) => line === recent[index])) {
      overlap = length;
      break;
    }
  }
  return existing.concat(recent.slice(overlap)).slice(-200);
}

function appendLiveLogLine(current, line) {
  if (typeof line !== "string") return current.slice(-200);
  return current.concat(line).slice(-200);
}

function parseLogEvent(data) {
  try {
    const payload = JSON.parse(data);
    return payload && typeof payload === "object" && typeof payload.line === "string"
      ? payload.line
      : null;
  } catch {
    return null;
  }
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

// #120: operators asked for search/copy/clear instead of scrolling a 200-line tail.
function filterLogLines(lines, filter) {
  const needle = String(filter || "")
    .trim()
    .toLowerCase();
  if (!needle) return lines;
  return lines.filter((line) => line.toLowerCase().includes(needle));
}

function visibleLogLines() {
  return filterLogLines(logLines, els.logsFilter ? els.logsFilter.value : "");
}

// #120: follow the tail only when the reader is already at the bottom; scrolling up to read
// while output streams in must not yank them back.
const LOG_FOLLOW_SLACK_PX = 48;

function logViewFollows() {
  if (!els.autoscroll || !els.autoscroll.checked) return false;
  const distance = els.logsView.scrollHeight - els.logsView.scrollTop - els.logsView.clientHeight;
  return !(distance > LOG_FOLLOW_SLACK_PX);
}

// A selection that is being dragged or copied must survive an update: never remove a node the
// range covers (that collapses the selection mid-copy) — but only *that* node. The first
// version asked whether a range was anywhere in the panel, so holding any selection stopped
// all pruning and the DOM grew one node per frame (#139 review).
function selectionTouches(node) {
  const selection = typeof document.getSelection === "function" ? document.getSelection() : null;
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (!range) continue;
    if (typeof range.intersectsNode === "function") {
      if (range.intersectsNode(node)) return true;
      continue;
    }
    // Engines without Range#intersectsNode: a container inside the node is close enough for
    // the one case that matters (a range anchored in a line node).
    if (node.contains(range.startContainer) || node.contains(range.endContainer)) return true;
  }
  return false;
}

function logLineNode(line) {
  const node = document.createElement("div");
  node.className = "log-line";
  node.textContent = line;
  return node;
}

// How much of the rendered list the new list still starts with. A null plan means the view
// changed shape (filter, reconnect with different history) and has to be rebuilt.
function planLogAppend(previous, next) {
  const maxOverlap = Math.min(previous.length, next.length);
  for (let length = maxOverlap; length > 0; length -= 1) {
    const start = previous.length - length;
    let same = true;
    for (let index = 0; index < length; index += 1) {
      if (previous[start + index] !== next[index]) {
        same = false;
        break;
      }
    }
    if (same) return { drop: previous.length - length, lines: next.slice(length) };
  }
  return previous.length === 0 ? { drop: 0, lines: next } : null;
}

function applyLogAppend(plan) {
  const follow = logViewFollows();
  let dropped = 0;
  while (dropped < plan.drop) {
    const oldest = els.logsView.children[0];
    if (!oldest) break;
    // Stop at the first node the range covers: nodes are appended and pruned in order, so the
    // ones before it are safe to remove and this one is not. A selection held over the oldest
    // line therefore defers pruning until it clears (the next frame catches up) — that is the
    // minimum cost of not destroying a copy in progress.
    if (selectionTouches(oldest)) break;
    els.logsView.removeChild(oldest);
    renderedLogLines.shift();
    dropped += 1;
  }
  for (const line of plan.lines) {
    els.logsView.append(logLineNode(line));
    renderedLogLines.push(line);
  }
  if (follow) els.logsView.scrollTop = els.logsView.scrollHeight;
}

// Only reached when the new list shares no prefix with the rendered one (a filter edit, or a
// reconnect whose history does not extend what is on screen). The rebuild drops every node, so
// a selection cannot survive that transition — the append path above is the one that keeps it.
function rebuildLogs(lines) {
  const follow = logViewFollows();
  els.logsView.textContent = "";
  renderedLogLines = [];
  for (const line of lines) {
    els.logsView.append(logLineNode(line));
    renderedLogLines.push(line);
  }
  if (follow) els.logsView.scrollTop = els.logsView.scrollHeight;
}

function renderLogs() {
  const lines = visibleLogLines();
  if (lines.length === 0) {
    renderedLogLines = [];
    els.logsView.textContent =
      logLines.length > 0 ? "No log lines match that filter." : "No logs yet.";
    return;
  }
  // The first render clears the shell's "Waiting for logs..." placeholder.
  if (renderedLogLines.length === 0) {
    els.logsView.textContent = "";
    renderedLogLines = [];
  }
  const plan = planLogAppend(renderedLogLines, lines);
  if (plan === null) rebuildLogs(lines);
  else applyLogAppend(plan);
}

function scheduleLogRender() {
  if (logRenderPending) return;
  logRenderPending = true;
  const run = () => {
    logRenderPending = false;
    renderLogs();
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    setTimeout(run, 16);
  }
}

// #120: one confirmed-action path for everything destructive or disruptive. Callers pass the
// request to send; the dialog alone decides whether it happens.
function openConfirm(title, message, endpoint, isDanger, spec = {}) {
  pendingAction = endpoint;
  pendingSpec = { method: "POST", body: {}, action: "Action", onDone: null, ...spec };
  confirmationRequested = false;
  els.dialogTitle.textContent = title;
  els.dialogMessage.textContent = message;
  els.dialogOk.className = isDanger ? "danger" : "primary";
  els.dialog.showModal();
}

els.dialogOk.addEventListener("click", () => {
  confirmationRequested = true;
});

els.dialog.addEventListener("cancel", () => {
  els.dialog.returnValue = "cancel";
  confirmationRequested = false;
  pendingAction = null;
  pendingSpec = null;
});

els.dialog.addEventListener("close", async () => {
  const result = els.dialog.returnValue;
  els.dialog.returnValue = "";
  const endpoint = pendingAction;
  const spec = pendingSpec || { method: "POST", body: {}, action: "Action", onDone: null };
  if (result !== "confirm" || !confirmationRequested || !endpoint) {
    confirmationRequested = false;
    pendingAction = null;
    pendingSpec = null;
    return;
  }
  confirmationRequested = false;
  pendingAction = null;
  pendingSpec = null;
  const action = spec.action;
  renderAsyncState(els.actionStatus, "loading", action + " in progress...");
  try {
    const res = await apiFetch(endpoint, {
      method: spec.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec.body ?? {}),
    });
    await renderMutationResponse(els.actionStatus, action, res);
    if (typeof spec.onDone === "function") await spec.onDone(res);
  } catch {
    renderAsyncState(els.actionStatus, "error", action + " failed: unable to reach the watchdog.");
  }
});

document.getElementById("btn-swap").addEventListener("click", () => {
  openConfirm(
    "Swap Blue / Green Slot?",
    "The Watchdog will stop the active slot, flip the current symlink to the staging slot, and monitor the boot grace window.",
    "/api/actions/swap",
    false,
    { action: "Swap" },
  );
});

document.getElementById("btn-restart").addEventListener("click", () => {
  openConfirm(
    "Restart Active Slot?",
    "The Watchdog will gracefully stop and respawn the currently active slot.",
    "/api/actions/restart",
    false,
    { action: "Restart" },
  );
});

document.getElementById("btn-rollback").addEventListener("click", () => {
  openConfirm(
    "Rollback Slot?",
    "The Watchdog will immediately flip back to the last known good slot and restart.",
    "/api/actions/rollback",
    true,
    { action: "Rollback" },
  );
});

// #120: a configured model that is not in the built-in list used to be silently replaced by
// whatever the <select> defaulted to on the next save. Keep it as an explicit option.
function selectConfiguredModel(select, modelId) {
  if (!select || typeof modelId !== "string" || !modelId) return false;
  const options = Array.from(select.options || []);
  if (!options.some((option) => option.value === modelId)) {
    const custom = document.createElement("option");
    custom.value = modelId;
    custom.textContent = modelId + " (custom)";
    select.append(custom);
  }
  select.value = modelId;
  return true;
}

async function loadOpenCodeAuth() {
  renderAsyncState(els.ocStatus, "loading", "checking...");
  try {
    const res = await apiFetch("/api/auth/opencode");
    if (!res.ok) {
      await renderResponseFailure(els.ocStatus, res, "Unable to load OpenCode auth status.");
      return;
    }
    const data = await res.json();
    const cliBtn = document.getElementById("btn-oc-cli");
    if (cliBtn) cliBtn.hidden = !data.cliAvailable;
    const disconnectBtn = document.getElementById("btn-oc-disconnect");
    if (disconnectBtn) disconnectBtn.hidden = !data.configured;
    if (data.configured) {
      // #131: the fingerprint lets an operator match this against the /status line and
      // the auth-audit trail without either surface ever holding the key.
      // #140 P2-1: the masked key is gone — it was eight characters of the live key on a
      // surface that has no auth by default, and the fingerprint identifies it just as well.
      renderAsyncState(
        els.ocStatus,
        "ready",
        "connected (" +
          data.source +
          (data.fingerprint ? " · " + data.fingerprint : "") +
          (data.storeConfigured === false ? " · not in the dashboard store" : "") +
          ")",
      );
    } else {
      // Name every store that was checked: "not configured" alone is what made the
      // two-store trap (#131) invisible for a day.
      renderAsyncState(
        els.ocStatus,
        "empty",
        "not configured — checked " +
          ((data.checked && data.checked.length > 0 ? data.checked : ["no stores"]).join(", ") ||
            "no stores"),
      );
    }
    if (data.warnings && data.warnings.length > 0) {
      console.warn("[opencode-auth] " + data.warnings.join(" "));
    }
    if (data.modelConfig && data.modelConfig.provider === "opencode-go") {
      selectConfiguredModel(els.ocModel, data.modelConfig.modelId);
    }
  } catch {
    renderAsyncState(els.ocStatus, "error", "Unable to load OpenCode auth status.");
  }
}

// #120: saving a key restarts the active slot, so it goes through the confirm dialog instead
// of firing on a stray submit.
document.getElementById("opencode-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const modelId = els.ocModel.value;
  const apiKey = els.ocKey.value.trim();
  openConfirm(
    "Save OpenCode Go settings and restart?",
    "This writes auth.json and model-config.json, then restarts the active slot (" +
      (modelId || "no model") +
      "). The agent is unavailable for a few seconds.",
    "/api/auth/opencode",
    false,
    {
      action: "OpenCode configuration",
      body: { apiKey: apiKey || undefined, provider: "opencode-go", modelId, restart: true },
      onDone: async (res) => {
        if (res.ok) {
          els.ocKey.value = "";
          renderAsyncState(
            els.ocFeedback,
            "ready",
            "Saved to auth.json & model-config.json. Restarting active slot...",
          );
          await loadOpenCodeAuth();
        } else {
          await renderResponseFailure(els.ocFeedback, res, "Failed to save OpenCode Go settings.");
        }
      },
    },
  );
});

document.getElementById("btn-oc-disconnect").addEventListener("click", () => {
  openConfirm(
    "Disconnect OpenCode Go?",
    "This removes the stored OpenCode credentials from auth.json (the opencode-go and older opencode entries) and restarts the active slot so the agent stops using the key. A key that comes from OPENCODE_API_KEY or the pi CLI store is not affected.",
    "/api/auth/opencode",
    true,
    {
      action: "OpenCode disconnect",
      method: "DELETE",
      // #140 P2-4: a clear can request the restart the save path always had; without it the
      // agent keeps its boot-time key and "removed" only describes the file.
      body: { restart: true },
      onDone: async (res) => {
        if (res.ok) {
          renderAsyncState(
            els.ocFeedback,
            "ready",
            "Removed from auth.json. Restarting the active slot...",
          );
        } else {
          await renderResponseFailure(els.ocFeedback, res, "Failed to disconnect OpenCode Go.");
        }
        await loadOpenCodeAuth();
      },
    },
  );
});

document.getElementById("btn-oc-cli").addEventListener("click", async () => {
  renderMutationFeedback(els.ocFeedback, "loading", "Launching opencode auth login...");
  try {
    const res = await apiFetch("/api/auth/opencode/cli", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subcommand: "login" }),
    });
    await renderOpenCodeCliResult(res);
  } catch {
    renderMutationFeedback(
      els.ocFeedback,
      "error",
      "OpenCode CLI failed: unable to reach the watchdog.",
    );
  }
});

async function renderOpenCodeCliResult(res) {
  const data = await responsePayload(res);
  if (!res.ok) {
    const detail = safeServerDetail(data, "Unable to launch opencode CLI.");
    renderMutationFeedback(
      els.ocFeedback,
      "error",
      "OpenCode CLI failed (HTTP " + res.status + "): " + detail,
    );
    return false;
  }
  const started = Boolean(
    data && typeof data === "object" && "started" in data && data.started === true,
  );
  renderMutationFeedback(
    els.ocFeedback,
    started ? "ready" : "error",
    started
      ? "OpenCode CLI started — check the Live Logs panel below."
      : "OpenCode CLI did not start.",
  );
  return started;
}

async function loadBehaviorConfig() {
  renderAsyncState(els.cfgFeedback, "loading", "Loading runtime config...");
  try {
    const res = await apiFetch("/api/config");
    if (!res.ok) {
      await renderResponseFailure(els.cfgFeedback, res, "Unable to load runtime config.");
      return;
    }
    const data = await res.json();
    if (data.config) {
      els.cfgEditor.value = JSON.stringify(data.config, null, 2);
      renderAsyncState(els.cfgFeedback, "ready", "Loaded " + data.path);
    } else {
      els.cfgEditor.value = "";
      renderAsyncState(
        els.cfgFeedback,
        "empty",
        "phoenix.config.json not initialized yet (starts on first agent boot).",
      );
    }
  } catch {
    renderAsyncState(els.cfgFeedback, "error", "Unable to load runtime config.");
  }
}

document.getElementById("btn-config-reload").addEventListener("click", () => {
  void loadBehaviorConfig();
});

function parseRuntimeConfigEditor(value) {
  try {
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Configuration root must be a JSON object.");
    }
    return parsed;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    renderMutationFeedback(els.cfgFeedback, "error", "Invalid JSON: " + detail);
    return null;
  }
}

document.getElementById("btn-config-save").addEventListener("click", async () => {
  const parsed = parseRuntimeConfigEditor(els.cfgEditor.value);
  if (parsed === null) return;
  renderAsyncState(els.cfgFeedback, "loading", "Saving phoenix.config.json...");
  renderAsyncState(els.actionStatus, "loading", "Saving runtime config...");
  try {
    const res = await apiFetch("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: parsed }),
    });
    const data = await res.json().catch(() => ({}));
    const responseForStatus = {
      ok: res.ok,
      status: res.status,
      json: async () => data,
    };
    await renderMutationResponse(els.actionStatus, "Config save", responseForStatus);
    if (res.ok) {
      els.cfgEditor.value = JSON.stringify(data.config, null, 2);
      renderAsyncState(els.cfgFeedback, "ready", "Saved! Agent hot-reloads on the next turn.");
    } else {
      await renderResponseFailure(
        els.cfgFeedback,
        {
          ...res,
          status: res.status,
          json: async () => data,
        },
        "Failed to save config.",
      );
    }
  } catch {
    renderAsyncState(els.cfgFeedback, "error", "Failed to save config.");
    renderAsyncState(
      els.actionStatus,
      "error",
      "Config save failed: unable to reach the watchdog.",
    );
  }
});

async function loadUsage() {
  renderAsyncState(els.usage, "loading", "Loading usage...");
  try {
    const res = await apiFetch("/api/usage");
    if (!res.ok) {
      await renderResponseFailure(els.usage, res, "Unable to load token usage.");
      return;
    }
    const data = await res.json();
    const u = data.usage;
    if (!u || !u.totals) {
      renderAsyncState(els.usage, "empty", "No usage recorded yet.");
      return;
    }
    const t = u.totals;
    renderAsyncState(els.usage, "ready", "");
    setKv(els.usage, [
      ["Total tokens", Number(t.totalTokens || 0).toLocaleString()],
      [
        "Input / Output",
        Number(t.input || 0).toLocaleString() + " / " + Number(t.output || 0).toLocaleString(),
      ],
      ["Cache read", Number(t.cacheRead || 0).toLocaleString()],
      ["Est. cost", "$" + Number(t.costUsd || 0).toFixed(4)],
      ["Active tasks", String(u.activeTasks ?? 0)],
      ...(typeof u.decisionModel === "string" ? [["Decision model", u.decisionModel]] : []),
    ]);
  } catch {
    renderAsyncState(els.usage, "error", "Unable to load token usage.");
  }
}

// A download must not carry the dashboard token in the URL (#107): it would end up in
// history, logs and the Referer header. Fetch with the bearer header the API already uses,
// then hand the browser an object URL.
async function downloadBackup(name) {
  try {
    const res = await apiFetch("/api/backups/" + encodeURIComponent(name));
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Unable to download " + name + ".");
      return;
    }
    const href = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  } catch {
    renderAsyncState(els.backups, "error", "Unable to download " + name + ".");
  }
}

async function loadBackups() {
  renderAsyncState(els.backups, "loading", "Loading backups...");
  try {
    const res = await apiFetch("/api/backups");
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Unable to load backups.");
      return;
    }
    const data = await res.json();
    const items = data.backups || [];
    if (items.length === 0) {
      renderAsyncState(els.backups, "empty", "No snapshots yet.");
      return;
    }
    renderAsyncState(els.backups, "ready", "");
    for (const backup of items.slice(0, 6)) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;gap:0.5rem;padding:0.2rem 0";
      const link = document.createElement("button");
      link.type = "button";
      link.style.cssText =
        "background:none;border:0;padding:0;font:inherit;color:inherit;text-decoration:underline;cursor:pointer";
      link.textContent = backup.name;
      link.addEventListener("click", () => {
        void downloadBackup(backup.name);
      });
      const size = document.createElement("span");
      size.textContent = Math.round((backup.sizeBytes || 0) / 1024) + " KiB";
      row.append(link, size);
      els.backups.append(row);
    }
  } catch {
    renderAsyncState(els.backups, "error", "Unable to load backups.");
  }
}

async function loadAudit() {
  renderAsyncState(els.audit, "loading", "Loading audit history...");
  try {
    const res = await apiFetch("/api/audit?limit=15");
    if (!res.ok) {
      await renderResponseFailure(els.audit, res, "Unable to load audit history.");
      return;
    }
    const data = await res.json();
    const events = data.events || [];
    if (events.length === 0) {
      renderAsyncState(els.audit, "empty", "No audit events recorded yet.");
      return;
    }
    renderAsyncState(els.audit, "ready", "");
    for (const event of events) {
      const row = document.createElement("div");
      row.style.cssText = "padding:0.2rem 0;border-bottom:1px solid var(--border)";
      const type = document.createElement("strong");
      type.textContent = "[" + (event.type || "event") + "] ";
      row.append(type, document.createTextNode(event.summary || ""));
      els.audit.append(row);
    }
  } catch {
    renderAsyncState(els.audit, "error", "Unable to load audit history.");
  }
}

document.getElementById("btn-usage-refresh").addEventListener("click", () => void loadUsage());
document.getElementById("btn-audit-refresh").addEventListener("click", () => void loadAudit());
document.getElementById("btn-backup-now").addEventListener("click", async () => {
  renderAsyncState(els.backups, "loading", "Creating online SQLite snapshot...");
  renderAsyncState(els.actionStatus, "loading", "Creating SQLite backup...");
  try {
    const res = await apiFetch("/api/actions/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await renderMutationResponse(els.actionStatus, "Backup", res.clone());
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Backup failed.");
      return;
    }
    await Promise.all([loadBackups(), loadAudit()]);
  } catch {
    renderAsyncState(els.backups, "error", "Backup failed.");
    renderAsyncState(els.actionStatus, "error", "Backup failed: unable to reach the watchdog.");
  }
});

document.getElementById("auth-token-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = /** @type {HTMLInputElement} */ (document.getElementById("dashboard-token-input"));
  const val = input.value.trim();
  if (!val) return;
  dashboardToken = val;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, val);
  input.value = "";
  bootstrapAuthFailed = false;
  if (authBanner) authBanner.hidden = true;
  if (els.authError) els.authError.textContent = "";
  bootstrapAttempts = 0;
  void sessionsView.refresh();
  void bootstrap();
});

if (els.retryButton) {
  els.retryButton.addEventListener("click", () => {
    cancelBootstrapRetry();
    bootstrapAttempts = 0;
    void bootstrap();
  });
}

if (els.logsFilter) {
  els.logsFilter.addEventListener("input", () => renderLogs());
}
document.getElementById("btn-logs-clear").addEventListener("click", () => {
  logLines = [];
  renderLogs();
  if (els.logsNote) els.logsNote.textContent = "Log view cleared (the log file is untouched).";
});
document.getElementById("btn-logs-copy").addEventListener("click", async () => {
  const text = visibleLogLines().join("\n");
  try {
    if (!navigator.clipboard) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    if (els.logsNote)
      els.logsNote.textContent = "Copied " + visibleLogLines().length + " log line(s).";
  } catch {
    if (els.logsNote)
      els.logsNote.textContent =
        "Clipboard unavailable — select the log text and copy it manually.";
  }
});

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
