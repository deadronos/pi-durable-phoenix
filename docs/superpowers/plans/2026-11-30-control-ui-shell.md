# Phoenix Control UI Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the current single-page watchdog dashboard with the approved hybrid control shell while preserving every existing API and operator capability.

**Architecture:** Keep `renderDashboardHtml()` as the server entry point, split its large string into shell/styles/client renderers, and retain the existing Node HTTP/SSE endpoints. Browser-only preferences are persisted in local storage; all durable state continues to come from Phoenix APIs.

**Tech Stack:** TypeScript 7 native-stripping, Node built-ins, static HTML/CSS/JavaScript, node:test, SSE.

**Spec:** `docs/superpowers/specs/2026-11-30-control-ui-design.md`

## Global Constraints

- Keep `packages/watchdog` dependent only on Node built-ins.
- Do not add a frontend build step or third-party browser runtime.
- Preserve bearer auth, host allowlist, content-type checks, same-origin mutation checks, and explicit
  confirmation for swap/restart/rollback.
- Persist only presentation preferences in browser storage.
- Use Ember, Bone, and Graphite themes; Expanded is the first-run workspace mode.
- Keep all existing controls discoverable: status, slots, logs, crash log, usage, audit, backups,
  OpenCode auth/model, runtime config, swap, restart, rollback.
- Run `pnpm check`, `pnpm test`, and `pnpm docs:check`.

## Review Focus

- Unauthorized, stale, or disconnected SSE state: the last valid snapshot remains visible with an
  explicit connection state. Pin with dashboard renderer/integration tests.
- Destructive actions on narrow or keyboard-only layouts: controls remain reachable but cannot
  bypass confirmation. Pin with renderer assertions and an existing HTTP mutation test.
- Malformed local preferences or old storage versions: normalize to the documented defaults. Pin
  with client-contract assertions.
- Missing/empty usage, backup, audit, or crash data: each route renders loading, empty, and error
  copy rather than blank content. Pin with renderer assertions.
- Restored shell state hiding a route: every collapsed region has a visible keyboard-accessible
  restore control. Pin with shell landmark assertions.

---

## File Structure

- `packages/watchdog/src/dashboard-ui.ts`: public HTML composition entry point and no product data.
- `packages/watchdog/src/dashboard-ui-shell.ts`: route shell, landmark markup, dialogs, and route
  containers.
- `packages/watchdog/src/dashboard-ui-styles.ts`: responsive shell, themes, states, and motion.
- `packages/watchdog/src/dashboard-ui-client.ts`: existing API integration plus route, collapse,
  theme, and preference behavior.
- `packages/watchdog/test/dashboard-ui.test.ts`: focused renderer contract and regression tests.
- `packages/watchdog/test/dashboard.test.ts`: HTTP/SSE/action integration assertions.
- `docs/agents/architecture.md` and `docs/agents/tech-stack.md`: lockstep UI architecture note.

### Task 1: Pin the shell contract

**Files:**

- Create: `packages/watchdog/test/dashboard-ui.test.ts`
- Test: `packages/watchdog/test/dashboard-ui.test.ts`

**Interfaces:**

- Consumes: existing `renderDashboardHtml(): string`
- Produces: executable contract for later rendering tasks

- [ ] **Step 1: Write the failing `renders hybrid navigation and workspace modes` test**

```ts
it("renders hybrid navigation and workspace modes", () => {
  const html = renderDashboardHtml();
  for (const label of ["Overview", "Chat", "Sessions", "Automations", "Runtime", "Settings"]) {
    assert.match(html, new RegExp(`>${label}<`));
  }
  for (const mode of ["expanded", "compact", "focus"]) {
    assert.match(html, new RegExp(`data-workspace-mode="${mode}"`));
  }
});
```

- [ ] **Step 2: Write the failing `renders collapse and theme controls` test**

