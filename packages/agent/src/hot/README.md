# Hot zone

Tool modules in this directory are **re-imported in place** by `HotZone`
(`packages/agent/src/hotzone.ts`): an edit here takes effect on the next turn,
with no Blue/Green swap and no `/deploy` drift.

Conventions:

- One extension per file (`*.ts`, `*.mts`, `*.js`, `*.mjs`); export it as `default`,
  `extension`, or a `createPlugin()` factory — same shapes the plugin loader accepts.
- Files starting with `_` or `.`, `*.test.ts` and `*.d.ts` are ignored.
- Extensions are replaced **by name** on reload, so keep the name stable to avoid
  leaving the old copy installed.
- Modules must be stateless: ESM cannot be unloaded, so every reload allocates a new
  instance. Don't hold timers, sockets or caches at module scope.
- A module that fails to import keeps the previous version serving; the error shows
  up in `phoenix_status` (`hotZone.errors`).
- Only the extension surface is hot (tools, sections, hooks). Commands, config schema,
  the runtime loop, the watchdog and the image remain cold — those still need a swap
  or a rebuild.
