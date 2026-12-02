export function renderDashboardShell(): string {
  return `<div class="control-ui-shell" id="control-ui-shell" data-workspace-mode="expanded" data-theme="ember" data-collapsed-regions="">
    <button type="button" class="sheet-backdrop" data-close-mobile-sheets aria-label="Close navigation sheet" hidden></button>
    <aside class="primary-rail" id="primary-rail" aria-label="Primary navigation" hidden>
      <div class="rail-heading">
        <a class="shell-brand" href="#route-overview" data-route="overview" aria-label="Phoenix overview" aria-current="page">pi-phoenix</a>
        <button type="button" class="rail-close" data-collapse-region="primary-rail" aria-controls="primary-rail" aria-expanded="true">Close</button>
      </div>
      <nav id="primary-navigation" aria-label="Workspaces">
        <a href="#route-overview" data-route="overview" aria-current="page">Overview</a>
        <a href="#route-chat" data-route="chat">Chat</a>
        <a href="#route-sessions" data-route="sessions">Sessions</a>
        <a href="#route-runtime" data-route="runtime">Runtime</a>
        <a href="#route-settings" data-route="settings">Settings</a>
      </nav>
    </aside>

    <div class="control-ui-workspace">
      <div class="workspace-toolbar" id="workspace-controls" aria-label="Workspace controls">
        <div class="control-group" aria-label="Rail visibility">
          <button type="button" data-collapse-region="primary-rail" aria-controls="primary-rail" aria-expanded="true">Navigation</button>
          <button type="button" data-collapse-region="context-rail" aria-controls="context-rail" aria-expanded="true">Context</button>
          <button type="button" data-collapse-region="runtime-inspector" aria-controls="runtime-inspector" aria-expanded="true">Inspector</button>
        </div>
        <div class="control-group region-restore-controls" aria-label="Restore collapsed regions">
          <button type="button" data-restore-region="primary-rail" aria-controls="primary-rail" aria-expanded="false" hidden>Restore navigation</button>
          <button type="button" data-restore-region="context-rail" aria-controls="context-rail" aria-expanded="false" hidden>Restore context</button>
          <button type="button" data-restore-region="runtime-inspector" aria-controls="runtime-inspector" aria-expanded="false" hidden>Restore inspector</button>
        </div>
        <div class="control-group" id="workspace-mode-controls" aria-label="Workspace mode">
          <button type="button" data-workspace-mode="expanded" aria-controls="control-ui-shell" aria-pressed="true">Expanded</button>
          <button type="button" data-workspace-mode="compact" aria-controls="control-ui-shell" aria-pressed="false">Compact</button>
          <button type="button" data-workspace-mode="focus" aria-controls="control-ui-shell" aria-pressed="false">Focus</button>
        </div>
        <div class="control-group" id="theme-controls" aria-label="Theme">
          <button type="button" data-theme="ember" aria-controls="control-ui-shell" aria-pressed="true">Ember</button>
          <button type="button" data-theme="bone" aria-controls="control-ui-shell" aria-pressed="false">Bone</button>
          <button type="button" data-theme="graphite" aria-controls="control-ui-shell" aria-pressed="false">Graphite</button>
        </div>
        <div class="global-shell-status" id="global-shell-status" aria-label="Connection and action status">
          <div class="pill"><span class="dot" id="sse-dot"></span><span id="sse-text" data-async-state="loading" role="status" aria-live="polite">Connecting to live stream...</span></div>
          <button type="button" id="btn-bootstrap-retry">Retry now</button>
          <span class="action-status" id="action-status" data-async-state="empty" role="status" aria-live="polite"></span>
        </div>
      </div>

      <section class="card log-panel global-auth-banner" id="auth-banner" hidden>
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
        <p id="auth-error" class="muted" role="alert"></p>
      </section>

      <main class="workspace-main">
        <section class="route-view container" id="route-overview" data-route-view="overview" aria-label="Overview">
          <header>
            <div class="brand">
              <h1>Overview</h1>
              <span class="pill" id="gen-pill">gen -</span>
              <span class="pill"><span class="dot" id="health-dot"></span><span id="health-text">connecting...</span></span>
            </div>
          </header>

          <section class="grid" aria-label="Status and deployment slots">
            <article class="card" id="card-blue">
              <div class="card-header">
                <h2 class="card-title">Blue Slot</h2>
                <div class="panel-header-controls">
                  <span class="pill" id="badge-blue">-</span>
                  <button type="button" class="panel-toggle" data-collapse-panel="blue-slot" aria-controls="kv-blue" aria-expanded="true" aria-label="Collapse Blue Slot">Collapse</button>
                </div>
              </div>
              <dl class="kv" id="kv-blue" data-panel-content="blue-slot"></dl>
            </article>

            <article class="card" id="card-green">
              <div class="card-header">
                <h2 class="card-title">Green Slot</h2>
                <div class="panel-header-controls">
                  <span class="pill" id="badge-green">-</span>
                  <button type="button" class="panel-toggle" data-collapse-panel="green-slot" aria-controls="kv-green" aria-expanded="true" aria-label="Collapse Green Slot">Collapse</button>
                </div>
              </div>
              <dl class="kv" id="kv-green" data-panel-content="green-slot"></dl>
            </article>

            <article class="card">
              <div class="card-header">
                <h2 class="card-title">Runtime Pulse</h2>
                <div class="panel-header-controls">
                  <span class="pill" id="badge-lkg">LKG: -</span>
                  <button type="button" class="panel-toggle" data-collapse-panel="runtime-pulse" aria-controls="kv-runtime" aria-expanded="true" aria-label="Collapse Runtime Pulse">Collapse</button>
                </div>
              </div>
              <dl class="kv" id="kv-runtime" data-panel-content="runtime-pulse"></dl>
            </article>
          </section>

          <section class="grid" aria-label="Usage attention audit and backups">
            <article class="card">
              <div class="card-header">
                <h2 class="card-title">Attention</h2>
                <button type="button" class="panel-toggle" data-collapse-panel="attention" aria-controls="attention-summary" aria-expanded="true" aria-label="Collapse Attention">Collapse</button>
              </div>
              <p class="muted" id="attention-summary" data-panel-content="attention">Waiting for runtime status...</p>
            </article>

            <article class="card">
              <div class="card-header">
                <h2 class="card-title">Token Usage &amp; Cost</h2>
                <div class="panel-header-controls">
                  <button type="button" id="btn-usage-refresh">Refresh</button>
                  <button type="button" class="panel-toggle" data-collapse-panel="usage" aria-controls="kv-usage" aria-expanded="true" aria-label="Collapse Token Usage and Cost">Collapse</button>
                </div>
              </div>
              <dl class="kv" id="kv-usage" data-panel-content="usage" data-async-state="loading" role="status" aria-live="polite">Loading usage...</dl>
            </article>

            <article class="card">
              <div class="card-header">
                <h2 class="card-title">SQLite Backups</h2>
                <div class="panel-header-controls">
                  <button type="button" class="primary" id="btn-backup-now">Create Snapshot</button>
                  <button type="button" class="panel-toggle" data-collapse-panel="backups" aria-controls="backups-list" aria-expanded="true" aria-label="Collapse SQLite Backups">Collapse</button>
                </div>
              </div>
              <div id="backups-list" data-panel-content="backups" class="muted" data-async-state="loading" role="status" aria-live="polite" style="font-size: 0.85rem">Loading backups...</div>
            </article>

            <article class="card">
              <div class="card-header">
                <h2 class="card-title">Deploy Audit Trail</h2>
                <div class="panel-header-controls">
                  <button type="button" id="btn-audit-refresh">Refresh</button>
                  <button type="button" class="panel-toggle" data-collapse-panel="audit" aria-controls="audit-list" aria-expanded="true" aria-label="Collapse Deploy Audit Trail">Collapse</button>
                </div>
              </div>
              <div id="audit-list" data-panel-content="audit" class="muted" data-async-state="loading" role="status" aria-live="polite" style="font-size: 0.82rem; max-height: 180px; overflow-y: auto">Loading audit history...</div>
            </article>
          </section>
        </section>

      <section class="route-view container" id="route-chat" data-route-view="chat" aria-label="Chat" hidden>
        <header>
          <div class="brand"><h1>Chat</h1><span class="pill" id="chat-scope">Shared Main</span></div>
          <div class="panel-header-controls">
            <div class="field">
              <label for="chat-session-select">Conversation</label>
              <select id="chat-session-select"></select>
            </div>
            <button type="button" id="chat-new-session">New session</button>
            <button type="button" id="chat-refresh">Refresh</button>
          </div>
        </header>
        <p id="chat-status" class="muted session-status" role="status" aria-live="polite"></p>
        <p id="chat-capability-note" class="muted">Chat needs the agent control adapter. <a href="#route-sessions" data-route="sessions">Open Sessions</a> to view activity and transcripts.</p>
        <div class="chat-layout">
          <section class="chat-thread" aria-label="Conversation">
            <p id="chat-connection" class="muted session-status" role="status" aria-live="polite"></p>
            <ol class="session-transcript" id="chat-transcript" aria-label="Messages"></ol>
            <div id="chat-live" class="session-live" role="status" aria-live="polite"></div>
            <form id="chat-composer" class="chat-composer" hidden>
              <label for="chat-input">Message</label>
              <textarea id="chat-input" rows="3" autocomplete="off" placeholder="Enter to send, Shift+Enter for a new line"></textarea>
              <div class="panel-header-controls">
                <button type="submit" id="chat-send" class="primary">Send</button>
                <button type="button" id="chat-steer" disabled>Steer</button>
                <button type="button" id="chat-stop" disabled>Stop</button>
                <button type="button" id="chat-compact" disabled>Compact</button>
                <button type="button" id="chat-approve" disabled>Approve</button>
                <button type="button" id="chat-deny" disabled>Deny</button>
                <span id="chat-draft-note" class="muted" role="status" aria-live="polite"></span>
              </div>
            </form>
          </section>
        </div>
      </section>

      <section class="route-view container" id="route-sessions" data-route-view="sessions" aria-label="Sessions" hidden>
        <header>
          <div class="brand"><h1>Sessions</h1><span class="pill">Read-only</span></div>
          <button type="button" id="sessions-refresh">Refresh sessions</button>
        </header>
        <p id="sessions-status" class="muted session-status" role="status" aria-live="polite"></p>
        <div class="sessions-layout">
          <section aria-label="Session list">
            <div class="field">
              <label for="sessions-search">Search sessions</label>
              <input id="sessions-search" type="search" autocomplete="off" placeholder="Title, key, kind or state" />
            </div>
            <p id="sessions-filter-status" class="muted session-status" role="status" aria-live="polite"></p>
            <ul id="sessions-list" class="session-list"></ul>
          </section>
          <article class="session-detail" id="session-selection" hidden>
            <div class="card-header">
              <h2 class="card-title" id="session-title"></h2>
              <div class="panel-header-controls">
                <span class="pill" id="session-state"></span>
                <button type="button" id="session-open-chat" hidden>Open in Chat</button>
              </div>
            </div>
            <p id="session-connection" class="muted session-status" role="status" aria-live="polite"></p>
            <dl class="kv" id="session-details" aria-label="Session details"></dl>
            <h3 class="card-title">Usage and budget</h3>
            <dl class="kv" id="session-usage"></dl>
            <section id="session-live-section" class="session-transcript-section" aria-label="Live activity" hidden>
              <h3 class="card-title">Live activity</h3>
              <div id="session-live"></div>
            </section>
            <section class="session-transcript-section" aria-labelledby="session-transcript-title">
              <div class="card-header">
                <h3 class="card-title" id="session-transcript-title">Transcript</h3>
                <div class="panel-header-controls">
                  <button type="button" id="session-transcript-older" disabled>Older</button>
                  <button type="button" id="session-transcript-newer" disabled>Newer</button>
                </div>
              </div>
              <p id="session-transcript-status" class="muted session-status" role="status" aria-live="polite"></p>
              <ol class="session-transcript" id="session-transcript"></ol>
            </section>
            <details class="session-transcript-section">
              <summary>Session actions</summary>
              <p class="muted" id="session-actions-limit">Browser access to sessions is read-only. Use an existing Phoenix channel to send prompts or act on a session.</p>
              <div class="panel-header-controls" aria-describedby="session-actions-limit">
                <button type="button" disabled>Send prompt</button>
                <button type="button" disabled>Steer</button>
                <button type="button" disabled>Cancel</button>
                <button type="button" disabled>Compact</button>
                <button type="button" disabled>Resolve approval</button>
              </div>
            </details>
          </article>
        </div>
      </section>

      <section class="route-view container" id="route-runtime" data-route-view="runtime" aria-label="Runtime" hidden>
        <header><div class="brand"><h1>Runtime</h1></div></header>

        <section class="actions" aria-label="Operator controls">
          <button type="button" class="primary" id="btn-swap">Swap Blue / Green Slot</button>
          <button type="button" id="btn-restart">Restart Active Slot</button>
          <button type="button" class="danger" id="btn-rollback">Rollback to Last Known Good</button>
        </section>

        <section class="card log-panel" id="opencode-section">
          <div class="card-header">
            <h2 class="card-title">OpenCode Go &amp; Model Config</h2>
            <span class="pill" id="opencode-status" data-async-state="loading" role="status" aria-live="polite">checking...</span>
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
            <button type="button" class="danger" id="btn-oc-disconnect">Disconnect</button>
          </form>
          <p class="muted" id="oc-feedback" data-async-state="empty" aria-live="polite" style="margin: 0.6rem 0 0"></p>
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
          <textarea id="config-editor" class="config-editor" spellcheck="false" aria-label="phoenix.config.json editor" aria-describedby="config-feedback"></textarea>
          <p class="muted" id="config-feedback" data-async-state="loading" role="status" aria-live="polite" style="margin: 0.5rem 0 0">Loading runtime config...</p>
        </section>

        <section class="card log-panel">
          <div class="card-header">
            <h2 class="card-title">Live Watchdog & Agent Logs</h2>
            <div class="panel-header-controls">
              <input id="logs-filter" type="search" autocomplete="off" placeholder="Filter log lines" aria-label="Filter log lines" />
              <button type="button" id="btn-logs-copy">Copy</button>
              <button type="button" id="btn-logs-clear">Clear</button>
              <label class="muted"><input type="checkbox" id="autoscroll" checked /> Auto-scroll</label>
            </div>
          </div>
          <pre class="logs" id="logs-view">Waiting for logs...</pre>
          <p class="muted" id="logs-note" role="status" aria-live="polite"></p>
        </section>

        <section class="card log-panel" id="desktop-section">
          <div class="card-header">
            <h2 class="card-title">Desktop</h2>
          </div>
          <p class="muted" style="margin: 0">
            Open the shared desktop through this dashboard:
            <a href="/desktop/vnc.html" target="_blank" rel="noreferrer">noVNC desktop</a>.
            The tunnel is reachability, not authentication — it stays inside the dashboard host allowlist.
          </p>
        </section>

        <section class="card log-panel" id="crash-section" hidden>
          <div class="card-header">
            <h2 class="card-title">Last Crash Log</h2>
            <span class="muted">runtime/data/last-crash.log</span>
          </div>
          <pre class="logs crash" id="crash-view"></pre>
        </section>
      </section>

      <section class="route-view container" id="route-settings" data-route-view="settings" aria-label="Settings" hidden>
        <header><div class="brand"><h1>Settings</h1></div></header>
        <section class="card log-panel">
          <div class="card-header"><h2 class="card-title">Appearance</h2></div>
          <div class="control-group" aria-label="Settings theme">
            <button type="button" data-theme="ember" aria-pressed="true">Ember</button>
            <button type="button" data-theme="bone" aria-pressed="false">Bone</button>
            <button type="button" data-theme="graphite" aria-pressed="false">Graphite</button>
          </div>
        </section>

        <section class="card log-panel">
          <div class="card-header"><h2 class="card-title">Workspace</h2></div>
          <div class="control-group" aria-label="Settings workspace mode">
            <button type="button" data-workspace-mode="expanded" aria-pressed="true">Expanded</button>
            <button type="button" data-workspace-mode="compact" aria-pressed="false">Compact</button>
            <button type="button" data-workspace-mode="focus" aria-pressed="false">Focus</button>
          </div>
        </section>

        <section class="card log-panel">
          <div class="card-header"><h2 class="card-title">Chat Defaults</h2></div>
          <p class="muted">These presentation preferences are stored only in this browser.</p>
          <div class="field">
            <label><input type="checkbox" data-chat-default="showToolActivity" checked /> Show compact tool activity</label>
            <label><input type="checkbox" data-chat-default="expandToolOutput" /> Expand tool output by default</label>
            <label><input type="checkbox" data-chat-default="preserveDrafts" checked /> Preserve unsent drafts</label>
            <label><input type="checkbox" data-chat-default="enterSends" checked /> Enter sends; Shift+Enter inserts a newline</label>
            <label for="chat-default-landing">Default landing surface</label>
            <select id="chat-default-landing" data-chat-default="defaultLanding">
              <option value="overview">Overview</option>
              <option value="chat">Chat</option>
              <option value="sessions">Sessions</option>
              <option value="runtime">Runtime</option>
            </select>
            <label for="chat-default-scope">Default chat scope</label>
            <select id="chat-default-scope" data-chat-default="defaultChatScope">
              <option value="shared-main">Shared Main</option>
              <option value="independent">Independent session</option>
            </select>
          </div>
        </section>
      </section>
      </main>
    </div>

    <div class="secondary-rails" hidden>
      <aside id="context-rail" class="context-rail" aria-label="Context" hidden>
        <div class="rail-heading">
          <h2>Context</h2>
          <button type="button" class="rail-close" data-collapse-region="context-rail" aria-controls="context-rail" aria-expanded="true">Close</button>
        </div>
        <dl class="kv" id="context-kv" aria-label="Operator context"></dl>
      </aside>
      <aside id="runtime-inspector" class="runtime-inspector" aria-label="Runtime inspector" hidden>
        <div class="rail-heading">
          <h2>Runtime Inspector</h2>
          <button type="button" class="rail-close" data-collapse-region="runtime-inspector" aria-controls="runtime-inspector" aria-expanded="true">Close</button>
        </div>
        <dl class="kv" id="inspector-kv" aria-label="Runtime inspector values"></dl>
        <p class="muted" id="inspector-crash" hidden><a href="#route-runtime" data-route="runtime">Open the crash log on Runtime</a></p>
      </aside>
    </div>

    <dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-modal="true">
      <h2 id="confirm-title">Confirm action</h2>
      <p id="confirm-message"></p>
      <form method="dialog" class="dialog-actions">
        <button type="submit" value="cancel" autofocus>Cancel</button>
        <button type="submit" value="confirm" class="primary" id="confirm-ok-btn">Confirm</button>
      </form>
    </dialog>

    <dialog id="new-chat-dialog" aria-labelledby="new-chat-title" aria-modal="true">
      <h2 id="new-chat-title">New conversation</h2>
      <form method="dialog" id="new-chat-form">
        <div class="field">
          <label for="new-chat-name">Title (optional)</label>
          <input id="new-chat-name" type="text" autocomplete="off" placeholder="Conversation title" />
        </div>
        <div class="dialog-actions">
          <button type="submit" value="cancel">Cancel</button>
          <button type="submit" value="create" class="primary" id="new-chat-create" autofocus>Create</button>
        </div>
      </form>
    </dialog>
  </div>`;
}
