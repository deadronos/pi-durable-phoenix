export function renderDashboardClient(): string {
  return `      const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
      const PREFERENCE_VERSION = 1;
      const WORKSPACE_MODES = ["expanded", "compact", "focus"];
      const THEMES = ["ember", "bone", "graphite"];
      const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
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
          return {
            version: PREFERENCE_VERSION,
            theme: THEMES.includes(parsed.theme) ? parsed.theme : defaults.theme,
            mode: WORKSPACE_MODES.includes(parsed.mode) ? parsed.mode : defaults.mode,
            collapsedRegions: normalizedStrings(parsed.collapsedRegions).filter((region) =>
              COLLAPSIBLE_REGIONS.includes(region),
            ),
            collapsedPanels: normalizedStrings(parsed.collapsedPanels),
            chatDefaults,
          };
        } catch {
          return defaults;
        }
      }

      let preferences = loadPreferences();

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
          const collapsed = preferences.collapsedRegions.includes(region);
          const target = document.getElementById(region);
          const activeRegion = target?.contains(document.activeElement) ? region : "";
          if (target) target.hidden = collapsed;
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
          secondaryRails.hidden =
            preferences.collapsedRegions.includes("context-rail") &&
            preferences.collapsedRegions.includes("runtime-inspector");
        }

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

      function setWorkspaceMode(mode) {
        if (!WORKSPACE_MODES.includes(mode)) return;
        preferences.mode = mode;
        if (mode === "expanded") {
          preferences.collapsedRegions = [];
        } else if (mode === "compact") {
          preferences.collapsedRegions = ["context-rail", "runtime-inspector"];
        } else {
          preferences.collapsedRegions = [...COLLAPSIBLE_REGIONS];
        }
        applyPreferences();
        savePreferences();
      }

      function toggleRegion(region) {
        if (!COLLAPSIBLE_REGIONS.includes(region)) return;
        const collapsed = new Set(preferences.collapsedRegions);
        const collapsing = !collapsed.has(region);
        if (!collapsing) {
          collapsed.delete(region);
        } else {
          collapsed.add(region);
        }
        preferences.collapsedRegions = Array.from(collapsed);
        applyPreferences();
        savePreferences();
        focusRegion(region, collapsing);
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
      }

      for (const control of document.querySelectorAll("[data-collapse-region]")) {
        control.addEventListener("click", () => toggleRegion(control.dataset.collapseRegion));
      }
      for (const control of document.querySelectorAll("[data-restore-region]")) {
        control.addEventListener("click", () => toggleRegion(control.dataset.restoreRegion));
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
        link.addEventListener("click", () => setRoute(link.dataset.route));
      }
      window.addEventListener("hashchange", () => {
        setRoute(window.location.hash.replace(/^#route-/, ""));
      });

      applyPreferences();
      setRoute(
        window.location.hash.replace(/^#route-/, "") ||
          preferences.chatDefaults.defaultLanding ||
          "overview",
      );

      const TOKEN_STORAGE_KEY = "phoenix_dashboard_token";
      let dashboardToken = (() => {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get("token");
        if (fromUrl && fromUrl.trim()) {
          sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl.trim());
          params.delete("token");
          const clean = window.location.pathname + (params.toString() ? "?" + params.toString() : "");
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
        usage: document.getElementById("kv-usage"),
        backups: document.getElementById("backups-list"),
        audit: document.getElementById("audit-list"),
      };

      let pendingAction = null;
      let confirmationRequested = false;
      let logLines = [];
      let lastValidSnapshot = null;

      function renderResponseFailure(target, res, safeMessage) {
        if (res.status === 401) {
          renderAsyncState(target, "unauthorized", "Dashboard authorization required.");
          return;
        }
        renderAsyncState(target, "error", safeMessage);
      }

      function renderBootstrapFailure(res) {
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
            renderResponseFailure(target, res, message);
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
        els.attentionSummary.textContent = view.attention;
        if (logLines.length === 0) {
          logLines = view.recentLogs;
          renderLogs();
        }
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
        await apiFetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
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
            renderResponseFailure(els.ocStatus, res, "Unable to load OpenCode auth status.");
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
          } else {
            renderResponseFailure(els.ocFeedback, res, "Failed to save OpenCode Go settings.");
          }
        } catch {
          renderAsyncState(els.ocFeedback, "error", "Failed to save OpenCode Go settings.");
        }
      });

      document.getElementById("btn-oc-cli").addEventListener("click", async () => {
        renderAsyncState(els.ocFeedback, "loading", "Launching opencode auth login...");
        try {
          const res = await apiFetch("/api/auth/opencode/cli", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ subcommand: "login" }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            renderResponseFailure(els.ocFeedback, res, data.error || "Unable to launch opencode CLI.");
            return;
          }
          renderAsyncState(
            els.ocFeedback,
            data.started ? "ready" : "error",
            data.started
              ? "Started opencode auth login — check the Live Logs panel below."
              : "Unable to launch opencode CLI.",
          );
        } catch {
          renderAsyncState(els.ocFeedback, "error", "Unable to launch opencode CLI.");
        }
      });

      async function loadBehaviorConfig() {
        renderAsyncState(els.cfgFeedback, "loading", "Loading runtime config...");
        try {
          const res = await apiFetch("/api/config");
          if (!res.ok) {
            renderResponseFailure(els.cfgFeedback, res, "Unable to load runtime config.");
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

      document.getElementById("btn-config-save").addEventListener("click", async () => {
        let parsed;
        try {
          parsed = JSON.parse(els.cfgEditor.value);
        } catch (err) {
          renderAsyncState(
            els.cfgFeedback,
            "error",
            "Invalid JSON: " + (err instanceof Error ? err.message : String(err)),
          );
          return;
        }
        renderAsyncState(els.cfgFeedback, "loading", "Saving phoenix.config.json...");
        try {
          const res = await apiFetch("/api/config", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ config: parsed }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            els.cfgEditor.value = JSON.stringify(data.config, null, 2);
            renderAsyncState(els.cfgFeedback, "ready", "Saved! Agent hot-reloads on the next turn.");
          } else {
            renderResponseFailure(els.cfgFeedback, res, "Failed to save config.");
          }
        } catch {
          renderAsyncState(els.cfgFeedback, "error", "Failed to save config.");
        }
      });

      async function loadUsage() {
        renderAsyncState(els.usage, "loading", "Loading usage...");
        try {
          const res = await apiFetch("/api/usage");
          if (!res.ok) {
            renderResponseFailure(els.usage, res, "Unable to load token usage.");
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

      async function loadBackups() {
        renderAsyncState(els.backups, "loading", "Loading backups...");
        try {
          const res = await apiFetch("/api/backups");
          if (!res.ok) {
            renderResponseFailure(els.backups, res, "Unable to load backups.");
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
            const link = document.createElement("a");
            link.href = withTokenQuery("/api/backups/" + encodeURIComponent(backup.name));
            link.textContent = backup.name;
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
            renderResponseFailure(els.audit, res, "Unable to load audit history.");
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
        try {
          const res = await apiFetch("/api/actions/backup", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          if (!res.ok) {
            renderResponseFailure(els.backups, res, "Backup failed.");
            return;
          }
          await Promise.all([loadBackups(), loadAudit()]);
        } catch {
          renderAsyncState(els.backups, "error", "Backup failed.");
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
        void bootstrap();
      });

      async function bootstrap() {
        renderAsyncState(els.sseText, "loading", "Connecting to live stream...");
        let statusRes;
        try {
          statusRes = await apiFetch("/api/status");
        } catch {
          renderBootstrapFailure();
          return;
        }
        if (!statusRes.ok) {
          renderBootstrapFailure(statusRes);
          return;
        }
        if (authBanner) authBanner.hidden = true;
        try {
          renderSnapshot(await statusRes.json());
        } catch {
          renderBootstrapFailure();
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
          const payload = JSON.parse(e.data);
          logLines.push(payload.line);
          if (logLines.length > 200) logLines.shift();
          renderLogs();
        });
      }

      void bootstrap();`;
}
