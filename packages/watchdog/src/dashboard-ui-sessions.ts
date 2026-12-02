import { CONTROL_UI_TRANSCRIPT_LIMIT } from "../../core/src/control-ui.ts";

export function renderDashboardSessionsClient(): string {
  return `      function createSessionsView({ apiFetch, withTokenQuery, renderAsyncState, setKv, onWedged, onOpenInChat }) {
        const baseUrl = "/api/control/v1";
        const pageSize = ${CONTROL_UI_TRANSCRIPT_LIMIT};
        const byId = (id) => document.getElementById(id);
        const search = byId("sessions-search");
        const list = byId("sessions-list");
        const listStatus = byId("sessions-status");
        const filterStatus = byId("sessions-filter-status");
        const details = byId("session-selection");
        const connection = byId("session-connection");
        const activity = byId("session-live");
        const transcript = byId("session-transcript");
        const transcriptStatus = byId("session-transcript-status");
        const older = byId("session-transcript-older");
        const newer = byId("session-transcript-newer");
        const openChat = byId("session-open-chat");
        const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
        const numberFormat = new Intl.NumberFormat();
        const costFormat = new Intl.NumberFormat(undefined, {
          style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
        });
        let active = false;
        let capabilities = null;
        let sessions = null;
        let selection = null;
        let refreshRequest = null;
        let source = null;
        let sourceUrl = null;
        let retry = null;

        const isText = (value) => typeof value === "string";
        const isTime = (value) => Number.isFinite(value) && Math.abs(value) <= 8.64e15;
        const nullable = (value, check) => value === null || check(value);
        const optional = (value, check) => value === undefined || check(value);
        const date = (value) => value == null ? "—" : dateFormat.format(value);
        const label = (value) => value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
        const element = (tag, text, className = "") => {
          const node = document.createElement(tag);
          node.textContent = text;
          node.className = className;
          return node;
        };
        const sessionName = (session) => session.title || session.key;
        const sessionByKey = (key) => sessions?.find((session) => session.key === key);
        const quantity = (current, limit, format = numberFormat) =>
          format.format(current) + (limit == null ? "" : " / " + format.format(limit));

        function validSession(item) {
          return item && isText(item.key) && item.key.length > 0 && item.key.isWellFormed() &&
            isText(item.title) &&
            ["main", "worker", "task", "chat"].includes(item.kind) &&
            ["idle", "running", "waiting", "done", "failed", "archived"].includes(item.state) &&
            [null, "awaiting-run"].includes(item.phase) &&
            nullable(item.model, (model) => model && isText(model.provider) && isText(model.modelId)) &&
            [item.parentKey, item.lastSummary, item.lastError].every((value) => nullable(value, isText)) &&
            isTime(item.createdAt) && isTime(item.updatedAt) && nullable(item.lastCompactedAt, isTime) &&
            [item.usedTokens, item.costUsd, item.turns].every(Number.isFinite) &&
            [item.budgetTokens, item.usdBudget, item.maxTurns].every((value) => nullable(value, Number.isFinite)) &&
            optional(item.lastActivityAt, isTime) && optional(item.inFlightTools, Number.isFinite) &&
            optional(item.nudges, Number.isFinite) && optional(item.wedged, (value) => typeof value === "boolean") &&
            typeof item.costKnown === "boolean";
        }

        function validSnapshot(snapshot) {
          return Array.isArray(snapshot?.sessions) && snapshot.sessions.every(validSession) &&
            new Set(snapshot.sessions.map((session) => session.key)).size === snapshot.sessions.length;
        }

        function validPage(page) {
          return Array.isArray(page?.entries) && page.entries.length <= pageSize &&
            nullable(page.nextBefore, (value) => isText(value) && value.length > 0) &&
            page.entries.every((entry) => entry && isText(entry.id) && isText(entry.text) &&
              ["user", "assistant", "tool", "system"].includes(entry.role) &&
              ["browser", "telegram", "cron", "subagent", "unknown"].includes(entry.source) &&
              optional(entry.timestamp, isTime) && optional(entry.toolName, isText));
        }

        function validLive(live) {
          return live && ["idle", "running", "waiting", "retrying", "compacting", "approval"].includes(live.status) &&
            optional(live.turn, Number.isFinite) && optional(live.attempt, Number.isFinite) &&
            optional(live.retryAt, isTime) && optional(live.error, isText) &&
            Array.isArray(live.tools) && live.tools.every((tool) => tool && isText(tool.name) &&
              ["pending", "running", "sleeping", "waiting", "done"].includes(tool.status) &&
              optional(tool.droppedLines, Number.isFinite));
        }

        // #126: the supervisor decides on activity, so show the same signal — last activity, nudges,
        // and "wedged" once a reclaim is imminent — and hand the count to the Attention summary.
        function liveness(item) {
          const parts = [];
          if (isTime(item.lastActivityAt)) {
            const minutes = Math.max(0, Math.round((Date.now() - item.lastActivityAt) / 60000));
            parts.push("last activity " + (minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + (minutes % 60) + "m") + " ago");
          }
          if (item.inFlightTools > 0) parts.push(item.inFlightTools + (item.inFlightTools === 1 ? " tool in flight" : " tools in flight"));
          if (item.nudges > 0) parts.push("nudge " + item.nudges + "/2");
          if (item.wedged === true) parts.push("wedged");
          return parts.join(" · ");
        }

        function reportWedged() {
          if (typeof onWedged !== "function") return;
          onWedged((sessions || []).filter((item) => item.wedged === true).length);
        }

        function renderList() {
          const focusKey = list.contains(document.activeElement) ? document.activeElement?.dataset.sessionKey : null;
          const terms = search.value.toLowerCase().trim().split(/\\s+/);
          const visible = (sessions || []).filter((item) => {
            const text = [item.title, item.key, item.kind, item.state, item.parentKey].join(" ").toLowerCase();
            return terms.every((term) => text.includes(term));
          });
          renderAsyncState(
            filterStatus,
            visible.length || !sessions ? "ready" : "empty",
            visible.length ? visible.length + (visible.length === 1 ? " session" : " sessions") :
              sessions?.length ? "No sessions match your search." : sessions ? "No sessions recorded." : "",
          );
          list.textContent = "";
          for (const item of visible) {
            const row = element("li", "");
            const button = element("button", sessionName(item));
            button.type = "button";
            button.dataset.sessionKey = item.key;
            button.setAttribute("aria-controls", "session-selection");
            button.setAttribute("aria-pressed", String(item.key === selection?.key));
            button.append(element("span", label(item.kind) + " · " + label(item.state), "muted"));
            const live = liveness(item);
            if (live) button.append(element("span", live, item.wedged === true ? "muted session-wedged" : "muted"));
            button.addEventListener("click", () => void select(item.key));
            row.append(button);
            list.append(row);
            if (item.key === focusKey) button.focus({ preventScroll: true });
          }
        }

        function renderDetails(item) {
          details.hidden = !item;
          // #120: Sessions stays read-only, but a main/chat conversation can be opened in Chat.
          // Worker and task sessions have no chat composer, so the action is hidden for them.
          if (openChat) openChat.hidden = !item || !["main", "chat"].includes(item.kind);
          if (!item) return;
          byId("session-title").textContent = sessionName(item);
          byId("session-state").textContent = label(item.state);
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
            ...(item.wedged === true ? [["Liveness", "wedged: idle, no tool in flight, about to be reclaimed"]] : []),
            ["Model", item.model ? item.model.provider + " / " + item.model.modelId : "—"],
            ["Created", date(item.createdAt)],
            ["Updated", date(item.updatedAt)],
            ...(item.lastCompactedAt == null ? [] : [["Last compacted", date(item.lastCompactedAt)]]),
            ...(item.lastSummary ? [["Summary", item.lastSummary]] : []),
            ...(item.lastError ? [["Failure", item.lastError]] : []),
          ]);
          setKv(byId("session-usage"), [
            ["Tokens", quantity(item.usedTokens, item.budgetTokens)],
            ["Cost", item.costKnown ? quantity(item.costUsd, item.usdBudget, costFormat) :
              "Unknown" + (item.usdBudget == null ? "" : " / " + costFormat.format(item.usdBudget))],
            ...(item.kind === "main" ? [] : [["Turns", quantity(item.turns, item.maxTurns)]]),
          ]);
        }

        function renderLive(live) {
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

        function shownPage() {
          return selection?.history.length ? selection.historical : selection?.latest;
        }

        // #118: JSON.stringify(previous) !== JSON.stringify(next) allocated a string of the whole
        // session list on every SSE event. Compare the fields the view renders instead and stop at
        // the first difference. One rendered field is not in this list on purpose: "last activity
        // 12m ago" is relative to Date.now(), so only a *stored* change can trigger a re-render —
        // a session whose only difference is the passage of time keeps its old label until the next
        // real update.
        const renderedSessionFields = [
          "title", "kind", "state", "phase", "parentKey", "lastSummary", "lastError",
          "createdAt", "updatedAt", "lastCompactedAt", "usedTokens", "costUsd", "costKnown",
          "turns", "budgetTokens", "usdBudget", "maxTurns", "lastActivityAt",
          "inFlightTools", "nudges", "wedged",
        ];
        function sameSession(previous, next) {
          if (previous === next) return true;
          if (!previous || !next || previous.key !== next.key) return false;
          if (previous.model?.provider !== next.model?.provider) return false;
          if (previous.model?.modelId !== next.model?.modelId) return false;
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

        // #118: the transcript event repeats the current page on every live turn, and serialising it
        // was the per-event cost. Entry ids are stable and the streaming assistant entry updates its
        // text in place, so compare the rendered fields — no allocation.
        function sameEntry(previous, next) {
          if (previous === next) return true;
          return Boolean(previous && next) &&
            previous.id === next.id && previous.text === next.text &&
            previous.role === next.role && previous.source === next.source &&
            previous.toolName === next.toolName && previous.timestamp === next.timestamp;
        }
        function samePage(previous, next) {
          if (previous === next) return true;
          if (!previous || !next) return false;
          if (previous.nextBefore !== next.nextBefore) return false;
          if (previous.entries.length !== next.entries.length) return false;
          for (let index = 0; index < previous.entries.length; index += 1) {
            if (!sameEntry(previous.entries[index], next.entries[index])) return false;
          }
          return true;
        }

        function renderPage() {
          const page = shownPage();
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
          renderAsyncState(transcriptStatus, page?.entries.length ? "ready" : "empty",
            !page ? "" : !page.entries.length ? "No transcript entries." :
              selection.history.length ? "Earlier transcript entries" : "Latest transcript entries");
          updatePageControls();
        }

        function updatePageControls() {
          const disabled = !capabilities?.transcriptRead || Boolean(selection?.request);
          older.disabled = disabled || !shownPage()?.nextBefore;
          newer.disabled = disabled || !selection?.history.length;
        }

        async function readJson(path, signal) {
          const response = await apiFetch(baseUrl + path, { signal });
          if (!response.ok) throw response.status;
          return response.json();
        }

        function presentFailure(target, error, fallback) {
          const message = error === 401 ? "Dashboard authentication required." :
            error === 503 ? "The session service is temporarily unavailable." : fallback;
          renderAsyncState(target, error === 401 ? "unauthorized" : "error", message);
        }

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
            const page = await readJson("/sessions/" + encodeURIComponent(current.key) + "/transcript?" + params, request.signal);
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
              presentFailure(transcriptStatus, error, error === 404 ?
                "The session transcript has expired or is unavailable." : "Unable to load the session transcript.");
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
          source = stream;
          sourceUrl = url;
          stream.onerror = () => {
            if (source !== stream) return;
            renderAsyncState(connection, "loading", "Session stream reconnecting…");
            if (stream.readyState === EventSource.CLOSED) {
              closeStream();
              retryConnection();
            }
          };
          function listen(event, handle) {
            stream.addEventListener(event, (message) => {
              if (source !== stream) return;
              let value;
              try {
                value = JSON.parse(message.data);
              } catch {
                return;
              }
              handle(value);
            });
          }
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
            if (samePage(current.latest, page)) return;
            current.latest = page;
            if (!current.history.length && !current.request) renderPage();
          });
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
            const flags = await readJson("/capabilities", request.signal);
            if (request.signal.aborted) return;
            if (!["sessionsRead", "transcriptRead", "events"].every((key) => typeof flags?.[key] === "boolean"))
              throw new Error("Invalid session capabilities");
            capabilities = flags;
            if (!flags.sessionsRead) {
              sessions = null;
              await select(undefined);
              closeStream();
              renderAsyncState(listStatus, "ready", "Session access is unavailable.");
              return;
            }
            const snapshot = await readJson("/sessions", request.signal);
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
            if (!request.signal.aborted && selection === previous && previous &&
              !previous.history.length && !previous.request && flags.transcriptRead) {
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

`;
}
