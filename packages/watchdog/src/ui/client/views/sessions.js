function createSessionsView({
  ui,
  apiFetch,
  withTokenQuery,
  renderAsyncState,
  setKv,
  onWedged,
  onOpenInChat,
}) {
  const baseUrl = "/api/control/v1";
  const pageSize = 50;
  const { byId, element, label, sessionStateLabel, readJson, openEventStream } = ui;
  const {
    sessionName,
    validSnapshot,
    validPage,
    validLive,
    liveness,
    sameSessionList,
    renderDetails: renderSessionDetails,
    renderLive: renderSessionLive,
    renderTranscriptPage,
    presentFailure,
  } = createSessionsRenderer({ ui, renderAsyncState, setKv, pageSize });
  // `checkJs` cannot know which element type an id maps to, so the lookups whose subtype matters
  // (`.value`, `.disabled`) declare it once, here.
  const search = /** @type {HTMLInputElement} */ (byId("sessions-search"));
  const list = byId("sessions-list");
  const listStatus = byId("sessions-status");
  const filterStatus = byId("sessions-filter-status");
  const details = byId("session-selection");
  const connection = byId("session-connection");
  const activity = byId("session-live");
  const transcript = byId("session-transcript");
  const transcriptStatus = byId("session-transcript-status");
  const older = /** @type {HTMLButtonElement} */ (byId("session-transcript-older"));
  const newer = /** @type {HTMLButtonElement} */ (byId("session-transcript-newer"));
  const openChat = byId("session-open-chat");
  let active = false;
  let capabilities = null;
  let sessions = null;
  let selection = null;
  let refreshRequest = null;
  let source = null;
  let sourceUrl = null;
  let retry = null;

  const sessionByKey = (key) => sessions?.find((session) => session.key === key);

  function reportWedged() {
    if (typeof onWedged !== "function") return;
    onWedged((sessions || []).filter((item) => item.wedged === true).length);
  }

  function renderList() {
    const focused = /** @type {HTMLElement | null} */ (document.activeElement);
    const focusKey = list.contains(focused) ? focused?.dataset.sessionKey : null;
    const terms = search.value.toLowerCase().trim().split(/\s+/);
    const visible = (sessions || []).filter((item) => {
      const text = [item.title, item.key, item.kind, item.state, item.parentKey]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => text.includes(term));
    });
    renderAsyncState(
      filterStatus,
      visible.length || !sessions ? "ready" : "empty",
      visible.length
        ? visible.length + (visible.length === 1 ? " session" : " sessions")
        : sessions?.length
          ? "No sessions match your search."
          : sessions
            ? "No sessions recorded."
            : "",
    );
    list.textContent = "";
    for (const item of visible) {
      const row = element("li", "");
      const button = element("button", sessionName(item));
      button.type = "button";
      button.dataset.sessionKey = item.key;
      button.setAttribute("aria-controls", "session-selection");
      button.setAttribute("aria-pressed", String(item.key === selection?.key));
      button.append(
        element("span", label(item.kind) + " · " + sessionStateLabel(item.state), "muted"),
      );
      const live = liveness(item);
      if (live)
        button.append(
          element("span", live, item.wedged === true ? "muted session-wedged" : "muted"),
        );
      button.addEventListener("click", () => void select(item.key));
      row.append(button);
      list.append(row);
      if (item.key === focusKey) button.focus({ preventScroll: true });
    }
  }

  const renderDetails = (item) =>
    renderSessionDetails({ details, openChat, item, sessions, sessionByKey });

  const renderLive = (live) => renderSessionLive({ activity, live });

  function shownPage() {
    return selection?.history.length ? selection.historical : selection?.latest;
  }

  function renderPage() {
    renderTranscriptPage({
      transcript,
      transcriptStatus,
      page: shownPage(),
      hasHistory: Boolean(selection?.history.length),
    });
    updatePageControls();
  }

  function updatePageControls() {
    const disabled = !capabilities?.transcriptRead || Boolean(selection?.request);
    older.disabled = disabled || !shownPage()?.nextBefore;
    newer.disabled = disabled || !selection?.history.length;
  }

  const readControlJson = (path, signal) => readJson(apiFetch, baseUrl, path, signal);

  async function loadPage(history) {
    const current = selection;
    if (!current || !capabilities?.transcriptRead) return;
    if (current.request) current.request.abort();
    const request = new AbortController();
    current.request = request;
    const previousLatest = current.latest;
    const before = history.at(-1);
    const params = new URLSearchParams({ limit: String(pageSize) });
    if (before) params.set("before", before);
    updatePageControls();
    renderAsyncState(transcriptStatus, "loading", "Loading transcript…");
    try {
      const page = await readControlJson(
        "/sessions/" + encodeURIComponent(current.key) + "/transcript?" + params,
        request.signal,
      );
      if (request.signal.aborted) return;
      if (!validPage(page)) throw new Error("Invalid transcript page");
      if (before) {
        current.historical = page;
      } else if (current.latest === previousLatest) {
        current.latest = page;
      }
      current.history = history;
      current.request = null;
      renderPage();
    } catch (error) {
      if (request.signal.aborted) return;
      current.request = null;
      updatePageControls();
      if (!before && current.latest !== previousLatest) {
        renderPage();
      } else {
        presentFailure(
          transcriptStatus,
          error,
          error === 404
            ? "The session transcript has expired or is unavailable."
            : "Unable to load the session transcript.",
        );
      }
    }
  }

  function closeStream() {
    clearTimeout(retry);
    retry = null;
    source?.close();
    source = null;
    sourceUrl = null;
  }

  function retryConnection() {
    if (retry !== null) return;
    retry = setTimeout(() => {
      retry = null;
      if (active) void refresh();
    }, 3000);
  }

  function connect() {
    if (!active || !selection) return;
    if (!capabilities?.events) {
      closeStream();
      renderAsyncState(connection, "ready", "Live activity unavailable. Refresh to see updates.");
      return;
    }
    const current = selection;
    const url = withTokenQuery(baseUrl + "/events?session=" + encodeURIComponent(current.key));
    if (source && sourceUrl === url) return;
    closeStream();
    renderAsyncState(connection, "loading", "Connecting to session activity…");
    const stream = new EventSource(url);
    openEventStream(
      stream,
      (candidate) => source === candidate,
      (currentStream) => {
        renderAsyncState(connection, "loading", "Session stream reconnecting…");
        if (currentStream.readyState === EventSource.CLOSED) {
          closeStream();
          retryConnection();
        }
      },
      (listen) => {
        listen("snapshot", (snapshot) => {
          if (!validSnapshot(snapshot)) return;
          void applySnapshot(snapshot);
          if (source === stream) renderAsyncState(connection, "ready", "Live");
        });
        listen("session", (update) => {
          if (update?.key === current.key && validLive(update.live)) renderLive(update.live);
        });
        listen("transcript", (page) => {
          if (!capabilities.transcriptRead || !validPage(page)) return;
          if (ui.sameTranscriptPage(current.latest, page)) return;
          current.latest = page;
          if (!current.history.length && !current.request) renderPage();
        });
      },
    );
    source = stream;
    sourceUrl = url;
  }

  async function select(key) {
    if (key === selection?.key) return;
    selection?.request?.abort();
    closeStream();
    const item = sessionByKey(key);
    selection = item ? { key, history: [], historical: null, latest: null, request: null } : null;
    renderList();
    renderDetails(item);
    renderLive(null);
    renderPage();
    if (!selection) return;
    if (!capabilities?.transcriptRead) {
      renderAsyncState(transcriptStatus, "ready", "Transcript access is unavailable.");
    }
    const load = loadPage([]);
    connect();
    await load;
  }

  async function applySnapshot(snapshot) {
    const changed = !sameSessionList(sessions, snapshot.sessions);
    if (!changed) return;
    sessions = snapshot.sessions;
    reportWedged();
    const current = sessionByKey(selection?.key);
    if (!current && sessions.length) {
      const first = sessions.find((session) => session.kind === "main") || sessions[0];
      await select(first.key);
    } else if (!current && selection) {
      await select(undefined);
    } else {
      renderList();
      renderDetails(current);
    }
  }

  async function refresh() {
    if (!active) return;
    clearTimeout(retry);
    retry = null;
    refreshRequest?.abort();
    const request = new AbortController();
    refreshRequest = request;
    const previousSessions = sessions;
    renderAsyncState(listStatus, "loading", "Loading sessions…");
    try {
      const flags = await readControlJson("/capabilities", request.signal);
      if (request.signal.aborted) return;
      if (
        !["sessionsRead", "transcriptRead", "events"].every(
          (key) => typeof flags?.[key] === "boolean",
        )
      )
        throw new Error("Invalid session capabilities");
      capabilities = flags;
      if (!flags.sessionsRead) {
        sessions = null;
        await select(undefined);
        closeStream();
        renderAsyncState(listStatus, "ready", "Session access is unavailable.");
        return;
      }
      const snapshot = await readControlJson("/sessions", request.signal);
      if (request.signal.aborted) return;
      if (!validSnapshot(snapshot)) throw new Error("Invalid session list");
      const previous = selection;
      const apply = previousSessions === sessions ? applySnapshot(snapshot) : null;
      renderAsyncState(listStatus, "ready", "");
      if (!flags.transcriptRead && selection) {
        selection.request?.abort();
        selection.request = null;
        updatePageControls();
        renderAsyncState(transcriptStatus, "ready", "Transcript access is unavailable.");
      }
      connect();
      await apply;
      if (
        !request.signal.aborted &&
        selection === previous &&
        previous &&
        !previous.history.length &&
        !previous.request &&
        flags.transcriptRead
      ) {
        await loadPage([]);
      }
    } catch (error) {
      if (request.signal.aborted) return;
      presentFailure(listStatus, error, "Unable to load sessions.");
      if (error === 401) {
        closeStream();
        if (selection) presentFailure(connection, error, "");
      } else if (!source) retryConnection();
    }
  }

  async function setActive(next) {
    if (next === active) return;
    active = next;
    if (active) {
      await refresh();
    } else {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      refreshRequest?.abort();
      if (selection?.request) {
        selection.request.abort();
        selection.request = null;
        renderPage();
      }
      closeStream();
    }
  }

  // #118: typing rebuilt the whole session list on every keystroke. One render 150 ms after the
  // last keystroke is the same output with a fraction of the work.
  const SEARCH_DEBOUNCE_MS = 150;
  let searchTimer = null;
  function scheduleRenderList() {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      renderList();
    }, SEARCH_DEBOUNCE_MS);
  }

  search.addEventListener("input", scheduleRenderList);
  byId("sessions-refresh").addEventListener("click", () => void refresh());
  if (openChat) {
    openChat.addEventListener("click", () => {
      if (selection && typeof onOpenInChat === "function") onOpenInChat(selection.key);
    });
  }
  older.addEventListener("click", () => {
    const before = shownPage()?.nextBefore;
    if (before) void loadPage([...selection.history, before]);
  });
  newer.addEventListener("click", () => {
    if (selection.history.length === 1 && selection.latest) {
      selection.history = [];
      selection.historical = null;
      renderPage();
    } else {
      void loadPage(selection.history.slice(0, -1));
    }
  });
  return { setActive, refresh };
}
