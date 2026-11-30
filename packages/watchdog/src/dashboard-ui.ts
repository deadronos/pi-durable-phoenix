export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>pi-phoenix · Watchdog Dashboard</title>
    <style>
      :root {
        --bg-light: #f6f8fa;
        --bg-dark: #0d1117;
        --surface-light: #ffffff;
        --surface-dark: #161b22;
        --border-light: #d0d7de;
        --border-dark: #30363d;
        --text-light: #1f2328;
        --text-dark: #e6edf3;
        --muted-light: #59636e;
        --muted-dark: #8b949e;
        --blue-light: #0969da;
        --blue-dark: #58a6ff;
        --green-light: #1a7f37;
        --green-dark: #3fb950;
        --amber-light: #9a6700;
        --amber-dark: #d29922;
        --red-light: #cf222e;
        --red-dark: #f85149;

        --bg: var(--bg-light);
        --surface: var(--surface-light);
        --border: var(--border-light);
        --text: var(--text-light);
        --muted: var(--muted-light);
        --blue: var(--blue-light);
        --green: var(--green-light);
        --amber: var(--amber-light);
        --red: var(--red-light);

        @media (prefers-color-scheme: dark) {
          --bg: var(--bg-dark);
          --surface: var(--surface-dark);
          --border: var(--border-dark);
          --text: var(--text-dark);
          --muted: var(--muted-dark);
          --blue: var(--blue-dark);
          --green: var(--green-dark);
          --amber: var(--amber-dark);
          --red: var(--red-dark);
        }

        @supports (color: light-dark(white, black)) {
          --bg: light-dark(var(--bg-light), var(--bg-dark));
          --surface: light-dark(var(--surface-light), var(--surface-dark));
          --border: light-dark(var(--border-light), var(--border-dark));
          --text: light-dark(var(--text-light), var(--text-dark));
          --muted: light-dark(var(--muted-light), var(--muted-dark));
          --blue: light-dark(var(--blue-light), var(--blue-dark));
          --green: light-dark(var(--green-light), var(--green-dark));
          --amber: light-dark(var(--amber-light), var(--amber-dark));
          --red: light-dark(var(--red-light), var(--red-dark));
        }

        color-scheme: light dark;
        accent-color: var(--blue);
      }

      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: var(--bg);
        color: var(--text);
        line-height: 1.5;
      }

      .container {
        max-width: 1100px;
        margin: 0 auto;
        padding: 1.5rem 1.25rem 3rem;
      }

      header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 1rem;
        margin-bottom: 1.5rem;
        padding-bottom: 1rem;
        border-bottom: 1px solid var(--border);
      }

      .brand {
        display: flex;
        align-items: center;
        gap: 0.75rem;
      }

      .brand h1 {
        margin: 0;
        font-size: 1.35rem;
        font-weight: 700;
        letter-spacing: -0.02em;
      }

      .pill {
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
        padding: 0.2rem 0.65rem;
        border-radius: 999px;
        font-size: 0.78rem;
        font-weight: 600;
        border: 1px solid var(--border);
        background: var(--surface);
      }

      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--muted);
      }

      .dot.ok { background: var(--green); }
      .dot.warn { background: var(--amber); }
      .dot.err { background: var(--red); }

      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
        gap: 1rem;
        margin-bottom: 1.25rem;
      }

      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 12px;
        padding: 1rem 1.15rem;
      }

      .card.active-blue {
        border-color: var(--blue);
        box-shadow: 0 0 0 1px var(--blue);
      }

      .card.active-green {
        border-color: var(--green);
        box-shadow: 0 0 0 1px var(--green);
      }

      .card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 0.65rem;
      }

      .card-title {
        margin: 0;
        font-size: 1rem;
        font-weight: 600;
      }

      .kv {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 0.35rem 1rem;
        font-size: 0.88rem;
      }

      .kv dt {
        color: var(--muted);
      }

      .kv dd {
        margin: 0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        word-break: break-all;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 0.65rem;
        margin-bottom: 1.25rem;
      }

      button {
        appearance: none;
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--text);
        padding: 0.5rem 0.9rem;
        border-radius: 8px;
        font-size: 0.88rem;
        font-weight: 600;
        cursor: pointer;
      }

      button:hover:not(:disabled) {
        border-color: var(--blue);
      }

      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      button.primary {
        background: var(--blue);
        border-color: var(--blue);
        color: #ffffff;
      }

      button.danger {
        border-color: var(--red);
        color: var(--red);
      }

      .log-panel {
        margin-top: 1rem;
      }

      pre.logs {
        margin: 0.5rem 0 0;
        padding: 0.9rem 1rem;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: #0d1117;
        color: #e6edf3;
        color-scheme: dark;
        accent-color: var(--blue-dark);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.8rem;
        max-height: 360px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }

      pre.crash {
        border-color: var(--red);
      }

      .muted {
        color: var(--muted);
        font-size: 0.85rem;
      }

      .form-row {
        display: flex;
        flex-wrap: wrap;
        gap: 0.65rem;
        align-items: flex-end;
        margin-top: 0.75rem;
      }

      .field {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
        flex: 1 1 200px;
      }

      .field label {
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--muted);
      }

      .field input,
      .field select {
        padding: 0.45rem 0.65rem;
        border-radius: 8px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font-size: 0.88rem;
      }

      a {
        color: var(--blue);
      }

      textarea.config-editor {
        width: 100%;
        min-height: 220px;
        margin-top: 0.65rem;
        padding: 0.75rem 0.9rem;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.82rem;
        line-height: 1.45;
        resize: vertical;
      }

      dialog:modal {
        overscroll-behavior: contain;
        border: 1px solid var(--border);
        border-radius: 12px;
        background: var(--surface);
        color: var(--text);
        max-width: 440px;
        width: calc(100% - 2rem);
        padding: 1.25rem;
      }

      dialog::backdrop {
        overflow: hidden;
        overscroll-behavior: contain;
        background: rgb(0 0 0 / 0.55);
      }

      dialog h1 {
        margin: 0 0 0.5rem;
        font-size: 1.1rem;
      }

      dialog p {
        margin: 0 0 1.1rem;
        color: var(--muted);
        font-size: 0.9rem;
      }

      .dialog-actions {
        display: flex;
        justify-content: flex-end;
        gap: 0.6rem;
      }
    </style>
  </head>
  <body>
    <main class="container">
      <header>
        <div class="brand">
          <h1>pi-phoenix</h1>
          <span class="pill" id="gen-pill">gen -</span>
          <span class="pill"><span class="dot" id="health-dot"></span><span id="health-text">connecting...</span></span>
        </div>
        <div class="pill"><span class="dot" id="sse-dot"></span><span id="sse-text">SSE connecting</span></div>
      </header>

      <section class="card log-panel" id="auth-banner" hidden style="margin-bottom: 1rem">
        <div class="card-header">
          <h2 class="card-title">Dashboard Authentication Required</h2>
          <span class="pill">401 Unauthorized</span>
        </div>
        <form id="auth-token-form" class="form-row">
          <div class="field">
            <label for="dashboard-token-input">Bearer Token (<code>PHOENIX_DASHBOARD_TOKEN</code>)</label>
            <input id="dashboard-token-input" type="password" autocomplete="off" placeholder="Paste dashboard token..." />
          </div>
          <button type="submit" class="primary">Unlock Dashboard</button>
        </form>
      </section>

      <section class="actions" aria-label="Operator controls">
        <button type="button" class="primary" id="btn-swap">Swap Blue / Green Slot</button>
        <button type="button" id="btn-restart">Restart Active Slot</button>
        <button type="button" class="danger" id="btn-rollback">Rollback to Last Known Good</button>
      </section>

      <section class="grid" aria-label="Deployment slots">
        <article class="card" id="card-blue">
          <div class="card-header">
            <h2 class="card-title">Blue Slot</h2>
            <span class="pill" id="badge-blue">-</span>
          </div>
          <dl class="kv" id="kv-blue"></dl>
        </article>

        <article class="card" id="card-green">
          <div class="card-header">
            <h2 class="card-title">Green Slot</h2>
            <span class="pill" id="badge-green">-</span>
          </div>
          <dl class="kv" id="kv-green"></dl>
        </article>

        <article class="card">
          <div class="card-header">
            <h2 class="card-title">Runtime & Heartbeat</h2>
            <span class="pill" id="badge-lkg">LKG: -</span>
          </div>
          <dl class="kv" id="kv-runtime"></dl>
        </article>
      </section>

      <section class="grid" aria-label="Observability and backups">
        <article class="card">
          <div class="card-header">
            <h2 class="card-title">Token Usage &amp; Cost</h2>
            <button type="button" id="btn-usage-refresh">Refresh</button>
          </div>
          <dl class="kv" id="kv-usage"></dl>
        </article>

        <article class="card">
          <div class="card-header">
            <h2 class="card-title">SQLite Backups</h2>
            <button type="button" class="primary" id="btn-backup-now">Create Snapshot</button>
          </div>
          <div id="backups-list" class="muted" style="font-size: 0.85rem">Loading backups...</div>
        </article>

        <article class="card">
          <div class="card-header">
            <h2 class="card-title">Deploy Audit Trail</h2>
            <button type="button" id="btn-audit-refresh">Refresh</button>
          </div>
          <div id="audit-list" class="muted" style="font-size: 0.82rem; max-height: 180px; overflow-y: auto">Loading audit history...</div>
        </article>
      </section>

      <section class="card log-panel" id="opencode-section">
        <div class="card-header">
          <h2 class="card-title">OpenCode Go &amp; Model Config</h2>
          <span class="pill" id="opencode-status">checking...</span>
        </div>
        <p class="muted" style="margin: 0">
          Connect <a href="https://opencode.ai" target="_blank" rel="noreferrer">OpenCode Go</a> (saves to
          <code>~/.local/share/opencode/auth.json</code>) to use DeepSeek, GLM, MiniMax, Qwen, Kimi, or Claude/GPT models.
        </p>
        <form id="opencode-form" class="form-row">
          <div class="field">
            <label for="oc-model">OpenCode Go Model</label>
            <select id="oc-model">
              <option value="deepseek-v4.1-flash">deepseek-v4.1-flash (cheap)</option>
              <option value="deepseek-v4-pro">deepseek-v4-pro</option>
              <option value="glm-5.3-flash">glm-5.3-flash (cheap)</option>
              <option value="minimax-m3.1-flash">minimax-m3.1-flash (cheap)</option>
              <option value="qwen3.8-flash">qwen3.8-flash (cheap)</option>
              <option value="kimi-k3.1-pro">kimi-k3.1-pro</option>
              <option value="claude-haiku-5-5">claude-haiku-5-5</option>
              <option value="gpt-6-luna">gpt-6-luna</option>
              <option value="gemini-4-argon">gemini-4-argon</option>
              <option value="beam-free">beam-free (free)</option>
            </select>
          </div>
          <div class="field">
            <label for="oc-key">OpenCode API Key (optional if already saved)</label>
            <input id="oc-key" type="password" autocomplete="off" placeholder="sk-..." />
          </div>
          <button type="submit" class="primary">Save &amp; Restart Agent</button>
          <button type="button" id="btn-oc-cli">Run <code>opencode auth login</code></button>
        </form>
        <p class="muted" id="oc-feedback" style="margin: 0.6rem 0 0"></p>
      </section>

      <section class="card log-panel" id="config-section">
        <div class="card-header">
          <h2 class="card-title">Runtime Config (<code>phoenix.config.json</code>)</h2>
          <div style="display: flex; gap: 0.5rem">
            <button type="button" id="btn-config-reload">Reload</button>
            <button type="button" class="primary" id="btn-config-save">Save Config (Hot-Reload)</button>
          </div>
        </div>
        <p class="muted" style="margin: 0">
          Edit model, compaction, retry, tool toggles, user roles (<code>owner</code>/<code>trusted</code>/<code>guest</code>), and default persona without restarting.
        </p>
        <textarea id="config-editor" class="config-editor" spellcheck="false" aria-label="phoenix.config.json editor"></textarea>
        <p class="muted" id="config-feedback" style="margin: 0.5rem 0 0"></p>
      </section>

      <section class="card log-panel">
        <div class="card-header">
          <h2 class="card-title">Live Watchdog & Agent Logs</h2>
          <label class="muted"><input type="checkbox" id="autoscroll" checked /> Auto-scroll</label>
        </div>
        <pre class="logs" id="logs-view">Waiting for logs...</pre>
      </section>

      <section class="card log-panel" id="crash-section" hidden>
        <div class="card-header">
          <h2 class="card-title">Last Crash Log</h2>
          <span class="muted">runtime/data/last-crash.log</span>
        </div>
        <pre class="logs crash" id="crash-view"></pre>
      </section>
    </main>

    <dialog id="confirm-dialog" aria-labelledby="confirm-title">
      <h1 id="confirm-title">Confirm action</h1>
      <p id="confirm-message"></p>
      <form method="dialog" class="dialog-actions">
        <button type="submit" value="cancel" autofocus>Cancel</button>
        <button type="submit" value="confirm" class="primary" id="confirm-ok-btn">Confirm</button>
      </form>
    </dialog>

    <script>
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
      };

      let pendingAction = null;
      let logLines = [];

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

      function renderSnapshot(snap) {
        const { deployState, process: proc, heartbeat, slots, lastCrashLog, recentLogs } = snap;
        els.genPill.textContent = "gen " + deployState.generation;
        els.badgeLkg.textContent = "LKG: " + deployState.lastKnownGoodSlot;

        if (proc.healthy) {
          els.healthDot.className = "dot ok";
          els.healthText.textContent = "healthy (" + deployState.activeSlot + ")";
        } else if (proc.pid !== null) {
          els.healthDot.className = "dot warn";
          els.healthText.textContent = "booting (" + deployState.activeSlot + ")";
        } else {
          els.healthDot.className = "dot err";
          els.healthText.textContent = "restarting";
        }

        els.cardBlue.className = "card" + (deployState.activeSlot === "blue" ? " active-blue" : "");
        els.cardGreen.className = "card" + (deployState.activeSlot === "green" ? " active-green" : "");

        els.badgeBlue.textContent = deployState.activeSlot === "blue" ? "ACTIVE" : "STAGING";
        els.badgeGreen.textContent = deployState.activeSlot === "green" ? "ACTIVE" : "STAGING";

        setKv(els.kvBlue, [
          ["Ready", slots.blue.exists ? "yes" : "no"],
          ["LKG", deployState.lastKnownGoodSlot === "blue" ? "yes" : "no"],
        ]);

        setKv(els.kvGreen, [
          ["Ready", slots.green.exists ? "yes" : "no"],
          ["LKG", deployState.lastKnownGoodSlot === "green" ? "yes" : "no"],
        ]);

        setKv(els.kvRuntime, [
          ["PID", proc.pid ?? "none"],
          ["Uptime", proc.pid !== null ? fmtMs(proc.uptimeMs) : "-"],
          ["Heartbeat", heartbeat ? fmtMs(heartbeat.ageMs) + " ago" : "none"],
          ["Crashes", proc.consecutiveCrashes],
          ["Last swap", deployState.lastSwapReason ?? "-"],
        ]);

        if (Array.isArray(recentLogs) && logLines.length === 0) {
          logLines = recentLogs.slice(-200);
          renderLogs();
        }

        if (lastCrashLog) {
          els.crashSection.hidden = false;
          els.crashView.textContent = lastCrashLog;
        } else {
          els.crashSection.hidden = true;
        }
      }

      function renderLogs() {
        els.logsView.textContent = logLines.length > 0 ? logLines.join("\\n") : "No logs yet.";
        if (els.autoscroll.checked) {
          els.logsView.scrollTop = els.logsView.scrollHeight;
        }
      }

      function openConfirm(title, message, endpoint, isDanger) {
        pendingAction = endpoint;
        els.dialogTitle.textContent = title;
        els.dialogMessage.textContent = message;
        els.dialogOk.className = isDanger ? "danger" : "primary";
        els.dialog.showModal();
      }

      els.dialog.addEventListener("close", async () => {
        const result = els.dialog.returnValue;
        els.dialog.returnValue = "";
        const endpoint = pendingAction;
        pendingAction = null;
        if (result !== "confirm" || !endpoint) return;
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
        const res = await apiFetch("/api/auth/opencode");
        if (!res.ok) return;
        const data = await res.json();
        const cliBtn = document.getElementById("btn-oc-cli");
        if (cliBtn) cliBtn.hidden = !data.cliAvailable;
        if (data.configured) {
          els.ocStatus.textContent = "connected (" + data.source + " · " + data.maskedKey + ")";
        } else {
          els.ocStatus.textContent = "not configured";
        }
        if (data.modelConfig && data.modelConfig.provider === "opencode-go") {
          const opt = Array.from(els.ocModel.options).find((o) => o.value === data.modelConfig.modelId);
          if (opt) els.ocModel.value = data.modelConfig.modelId;
        }
      }

      document.getElementById("opencode-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        els.ocFeedback.textContent = "Saving OpenCode Go config...";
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
          els.ocFeedback.textContent = "Saved to auth.json & model-config.json. Restarting active slot...";
          await loadOpenCodeAuth();
        } else {
          els.ocFeedback.textContent = "Failed to save OpenCode Go settings.";
        }
      });

      document.getElementById("btn-oc-cli").addEventListener("click", async () => {
        els.ocFeedback.textContent = "Launching opencode auth login...";
        const res = await apiFetch("/api/auth/opencode/cli", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subcommand: "login" }),
        });
        const data = await res.json();
        els.ocFeedback.textContent = data.started
          ? "Started opencode auth login — check the Live Logs panel below."
          : (data.error || "Unable to launch opencode CLI.");
      });

      async function loadBehaviorConfig() {
        const res = await apiFetch("/api/config");
        if (!res.ok) return;
        const data = await res.json();
        if (data.config) {
          els.cfgEditor.value = JSON.stringify(data.config, null, 2);
          els.cfgFeedback.textContent = "Loaded " + data.path;
        } else {
          els.cfgEditor.value = "";
          els.cfgFeedback.textContent = "phoenix.config.json not initialized yet (starts on first agent boot).";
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
          els.cfgFeedback.textContent = "Invalid JSON: " + (err instanceof Error ? err.message : String(err));
          return;
        }
        els.cfgFeedback.textContent = "Saving phoenix.config.json...";
        const res = await apiFetch("/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ config: parsed }),
        });
        const data = await res.json();
        if (res.ok) {
          els.cfgEditor.value = JSON.stringify(data.config, null, 2);
          els.cfgFeedback.textContent = "Saved! Agent hot-reloads on the next turn.";
        } else {
          els.cfgFeedback.textContent = "Error: " + (data.error || "Failed to save config.");
        }
      });

      async function loadUsage() {
        const kvUsage = document.getElementById("kv-usage");
        const res = await apiFetch("/api/usage");
        if (!res.ok) return;
        const data = await res.json();
        const u = data.usage;
        if (!u || !u.totals) {
          kvUsage.innerHTML = "<dt>Status</dt><dd>No usage recorded yet</dd>";
          return;
        }
        const t = u.totals;
        kvUsage.innerHTML = [
          ["Total tokens", Number(t.totalTokens || 0).toLocaleString()],
          ["Input / Output", Number(t.input || 0).toLocaleString() + " / " + Number(t.output || 0).toLocaleString()],
          ["Cache read", Number(t.cacheRead || 0).toLocaleString()],
          ["Est. cost", "$" + Number(t.costUsd || 0).toFixed(4)],
          ["Active tasks", String(u.activeTasks ?? 0)],
        ]
          .map(([k, v]) => "<dt>" + k + "</dt><dd>" + v + "</dd>")
          .join("");
      }

      async function loadBackups() {
        const listEl = document.getElementById("backups-list");
        const res = await apiFetch("/api/backups");
        if (!res.ok) return;
        const data = await res.json();
        const items = data.backups || [];
        if (items.length === 0) {
          listEl.textContent = "No snapshots yet.";
          return;
        }
        listEl.innerHTML = items
          .slice(0, 6)
          .map(
            (b) =>
              '<div style="display:flex;justify-content:space-between;gap:0.5rem;padding:0.2rem 0">' +
              '<a href="' +
              withTokenQuery("/api/backups/" + encodeURIComponent(b.name)) +
              '">' +
              b.name +
              "</a><span>" +
              Math.round((b.sizeBytes || 0) / 1024) +
              " KiB</span></div>",
          )
          .join("");
      }

      async function loadAudit() {
        const listEl = document.getElementById("audit-list");
        const res = await apiFetch("/api/audit?limit=15");
        if (!res.ok) return;
        const data = await res.json();
        const events = data.events || [];
        if (events.length === 0) {
          listEl.textContent = "No audit events recorded yet.";
          return;
        }
        listEl.innerHTML = events
          .map(
            (ev) =>
              '<div style="padding:0.2rem 0;border-bottom:1px solid var(--border)">' +
              "<strong>[" +
              (ev.type || "event") +
              "]</strong> " +
              (ev.summary || "").replace(/</g, "&lt;") +
              "</div>",
          )
          .join("");
      }

      document.getElementById("btn-usage-refresh").addEventListener("click", () => void loadUsage());
      document.getElementById("btn-audit-refresh").addEventListener("click", () => void loadAudit());
      document.getElementById("btn-backup-now").addEventListener("click", async () => {
        const listEl = document.getElementById("backups-list");
        listEl.textContent = "Creating online SQLite snapshot...";
        const res = await apiFetch("/api/actions/backup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          listEl.textContent = "Backup failed: " + (data.error || res.statusText);
          return;
        }
        await Promise.all([loadBackups(), loadAudit()]);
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
        const statusRes = await apiFetch("/api/status");
        if (!statusRes.ok) return;
        if (authBanner) authBanner.hidden = true;
        renderSnapshot(await statusRes.json());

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
          els.sseDot.className = "dot ok";
          els.sseText.textContent = "SSE live";
        };
        es.onerror = () => {
          els.sseDot.className = "dot warn";
          els.sseText.textContent = "reconnecting...";
        };
        es.addEventListener("status", (e) => {
          renderSnapshot(JSON.parse(e.data));
        });
        es.addEventListener("log", (e) => {
          const payload = JSON.parse(e.data);
          logLines.push(payload.line);
          if (logLines.length > 200) logLines.shift();
          renderLogs();
        });
      }

      void bootstrap();
    </script>
  </body>
</html>
`;
}
