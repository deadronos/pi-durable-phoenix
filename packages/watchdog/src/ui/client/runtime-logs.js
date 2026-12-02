let logLines = [];
// What the <pre> currently shows, in order, plus the lines waiting for the next frame. Keeping
// the rendered list is what lets an update append instead of rebuilding (#118).
let renderedLogLines = [];
let logRenderPending = false;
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
