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
      const ROUTES = ["overview", "chat", "sessions", "automations", "runtime", "settings"];

      function defaultChatDefaults() {
        return {
          streamReplies: true,
          showToolActivity: true,
          expandToolOutput: false,
          preserveDrafts: true,
          enterSends: true,
          showReasoning: false,
          defaultLanding: "overview",
          defaultChatScope: "shared-main",
          autoExpandInspectorOnFailure: true,
          autoTitleSessions: true,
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

      function regionsForWorkspaceMode(mode) {
        if (mode === "focus") return [...COLLAPSIBLE_REGIONS];
        if (mode === "compact") return ["context-rail", "runtime-inspector"];
        return [];
      }

      function normalizeWorkspacePresentation(regions) {
        const collapsed = new Set(
          (Array.isArray(regions)
            ? Array.from(new Set(regions.filter((item) => typeof item === "string")))
            : []
          ).filter((region) => COLLAPSIBLE_REGIONS.includes(region)),
        );
        const candidates = [
          { mode: "expanded", collapsedRegions: [] },
          { mode: "compact", collapsedRegions: ["context-rail", "runtime-inspector"] },
          { mode: "focus", collapsedRegions: [...COLLAPSIBLE_REGIONS] },
        ];
        let nearest = candidates[0];
        let nearestDistance = Number.POSITIVE_INFINITY;
        let nearestCoverage = -1;
        for (const candidate of candidates) {
          const candidateRegions = new Set(candidate.collapsedRegions);
          const distance =
            COLLAPSIBLE_REGIONS.filter(
              (region) => collapsed.has(region) !== candidateRegions.has(region),
            ).length;
          const coverage = COLLAPSIBLE_REGIONS.filter(
            (region) => collapsed.has(region) && candidateRegions.has(region),
          ).length;
          if (
            distance < nearestDistance ||
            (distance === nearestDistance && coverage > nearestCoverage)
          ) {
            nearest = candidate;
            nearestDistance = distance;
            nearestCoverage = coverage;
          }
        }
        return {
          mode: nearest.mode,
          collapsedRegions: [...nearest.collapsedRegions],
        };
      }

      function renderAsyncState(target, state, safeMessage) {
        if (!target) return;
        target.dataset.asyncState = state;
        target.setAttribute("aria-busy", String(state === "loading"));
        target.setAttribute(
          "role",
          state === "error" || state === "unauthorized" ? "alert" : "status",
        );
        target.setAttribute("aria-live", state === "error" || state === "unauthorized" ? "assertive" : "polite");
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
            streamReplies:
              typeof storedChat.streamReplies === "boolean"
                ? storedChat.streamReplies
                : defaults.chatDefaults.streamReplies,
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
            showReasoning:
              typeof storedChat.showReasoning === "boolean"
                ? storedChat.showReasoning
                : defaults.chatDefaults.showReasoning,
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
            autoExpandInspectorOnFailure:
              typeof storedChat.autoExpandInspectorOnFailure === "boolean"
                ? storedChat.autoExpandInspectorOnFailure
                : defaults.chatDefaults.autoExpandInspectorOnFailure,
            autoTitleSessions:
              typeof storedChat.autoTitleSessions === "boolean"
                ? storedChat.autoTitleSessions
                : defaults.chatDefaults.autoTitleSessions,
          };
          const mode = WORKSPACE_MODES.includes(parsed.mode) ? parsed.mode : defaults.mode;
          const storedCollapsedRegions = normalizedStrings(parsed.collapsedRegions).filter(
            (region) => COLLAPSIBLE_REGIONS.includes(region),
          );
          const requestedRegions = Array.isArray(parsed.collapsedRegions)
            ? storedCollapsedRegions
            : regionsForWorkspaceMode(mode);
          const presentation = normalizeWorkspacePresentation(requestedRegions);
          return {
            version: PREFERENCE_VERSION,
            theme: THEMES.includes(parsed.theme) ? parsed.theme : defaults.theme,
            mode: presentation.mode,
            collapsedRegions: presentation.collapsedRegions,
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
        const collapsing = !collapsed.has(region);
        if (collapsing) {
          collapsed.add(region);
        } else {
          collapsed.delete(region);
        }
        const presentation = collapsing
          ? normalizeWorkspacePresentation(Array.from(collapsed))
          : { mode: "expanded", collapsedRegions: [] };
        preferences.mode = presentation.mode;
        preferences.collapsedRegions = presentation.collapsedRegions;
        applyPreferences();
        savePreferences();
        focusRegion(region, collapsing);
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

      function setRoute(route) {
        if (!ROUTES.includes(route)) route = "overview";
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
      let confirmationRequested = false;
      let logLines = [];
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

      async function renderResponseFailure(target, res, safeMessage) {
        if (res.status === 401) {
          renderAsyncState(target, "unauthorized", "Dashboard authorization required.");
          return;
        }
        const payload = await responsePayload(res);
        const detail = safeServerDetail(payload, safeMessage);
        renderAsyncState(
          target,
          "error",
          detail === safeMessage ? detail : safeMessage + " " + detail,
        );
      }

      async function renderBootstrapFailure(res) {
        const targets = [
          [els.sseText, "Unable to load runtime status."],
          [els.usage, "Unable to load token usage."],
          [els.backups, "Unable to load backups."],
          [els.audit, "Unable to load audit history."],
          [els.cfgFeedback, "Unable to load runtime config."],
          [els.ocStatus, "Unable to load OpenCode auth status."],
        ];
        for (const [target, message] of targets) {
          if (res) {
            await renderResponseFailure(target, res, message);
          } else {
            renderAsyncState(target, "error", message);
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
        els.attentionSummary.textContent = lastStatusView.attention + wedged;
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
        if (lastCrashLog) {
          attention.push("A crash log is available on Runtime");
        }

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
        renderLogs();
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

      function renderLogs() {
        els.logsView.textContent = logLines.length > 0 ? logLines.join("\\n") : "No logs yet.";
        if (els.autoscroll.checked) {
          els.logsView.scrollTop = els.logsView.scrollHeight;
        }
      }

      function openConfirm(title, message, endpoint, isDanger) {
        pendingAction = endpoint;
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
      });

      els.dialog.addEventListener("close", async () => {
        const result = els.dialog.returnValue;
        els.dialog.returnValue = "";
        const endpoint = pendingAction;
        if (result !== "confirm" || !confirmationRequested || !endpoint) {
          confirmationRequested = false;
          pendingAction = null;
          return;
        }
        confirmationRequested = false;
        pendingAction = null;
        const action = endpoint.includes("/swap")
          ? "Swap"
          : endpoint.includes("/restart")
            ? "Restart"
            : "Rollback";
        renderAsyncState(els.actionStatus, "loading", action + " in progress...");
        try {
          const res = await apiFetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          await renderMutationResponse(els.actionStatus, action, res);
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
        );
      });

      document.getElementById("btn-restart").addEventListener("click", () => {
        openConfirm(
          "Restart Active Slot?",
          "The Watchdog will gracefully stop and respawn the currently active slot.",
          "/api/actions/restart",
          false,
        );
      });

      document.getElementById("btn-rollback").addEventListener("click", () => {
        openConfirm(
          "Rollback Slot?",
          "The Watchdog will immediately flip back to the last known good slot and restart.",
          "/api/actions/rollback",
          true,
        );
      });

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
          if (data.configured) {
            renderAsyncState(
              els.ocStatus,
              "ready",
              "connected (" + data.source + " · " + data.maskedKey + ")",
            );
          } else {
            renderAsyncState(els.ocStatus, "empty", "not configured");
          }
          if (data.modelConfig && data.modelConfig.provider === "opencode-go") {
            const opt = Array.from(els.ocModel.options).find((o) => o.value === data.modelConfig.modelId);
            if (opt) els.ocModel.value = data.modelConfig.modelId;
          }
        } catch {
          renderAsyncState(els.ocStatus, "error", "Unable to load OpenCode auth status.");
        }
      }

      document.getElementById("opencode-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        renderAsyncState(els.ocFeedback, "loading", "Saving OpenCode Go config...");
        renderAsyncState(els.actionStatus, "loading", "Saving OpenCode Go config...");
        try {
          const res = await apiFetch("/api/auth/opencode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              apiKey: els.ocKey.value.trim() || undefined,
              provider: "opencode-go",
              modelId: els.ocModel.value,
              restart: true,
            }),
          });
          if (res.ok) {
            els.ocKey.value = "";
            renderAsyncState(
              els.ocFeedback,
              "ready",
              "Saved to auth.json & model-config.json. Restarting active slot...",
            );
            await loadOpenCodeAuth();
            await renderMutationResponse(els.actionStatus, "OpenCode configuration", res.clone());
          } else {
            await renderMutationResponse(els.actionStatus, "OpenCode configuration", res.clone());
            await renderResponseFailure(els.ocFeedback, res, "Failed to save OpenCode Go settings.");
          }
        } catch {
          renderAsyncState(els.ocFeedback, "error", "Failed to save OpenCode Go settings.");
          renderAsyncState(
            els.actionStatus,
            "error",
            "OpenCode configuration failed: unable to reach the watchdog.",
          );
        }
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
        if (authBanner) authBanner.hidden = true;
        void sessionsView.refresh();
        void bootstrap();
      });

      async function bootstrap() {
        renderAsyncState(els.sseText, "loading", "Connecting to live stream...");
        let statusRes;
        try {
          statusRes = await apiFetch("/api/status");
        } catch {
          await renderBootstrapFailure();
          return;
        }
        if (!statusRes.ok) {
          await renderBootstrapFailure(statusRes);
          return;
        }
        if (authBanner) authBanner.hidden = true;
        try {
          renderSnapshot(await statusRes.json());
        } catch {
          await renderBootstrapFailure();
          return;
        }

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

        function renderTranscript() {
          transcript.textContent = "";
          const latest = entries.slice(-50);
          for (const entry of latest) {
            const row = element("li", "");
            const information = [label(entry.role), label(entry.source)];
            if (entry.toolName) information.push(entry.toolName);
            if (Number.isFinite(entry.timestamp)) information.push(dateFormat.format(entry.timestamp));
            row.append(element("div", information.join(" · "), "muted"));
            if (entry.role === "tool" && !chatDefaults().expandToolOutput) {
              row.append(element("details", ""), element("p", entry.text.split("\\n")[0].slice(0, 160), "session-output"));
            } else {
              row.append(element("p", entry.text, "session-output"));
            }
            transcript.append(row);
          }
          if (!latest.length) transcript.append(element("li", "No messages yet.", "muted"));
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
          const approval = value.approvals && value.approvals[0];
          if (approval) {
            pendingApproval = approval.requestId;
            live.append(element("p", "Approval needed · " + approval.toolName + " · " + approval.summary, "session-output"));
          }
          renderControls(true, value.status === "approval" && Boolean(pendingApproval));
        }

        function renderControls(connected, canApprove) {
          const flags = capabilities || {};
          sendButton.disabled = !active || !flags.prompts || !connected;
          steerButton.disabled = !active || !flags.steer || !connected;
          stopButton.disabled = !active || !flags.cancel || !connected;
          compactButton.disabled = !active || !flags.compact || !connected;
          approveButton.disabled = !active || !flags.approvals || !canApprove;
          denyButton.disabled = !active || !flags.approvals || !canApprove;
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
              key = known.some((session) => session.key === MAIN_KEY) ? MAIN_KEY : known[0]?.key || null;
            }
            renderSessions();
            if (!key) {
              renderAsyncState(status, "ready", "No conversations available.");
              return;
            }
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
          if (!key) return;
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
          }
        }

        async function send(mode) {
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
          closeStream();
          void loadTranscript().then(() => connect()).catch(() => renderAsyncState(status, "error", "Unable to load that conversation."));
        });
        newButton.addEventListener("click", () => {
          void (async () => {
            const title = window.prompt("Name this conversation", "");
            if (title === null) return;
            const response = await apiFetch(baseUrl + "/sessions", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(title.trim() ? { title } : {}),
            });
            const session = await response.json().catch(() => null);
            if (!response.ok || !isText(session?.key)) {
              renderAsyncState(status, "error", "The conversation could not be created.");
              return;
            }
            await refresh();
            key = session.key;
            renderSessions();
            await loadTranscript();
            connect();
            input.focus();
          })();
        });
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
        const decide = (allow) => {
          if (!pendingApproval) return;
          void mutate("/approvals/" + encodeURIComponent(pendingApproval), { allow, actor: "control-ui" },
            allow ? "Approved" : "Denied");
        };
        approveButton.addEventListener("click", () => decide(true));
        denyButton.addEventListener("click", () => decide(false));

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
          if (chatDefaults().preserveDrafts && key) {
            const draft = readDraft(key);
            if (draft) input.value = draft.text;
          }
          await refresh();
        }

        renderControls(false, false);
        return { setActive, refresh };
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
