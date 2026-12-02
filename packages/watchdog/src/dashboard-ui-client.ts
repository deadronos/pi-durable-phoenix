import { renderDashboardSessionsClient } from "./dashboard-ui-sessions.ts";

export function renderDashboardClient(): string {
  return `      const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
      const PREFERENCE_VERSION = 1;
      const WORKSPACE_MODES = ["expanded", "compact", "focus"];
      const THEMES = ["ember", "bone", "graphite"];
      const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
      const COLLAPSIBLE_PANELS = [
        "blue-slot",
        "green-slot",
        "runtime-pulse",
        "attention",
        "usage",
        "backups",
        "audit",
      ];
      const ROUTES = ["overview", "chat", "sessions", "runtime", "settings"];

      // #120: only preferences that the client actually reads are offered in Settings. A toggle
      // that is never consulted is worse than no toggle at all.
      function defaultChatDefaults() {
        return {
          showToolActivity: true,
          expandToolOutput: false,
          preserveDrafts: true,
          enterSends: true,
          defaultLanding: "overview",
          defaultChatScope: "shared-main",
        };
      }

      function defaultPreferences() {
        return {
          version: PREFERENCE_VERSION,
          theme: "ember",
          mode: "expanded",
          collapsedRegions: [],
          collapsedPanels: [],
          chatDefaults: defaultChatDefaults(),
        };
      }

      function normalizedStrings(value) {
        if (!Array.isArray(value)) return [];
        return Array.from(new Set(value.filter((item) => typeof item === "string")));
      }

      const WORKSPACE_PRESETS = {
        expanded: [],
        compact: ["context-rail", "runtime-inspector"],
        focus: [...COLLAPSIBLE_REGIONS],
      };

      function regionsForWorkspaceMode(mode) {
        return [...(WORKSPACE_PRESETS[mode] || WORKSPACE_PRESETS.expanded)];
      }

      // #120: collapsedRegions is the source of truth and every region collapses on its own.
      // The named workspace modes are shortcuts that write a preset; a manual toggle never snaps
      // back to the nearest preset (which used to reopen primary-rail and re-collapse the
      // inspector). A combination that matches no preset is simply reported as "custom".
      function workspaceModeForRegions(regions) {
        const collapsed = new Set(regions);
        for (const mode of WORKSPACE_MODES) {
          const preset = WORKSPACE_PRESETS[mode];
          if (preset.length === collapsed.size && preset.every((region) => collapsed.has(region))) {
            return mode;
          }
        }
        return "custom";
      }

      function normalizeCollapsedRegions(regions) {
        const collapsed = new Set(normalizedStrings(regions));
        return COLLAPSIBLE_REGIONS.filter((region) => collapsed.has(region));
      }

      function renderAsyncState(target, state, safeMessage, options = {}) {
        if (!target) return;
        target.dataset.asyncState = state;
        target.setAttribute("aria-busy", String(state === "loading"));
        // #120: a single assertive announcement is enough. quiet keeps secondary panels from
        // shouting the same failure six times at a screen reader.
        const assertive = !options.quiet && (state === "error" || state === "unauthorized");
        target.setAttribute("role", assertive ? "alert" : "status");
        target.setAttribute("aria-live", assertive ? "assertive" : "polite");
        target.textContent = safeMessage;
      }

      function loadPreferences() {
        const defaults = defaultPreferences();
        try {
          const stored = localStorage.getItem(PREFERENCE_STORAGE_KEY);
          if (!stored) return defaults;
          const parsed = JSON.parse(stored);
          if (!parsed || typeof parsed !== "object" || parsed.version !== PREFERENCE_VERSION) {
            return defaults;
          }
          const storedChat =
            parsed.chatDefaults && typeof parsed.chatDefaults === "object"
              ? parsed.chatDefaults
              : {};
          const chatDefaults = {
            showToolActivity:
              typeof storedChat.showToolActivity === "boolean"
                ? storedChat.showToolActivity
                : defaults.chatDefaults.showToolActivity,
            expandToolOutput:
              typeof storedChat.expandToolOutput === "boolean"
                ? storedChat.expandToolOutput
                : defaults.chatDefaults.expandToolOutput,
            preserveDrafts:
              typeof storedChat.preserveDrafts === "boolean"
                ? storedChat.preserveDrafts
                : defaults.chatDefaults.preserveDrafts,
            enterSends:
              typeof storedChat.enterSends === "boolean"
                ? storedChat.enterSends
                : defaults.chatDefaults.enterSends,
            defaultLanding: ["overview", "chat", "sessions", "runtime"].includes(
              storedChat.defaultLanding,
            )
              ? storedChat.defaultLanding
              : defaults.chatDefaults.defaultLanding,
            defaultChatScope: ["shared-main", "independent"].includes(
              storedChat.defaultChatScope,
            )
              ? storedChat.defaultChatScope
              : defaults.chatDefaults.defaultChatScope,
          };
          // Older builds persisted a mode alongside the regions. Regions win; mode is only
          // used to reconstruct them when the stored object has no collapsedRegions array.
          const storedMode = WORKSPACE_MODES.includes(parsed.mode) ? parsed.mode : defaults.mode;
          const requestedRegions = Array.isArray(parsed.collapsedRegions)
            ? normalizeCollapsedRegions(parsed.collapsedRegions)
            : regionsForWorkspaceMode(storedMode);
          return {
            version: PREFERENCE_VERSION,
            theme: THEMES.includes(parsed.theme) ? parsed.theme : defaults.theme,
            mode: workspaceModeForRegions(requestedRegions),
            collapsedRegions: requestedRegions,
            collapsedPanels: normalizedStrings(parsed.collapsedPanels).filter((panel) =>
              COLLAPSIBLE_PANELS.includes(panel),
            ),
            chatDefaults,
          };
        } catch {
          return defaults;
        }
      }

      let preferences = loadPreferences();
      let mobileOpenRegion = null;
      let mobileReturnFocus = null;
      const primarySheetQuery = window.matchMedia("(max-width: 760px)");
      const secondarySheetQuery = window.matchMedia("(max-width: 1100px)");

      function savePreferences() {
        try {
          localStorage.setItem(PREFERENCE_STORAGE_KEY, JSON.stringify(preferences));
        } catch {
          // The active controls still work when browser storage is unavailable.
        }
      }

      function applyPreferences() {
        const shell = document.getElementById("control-ui-shell");
        if (!shell) return;
        document.documentElement.dataset.theme = preferences.theme;
        shell.dataset.theme = preferences.theme;
        shell.dataset.workspaceMode = preferences.mode;
        shell.dataset.collapsedRegions = preferences.collapsedRegions.join(" ");
        shell.dataset.mobileOpenRegion = mobileOpenRegion || "";

        for (const mode of WORKSPACE_MODES) {
          for (const control of document.querySelectorAll('button[data-workspace-mode="' + mode + '"]')) {
            control.setAttribute("aria-pressed", String(preferences.mode === mode));
          }
        }

        for (const theme of THEMES) {
          for (const control of document.querySelectorAll('button[data-theme="' + theme + '"]')) {
            control.setAttribute("aria-pressed", String(preferences.theme === theme));
          }
        }

        for (const region of COLLAPSIBLE_REGIONS) {
          const collapsedByPreference = preferences.collapsedRegions.includes(region);
          const usesMobileSheet = regionUsesMobileSheet(region);
          const mobileOpen = mobileOpenRegion === region;
          const collapsed = usesMobileSheet ? !mobileOpen : collapsedByPreference;
          const target = document.getElementById(region);
          const activeRegion = target?.contains(document.activeElement) ? region : "";
          if (target) {
            target.hidden = collapsed;
          }
          for (const control of document.querySelectorAll('[data-collapse-region="' + region + '"]')) {
            control.setAttribute("aria-expanded", String(!collapsed));
          }
          for (const control of document.querySelectorAll('[data-restore-region="' + region + '"]')) {
            control.hidden = !collapsed;
            control.setAttribute("aria-expanded", String(!collapsed));
          }
          if (collapsed && activeRegion) {
            focusRegion(region, true);
          }
        }

        const secondaryRails = document.querySelector(".secondary-rails");
        if (secondaryRails) {
          secondaryRails.hidden = secondarySheetQuery.matches
            ? !["context-rail", "runtime-inspector"].includes(mobileOpenRegion)
            : preferences.collapsedRegions.includes("context-rail") &&
              preferences.collapsedRegions.includes("runtime-inspector");
        }

        for (const panel of COLLAPSIBLE_PANELS) {
          const collapsed = preferences.collapsedPanels.includes(panel);
          for (const content of document.querySelectorAll('[data-panel-content="' + panel + '"]')) {
            content.hidden = collapsed;
          }
          for (const control of document.querySelectorAll('[data-collapse-panel="' + panel + '"]')) {
            control.setAttribute("aria-expanded", String(!collapsed));
            control.textContent = collapsed ? "Expand" : "Collapse";
            const existingLabel = control.getAttribute("aria-label") || "";
            const panelLabel = existingLabel.replace("Collapse ", "").replace("Expand ", "");
            control.setAttribute(
              "aria-label",
              (collapsed ? "Expand " : "Collapse ") + panelLabel,
            );
          }
        }

        syncModalShellState();

        applyChatDefaults();
      }

      function applyChatDefaults() {
        for (const control of document.querySelectorAll("[data-chat-default]")) {
          const key = control.dataset.chatDefault;
          if (!(key in preferences.chatDefaults)) continue;
          const value = preferences.chatDefaults[key];
          if (control.type === "checkbox") {
            control.checked = Boolean(value);
          } else {
            control.value = String(value);
          }
        }
      }

      function setChatDefault(control) {
        const key = control.dataset.chatDefault;
        if (!key || !(key in preferences.chatDefaults)) return;
        preferences.chatDefaults[key] =
          control.type === "checkbox" ? control.checked : control.value;
        savePreferences();
      }

      function syncModalShellState() {
        const isModalOpen = mobileOpenRegion !== null;
        const primary = document.getElementById("primary-rail");
        const context = document.getElementById("context-rail");
        const inspector = document.getElementById("runtime-inspector");
        const workspace = document.querySelector(".control-ui-workspace");
        const secondary = document.querySelector(".secondary-rails");
        const setBackgroundState = (target, isBackground) => {
          if (!target) return;
          target.inert = isBackground;
          if (isBackground) target.setAttribute("aria-hidden", "true");
          else target.removeAttribute("aria-hidden");
        };
        const setDialogState = (target, isActiveSheet) => {
          if (!target) return;
          if (isActiveSheet) {
            target.setAttribute("role", "dialog");
            target.setAttribute("aria-modal", "true");
          } else {
            target.removeAttribute("role");
            target.removeAttribute("aria-modal");
          }
        };

        setBackgroundState(primary, isModalOpen && mobileOpenRegion !== "primary-rail");
        setBackgroundState(workspace, isModalOpen);
        setBackgroundState(secondary, isModalOpen && mobileOpenRegion === "primary-rail");
        setBackgroundState(context, isModalOpen && mobileOpenRegion !== "context-rail");
        setBackgroundState(inspector, isModalOpen && mobileOpenRegion !== "runtime-inspector");
        setDialogState(primary, mobileOpenRegion === "primary-rail");
        setDialogState(context, mobileOpenRegion === "context-rail");
        setDialogState(inspector, mobileOpenRegion === "runtime-inspector");

        const backdrop = document.querySelector("[data-close-mobile-sheets]");
        if (backdrop) backdrop.hidden = !isModalOpen;
        if (isModalOpen) {
          document.body.style.overflow = "hidden";
        } else {
          document.body.style.removeProperty("overflow");
        }
      }

      function setWorkspaceMode(mode) {
        if (!WORKSPACE_MODES.includes(mode)) return;
        preferences.mode = mode;
        preferences.collapsedRegions = regionsForWorkspaceMode(mode);
        closeMobileSheet(false);
        applyPreferences();
        savePreferences();
      }

      function togglePanel(panel) {
        if (!COLLAPSIBLE_PANELS.includes(panel)) return;
        const collapsed = new Set(preferences.collapsedPanels);
        if (collapsed.has(panel)) collapsed.delete(panel);
        else collapsed.add(panel);
        preferences.collapsedPanels = Array.from(collapsed);
        applyPreferences();
        savePreferences();
      }

      function regionUsesMobileSheet(region) {
        return region === "primary-rail"
          ? primarySheetQuery.matches
          : secondarySheetQuery.matches;
      }

      function toggleRegion(region) {
        if (!COLLAPSIBLE_REGIONS.includes(region)) return;
        if (regionUsesMobileSheet(region)) {
          if (mobileOpenRegion === region) closeMobileSheet();
          else openMobileSheet(region, document.activeElement);
          return;
        }
        const collapsed = new Set(preferences.collapsedRegions);
        if (collapsed.has(region)) collapsed.delete(region);
        else collapsed.add(region);
        preferences.collapsedRegions = normalizeCollapsedRegions(Array.from(collapsed));
        preferences.mode = workspaceModeForRegions(preferences.collapsedRegions);
        applyPreferences();
        savePreferences();
        focusRegion(region, preferences.collapsedRegions.includes(region));
      }

      function openMobileSheet(region, returnFocus) {
        if (!regionUsesMobileSheet(region)) return;
        mobileReturnFocus = returnFocus;
        mobileOpenRegion = region;
        applyPreferences();
        const target = document.getElementById(region);
        if (target) {
          target.tabIndex = -1;
          const focusTarget = target.querySelector(
            'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          (focusTarget || target).focus();
        }
      }

      function closeMobileSheet(restoreFocus = true) {
        if (!mobileOpenRegion) return;
        const focusTarget = mobileReturnFocus;
        mobileOpenRegion = null;
        mobileReturnFocus = null;
        applyPreferences();
        if (restoreFocus && focusTarget?.isConnected) focusTarget.focus();
      }

      function trapMobileSheetFocus(event) {
        if (!mobileOpenRegion || event.key !== "Tab") return;
        const target = document.getElementById(mobileOpenRegion);
        if (!target) return;
        const focusable = Array.from(
          target.querySelectorAll(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((element) => !element.hidden);
        if (focusable.length === 0) {
          event.preventDefault();
          target.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!target.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }

      function handleMobileSheetBackdrop() {
        closeMobileSheet();
      }

      function handleMobileSheetKeydown(event) {
        if (event.key === "Escape" && mobileOpenRegion) {
          event.preventDefault();
          closeMobileSheet();
          return;
        }
        trapMobileSheetFocus(event);
      }

      function handleMobileSheetRoute(route) {
        closeMobileSheet();
        setRoute(route);
      }

      function focusRegion(region, collapsing) {
        const restoreControl = document.querySelector(
          '[data-restore-region="' + region + '"]:not([hidden])',
        );
        if (collapsing) {
          restoreControl?.focus();
          return;
        }
        const target = document.getElementById(region);
        if (target) {
          target.tabIndex = -1;
          target.focus();
        }
      }

      function setTheme(theme) {
        if (!THEMES.includes(theme)) return;
        preferences.theme = theme;
        applyPreferences();
        savePreferences();
      }

      let currentRoute = null;

      function setRoute(route) {
        if (!ROUTES.includes(route)) route = "overview";
        const changed = route !== currentRoute;
        currentRoute = route;
        for (const view of document.querySelectorAll("[data-route-view]")) {
          view.hidden = view.dataset.routeView !== route;
        }
        for (const link of document.querySelectorAll("[data-route]")) {
          if (link.dataset.route === route) {
            link.setAttribute("aria-current", "page");
          } else {
            link.removeAttribute("aria-current");
          }
        }
        // #120: a route change is a context switch for keyboard and screen-reader users too, so
        // focus follows the new view instead of staying on the link that was just used.
        if (changed) {
          const activeView = Array.from(document.querySelectorAll("[data-route-view]")).find(
            (view) => view.dataset.routeView === route,
          );
          const heading = activeView ? activeView.querySelector("h1") : null;
          if (heading) {
            heading.tabIndex = -1;
            heading.focus();
          }
        }
        void sessionsView.setActive(route === "sessions");
        void chatView.setActive(route === "chat");
      }

      for (const control of document.querySelectorAll("[data-collapse-region]")) {
        control.addEventListener("click", () => toggleRegion(control.dataset.collapseRegion));
      }
      for (const control of document.querySelectorAll("[data-restore-region]")) {
        control.addEventListener("click", () => toggleRegion(control.dataset.restoreRegion));
      }
      for (const control of document.querySelectorAll("[data-collapse-panel]")) {
        control.addEventListener("click", () => togglePanel(control.dataset.collapsePanel));
      }
      for (const control of document.querySelectorAll("button[data-workspace-mode]")) {
        control.addEventListener("click", () => setWorkspaceMode(control.dataset.workspaceMode));
      }
      for (const control of document.querySelectorAll("button[data-theme]")) {
        control.addEventListener("click", () => setTheme(control.dataset.theme));
      }
      for (const control of document.querySelectorAll("[data-chat-default]")) {
        control.addEventListener("change", () => setChatDefault(control));
      }
      for (const link of document.querySelectorAll("[data-route]")) {
        link.addEventListener("click", () => {
          handleMobileSheetRoute(link.dataset.route);
        });
      }
      for (const control of document.querySelectorAll("[data-close-mobile-sheets]")) {
        control.addEventListener("click", handleMobileSheetBackdrop);
      }
      document.addEventListener("keydown", handleMobileSheetKeydown);
      for (const query of [primarySheetQuery, secondarySheetQuery]) {
        query.addEventListener("change", () => {
          closeMobileSheet(false);
          applyPreferences();
        });
      }
      window.addEventListener("hashchange", () => {
        handleMobileSheetRoute(window.location.hash.replace(/^#route-/, ""));
      });

      applyPreferences();
      savePreferences();

      const TOKEN_STORAGE_KEY = "phoenix_dashboard_token";
      let dashboardToken = (() => {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get("token");
        if (fromUrl && fromUrl.trim()) {
          sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl.trim());
          params.delete("token");
          const clean = window.location.pathname + (params.toString() ? "?" + params.toString() : "") +
            window.location.hash;
          window.history.replaceState({}, "", clean);
          return fromUrl.trim();
        }
        return sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
      })();

      const authBanner = document.getElementById("auth-banner");
      let activeEventSource = null;
      let bootstrapRetry = null;
      let bootstrapAttempts = 0;
      let bootstrapAuthFailed = false;

      // #120: a failed first load used to leave a dead shell with no way back. Back off 1s, 2s, 4s
      // … 30s and keep the manual Retry control in the toolbar available alongside it.
      function nextBootstrapDelay(attempts) {
        return Math.min(30000, 1000 * 2 ** Math.max(0, attempts - 1));
      }

      function scheduleBootstrapRetry() {
        if (bootstrapRetry !== null) return;
        // A rejected token is not transient: retrying every 30 s forever keeps a dead shell alive
        // and hides the cause behind a spinner (#121 review). Network/5xx failures still retry.
        if (bootstrapAuthFailed) return;
        bootstrapAttempts += 1;
        const delay = nextBootstrapDelay(bootstrapAttempts);
        bootstrapRetry = setTimeout(() => {
          bootstrapRetry = null;
          void bootstrap();
        }, delay);
      }

      function cancelBootstrapRetry() {
        if (bootstrapRetry === null) return;
        clearTimeout(bootstrapRetry);
        bootstrapRetry = null;
      }

      function withTokenQuery(url) {
        if (!dashboardToken) return url;
        const sep = url.includes("?") ? "&" : "?";
        return url + sep + "token=" + encodeURIComponent(dashboardToken);
      }

      async function apiFetch(url, init = {}) {
        const headers = new Headers(init.headers || {});
        if (dashboardToken) {
          headers.set("authorization", "Bearer " + dashboardToken);
        }
        const res = await fetch(url, { ...init, headers });
        if (res.status === 401 && authBanner) {
          authBanner.hidden = false;
          // #120: without this the rejected token just re-opened the same empty banner.
          if (els.authError) {
            els.authError.textContent =
              "That token was rejected (401). Check PHOENIX_DASHBOARD_TOKEN and try again.";
          }
        }
        return res;
      }

      const els = {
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
        autoscroll: document.getElementById("autoscroll"),
        crashSection: document.getElementById("crash-section"),
        crashView: document.getElementById("crash-view"),
        dialog: document.getElementById("confirm-dialog"),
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
        logsFilter: document.getElementById("logs-filter"),
        logsNote: document.getElementById("logs-note"),
        ocStatus: document.getElementById("opencode-status"),
        ocModel: document.getElementById("oc-model"),
        ocKey: document.getElementById("oc-key"),
        ocFeedback: document.getElementById("oc-feedback"),
        cfgEditor: document.getElementById("config-editor"),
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
          .replaceAll(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]/g, " ")
          .replaceAll(/(Bearer\\s+)[A-Za-z0-9._~+/-]+/gi, "$1[redacted]")
          .replaceAll(
            /\\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)[A-Z0-9_]*)(\\s*[=:]\\s*)[^\\s"',;]+/gi,
            "$1$2[redacted]",
          )
          .replaceAll(/\\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{8,}\\b/g, "[redacted]")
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
        renderAsyncState(
          target,
          "error",
          action + " failed (HTTP " + res.status + "): " + detail,
        );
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
          !(snap.heartbeat === null ||
            (snap.heartbeat && Number.isFinite(snap.heartbeat.ageMs))) ||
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
          if (
            existing
              .slice(-length)
              .every((line, index) => line === recent[index])
          ) {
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
          return payload &&
            typeof payload === "object" &&
            typeof payload.line === "string"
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
        const needle = String(filter || "").trim().toLowerCase();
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
        const selection =
          typeof document.getSelection === "function" ? document.getSelection() : null;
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
          renderAsyncState(
            els.actionStatus,
            "error",
            action + " failed: unable to reach the watchdog.",
          );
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
                ((data.checked && data.checked.length > 0 ? data.checked : ["no stores"])
                  .join(", ") || "no stores"),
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
            (modelId || "no model") + "). The agent is unavailable for a few seconds.",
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
        renderMutationFeedback(
          els.ocFeedback,
          "loading",
          "Launching opencode auth login...",
        );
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
            ["Input / Output", Number(t.input || 0).toLocaleString() + " / " + Number(t.output || 0).toLocaleString()],
            ["Cache read", Number(t.cacheRead || 0).toLocaleString()],
            ["Est. cost", "$" + Number(t.costUsd || 0).toFixed(4)],
            ["Active tasks", String(u.activeTasks ?? 0)],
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
          renderAsyncState(
            els.actionStatus,
            "error",
            "Backup failed: unable to reach the watchdog.",
          );
        }
      });

      document.getElementById("auth-token-form").addEventListener("submit", (e) => {
        e.preventDefault();
        const input = document.getElementById("dashboard-token-input");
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
        const text = visibleLogLines().join("\\n");
        try {
          if (!navigator.clipboard) throw new Error("no clipboard");
          await navigator.clipboard.writeText(text);
          if (els.logsNote) els.logsNote.textContent = "Copied " + visibleLogLines().length + " log line(s).";
        } catch {
          if (els.logsNote) els.logsNote.textContent = "Clipboard unavailable — select the log text and copy it manually.";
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

      function createChatView({ apiFetch, withTokenQuery, renderAsyncState, presets }) {
        const baseUrl = "/api/control/v1";
        const DRAFT_STORAGE_KEY = "phoenix_control_ui_chat_drafts_v1";
        const MAIN_KEY = "agent:main:main";
        const byId = (id) => document.getElementById(id);
        const select = byId("chat-session-select");
        const newButton = byId("chat-new-session");
        const refreshButton = byId("chat-refresh");
        const status = byId("chat-status");
        const connection = byId("chat-connection");
        const transcript = byId("chat-transcript");
        const live = byId("chat-live");
        const form = byId("chat-composer");
        const input = byId("chat-input");
        const sendButton = byId("chat-send");
        const steerButton = byId("chat-steer");
        const stopButton = byId("chat-stop");
        const compactButton = byId("chat-compact");
        const approveButton = byId("chat-approve");
        const denyButton = byId("chat-deny");
        const draftNote = byId("chat-draft-note");
        const capabilityNote = byId("chat-capability-note");
        const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
        const element = (tag, text, className = "") => {
          const node = document.createElement(tag);
          node.textContent = text;
          node.className = className;
          return node;
        };
        const label = (value) => value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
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
        const sessionName = (session) => session.key === MAIN_KEY ? "Shared Main" : session.title || session.key;

        function validSession(item) {
          return item && isText(item.key) && ["main", "chat"].includes(item.kind) &&
            isText(item.title) && ["idle", "running", "waiting", "done", "failed", "archived"].includes(item.state);
        }

        function validPage(page) {
          return Array.isArray(page?.entries) && page.entries.every((entry) => entry && isText(entry.id) &&
            isText(entry.text) && ["user", "assistant", "tool", "system"].includes(entry.role) &&
            ["browser", "telegram", "cron", "subagent", "unknown"].includes(entry.source) &&
            (entry.toolName === undefined || isText(entry.toolName)));
        }

        function validLive(value) {
          return value && ["idle", "running", "waiting", "retrying", "compacting", "approval"].includes(value.status) &&
            Array.isArray(value.tools) && Array.isArray(value.approvals || []);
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
          const random = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() :
            String(Date.now()) + Math.random().toString(16).slice(2);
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
            const option = element("option", sessionName(session) + " · " + label(session.state));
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
              const lines = entry.text.split("\\n").length;
              disclosure.append(
                element(
                  "summary",
                  "Tool output · " + entry.text.length + " chars · " + lines +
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
          const page = await readJson("/sessions/" + encodeURIComponent(key) + "/transcript?limit=50", signal);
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
              renderAsyncState(status, "ready", "Chat needs the agent control adapter. Sessions remain read-only.");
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
              key = (
                preferIndependent ? independent || sharedMain : sharedMain || independent
              )?.key || known[0]?.key || null;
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
            renderAsyncState(status, error === 401 ? "unauthorized" : "error",
              error === 401 ? "Dashboard authentication required." :
                error === 503 ? "The agent control adapter is unavailable." : "Unable to load chat.");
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
            renderAsyncState(status, error === 401 ? "unauthorized" : "error",
              error === 401 ? "Dashboard authentication required." :
                error === 404 ? "That conversation is no longer available." :
                  error === 409 ? result?.error || "The agent rejected that action." :
                    "The action could not be delivered.");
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
          const path = mode === "steer" ?
            "/sessions/" + encodeURIComponent(key) + "/actions/steer" :
            "/sessions/" + encodeURIComponent(key) + "/prompt";
          const result = await mutate(path, { requestId, text, mode: mode === "steer" ? "steer" : "followUp" },
            mode === "steer" ? "Steer queued" : "Queued for " + sessionName({ key, title: "" }));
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
          void loadTranscript().then(() => connect()).catch(() => renderAsyncState(status, "error", "Unable to load that conversation."));
        });
        // #120: the blocking browser prompt() cannot be styled or dismissed by keyboard in every
        // browser; new conversations use a real modal dialog.
        const newChatDialog = byId("new-chat-dialog");
        const newChatName = byId("new-chat-name");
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
          if (input.value) writeDraft(key, { text: input.value, requestId: readDraft(key)?.requestId || newRequestId() });
          else clearDraft(key);
        });
        steerButton.addEventListener("click", () => void send("steer"));
        stopButton.addEventListener("click", () => void mutate("/sessions/" + encodeURIComponent(key) + "/actions/abort", { action: "abort" }, "Stop requested"));
        compactButton.addEventListener("click", () => void mutate("/sessions/" + encodeURIComponent(key) + "/actions/compact", { action: "compact" }, "Compaction requested"));
        function decide(allow, requestId) {
          const target = requestId || pendingApproval;
          if (!target || busy) return;
          void mutate("/approvals/" + encodeURIComponent(target), { allow, actor: "control-ui" },
            allow ? "Approved" : "Denied");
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
          await loadTranscript().then(() => connect()).catch(() =>
            renderAsyncState(status, "error", "Unable to load that conversation."));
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

${renderDashboardSessionsClient()}      const sessionsView = createSessionsView({
        apiFetch,
        withTokenQuery,
        renderAsyncState,
        setKv,
        // #126: a wedged session belongs in the operator's Attention list, not only in the store.
        onWedged: (count) => {
          wedgedSessions = count;
          applyAttention();
        },
        // #120: Sessions is read-only, but a main/chat session can be opened in Chat.
        onOpenInChat: (sessionKey) => {
          setRoute("chat");
          void chatView.select(sessionKey);
        },
      });
      const chatView = createChatView({
        apiFetch,
        withTokenQuery,
        renderAsyncState,
        presets: () => preferences.chatDefaults,
      });
      setRoute(
        window.location.hash.replace(/^#route-/, "") ||
          preferences.chatDefaults.defaultLanding ||
          "overview",
      );
      void bootstrap();`;
}
