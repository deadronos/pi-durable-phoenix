function createControlUiKit({ document }) {
  const byId = (id) => document.getElementById(id);
  const element = (tag, text, className = "") => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  };
  const label = (value) => value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
  const sessionStateLabel = (state) =>
    ["idle", "running", "waiting", "done", "failed", "interrupted", "archived"].includes(state)
      ? label(state)
      : "Unknown";
  function renderChatToolCard(entry, expandToolOutput) {
    if (entry.role === "tool" && !expandToolOutput) {
      const disclosure = element("details", "");
      const lines = entry.text.split("\n").length;
      disclosure.append(
        element(
          "summary",
          "Tool output · " +
            entry.text.length +
            " chars · " +
            lines +
            (lines === 1 ? " line" : " lines"),
        ),
        element("pre", entry.text, "session-output"),
      );
      return disclosure;
    }
    return element("p", entry.text, "session-output");
  }
  function renderChatTranscript(transcript, entries, expandToolOutput, dateFormat) {
    const previousScrollTop = transcript.scrollTop;
    const previousScrollHeight = transcript.scrollHeight;
    transcript.textContent = "";
    const latest = entries.slice(-50);
    for (const entry of latest) {
      const row = element("li", "");
      const information = [label(entry.role), label(entry.source)];
      if (entry.toolName) information.push(entry.toolName);
      if (Number.isFinite(entry.timestamp)) information.push(dateFormat.format(entry.timestamp));
      row.append(element("div", information.join(" · "), "muted"));
      row.append(renderChatToolCard(entry, expandToolOutput));
      transcript.append(row);
    }
    if (!latest.length) transcript.append(element("li", "No messages yet.", "muted"));
    const distanceFromBottom = previousScrollHeight - previousScrollTop - transcript.clientHeight;
    if (previousScrollTop === 0 || distanceFromBottom < 48) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }
  function renderSessionsTranscript(transcript, page, date) {
    transcript.textContent = "";
    for (const entry of page?.entries || []) {
      const row = element("li", "");
      const information = [label(entry.role), label(entry.source)];
      if (entry.toolName) information.push(entry.toolName);
      if (entry.timestamp != null) information.push(date(entry.timestamp));
      row.append(
        element("div", information.join(" · "), "muted"),
        element("p", entry.text, "session-output"),
      );
      transcript.append(row);
    }
  }
  function sameTranscriptPage(previous, next) {
    if (previous === next) return true;
    if (!previous || !next) return false;
    if (previous.nextBefore !== next.nextBefore) return false;
    if (previous.entries.length !== next.entries.length) return false;
    for (let index = 0; index < previous.entries.length; index += 1) {
      const before = previous.entries[index];
      const after = next.entries[index];
      if (
        before !== after &&
        (!before ||
          !after ||
          before.id !== after.id ||
          before.text !== after.text ||
          before.role !== after.role ||
          before.source !== after.source ||
          before.toolName !== after.toolName ||
          before.timestamp !== after.timestamp)
      )
        return false;
    }
    return true;
  }
  async function readJson(apiFetch, baseUrl, path, signal) {
    const response = await apiFetch(baseUrl + path, { signal });
    if (!response.ok) throw response.status;
    return response.json();
  }
  function openEventStream(
    stream,
    isCurrent,
    onError,
    onEvent,
    { ignoreHandlerErrors = false } = {},
  ) {
    stream.onerror = () => {
      if (isCurrent(stream)) onError(stream);
    };
    const listen = (event, handle) => {
      stream.addEventListener(event, (message) => {
        if (!isCurrent(stream)) return;
        let value;
        try {
          value = JSON.parse(message.data);
        } catch {
          /* ignore malformed frames */
          return;
        }
        if (!ignoreHandlerErrors) {
          handle(value);
          return;
        }
        try {
          handle(value);
        } catch {
          /* Chat ignores frames its renderer cannot handle. */
        }
      });
    };
    onEvent(listen);
    return stream;
  }
  return {
    byId,
    element,
    label,
    sessionStateLabel,
    readJson,
    openEventStream,
    renderChatTranscript,
    renderSessionsTranscript,
    sameTranscriptPage,
  };
}