```ts
it("renders collapse and theme controls", () => {
  const html = renderDashboardHtml();
  assert.match(html, /aria-controls="primary-rail"/);
  assert.match(html, /aria-controls="context-rail"/);
  assert.match(html, /aria-controls="runtime-inspector"/);
  assert.match(html, /data-theme="ember"/);
  assert.match(html, /data-theme="bone"/);
  assert.match(html, /data-theme="graphite"/);
});
```

- [ ] **Step 3: Write the failing `retains every operator capability` test**

```ts
it("retains every existing dashboard capability", () => {
  const html = renderDashboardHtml();
  for (const id of [
    "btn-swap",
    "btn-restart",
    "btn-rollback",
    "btn-backup-now",
    "opencode-form",
    "config-editor",
    "logs-view",
    "crash-view",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});
```

- [ ] **Step 4: Run the focused test and verify it fails**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts`

Expected: FAIL because the current HTML has no hybrid shell or workspace-mode controls.

- [ ] **Step 5: Commit the renderer contract tests**

```bash
git add packages/watchdog/test/dashboard-ui.test.ts
git commit -m "test: define control UI shell contract"
```

### Task 2: Split and compose the dashboard renderer

**Files:**

- Create: `packages/watchdog/src/dashboard-ui-shell.ts`
- Create: `packages/watchdog/src/dashboard-ui-styles.ts`
- Create: `packages/watchdog/src/dashboard-ui-client.ts`
- Modify: `packages/watchdog/src/dashboard-ui.ts`
- Test: `packages/watchdog/test/dashboard-ui.test.ts`

**Interfaces:**

- Consumes: shell contract from Task 1
- Produces:
  - `renderDashboardShell(): string`
  - `renderDashboardStyles(): string`
  - `renderDashboardClient(): string`
  - existing `renderDashboardHtml(): string`

- [ ] **Step 1: Move the existing full-page markup into `renderDashboardShell()`**
- [ ] **Step 2: Move the current CSS into `renderDashboardStyles()`**
- [ ] **Step 3: Move the current inline behavior into `renderDashboardClient()`**
- [ ] **Step 4: Make `renderDashboardHtml()` compose exactly one HTML document from the three functions**
- [ ] **Step 5: Add a minimal shell skeleton, mode controls, and capability placeholders sufficient
      to satisfy the contract without implementing detailed route state**
- [ ] **Step 6: Run the renderer and dashboard integration tests**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts packages/watchdog/test/dashboard.test.ts`

Expected: PASS for the shell contract and all pre-existing HTTP behavior.

- [ ] **Step 7: Run the dashboard HTTP test alone and verify legacy behavior passes**

Run: `node --test packages/watchdog/test/dashboard.test.ts`

Expected: PASS for HTML serving, health, SSE, auth, actions, config, usage, audit, and backups.

- [ ] **Step 8: Commit the renderer split and shell skeleton**

```bash
git add packages/watchdog/src/dashboard-ui*.ts
git commit -m "refactor: split watchdog dashboard renderer"
```

### Task 3: Add shell, routes, themes, and persisted collapse state

**Files:**

- Modify: `packages/watchdog/src/dashboard-ui-shell.ts`
- Modify: `packages/watchdog/src/dashboard-ui-styles.ts`
- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Test: `packages/watchdog/test/dashboard-ui.test.ts`

**Interfaces:**

- Consumes: renderer functions from Task 2
- Produces:
  - route links for `overview`, `chat`, `sessions`, `automations`, `runtime`, `settings`
  - `data-workspace-mode` controls for `expanded`, `compact`, `focus`
  - local preference key `phoenix_control_ui_preferences_v1`

- [ ] **Step 1: Add the navigation regions and explicit restore buttons required by Task 1**
- [ ] **Step 2: Add `data-theme="ember|bone|graphite"` controls and theme token blocks**
- [ ] **Step 3: Add route containers while keeping existing element IDs stable**
- [ ] **Step 4: Add client functions `setWorkspaceMode(mode)`, `toggleRegion(region)`,
      `setTheme(theme)`, and `loadPreferences()`**

`loadPreferences()` must normalize unknown JSON, unknown versions, and missing fields to:

```text
theme=ember
mode=expanded
collapsedRegions=[]
collapsedPanels=[]
```

