function createChatView({ apiFetch, withTokenQuery, renderAsyncState, presets }) {
  const baseUrl = "/api/control/v1";
  const DRAFT_STORAGE_KEY = "phoenix_control_ui_chat_drafts_v1";
  const MAIN_KEY = "agent:main:main";
  const byId = (id) => document.getElementById(id);
  // `checkJs` cannot know which element type an id maps to, so the lookups whose subtype matters
  // (`.value`, `.disabled`, `<dialog>`) declare it once, here.
  const select = /** @type {HTMLSelectElement} */ (byId("chat-session-select"));
  const newButton = byId("chat-new-session");
  const refreshButton = byId("chat-refresh");
  const status = byId("chat-status");
  const connection = byId("chat-connection");
  const transcript = byId("chat-transcript");
  const live = byId("chat-live");
  const form = byId("chat-composer");
  const input = /** @type {HTMLInputElement} */ (byId("chat-input"));
  const sendButton = /** @type {HTMLButtonElement} */ (byId("chat-send"));
  const steerButton = /** @type {HTMLButtonElement} */ (byId("chat-steer"));
  const stopButton = /** @type {HTMLButtonElement} */ (byId("chat-stop"));
  const compactButton = /** @type {HTMLButtonElement} */ (byId("chat-compact"));
  const approveButton = /** @type {HTMLButtonElement} */ (byId("chat-approve"));
  const denyButton = /** @type {HTMLButtonElement} */ (byId("chat-deny"));
  const draftNote = byId("chat-draft-note");
  const capabilityNote = byId("chat-capability-note");
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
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
  const isText = (value) => typeof value === "string";
  let active = false;
  let capabilities = null;
  let sessions = [];
  let key = null;
  let entries = [];
  let pendingApproval = null;
  let source = null;
  let sourceUrl = null;
  let retry = null;
  let request = null;
  let busy = false;
  let lastControls = { connected: false, canApprove: false };
  let draftKey = null;

  const chatDefaults = () => presets();
  const sessionName = (session) =>
    session.key === MAIN_KEY ? "Shared Main" : session.title || session.key;

  function validSession(item) {
    return (
      item &&
      isText(item.key) &&
      ["main", "chat"].includes(item.kind) &&
      isText(item.title) &&
      typeof item.state === "string" &&
      item.state.length > 0
    );
  }

  function validPage(page) {
    return (
      Array.isArray(page?.entries) &&
      page.entries.every(
        (entry) =>
          entry &&
          isText(entry.id) &&
          isText(entry.text) &&
          ["user", "assistant", "tool", "system"].includes(entry.role) &&
          ["browser", "telegram", "cron", "subagent", "unknown"].includes(entry.source) &&
          (entry.toolName === undefined || isText(entry.toolName)),
      )
    );
  }

  function validLive(value) {
    return (
      value &&
      ["idle", "running", "waiting", "retrying", "compacting", "approval"].includes(value.status) &&
      Array.isArray(value.tools) &&
      Array.isArray(value.approvals || [])
    );
  }

  function readDrafts() {
    try {
      const stored = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || "{}");
      return stored && typeof stored === "object" ? stored : {};
    } catch {
      return {};
    }
  }

  function readDraft(sessionKey) {
    const draft = readDrafts()[sessionKey];
    return draft && isText(draft.text) && isText(draft.requestId) ? draft : null;
  }

  function writeDraft(sessionKey, draft) {
    if (!chatDefaults().preserveDrafts) return;
    const drafts = readDrafts();
    drafts[sessionKey] = draft;
    try {
      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      /* storage is presentation-only */
    }
  }

  function clearDraft(sessionKey) {
    const drafts = readDrafts();
    delete drafts[sessionKey];
    try {
      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      /* storage is presentation-only */
    }
  }

  function newRequestId() {
    const random =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : String(Date.now()) + Math.random().toString(16).slice(2);
    return "web:" + random;
  }

  // #120: drafts are per session and were only restored on the first activation, before a
  // session had even been chosen. Restore whenever the selected conversation changes.
  function syncDraft() {
    if (!key) {
      input.value = "";
      draftNote.textContent = "";
      draftKey = null;
      return;
    }
    if (key === draftKey) return;
    draftKey = key;
    const draft = chatDefaults().preserveDrafts ? readDraft(key) : null;
    input.value = draft ? draft.text : "";
    draftNote.textContent = draft ? "Draft restored" : "";
  }

  function renderSessions() {
    const visible = sessions.filter(validSession);
    select.textContent = "";
    for (const session of visible) {
      const option = element(
        "option",
        sessionName(session) + " · " + sessionStateLabel(session.state),
      );
      option.value = session.key;
      select.append(option);
    }
    select.value = key || MAIN_KEY;
    byId("chat-scope").textContent = key === MAIN_KEY ? "Shared Main" : "Independent chat";
  }

  // #120: a collapsed tool card used to render an empty <details> next to a 160-char
  // teaser, so the triangle opened nothing. The disclosure now carries the whole output.
  function renderTranscript() {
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
      if (entry.role === "tool" && !chatDefaults().expandToolOutput) {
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
        row.append(disclosure);
      } else {
        row.append(element("p", entry.text, "session-output"));
      }
      transcript.append(row);
    }
    if (!latest.length) transcript.append(element("li", "No messages yet.", "muted"));
    // #120: keep the newest message in view — but only when the reader is already at the
    // bottom. Scrolling up to read history while a reply streams in must not yank them back
    // (#121 review).
    const distanceFromBottom = previousScrollHeight - previousScrollTop - transcript.clientHeight;
    if (previousScrollTop === 0 || distanceFromBottom < 48) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }

  function renderLive(value) {
    live.textContent = "";
    pendingApproval = null;
    if (!value) {
      renderControls(false, false);
      return;
    }
    const position = [value.status === "approval" ? "Awaiting approval" : label(value.status)];
    if (value.turn != null) position.push("Turn " + value.turn);
    if (value.attempt != null) position.push("Attempt " + value.attempt);
    if (value.retryAt != null) position.push("Retry " + dateFormat.format(value.retryAt));
    live.append(element("p", position.join(" · "), "muted"));
    if (value.error) live.append(element("p", value.error, "session-output"));
    if (chatDefaults().showToolActivity && value.tools.length) {
      const tools = element("ul", "");
      for (const tool of value.tools.slice(0, 20)) {
        tools.append(element("li", tool.name + " · " + label(tool.status), "muted"));
      }
      live.append(tools);
    }
    // #120: show every pending approval, not just the first. Each row carries its own
    // decision buttons; the toolbar pair stays wired to the oldest one for convenience.
    const approvals = Array.isArray(value.approvals) ? value.approvals : [];
    if (approvals.length) {
      const list = element("ul", "", "approval-list");
      for (const approval of approvals) {
        const row = element(
          "li",
          "Approval needed · " + approval.toolName + " · " + approval.summary,
          "session-output",
        );
        const allow = element("button", "Approve");
        allow.type = "button";
        allow.addEventListener("click", () => void decide(true, approval.requestId));
        const deny = element("button", "Deny");
        deny.type = "button";
        deny.addEventListener("click", () => void decide(false, approval.requestId));
        row.append(allow, deny);
        list.append(row);
      }
      live.append(list);
      pendingApproval = approvals[0].requestId;
    }
    renderControls(true, value.status === "approval" && Boolean(pendingApproval));
  }

  function renderControls(connected, canApprove) {
    lastControls = { connected, canApprove };
    const flags = capabilities || {};
    // #120: one in-flight mutation at a time — a double click must not queue two prompts.
    sendButton.disabled = busy || !active || !flags.prompts || !connected;
    steerButton.disabled = busy || !active || !flags.steer || !connected;
    stopButton.disabled = busy || !active || !flags.cancel || !connected;
    compactButton.disabled = busy || !active || !flags.compact || !connected;
    approveButton.disabled = busy || !active || !flags.approvals || !canApprove;
    denyButton.disabled = busy || !active || !flags.approvals || !canApprove;
    if (form) form.setAttribute("aria-busy", String(busy));
  }

  function setBusy(next) {
    busy = next;
    renderControls(lastControls.connected, lastControls.canApprove);
  }

  async function readJson(path, signal) {
    const response = await apiFetch(baseUrl + path, { signal });
    if (!response.ok) throw response.status;
    return response.json();
  }

  async function loadTranscript(signal) {
    if (!key) return;
    const page = await readJson(
      "/sessions/" + encodeURIComponent(key) + "/transcript?limit=50",
      signal,
    );
    if (!validPage(page)) throw new Error("Invalid transcript page");
    entries = page.entries;
    renderTranscript();
  }

  async function refresh() {
    if (!active) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    renderAsyncState(status, "loading", "Checking chat capabilities…");
    try {
      const flags = await readJson("/capabilities", controller.signal);
      if (controller.signal.aborted) return;
      if (!flags || typeof flags.prompts !== "boolean") throw new Error("Invalid capabilities");
      capabilities = flags;
      capabilityNote.hidden = Boolean(flags.prompts);
      form.hidden = !flags.prompts;
      if (!flags.prompts) {
        renderAsyncState(
          status,
          "ready",
          "Chat needs the agent control adapter. Sessions remain read-only.",
        );
        return;
      }
      renderAsyncState(connection, "loading", "Loading conversations…");
      const snapshot = await readJson("/sessions", controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(snapshot?.sessions)) throw new Error("Invalid session list");
      sessions = snapshot.sessions;
      const known = sessions.filter(validSession);
      if (!known.some((session) => session.key === key)) {
        const preferIndependent = chatDefaults().defaultChatScope === "independent";
        const independent = known.find((session) => session.kind === "chat");
        const sharedMain = known.find((session) => session.key === MAIN_KEY);
        key =
          (preferIndependent ? independent || sharedMain : sharedMain || independent)?.key ||
          known[0]?.key ||
          null;
      }
      renderSessions();
      if (!key) {
        renderAsyncState(status, "ready", "No conversations available.");
        return;
      }
      // #120: defaultChatScope was an unwired Settings toggle; it now picks the landing
      // conversation instead of always forcing Shared Main.
      syncDraft();
      await loadTranscript(controller.signal);
      connect();
      renderAsyncState(status, "ready", sessionName({ key, title: "" }) + " ready");
    } catch (error) {
      if (controller.signal.aborted) return;
      renderAsyncState(
        status,
        error === 401 ? "unauthorized" : "error",
        error === 401
          ? "Dashboard authentication required."
          : error === 503
            ? "The agent control adapter is unavailable."
            : "Unable to load chat.",
      );
    } finally {
      if (request === controller) request = null;
    }
  }

  function closeStream() {
    clearTimeout(retry);
    retry = null;
    source?.close();
    source = null;
    sourceUrl = null;
  }

  function connect() {
    if (!active || !key || !capabilities?.events) return;
    const url = withTokenQuery(baseUrl + "/events?session=" + encodeURIComponent(key));
    if (source && sourceUrl === url) return;
    closeStream();
    renderAsyncState(connection, "loading", "Connecting…");
    const stream = new EventSource(url);
    source = stream;
    sourceUrl = url;
    stream.onerror = () => {
      if (source !== stream) return;
      renderAsyncState(connection, "loading", "Live connection lost. Reconnecting…");
      if (stream.readyState === EventSource.CLOSED) {
        closeStream();
        retry = setTimeout(() => {
          retry = null;
          if (active) void refresh();
        }, 3000);
      }
    };
    const listen = (event, handle) => {
      stream.addEventListener(event, (message) => {
        if (source !== stream) return;
        try {
          handle(JSON.parse(message.data));
        } catch {
          /* ignore malformed frames */
        }
      });
    };
    listen("snapshot", (snapshot) => {
      if (!Array.isArray(snapshot?.sessions)) return;
      sessions = snapshot.sessions;
      renderSessions();
      renderAsyncState(connection, "ready", "Live");
    });
    listen("session", (update) => {
      if (update?.key !== key || !validLive(update.live)) return;
      renderLive(update.live);
    });
    listen("transcript", (page) => {
      if (!validPage(page) || !page.entries.length) return;
      entries = page.entries;
      renderTranscript();
    });
  }

  async function mutate(path, body, done) {
    if (!key || busy) return undefined;
    setBusy(true);
    renderAsyncState(status, "loading", "Sending…");
    let result;
    try {
      const response = await apiFetch(baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      result = await response.json().catch(() => ({}));
      if (!response.ok) throw response.status;
      renderAsyncState(status, "ready", done);
      return result;
    } catch (error) {
      renderAsyncState(
        status,
        error === 401 ? "unauthorized" : "error",
        error === 401
          ? "Dashboard authentication required."
          : error === 404
            ? "That conversation is no longer available."
            : error === 409
              ? result?.error || "The agent rejected that action."
              : "The action could not be delivered.",
      );
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function send(mode) {
    if (busy) return;
    const text = input.value.trim();
    if (!key || !text) return;
    const existing = readDraft(key);
    const requestId = existing?.requestId || newRequestId();
    writeDraft(key, { text, requestId });
    const path =
      mode === "steer"
        ? "/sessions/" + encodeURIComponent(key) + "/actions/steer"
        : "/sessions/" + encodeURIComponent(key) + "/prompt";
    const result = await mutate(
      path,
      { requestId, text, mode: mode === "steer" ? "steer" : "followUp" },
      mode === "steer" ? "Steer queued" : "Queued for " + sessionName({ key, title: "" }),
    );
    if (result) {
      input.value = "";
      clearDraft(key);
      draftNote.textContent = "";
    }
  }

  select.addEventListener("change", () => {
    key = select.value;
    entries = [];
    renderTranscript();
    renderLive(null);
    syncDraft();
    closeStream();
    void loadTranscript()
      .then(() => connect())
      .catch(() => renderAsyncState(status, "error", "Unable to load that conversation."));
  });
  // #120: the blocking browser prompt() cannot be styled or dismissed by keyboard in every
  // browser; new conversations use a real modal dialog.
  const newChatDialog = /** @type {HTMLDialogElement} */ (byId("new-chat-dialog"));
  const newChatName = /** @type {HTMLInputElement} */ (byId("new-chat-name"));
  function openNewChatDialog() {
    if (!newChatDialog) return;
    if (newChatName) newChatName.value = "";
    newChatDialog.returnValue = "";
    newChatDialog.showModal();
    if (newChatName) newChatName.focus();
  }
  async function createConversation(title) {
    const response = await apiFetch(baseUrl + "/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(isText(title) && title.trim() ? { title: title.trim() } : {}),
    });
    const session = await response.json().catch(() => null);
    if (!response.ok || !isText(session?.key)) {
      renderAsyncState(status, "error", "The conversation could not be created.");
      return;
    }
    await refresh();
    key = session.key;
    draftKey = null;
    renderSessions();
    syncDraft();
    await loadTranscript();
    connect();
    input.focus();
  }
  newButton.addEventListener("click", openNewChatDialog);
  if (newChatDialog) {
    newChatDialog.addEventListener("close", () => {
      const result = newChatDialog.returnValue;
      newChatDialog.returnValue = "";
      if (result !== "create") return;
      void createConversation(newChatName ? newChatName.value : "");
    });
  }
  refreshButton.addEventListener("click", () => void refresh());
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void send("followUp");
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || !chatDefaults().enterSends) return;
    event.preventDefault();
    void send("followUp");
  });
  input.addEventListener("input", () => {
    if (!key) return;
    draftNote.textContent = input.value ? "Draft saved" : "";
    if (input.value)
      writeDraft(key, {
        text: input.value,
        requestId: readDraft(key)?.requestId || newRequestId(),
      });
    else clearDraft(key);
  });
  steerButton.addEventListener("click", () => void send("steer"));
  stopButton.addEventListener(
    "click",
    () =>
      void mutate(
        "/sessions/" + encodeURIComponent(key) + "/actions/abort",
        { action: "abort" },
        "Stop requested",
      ),
  );
  compactButton.addEventListener(
    "click",
    () =>
      void mutate(
        "/sessions/" + encodeURIComponent(key) + "/actions/compact",
        { action: "compact" },
        "Compaction requested",
      ),
  );
  function decide(allow, requestId) {
    const target = requestId || pendingApproval;
    if (!target || busy) return;
    void mutate(
      "/approvals/" + encodeURIComponent(target),
      { allow, actor: "control-ui" },
      allow ? "Approved" : "Denied",
    );
  }
  approveButton.addEventListener("click", () => decide(true, pendingApproval));
  denyButton.addEventListener("click", () => decide(false, pendingApproval));

  async function selectConversation(nextKey) {
    if (!isText(nextKey) || nextKey === key) return;
    key = nextKey;
    entries = [];
    renderSessions();
    renderTranscript();
    renderLive(null);
    syncDraft();
    closeStream();
    await loadTranscript()
      .then(() => connect())
      .catch(() => renderAsyncState(status, "error", "Unable to load that conversation."));
  }

  async function setActive(next) {
    if (next === active) return;
    active = next;
    if (!active) {
      request?.abort();
      request = null;
      closeStream();
      renderControls(false, false);
      return;
    }
    await refresh();
  }

  renderControls(false, false);
  return { setActive, refresh, select: selectConversation };
}
