export function renderDashboardStyles(): string {
  return `      :root {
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
        --accent-ink: #ffffff;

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

      :root[data-theme="ember"],
      .control-ui-shell[data-theme="ember"] {
        --bg: #171310;
        --surface: #211a17;
        --border: #46352d;
        --text: #f7eee8;
        --muted: #b8a49a;
        --blue: #ff8a3d;
        --green: #53c98b;
        --amber: #e3ad45;
        --red: #ff6b62;
        --accent-ink: #24130a;
        color-scheme: dark;
      }

      :root[data-theme="bone"],
      .control-ui-shell[data-theme="bone"] {
        --bg: #f3efe6;
        --surface: #fffdf8;
        --border: #d8d0c3;
        --text: #27231e;
        --muted: #71695e;
        --blue: #b84f16;
        --green: #237a4b;
        --amber: #936b00;
        --red: #bd2f2f;
        --accent-ink: #fffdf8;
        color-scheme: light;
      }

      :root[data-theme="graphite"],
      .control-ui-shell[data-theme="graphite"] {
        --bg: #111315;
        --surface: #1a1d20;
        --border: #363b40;
        --text: #e7eaec;
        --muted: #9ca3a9;
        --blue: #b8c2cc;
        --green: #65b889;
        --amber: #d1aa5b;
        --red: #dc7777;
        --accent-ink: #111315;
        color-scheme: dark;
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

      a:focus-visible,
      button:focus-visible,
      input:focus-visible,
      select:focus-visible,
      textarea:focus-visible {
        outline: 3px solid var(--blue);
        outline-offset: 3px;
      }

      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      button.primary {
        background: var(--blue);
        border-color: var(--blue);
        color: var(--accent-ink);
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

      /* #118: each log line is one node so an update appends instead of replacing the whole text.
         A block keeps the one-line-per-entry layout of the previous newline-joined text, and the
         minimum height keeps empty lines from collapsing into nothing. */
      pre.logs > div.log-line {
        min-height: 1.2em;
      }

      pre.crash {
        border-color: var(--red);
      }

      .muted {
        color: var(--muted);
        font-size: 0.85rem;
      }

      [data-async-state="loading"] {
        color: var(--muted);
      }

      [data-async-state="empty"] {
        color: var(--muted);
        font-style: italic;
      }

      [data-async-state="error"],
      [data-async-state="unauthorized"] {
        color: var(--red);
      }

      [aria-busy="true"] {
        cursor: progress;
      }

      .form-row {
        display: flex;
        flex-wrap: wrap;
        gap: 0.65rem;
        align-items: flex-end;
        margin-top: 0.75rem;
      }

      .panel-header-controls,
      .global-shell-status {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.5rem;
      }

      .panel-toggle {
        padding: 0.3rem 0.55rem;
        font-size: 0.72rem;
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

      .sessions-layout {
        display: grid;
        gap: 1.25rem;
        grid-template-columns: minmax(0, 1fr);
      }

      .session-list,
      .session-transcript {
        list-style: none;
        padding: 0;
        margin: 0;
      }

      .session-list li + li,
      .session-transcript li + li {
        margin-top: 0.45rem;
      }

      .session-list button {
        width: 100%;
        text-align: left;
        overflow-wrap: anywhere;
      }

      .session-list button span {
        display: block;
        font-weight: 400;
      }

      .session-list button[aria-pressed="true"] {
        border-color: var(--blue);
        color: var(--blue);
      }

      .session-detail {
        min-width: 0;
        overflow-wrap: anywhere;
      }

      .session-detail .card-header {
        flex-wrap: wrap;
        gap: 0.45rem;
      }

      .session-status {
        margin: 0.6rem 0;
      }

      .session-status:empty {
        display: none;
      }

      .session-transcript-section {
        border-top: 1px solid var(--border);
        padding-top: 0.85rem;
        margin-top: 1rem;
      }

      .session-transcript li {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 0.65rem 0.85rem;
      }

      .session-output {
        margin: 0.3rem 0 0;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      .chat-layout {
        display: grid;
        gap: 1rem;
      }

      .chat-thread {
        min-width: 0;
      }

      .chat-composer {
        display: grid;
        gap: 0.5rem;
        border-top: 1px solid var(--border);
        padding-top: 0.85rem;
        margin-top: 1rem;
      }

      .chat-composer textarea {
        width: 100%;
        font: inherit;
        color: inherit;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 0.6rem 0.75rem;
        resize: vertical;
      }

      .session-output pre {
        margin: 0.25rem 0 0;
        max-height: 22rem;
        overflow: auto;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      .session-output summary {
        cursor: pointer;
        color: var(--blue);
      }

      .session-live ul {
        margin: 0.4rem 0 0;
        padding-left: 1.1rem;
      }

      .approval-list {
        margin: 0.5rem 0 0;
        padding-left: 1.1rem;
        display: grid;
        gap: 0.5rem;
      }

      .approval-list button {
        margin-left: 0.4rem;
        padding: 0.25rem 0.55rem;
        font-size: 0.78rem;
      }

      .chat-thread .session-transcript {
        max-height: 55vh;
        overflow-y: auto;
      }

      @media (min-width: 900px) {
        .sessions-layout {
          grid-template-columns: minmax(12rem, 0.85fr) minmax(0, 2fr);
        }

        .session-list {
          max-height: 65vh;
          overflow: auto;
          padding: 4px;
          margin: -4px;
        }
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

      dialog h2 {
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

      .control-ui-shell {
        min-height: 100vh;
        display: grid;
        grid-template-columns: 12rem minmax(0, 1fr) 15rem;
      }

      .sheet-backdrop {
        position: fixed;
        z-index: 35;
        inset: 0;
        width: 100%;
        height: 100%;
        border: 0;
        border-radius: 0;
        background: rgb(0 0 0 / 0.58);
        backdrop-filter: blur(2px);
        cursor: default;
      }

      .sheet-backdrop[hidden] {
        display: none;
      }

      .primary-rail,
      .secondary-rails {
        padding: 1.25rem 1rem;
        background: var(--surface);
      }

      .primary-rail {
        border-right: 1px solid var(--border);
      }

      .secondary-rails {
        display: grid;
        align-content: start;
        gap: 1rem;
        border-left: 1px solid var(--border);
      }

      .context-rail,
      .runtime-inspector {
        padding: 0.85rem;
        border: 1px solid var(--border);
        border-radius: 10px;
      }

      .shell-brand {
        display: block;
        color: var(--text);
        font-weight: 700;
        text-decoration: none;
      }

      .rail-heading {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        margin-bottom: 1rem;
      }

      .rail-heading h2 {
        margin: 0;
      }

      .rail-close {
        padding: 0.3rem 0.55rem;
        font-size: 0.72rem;
      }

      #primary-navigation {
        display: grid;
        gap: 0.35rem;
      }

      #primary-navigation button {
        width: 100%;
        text-align: left;
      }

      #primary-navigation a {
        display: block;
        width: 100%;
        padding: 0.5rem 0.65rem;
        border: 1px solid transparent;
        border-radius: 8px;
        color: var(--text);
        font-size: 0.88rem;
        font-weight: 600;
        text-align: left;
        text-decoration: none;
      }

      #primary-navigation a:hover,
      #primary-navigation a[aria-current="page"] {
        border-color: var(--border);
        background: var(--bg);
        color: var(--blue);
      }

      .control-ui-workspace {
        min-width: 0;
      }

      .workspace-toolbar,
      .control-group {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.5rem;
      }

      .workspace-toolbar {
        justify-content: space-between;
        padding: 0.75rem 1.25rem;
        border-bottom: 1px solid var(--border);
        background: var(--surface);
      }

      .workspace-toolbar button {
        padding: 0.35rem 0.65rem;
        font-size: 0.78rem;
      }

      .workspace-toolbar button[aria-pressed="true"],
      .workspace-toolbar button[aria-expanded="true"] {
        border-color: var(--blue);
        color: var(--blue);
        background: var(--bg);
      }

      .global-shell-status {
        margin-left: auto;
      }

      .global-auth-banner {
        margin: 1rem 1.25rem 0;
      }

      .action-status:empty {
        display: none;
      }

      .region-restore-controls:not(:has(button:not([hidden]))) {
        display: none;
      }

      .route-view[hidden],
      .primary-rail[hidden],
      .context-rail[hidden],
      .runtime-inspector[hidden],
      .secondary-rails[hidden],
      [data-panel-content][hidden] {
        display: none;
      }

      /* #120: every region collapses on its own, so the grid derives its tracks from what is
         actually visible instead of three fixed mode presets. */
      .control-ui-shell:has(.primary-rail:not([hidden])):has(.secondary-rails:not([hidden])) {
        grid-template-columns: 12rem minmax(0, 1fr) 15rem;
      }

      .control-ui-shell:not(:has(.primary-rail:not([hidden]))):has(.secondary-rails:not([hidden])) {
        grid-template-columns: minmax(0, 1fr) 15rem;
      }

      .control-ui-shell:has(.primary-rail:not([hidden])):not(:has(.secondary-rails:not([hidden]))) {
        grid-template-columns: 12rem minmax(0, 1fr);
      }

      .control-ui-shell:not(:has(.primary-rail:not([hidden]))):not(
          :has(.secondary-rails:not([hidden]))
        ) {
        grid-template-columns: minmax(0, 1fr);
      }

      .control-ui-shell[data-workspace-mode="focus"] .workspace-toolbar
        > .control-group[aria-label="Rail visibility"],
      .control-ui-shell[data-workspace-mode="focus"] #theme-controls {
        display: none;
      }

      .primary-rail,
      .secondary-rails,
      .route-view {
        transition:
          opacity 160ms ease,
          transform 160ms ease;
      }

      @media (max-width: 1100px) {
        .control-ui-shell {
          grid-template-columns: 11rem minmax(0, 1fr);
        }

        .secondary-rails {
          position: fixed;
          z-index: 40;
          top: 4.5rem;
          right: 1rem;
          bottom: 1rem;
          width: min(22rem, calc(100vw - 2rem));
          overflow-y: auto;
          border: 1px solid var(--border);
          border-radius: 12px;
          box-shadow: 0 1.25rem 3rem rgb(0 0 0 / 0.35);
        }

        .control-ui-shell:has(.primary-rail:not([hidden])) {
          grid-template-columns: 11rem minmax(0, 1fr);
        }

        .control-ui-shell:not(:has(.primary-rail:not([hidden]))) {
          grid-template-columns: minmax(0, 1fr);
        }
      }

      @media (max-width: 760px) {
        .control-ui-shell {
          display: block;
        }

        .primary-rail {
          position: fixed;
          z-index: 50;
          inset: 0 auto 0 0;
          width: min(18rem, calc(100vw - 3rem));
          overflow-y: auto;
          border-right: 1px solid var(--border);
          box-shadow: 1rem 0 3rem rgb(0 0 0 / 0.35);
        }

        /* #120: a 3-column drawer clipped every label; the nav is a single column now. */
        #primary-navigation {
          grid-template-columns: minmax(0, 1fr);
        }

        .secondary-rails {
          z-index: 45;
          inset: 4.5rem 0.75rem 0.75rem;
          width: auto;
        }

        .workspace-toolbar {
          position: sticky;
          z-index: 20;
          top: 0;
        }

        /* #120: the sticky toolbar wrapped into 3-4 rows on a phone. Keep rail visibility and the
           connection status; theme and workspace presets stay available in Settings. */
        .workspace-toolbar > #workspace-mode-controls,
        .workspace-toolbar > #theme-controls {
          display: none;
        }

        .global-shell-status {
          width: 100%;
          margin-left: 0;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        *,
        *::before,
        *::after {
          scroll-behavior: auto !important;
          transition-duration: 0.01ms !important;
          animation-duration: 0.01ms !important;
          animation-iteration-count: 1 !important;
        }
      }`;
}