- [ ] **Step 5: Add `aria-expanded`, `aria-controls`, visible focus rings, and reduced-motion
      handling to all collapse/theme controls**
- [ ] **Step 6: Run the renderer contract test and verify it passes**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit shell state and navigation**

```bash
git add packages/watchdog/src/dashboard-ui-shell.ts packages/watchdog/src/dashboard-ui-styles.ts packages/watchdog/src/dashboard-ui-client.ts packages/watchdog/test/dashboard-ui.test.ts
git commit -m "feat: add collapsible control UI shell"
```

### Task 4: Map every current dashboard capability into the shell

**Files:**

- Modify: `packages/watchdog/src/dashboard-ui-shell.ts`
- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Modify: `packages/watchdog/test/dashboard-ui.test.ts`
- Modify: `packages/watchdog/test/dashboard.test.ts`

**Interfaces:**

- Consumes: route containers from Task 3
- Produces: Overview, Runtime, and Settings views that use existing IDs and endpoints

- [ ] **Step 1: Place status, slots, runtime pulse, usage, attention, audit, and backup summary on
      the Overview route**
- [ ] **Step 2: Place logs, crash log, slot controls, auth/model setup, and raw config on the
      Runtime route**
- [ ] **Step 3: Place theme, workspace mode, and chat-default controls on the Settings route**
- [ ] **Step 4: Add explicit disabled placeholders for Chat, Sessions, and Automations that say
      “agent control adapter unavailable” rather than pretending to provide data**
- [ ] **Step 5: Extend `dashboard.test.ts` to assert the old actions still respond while the new
      shell is served**
- [ ] **Step 6: Run the watchdog dashboard suite**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts packages/watchdog/test/dashboard.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit route migration**

```bash
git add packages/watchdog/src/dashboard-ui-shell.ts packages/watchdog/src/dashboard-ui-client.ts packages/watchdog/test
git commit -m "feat: map watchdog tools into control UI routes"
```

### Task 5: Complete async, responsive, and failure states

**Files:**

- Modify: `packages/watchdog/src/dashboard-ui-shell.ts`
- Modify: `packages/watchdog/src/dashboard-ui-styles.ts`
- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Test: `packages/watchdog/test/dashboard-ui.test.ts`

**Interfaces:**

- Consumes: all routes and existing API calls
- Produces: loading, empty, error, reconnect, unauthorized, narrow-layout, and reduced-motion
  presentation

- [ ] **Step 1: Add one shared `renderAsyncState(target, state, safeMessage)` client helper**
- [ ] **Step 2: Add loading, empty, error, and unauthorized states for usage, audit, backups,
      config, auth, and SSE**
- [ ] **Step 3: Preserve the last valid runtime snapshot while showing `Live stream reconnecting`**
- [ ] **Step 4: Add narrow-width rail drawer and inspector/context sheet behavior**
- [ ] **Step 5: Verify destructive action dialogs remain modal and cannot fire on close/cancel**
- [ ] **Step 6: Run focused tests and static checks**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts packages/watchdog/test/dashboard.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 7: Commit state and responsive behavior**

```bash
git add packages/watchdog/src/dashboard-ui*.ts packages/watchdog/test
git commit -m "feat: finish control UI states and responsive shell"
```

### Task 6: Update architecture documentation and verify the phase

**Files:**

- Modify: `docs/agents/architecture.md`
- Modify: `docs/agents/tech-stack.md`
- Modify: `docs/agents/deploy-and-runtime.md`

**Interfaces:**

- Consumes: completed Phase A shell
- Produces: documented static frontend boundary and existing feature mapping

- [ ] **Step 1: Document the dependency-free shell, split renderer files, browser-only preferences,
      and absent Phase B/Phase C capabilities**
- [ ] **Step 2: Run the full verification commands**

Run: `pnpm check && pnpm test && pnpm docs:check`

Expected: PASS.

- [ ] **Step 3: Commit Phase A documentation**

```bash
git add docs/agents
git commit -m "docs: document control UI shell"
```
