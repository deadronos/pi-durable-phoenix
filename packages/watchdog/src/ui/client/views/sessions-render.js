function createSessionsRenderer({ ui, renderAsyncState, setKv, pageSize }) {
  const { byId, element, label, sessionStateLabel } = ui;
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const numberFormat = new Intl.NumberFormat();
  const costFormat = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });

  const isText = (value) => typeof value === "string";
  const isTime = (value) => Number.isFinite(value) && Math.abs(value) <= 8.64e15;
  const nullable = (value, check) => value === null || check(value);
  const optional = (value, check) => value === undefined || check(value);
  const date = (value) => (value == null ? "—" : dateFormat.format(value));
  const sessionName = (session) => session.title || session.key;
  const quantity = (current, limit, format = numberFormat) =>
    format.format(current) + (limit == null ? "" : " / " + format.format(limit));

  function validSession(item) {
    return (
      item &&
      isText(item.key) &&
      item.key.length > 0 &&
      item.key.isWellFormed() &&
      isText(item.title) &&
      ["main", "worker", "task", "chat"].includes(item.kind) &&
      typeof item.state === "string" &&
      item.state.length > 0 &&
      [null, "awaiting-run"].includes(item.phase) &&
      nullable(item.model, (model) => model && isText(model.provider) && isText(model.modelId)) &&
      [item.parentKey, item.lastSummary, item.lastError].every((value) =>
        nullable(value, isText),
      ) &&
      isTime(item.createdAt) &&
      isTime(item.updatedAt) &&
      nullable(item.lastCompactedAt, isTime) &&
      [item.usedTokens, item.costUsd, item.turns].every(Number.isFinite) &&
      [item.budgetTokens, item.usdBudget, item.maxTurns].every((value) =>
        nullable(value, Number.isFinite),
      ) &&
      optional(item.lastActivityAt, isTime) &&
      optional(item.restartedAt, isTime) &&
      optional(item.uncertainTools, (tools) => Array.isArray(tools) && tools.every(isText)) &&
      optional(item.inFlightTools, Number.isFinite) &&
      optional(item.nudges, Number.isFinite) &&
      optional(item.wedged, (value) => typeof value === "boolean") &&
      typeof item.costKnown === "boolean"
    );
  }

  function validSnapshot(snapshot) {
    return (
      Array.isArray(snapshot?.sessions) &&
      snapshot.sessions.every(validSession) &&
      new Set(snapshot.sessions.map((session) => session.key)).size === snapshot.sessions.length
    );
  }

  function validPage(page) {
    return (
      Array.isArray(page?.entries) &&
      page.entries.length <= pageSize &&
      nullable(page.nextBefore, (value) => isText(value) && value.length > 0) &&
      page.entries.every(
        (entry) =>
          entry &&
          isText(entry.id) &&
          isText(entry.text) &&
          ["user", "assistant", "tool", "system"].includes(entry.role) &&
          ["browser", "telegram", "cron", "subagent", "unknown"].includes(entry.source) &&
          optional(entry.timestamp, isTime) &&
          optional(entry.toolName, isText),
      )
    );
  }

  function validLive(live) {
    return (
      live &&
      ["idle", "running", "waiting", "retrying", "compacting", "approval"].includes(live.status) &&
      optional(live.turn, Number.isFinite) &&
      optional(live.attempt, Number.isFinite) &&
      optional(live.retryAt, isTime) &&
      optional(live.error, isText) &&
      Array.isArray(live.tools) &&
      live.tools.every(
        (tool) =>
          tool &&
          isText(tool.name) &&
          ["pending", "running", "sleeping", "waiting", "done"].includes(tool.status) &&
          optional(tool.droppedLines, Number.isFinite),
      )
    );
  }

  // #126: the supervisor decides on activity, so show the same signal — last activity, nudges,
  // and "wedged" once a reclaim is imminent — and hand the count to the Attention summary.
  function liveness(item) {
    const parts = [];
    if (isTime(item.lastActivityAt)) {
      const minutes = Math.max(0, Math.round((Date.now() - item.lastActivityAt) / 60000));
      parts.push(
        "last activity " +
          (minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + (minutes % 60) + "m") +
          " ago",
      );
    }
    if (item.inFlightTools > 0)
      parts.push(
        item.inFlightTools + (item.inFlightTools === 1 ? " tool in flight" : " tools in flight"),
      );
    if (item.nudges > 0) parts.push("nudge " + item.nudges + "/2");
    if (item.wedged === true) parts.push("wedged");
    return parts.join(" · ");
  }

  // #118: JSON.stringify(previous) !== JSON.stringify(next) allocated a string of the whole
  // session list on every SSE event. Compare the fields the view renders instead and stop at
  // the first difference. One rendered field is not in this list on purpose: "last activity
  // 12m ago" is relative to Date.now(), so only a *stored* change can trigger a re-render —
  // a session whose only difference is the passage of time keeps its old label until the next
  // real update.
  const renderedSessionFields = [
    "title",
    "kind",
    "state",
    "phase",
    "parentKey",
    "lastSummary",
    "lastError",
    "restartedAt",
    "createdAt",
    "updatedAt",
    "lastCompactedAt",
    "usedTokens",
    "costUsd",
    "costKnown",
    "turns",
    "budgetTokens",
    "usdBudget",
    "maxTurns",
    "lastActivityAt",
    "inFlightTools",
    "nudges",
    "wedged",
  ];
  function sameSession(previous, next) {
    if (previous === next) return true;
    if (!previous || !next || previous.key !== next.key) return false;
    if (previous.model?.provider !== next.model?.provider) return false;
    if (previous.model?.modelId !== next.model?.modelId) return false;
    const previousTools = previous.uncertainTools ?? [];
    const nextTools = next.uncertainTools ?? [];
    if (
      previousTools.length !== nextTools.length ||
      previousTools.some((tool, i) => tool !== nextTools[i])
    )
      return false;
    for (const field of renderedSessionFields) {
      if (previous[field] !== next[field]) return false;
    }
    return true;
  }
  function sameSessionList(previous, next) {
    if (previous === next) return true;
    if (!previous || !next || previous.length !== next.length) return false;
    for (let index = 0; index < next.length; index += 1) {
      if (!sameSession(previous[index], next[index])) return false;
    }
    return true;
  }

  function renderDetails({ details, openChat, item, sessions, sessionByKey }) {
    details.hidden = !item;
    // #120: Sessions stays read-only, but a main/chat conversation can be opened in Chat.
    // Worker and task sessions have no chat composer, so the action is hidden for them.
    if (openChat) openChat.hidden = !item || !["main", "chat"].includes(item.kind);
    if (!item) return;
    byId("session-title").textContent = sessionName(item);
    byId("session-state").textContent = sessionStateLabel(item.state);
    const parent = sessionByKey(item.parentKey);
    const children = sessions.filter((session) => session.parentKey === item.key);
    setKv(byId("session-details"), [
      ["Session key", item.key],
      ["Kind", label(item.kind)],
      ["Parent", parent ? sessionName(parent) + " (" + parent.key + ")" : item.parentKey || "—"],
      ...(children.length ? [["Child sessions", children.map(sessionName).join(", ")]] : []),
      ["Phase", item.phase ? label(item.phase) : "—"],
      ...(isTime(item.lastActivityAt) ? [["Last activity", date(item.lastActivityAt)]] : []),
      ...(item.inFlightTools > 0 ? [["Tools in flight", String(item.inFlightTools)]] : []),
      ...(item.nudges > 0 ? [["Supervisor nudges", item.nudges + " / 2"]] : []),
      ...(item.wedged === true
        ? [["Liveness", "wedged: idle, no tool in flight, about to be reclaimed"]]
        : []),
      ["Model", item.model ? item.model.provider + " / " + item.model.modelId : "—"],
      ["Created", date(item.createdAt)],
      ["Updated", date(item.updatedAt)],
      ...(item.lastCompactedAt == null ? [] : [["Last compacted", date(item.lastCompactedAt)]]),
      ...(item.lastSummary ? [["Summary", item.lastSummary]] : []),
      ...(item.restartedAt == null ? [] : [["Resumed after restart", date(item.restartedAt)]]),
      ...(item.uncertainTools?.length
        ? [["Tool outcome unknown", item.uncertainTools.join(", ")]]
        : []),
      ...(item.lastError ? [["Session detail", item.lastError]] : []),
    ]);
    setKv(byId("session-usage"), [
      ["Tokens", quantity(item.usedTokens, item.budgetTokens)],
      [
        "Cost",
        item.costKnown
          ? quantity(item.costUsd, item.usdBudget, costFormat)
          : "Unknown" + (item.usdBudget == null ? "" : " / " + costFormat.format(item.usdBudget)),
      ],
      ...(item.kind === "main" ? [] : [["Turns", quantity(item.turns, item.maxTurns)]]),
    ]);
  }

  function renderLive({ activity, live }) {
    byId("session-live-section").hidden = !live;
    activity.textContent = "";
    if (!live) return;
    const state = live.status === "approval" ? "Awaiting approval" : label(live.status);
    const position = [state];
    if (live.turn != null) position.push("Turn " + live.turn);
    if (live.attempt != null) position.push("Attempt " + live.attempt);
    if (live.retryAt != null) position.push("Retry " + date(live.retryAt));
    activity.append(element("p", position.join(" · "), "muted"));
    if (live.error) activity.append(element("p", live.error, "session-output"));
    if (!live.tools.length) return;
    const tools = element("ul", "");
    for (const tool of live.tools) {
      const omitted = tool.droppedLines ? " · " + tool.droppedLines + " earlier lines omitted" : "";
      tools.append(element("li", tool.name + " · " + label(tool.status) + omitted));
    }
    activity.append(tools);
  }

  function renderTranscriptPage({ transcript, transcriptStatus, page, hasHistory }) {
    ui.renderSessionsTranscript(transcript, page, date);
    renderAsyncState(
      transcriptStatus,
      page?.entries.length ? "ready" : "empty",
      !page
        ? ""
        : !page.entries.length
          ? "No transcript entries."
          : hasHistory
            ? "Earlier transcript entries"
            : "Latest transcript entries",
    );
  }

  function presentFailure(target, error, fallback) {
    const message =
      error === 401
        ? "Dashboard authentication required."
        : error === 503
          ? "The session service is temporarily unavailable."
          : fallback;
    renderAsyncState(target, error === 401 ? "unauthorized" : "error", message);
  }

  return {
    sessionName,
    validSnapshot,
    validPage,
    validLive,
    liveness,
    sameSessionList,
    renderDetails,
    renderLive,
    renderTranscriptPage,
    presentFailure,
  };
}
