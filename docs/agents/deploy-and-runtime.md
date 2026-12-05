# Deploy & Runtime Operations

## Local Docker Redeploy

From a clean checkout, build the image before stopping the worker. Stage its agent code in the alternate slot while the service is stopped.

```bash
docker compose build phoenix
docker compose stop phoenix
docker compose run --rm --no-deps --pull never -T --user phoenix --entrypoint node phoenix \
  packages/watchdog/src/bootstrap.ts --stage-candidate
# Use the candidate slot printed above in place of <candidate-slot>.
docker compose run --rm --no-deps --pull never -T --user phoenix --entrypoint node phoenix \
  packages/watchdog/src/bootstrap.ts --activate-slot <candidate-slot>
docker compose up -d --no-build --force-recreate phoenix
docker exec pi-phoenix curl -fsS http://127.0.0.1:3030/healthz
```

Check the reported slot and generation against the activation output. Watchdog can fall back to the previous slot if the candidate fails to boot. Use the same Compose files for every command in Tailscale mode. The in-container health request also works without a published port.

The shared SQLite backup engine is `packages/backups` and ships in each agent slot. `Dockerfile`
copies its `package.json` and `tsconfig.json` before the frozen workspace install, then `seedSlot()`
copies its source and manifests with the other agent packages. Keep its entry in deploy drift
inventory so live, staging, image, and origin trees compare the same package set; the bootstrap test
guards both the slot contents and the Docker manifest copy.

Existing slots marked `.seeded` are left untouched by ordinary bootstrap, so adding a package to the
seed list does not retrofit those slots. Use the supported staged deploy to seed the candidate slot,
or the explicit force-resync path when intentionally replacing both slots.

## Host Deploy Broker (`deploy/host-deploy-broker.ts`)

- The agent container has no Docker socket. Its bind-mounted queue `./.phoenix-broker` carries requests and results. The Watchdog supervises crashes inside the same container, where the agent user has passwordless sudo.
- `phoenix_request_rebuild` opens a Telegram approval prompt and then queues the request. The broker's default watcher only previews requests. On the host, inspect the pending request and authorize its exact ID and digest.

  `/rebuild [ref]` is the same request path from Telegram (#121): it writes `rebuild-request.json`
  through `writeRebuildRequest()` and replies with the request id **and** the sha256 digest of the
  bytes just written. Nothing is rebuilt yet — the broker still requires
  `--approve <id> <digest>`, and it refuses a dirty host tree, a request older than 15 minutes, or a
  request during the cooldown. The `/rebuild` reply says so explicitly; a command that implied the
  rebuild had started would be wrong.

  ```bash
  node deploy/host-deploy-broker.ts --once
  node deploy/host-deploy-broker.ts --approve <id> <digest>
  ```

- The host validates the request age, cooldown, allowed ref, and clean working tree. Cooldown history stays in `hostStateDir` (the host Git metadata directory, `phoenix-broker/`) and is never written to the bind-mounted queue, so nothing inside the container can rewrite it.
- **Compose overlays are preserved.** Every `docker compose` call gets the files from `COMPOSE_FILE` as `-f` (or `composeFiles` when called as a library), in the order compose parses them. Recreating `phoenix` with only the base file would drop the Tailscale sidecar and publish host ports again (#110). Set the same `COMPOSE_FILE` for the broker process as you use manually.
- `packages/agent/src/deploy-report.ts` owns bounded tree and Git comparisons and report composition. Shared report types and `DEPLOY_PACKAGES` remain in core, and Telegram formatting stays at the channel edge. `phoenix_status` and the `/deploy` runtime projection use the agent builder; slot swaps, rebuild IPC, and host broker authorization stay at their existing host boundaries.
- **The deploy report never hides a warning (#121).** `formatDeployReport()` renders every
  `report.warnings` entry, not only the ones that happen to coincide with drift, and a tree scan
  that stops at the 4,000-file cap is reported as `⚠️ tree scan capped at 4000 files`. Timestamps are
  UTC by default; `/deploy` no longer hardcodes `Europe/Berlin`.
- **Requests are bounded at 64 KiB** (`MAX_REQUEST_BYTES`): an oversized `rebuild-request.json` is recorded as `rejected` and left in place instead of being parsed.
- The host broker remains a standalone `node deploy/host-deploy-broker.ts` entrypoint (see `deploy/com.pi-phoenix.deploy-broker.plist.example` for launchd and `PHOENIX_REPO_ROOT` / `PHOENIX_BROKER_DIR` / `PHOENIX_BROKER_ALLOW_REFS` overrides). Request parsing and digest handling live in `deploy/broker/request.ts`, the host lock in `deploy/broker/lock.ts`, Compose execution and health checks in `deploy/broker/compose.ts`, and atomic file I/O/types in `deploy/broker/{files,types,index}.ts`; `host-deploy-broker.ts` remains the orchestration and CLI composition root. The helper files are host checkout siblings and are loaded directly by Node, not bundled into the container image or agent slots. Its atomic JSON writer stays local to the broker (`deploy/broker/files.ts`); failed temp writes and renames remove only that write's temp file.
- Host approvals run one deploy at a time via `phoenix-broker/deploy-active`. The lock records its owner PID; a lock whose PID is gone (host crash, `SIGKILL`) is recovered automatically on the next `--approve`, and an in-progress deploy is still refused. Only a lock directory with no owner file and a fresh mtime is treated as held.
- **Recovery is one critical section** (`deploy-active.recovery`), because two brokers recovering the same dead lock used to delete each other's fresh lock — two deploys at once. A contender that arrives mid-recovery retries instead of stealing; the stale lock is moved aside with `rename` and inspected (`deploy-active.stolen-<uuid>`, removed immediately unless it turns out to be live, in which case it is put back); ownership is verified by reading `owner.json` back; `release()` only removes a lock that still names its own PID. See `docs/agents/deployment-architecture.md` and `packages/watchdog/test/deploy-lock-race.test.ts`. If recovery ever looks wedged, `deploy-active.recovery` is safe to inspect; a lock whose recorded PID is dead is reclaimed on the next `--approve`.
- With slot updates enabled, the broker preserves the previous slot, stages the new agent while the service is stopped, and checks readiness for the activated slot and generation. On failure it restores the prior slot and image, then waits for the restored worker before reporting a rollback.
- Readiness requires a fresh heartbeat from the live worker in the expected slot and generation.
  An unreadable heartbeat fails readiness immediately. The watchdog gives an established worker
  until the stale deadline before killing it. The dashboard can still serve during recovery.
- Keep the worker heartbeat timer referenced in headless mode so the process stays alive without
  Telegram polling. Write heartbeat files atomically, including in test fixtures.

## Control UI Dashboard During Watchdog Operations

The control shell depends on the watchdog process (`packages/watchdog/src/watchdog.ts`). The dashboard server **stops with watchdog termination** but survives and continues serving **during agent child lifecycle events** (crash, restart, slot swap, rollback) while the watchdog supervisor remains alive:

**Agent child restart or crash:**

- The HTTP listener remains running and responsive.
- SSE stream (`/api/events`) notifies the browser of heartbeat timeout or resume.
- The browser preserves the last valid runtime snapshot and shows "Live stream reconnecting" status while SSE reconnects.
- Sessions and Chat keep the last valid projection in memory while their separate agent stream reconnects. A worker booted from a slot without the adapter leaves the control API unavailable (503) until a compatible worker starts; the Chat workspace disables its composer instead of guessing state.
- Chat mutations are durable tasks, so a prompt admitted just before a slot swap survives the restart. Reconnect re-reads the projection, and a retry reusing the same `requestId` returns the recorded task instead of admitting a second turn.
- Shared Main mirroring to Telegram uses stable `web:<requestId>:input` / `web:<requestId>:output` queue IDs. Delivery is owner-only, happens after redaction, and is retried independently: a Telegram outage never blocks the browser turn. Telegram-origin turns are never mirrored back, because that channel already delivered them.
- Invalid or incomplete snapshot updates are rejected by `buildSnapshotView` before DOM mutation, so stale data never corrupts the display.

**Blue/Green slot swap or agent rebuild:**

- Dashboard remains available throughout the swap. The `/api/status` endpoint shows the transitional state and eventual active slot.
- When the new slot's first heartbeat arrives, SSE sends the updated generation and slot symlink.
- Both slot pathways (blue and green) are always rendered; the UI shows the current active symlink and permits operators to trigger swap/restart/rollback only after explicit confirmation.

**Stale heartbeat display:**

- When heartbeat updates stop arriving (agent crash or unresponsive), the UI shows the last received timestamp in the "Heartbeat" field (e.g., "5m 23s ago").
- No pre-deadline warning or degraded state is displayed. SSE delivers new snapshots only when watchdog status changes (heartbeat received, process exit, swap/rollback events).

**Browser state across agent restarts:**

- Theme, workspace mode (expanded/compact/focus), collapsed regions, and chat behavior defaults persist in `localStorage` and survive agent restarts.
- Runtime and session state never lives in browser storage — all durable state is served fresh via API and SSE after reconnect.

**Watchdog restart/container stop:**

- If the watchdog process terminates, the HTTP listener on 127.0.0.1:3030 becomes unavailable. The browser cannot recover without watchdog restart.

For local headless workers, keep `PHOENIX_DATA_DIR` short enough for `phoenix-control.sock` to fit
the operating system's filesystem Unix-socket limit. The worker binds the socket before reporting
readiness. Validate the **full path in UTF-8 bytes** before binding or probing for a stale socket:
libuv silently truncates a long socket name, so a too-long path yields a socket the adapter can
never reach.

## Agent Docs in the Image and in Slots

`Dockerfile` copies `AGENTS.md`, `docs/` and `scripts/` into `/app`; `seedSlot()` in `packages/watchdog/src/bootstrap.ts` copies the same files into each slot. Both are required for `pnpm docs:check` to run where agents actually work:

- `/app` has no `.git`, so `scripts/check-agent-docs.ts` falls back to a working-tree diff for its doc-drift rules.
- Slots carry `AGENTS.md` + `docs/` + `scripts/` and a `docs:check` script in their root `package.json`, so a self-editing agent can read the guidance and validate its own doc updates before `phoenix_request_swap`.
- Regression guard: `packages/watchdog/test/bootstrap.test.ts` asserts both the seeded slot contents and the `COPY` lines in the `Dockerfile`. Adding a new root-level doc or script means adding it in three places: `Dockerfile`, `seedSlot()`, and that test.

## When the Config File Is Wrong (#57 follow-up)

A rejected `phoenix.config.json` used to be a `console.warn` and nothing else: the agent kept running
with **built-in defaults** — model, personas, roles and tool settings all reverted — and nobody was
told. Two changes:

- **It is visible.** `PhoenixConfigStore.health()` reports `{ ok, errors, checkedAt, effective }`,
  `/status` prints a `Config: ⚠️ INVALID` line with the first errors, and a Telegram notice goes to the
  owner once per distinct error signature (an editor saving the same broken file does not spam). An
  `"type":"error"` audit event lands in `deploy-history.jsonl`.
- **What "effective" means.** `defaults` = the file was rejected at boot and built-in defaults are in
  effect; `previous` = the file became invalid while running, so the last valid values stay in effect.
  Fixing the file clears it on the next mtime change — no restart needed.

**Nested sections are partial-friendly.** Every field whose consumer resolves its own default is
optional, so `"vnc": { "password": "…" }` is valid instead of rejecting the whole file. Fields that
change behaviour by _existing_ (a heartbeat interval, a retention policy, an MCP server's command)
stay required — those should not be guessed.

## Context cost and the compaction cap (#104)

The model advertises a 1,000,000-token window; the useful context is far smaller. With the stock
`reserveTokens: 16384` the compaction trigger sat at ~984k, so nothing compacted and every call paid
the large-context price — measured $0.00351/call above 400k against $0.00109 below 100k, with the 8
cache-miss calls costing $0.067–0.086 each.

`harness.compaction.maxContextTokens` (default **400 000**) caps the effective window. `/status` shows
the live value (`Compaction: 400k of 1M (reserve 600k)`) and the boot log prints it once.

**Tuning, in the words of the decision:** 400k is a guess at "where deepseek is snappy" — watch for
summaries that drop detail you still needed and raise it (500k–600k) if that happens. Lower it if
latency or cost matter more than depth. The knob is hot-reloaded from `phoenix.config.json`, so no
deploy is needed to change it.

## Backups (#57)

Scheduled backups were **silently disabled for months**: `maybeRunScheduledBackup()` gated on
`cfg?.enabled`, and a valid-but-partial `phoenix.config.json` has no `backups` section, because
`createDefaultPhoenixConfig()` only ran when the file was missing or invalid. Zero `"type":"backup"`
events ever existed in `deploy-history.jsonl`.

Fixed in two places:

1. **Section defaults are merged recursively at load** (`mergeSectionDefaults` in
   `phoenix-config.ts`), so every `opt(...)` section is present at runtime and
   `PhoenixConfigStore.get()` returns `ResolvedPhoenixConfig` with those sections non-optional. A
   section that is explicitly `false` in the file stays false; only _absent_ keys get defaults.
   Nested objects merge to any depth, inside **required** sections too — the first version merged one
   hardcoded level of a hardcoded list, so `harness.compaction.maxContextTokens` (#104) deployed as a
   silent no-op. Absent _required_ sections are not resurrected: a missing `model` block must still
   fail validation. `sessions` is excluded — it documents no default, and inventing one would start
   pruning sessions for configs that never asked for it.
2. **A backup is now a set, not a file.** `createBackupSet()` snapshots `agent.sqlite`,
   `memory.sqlite`, `telegram.sqlite` and `phoenix.config.json` under **one stamp** (restoring
   `agent.sqlite` alone is not a restore — the others are written against it), writes
   `backup-<stamp>.json` describing the contents, and runs `PRAGMA integrity_check` on every copy it
   produces. A snapshot that fails the check is deleted and the call throws, rather than leaving a
   plausible-looking file to be trusted later. Retention counts **sets**: 7 sets × ~12 MB ≈ 84 MB.

`/status` now reports `Backups: N set(s), newest Xh ago` (or `none yet`, or `disabled`), so a stalled
scheduler is visible instead of silent.

The runtime backup filesystem must support hard links within `backups/`. An interrupted writer
can leave an empty `backup-<stamp>.lock` directory. Future scheduled runs use fresh stamps. To reuse
that exact stamp, stop backup writers before removing the empty reservation with `rmdir`. If no
manifest was published, the normal stale-file sweep clears orphaned members after one hour. If a
manifest exists, the stamp remains published.

### Restore drill (executed 2026-12-01, not just documented)

```bash
# 1. pick a set and restore it somewhere scratch — never over the live database
stamp=$(ls /app/runtime/backups | grep '^backup-.*\.json$' | tail -1 | sed 's/backup-//;s/\.json//')
mkdir -p /tmp/restore
cp /app/runtime/backups/agent-$stamp.sqlite /tmp/restore/agent.sqlite

# 2. prove the copy is a database, not bytes
sqlite3 /tmp/restore/agent.sqlite 'PRAGMA integrity_check;'      # → ok

# 3. compare against live to know exactly what the snapshot contains
sqlite3 /tmp/restore/agent.sqlite 'select count(*) from conversations;'
sqlite3 /app/runtime/data/agent.sqlite 'select count(*) from conversations;'
```

Drill result: restored `agent.sqlite` (11.8 MB) opened with `integrity_check → ok`, 9 conversations
and 3088 of 3096 tasks, newest entry id 6583 against live 6599 — the delta is the write window, which
is exactly the loss a restore implies. `memory.sqlite` passed integrity and answered an FTS query;
`phoenix.config.json` came back byte-identical (`cmp` clean).

**Restoring for real** (deliberate, not scripted — it overwrites live state):

1. Stop the agent (`docker compose stop phoenix`) so nothing is mid-write.
2. `cp` the wanted files over `/app/runtime/data/`, keeping the current ones as `*.pre-restore`.
3. Start it, then run `/status` and `sqlite3 … 'PRAGMA integrity_check;'` before trusting anything.

**What this still does not protect against:** every backup lives on the same `phoenix_runtime`
volume as the data, so a `docker volume rm` or a dead disk takes both. That is the open decision in
#57 — host bind mount (cheap, survives volume loss) versus object storage via `restic` (survives the
host). Until one is chosen, treat these as protection against _logical_ damage only.

## Shared Headless Desktop (#78)

The image ships a headless X11 desktop with a browser so the agent can use GUI-only applications and
so the owner can watch or take over. Everything is lazy: nothing starts until `desktop_input` is used.

| Piece      | Choice                                                                    | Why                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server     | `Xvfb :99`, `-nolisten tcp`                                               | X never touches the network; VNC is the only remote path                                                                                                               |
| Desktop    | `xfwm4` + `xfce4-panel` + whisker                                         | A panel, app menu, file manager and PDF viewer make a _human takeover_ possible without knowing keybindings (#94). fluxbox proved input grounding; it is not a desktop |
| Dock       | chromium, terminal, thunar, mousepad, zathura, screenshooter, taskmanager | Each maps to a task actually performed on this box; nothing decorative                                                                                                 |
| Background | flat `#101820` via `xsetroot`                                             | A photo wallpaper roughly triples screenshot size, and screenshots cost image tokens                                                                                   |
| Input      | `xdotool`                                                                 | Click/type/key/scroll work; **drag does not** (see #78)                                                                                                                |
| Screenshot | `scrot` → PNG                                                             | ~1.4k image tokens at 1280x800; cost is iteration count, not pixels                                                                                                    |
| Remote     | `x11vnc` with `-rfbauth`                                                  | Never unauthenticated; password file is generated on first start                                                                                                       |
| Browser    | `chromium` with a persistent profile                                      | `--no-sandbox` is required (no user namespaces in this container) and `--disable-dev-shm-usage` follows from the 64 MB `/dev/shm` — both load-bearing                  |

The panel layout and its launchers are seeded **once** on first start, through **`xfconf-query`** —
the API the panel's own preferences dialog uses — and an existing layout is never overwritten:
rearrange the dock through the GUI and it survives restarts. To add an app, drop its `.desktop` file
on the panel, or add the desktop id to `DOCK_ITEMS` in `packages/agent/src/desktop.ts`.

### How the panel is seeded, and why not by writing its XML (verified 2026-12-01, XFCE 4.20)

`xfconfd` owns `~/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml`. Two traps, both of which
made four earlier attempts fail:

1. **The file lives one directory deeper than it looks.** The channel XML is under `xfce4/xfconf/`,
   not `xfce4/`. Everything written to `~/.config/xfce4/xfce-perchannel-xml/xfce4-panel.xml` was
   never read by anything — the panel simply created its own default layout and autosaved it.
2. **`xfconfd` caches the channel in memory** and rewrites the file behind any writer it did not see,
   so editing the XML even at the right path is lost (or never loaded) while `xfconfd` runs.

So the seed is a list of `xfconf-query -c xfce4-panel -p … -n -t … -s …` calls
(`buildPanelSeedCommands()` in `packages/agent/src/desktop.ts`), run **before** `xfce4-panel` is
spawned — `xfconf-query` starts `xfconfd` on demand over the session bus we created. Order matters: a
panel that finds a finished layout at startup never autosaves its default one over it.

A launcher plugin is a **directory** `~/.config/xfce4/panel/launcher-<id>/` holding the `.desktop`
files, referenced from the plugin's `items` array; `panel/launcher-<id>.rc` is silently ignored in 4.20
and the panel then renders an empty button. `launcher-<id>` must match the `plugin-<id>` number.

Demonstrate the result on a live desktop (`DBUS_SESSION_BUS_ADDRESS` from
`tr '\0' '\n' < /proc/$(pgrep -x xfce4-panel | tail -1)/environ`):

```sh
xfconf-query -c xfce4-panel -p /panels/panel-2/plugin-ids -v   # 2 3 4 5 6 7 8
xfconf-query -c xfce4-panel -p /plugins/plugin-2/items -v      # chromium.desktop, …
```

`~/.config/xfce4/.phoenix-panel-seeded` is the marker: seeding runs exactly once, so a human layout is
never clobbered. A **partially** failed seed deliberately leaves the marker out and retries next start
rather than keeping a half-built panel. If an `xfce4-panel` window already exists on `:99` and the
layout is already seeded, the agent does not spawn a second one (and never kills one it did not make).

The start waits for the panel window (`xdotool search --class xfce4-panel`) before reporting the
desktop as up — a screenshot taken the instant after the spawn catches an unmapped panel and looks
exactly like a failed seed.

**X11 is deliberate.** Wayland has no reliable synthetic input or root-window capture, so `Xvfb` is
what makes click/type/screenshot work at all; do not "modernise" this.

### Enabling it

`phoenix.config.json` → `desktop: { enabled: true }`. That is a **runtime** flag: no rebuild, no swap.
`desktop.persist` (default **true**) keeps the Chromium profile — cookies, logins, 2FA-passed sessions
— at `/home/phoenix/desktop/chromium` on the persisted `phoenix_home` volume, so the owner can log in
by hand once over VNC and the agent can reuse that session. Set `persist: false` for a disposable
desktop that wipes the profile on every start.

**This is a real tradeoff, not a freebie:** a persisted session plus an agent that reads untrusted web
content means a hostile page is one rendered "click Approve" away from acting inside a logged-in
session. The mitigations in place are the owner-only `desktop_*` tools (guests must never see the
owner's inbox), the #61 fence on browser output, and VNC bound to loopback. What is _not_ mitigated:
the agent itself can still be talked into clicking something. Treat the desktop as the owner's hands,
not as a sandbox.

### Connecting over VNC

`docker-compose.yml` publishes `127.0.0.1:5901` (host) → container `5900`. From the host:

```bash
ssh -L 5901:127.0.0.1:5901 <host>
vncviewer 127.0.0.1:5901                   # password: /app/runtime/data/desktop/vnc-password.txt
```

With the Tailscale overlay the `ports:` publish is reset to empty, so that host port does not exist.
`phoenix` shares the sidecar's network namespace, so serve the loopback listener from the sidecar:

```bash
docker exec -it pi-phoenix-tailscale tailscale serve --tcp 5900 tcp://127.0.0.1:5900
```

The host side is deliberately not 5900: macOS ships Screen Sharing on 5900, so publishing it fails
to bind and the container (and any rollback that recreates it) never starts. Inside the container
`x11vnc` still listens on 5900.

**The password.** `desktop.vnc.password` in `phoenix.config.json` is used verbatim (RFB truncates to
8 characters, so pick something you can type on a phone). Leave it unset and a random 8-character
password is generated, with the clear text written to
`/app/runtime/data/desktop/vnc-password.txt` (0600) beside the hash file — `x11vnc -storepasswd` is
one-way, and a secret nobody can read is a lockout, not a credential. `desktop_status` reports
`vnc.passwordSource` so you know which of the two is in play.

**This is raw RFB (`RFB 003.008`), not HTTP.** `vnc://127.0.0.1:5901` works on macOS only because the
OS hands that URL to the Screen Sharing app; Safari and every other browser cannot open VNC directly.

### Browser access (noVNC on the dashboard, #89)

`http://127.0.0.1:3030/desktop/vnc.html` — the dashboard serves the noVNC client from
`/usr/share/novnc` and tunnels RFB over a WebSocket at `/desktop/websockify`. Works in Safari,
Firefox, or an iPad on the tailnet. There is **no `websockify` process**: the dashboard opens a plain
TCP connection to `127.0.0.1:5900` and pipes both directions, which is all websockify does.

When nothing listens on the VNC port, the upgrade is answered **503 with a JSON body** naming the
port and both remedies (`desktop_input start`, `desktop.startOnBoot`) instead of a bodiless 502 —
a browser can only render "failed to connect", so the reason has to travel in the response. One log
line per transition, not per retry (#271).

**The proxy is not authentication.** The dashboard may have no token at all, so the RFB password
(`x11vnc -rfbauth`) remains the gate — noVNC prompts for it. What the proxy changes is reachability:
anything that can reach `:3030` can now reach the VNC port, which is one more reason `:3030` stays
loopback/tailnet-only. Static serving is limited to `text/html`, `js`, `css`, `svg`, `png`, fonts;
`..` segments are rejected after decoding, containment is verified on `realpathSync()` (a symlink
inside `/usr/share/novnc` can point anywhere), and any other upgrade path is destroyed.

Since #107 the WebSocket upgrade is guarded like every HTTP route: allowed `Host`, dashboard token
(`?token=` in the WebSocket URL — browsers cannot set an `Authorization` header on a WebSocket) and
a same-origin `Origin`. With `PHOENIX_DASHBOARD_TOKEN` set, open noVNC as
`/desktop/vnc.html` from the page that already holds the token, or append the token to the tunnel
URL via noVNC's `path` parameter; unset (the default) needs nothing.

The Tailscale overlay publishes no ports at all; use `tailscale serve --tcp` there.

Known rendering gap: Latin/Cyrillic/Arabic render fine (`fonts-dejavu-core`), and CJK needs
`fonts-noto-cjk` — it is in `deploy/apt-packages.txt`, so the next image rebuild picks it up. Before
that rebuild, Chinese/Japanese pages show tofu boxes.

Chromium is started with `--no-sandbox --test-type`: the first is required (no user namespaces here),
the second suppresses the "unsupported command-line flag" infobar that would otherwise appear in
every screenshot.

Every synthetic input action appends one JSONL line to
`/app/runtime/data/desktop/desktop-actions.jsonl` (timestamp, action, coordinates, and the frontmost
window title), so "what did it click last night" has an answer. A `type` action records `textChars`,
**never the text** (#108): whatever gets typed into a browser form — including a password — must not
be replayable from a log file.

Input is passed with `--` after the xdotool verb (`xdotool type --delay 12 -- <text>`,
`xdotool key -- <chord>`), so a value starting with `-` is typed instead of parsed as a flag. `key`
is additionally validated against a keysym/chord allowlist (`Return`, `ctrl+l`, `alt+Tab`, `F5`;
four parts maximum) — a rejected value never reaches `xdotool`. Every `run` has a 30 s timeout
(`RUN_TIMEOUT_MS`, exit code 124 with a "timed out" message) and a 1 MiB output cap, so a hung
`xdotool`/`scrot` cannot wedge a tool call.

**The VNC password is not passed in argv.** `x11vnc -storepasswd <pass> <file>` is readable from
`/proc/<pid>/cmdline`, so the agent runs `x11vnc -storepasswd <file>` under `script -qec` — the pty
it insists on — and writes the password (plus verification and the `[y]` confirmation) to stdin. If
`script` is unavailable it falls back to argv and logs that the secret is briefly visible; the
prompt path needs no extra package (`script` comes from `bsdutils` in the base image).

### Changing the image or the port: how that request actually travels

The desktop needs two things this container cannot give itself — apt packages and a published port.
Both live outside `packages/agent`, so a **swap is not enough**; the path is:

1. Commit the `Dockerfile` / `deploy/apt-packages.txt` / `docker-compose.yml` change, push, merge to
   `main`.
2. Call `phoenix_request_rebuild({ ref: "<40-char sha>" })`. This writes a request to the file-based
   broker queue (`/app/runtime/broker`, the bind-mounted `./.phoenix-broker`).
3. The owner approves the request in Telegram (which queues `rebuild-request.json`), and then runs
   `node deploy/host-deploy-broker.ts --approve <id> <digest>` on the host. In the host checkout of
   this repo, the broker verifies the SHA is an ancestor of `origin/main`, requires a **clean**
   working tree, ff-merges, runs `docker compose build phoenix`, stages/activates the new slot while
   `phoenix` is stopped (when `resyncSlots !== false`), runs
   `docker compose up -d --no-build --force-recreate phoenix`, and verifies worker readiness.
4. Because the broker runs `docker compose` **in this repo**, a committed `ports:`/`environment:`/
   `volumes:` change is applied by that same run — that is how the 5901 VNC mapping arrives. There is
   no separate overlay to request; the compose file _is_ the overlay.

Volumes survive a rebuild, so the browser profile and the VNC password persist across it. Slots
survive too: the rebuilt image changes `/app`, not the live slot, so agent code still arrives by swap.

Two rebuild failures worth knowing before you hit them (#78): the `Dockerfile` must create
`/home/phoenix/desktop` **after** `useradd phoenix` (a `chown -R phoenix:phoenix` before the user
exists dies with `chown: invalid user`), and publishing `127.0.0.1:5900` fails with
`bind: address already in use` on macOS because launchd owns 5900 for Screen Sharing — which is why
the compose mapping is host `5901` → container `5900`.

## What Slot Preflight Covers (#63)

`phoenix_preflight` (and the pre-check inside `phoenix_request_swap`) runs `pnpm -r typecheck`,
`oxlint` and `oxfmt --check` **inside the staging slot**. A slot is not the monorepo:

| Present in a slot                                           | Absent from a slot               |
| ----------------------------------------------------------- | -------------------------------- |
| `packages/{core,backups,memory,channel-telegram,agent}/src` | `packages/*/test`                |
| `docs/`, `scripts/`, `AGENTS.md`                            | `packages/watchdog` (image code) |
| root configs + toolchain devDeps                            | `.git`, CI workflows             |

So preflight proves the **shipped source** compiles and lints; it cannot prove the **test suite** does.
That gap used to be invisible: `packages/agent/test/preflight.test.ts` imported
`../../watchdog/src/bootstrap.ts`, so copying the test directory into a slot made preflight fail with
`TS2307` — the agent suite was never typechecked in the environment where agents actually work.

Fixed by giving the test a local fixture (`packages/agent/test/slot-fixture.ts`) that seeds a
slot-shaped workspace itself, plus a guard test asserting that no file under
`packages/{core,backups,memory,channel-telegram,agent}/test` imports a package a slot does not contain (relative
`../../watchdog/...` and `@pi-phoenix/watchdog` both count). The fixture deliberately duplicates the
layout from `packages/watchdog/src/bootstrap.ts` rather than sharing it, because the watchdog depends
on nothing but node builtins — it has to boot when the agent code is broken, so it must not start
importing shared packages to please a test. Drift is caught by running the real preflight against the
fixture.

**Practical rule:** stage `src` (plus `core/test` if you changed it) into a slot; test-only changes are
verified in CI, not by preflight.

## OpenCode Credentials: Which Store Wins (#131)

The agent and the dashboard share **one** resolver, `resolveOpenCodeKey()` in
`packages/core/src/opencode-credentials.ts`, and it reads **three** sources in this fixed order:

| Order | Source                                                                                                                                                             | Written by                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| 1     | `OPENCODE_API_KEY` (env) — an **empty** value counts as absent                                                                                                     | container env                                              |
| 2     | `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` → `opencode-go` (falling back to `opencode`), or `PHOENIX_OPENCODE_AUTH_PATH` when set — **Phoenix's store** | dashboard `POST /api/auth/opencode`, `opencode auth login` |
| 3     | `~/.pi/agent/auth.json`, or `PHOENIX_PI_AUTH_PATH` when set — **the pi CLI's store, fallback only**                                                                | `pi auth login`                                            |

The pi store is read and **never written**: that file belongs to the pi CLI, and Phoenix does not
manage pi. Precedence runs the other way too — a key in Phoenix's own store always beats the pi
store, even when the pi store was updated more recently. So `pi auth login` alone is enough to boot
and complete a turn, while the dashboard stays the canonical place to change the key.

Two stores holding **different** keys is a real state, not an error to repair. Boot logs one warning
naming **both paths** and both fingerprints (`sha256:<8 hex> len:<n>`, never a value), appends a
`disagree` event to the auth audit trail, and uses Phoenix's key. `/status` prints that warning even
when the provider is configured — it is the only state where two surfaces disagree.

A **missing** key does not stop boot: the agent still starts (so `/status` and the dashboard can
explain the failure) and says so loudly — a `warn` log line naming every store it checked and what
it held, a `OpenCode auth: ⚠️ NOT CONFIGURED (checked …)` line in `/status`, and the same three
fields (`configured`, `source`, `fingerprint`, plus `warnings`) under `auth` in `GET /api/status`.
`GET /api/auth/opencode` reports the Phoenix-side answer in full: `configured`, `source`, the
`fingerprint`, `storeConfigured` (does **our** store hold a key, whatever wins precedence), every
store it consulted and the `warnings`. A wrong answer there used to be indistinguishable from a wrong
answer in `pi auth check`.

There is deliberately **no masked key** on that wire. It used to ship the first and last four
characters of the live key to a dashboard that has no auth unless `PHOENIX_DASHBOARD_TOKEN` is set,
and the fingerprint answers the same question ("which key is loaded?") without carrying any of it.

`DELETE /api/auth/opencode` (the dashboard's **Disconnect**) removes **every** entry the resolver
honours — `opencode-go` _and_ the older `opencode` name the `opencode` CLI writes — and, like the
save path, accepts `restart: true` so the running agent actually stops using the key. Its response
carries `removedEntries` (entry names plus fingerprints) and `storeConfigured`. Entries for other
providers in the shared `auth.json` are left alone.

**Hydration is boot-scoped.** `loadAgentConfig()` calls `hydrateOpenCodeKey()` and writes **nothing**
to disk; the boot `resolve`/`disagree` audit events come from `recordBootCredentialAudit(config)`,
called once at the boot site (`packages/agent/src/index.ts`). Keeping them apart matters because a
config load that also wrote a file would follow `PHOENIX_DATA_DIR` defaults it merely derived. `hydrateOpenCodeKey()` copies the
winning key into `process.env.OPENCODE_API_KEY` once. A key removed from `auth.json` therefore does
_not_ break the running process — it keeps using the value it already has — and the failure appears
at the **next restart**, an hour or a day later. Re-saving through the dashboard is enough because
that POST also restarts the slot (`restart: true`) and the audit record says `restartRequested:
true`; editing the file by hand needs an explicit restart. `/status` reports what _this process_
hydrated, while `GET /api/auth/opencode` reports what is on disk now — when those two disagree, a
credential changed under a running agent.

Recognise it in a transcript or the DB: `pi.assistant` entries with `stopReason: "error"`,
`errorMessage: "Provider is not configured: <provider>"`, `usage: 0`, while `model-config.json` and
`phoenix.config.json` still name the model. The model is _selected_; only the credential is missing,
so a filled-in model picker is not evidence of a working key.

### The auth audit trail (#132)

Every credential change is durable in `runtime/data/auth-audit.jsonl` — a **separate** file from
`deploy-history.jsonl`, because a cleared key used to leave no trace at all (the in-memory log line
died with the watchdog).

One JSON object per line, `0600`, append-only, rotated to `auth-audit.jsonl.1` once it passes 128 KiB
(no rewriting of a file another process appends to, so the pair is bounded at ~2× the cap):

```json
{
  "timestamp": "2026-12-02T10:41:07.351Z",
  "type": "auth",
  "action": "clear",
  "actor": "dashboard",
  "provider": "opencode-go",
  "source": null,
  "fingerprint": null,
  "previousFingerprint": "sha256:1a2b3c4d len:51",
  "result": { "configured": false, "state": "unconfigured" },
  "restartRequested": false,
  "pid": 42
}
```

- `action`: `resolve` (boot), `disagree` (boot, two stores differ), `set` / `clear` / `model`
  (dashboard).
- `actor`: `agent-boot`, `dashboard`, or `probe` — `probe` is a write that emptied the store without
  a clear being requested (#142), i.e. the accident shape.
- `fingerprint` / `previousFingerprint`: `sha256:<8 hex> len:<n>`. There is no field that can hold a
  key, and `openCodeAuthWarnings()` is fingerprint-only for the same reason. On `set`/`clear`/`model`
  both describe **the dashboard store**, so they are comparable — that pair answers "which key is on
  disk?". On `resolve`/`disagree` `fingerprint` is the winner's.
- `effectiveFingerprint` / `effectiveSource`: present only when the key **in force** is not the one in
  the dashboard store (an `OPENCODE_API_KEY` that shadows it, a pi-store fallback, a clear that
  leaves another store winning). Without them a save under a shadowing env var recorded the env key's
  fingerprint as if it were the value just written.
- `entriesRemoved`: on a `clear`, which entry names were deleted (`opencode-go` and/or `opencode`).
- `result`: the state after the action (`configured` / `unconfigured`), so a clear is readable as
  "provider is now configured/unconfigured" without inferring it from the file contents.
- `restartRequested`: whether the caller asked for the restart that makes a save effective.
- `slot` / `generation`: on dashboard events too, so a change can be tied to the slot that will
  ignore it until restarted.

A failed audit write is swallowed on purpose: losing a line must never break auth. `kill -9` right
after a clear still leaves the record, because the append is synchronous.

### Sandboxing credential code, and why a probe cannot empty the store (#142)

On 2026-12-02 the live store was replaced with `{}` — 3 bytes, `0600`, same mode and shape as a
deliberate clear, so the audit trail said "operator cleared it" and nothing failed until the pi
fallback was also gone. The writer was fine; the **caller** resolved the real paths.

Every credential function takes `env`, and that is the sandbox. Nothing else is needed for a probe:

```ts
const root = mkdtempSync(join(tmpdir(), "probe-"));
const env = { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "xdg") }; // or PHOENIX_OPENCODE_AUTH_PATH
saveOpenCodeAuth({ dataDir: join(root, "data"), env, apiKey: "sk-test-..." });
```

Omitting `env` is now **refused**, not merely inadvisable, and the refusal names the path it would
have written (`assertWritableStorePath()` in `packages/watchdog/src/opencode-auth.ts`, enforced
inside the one writer so no caller can route around it):

- From a test process (`node:test` sets `NODE_TEST_CONTEXT`), any store outside `os.tmpdir()` throws.
  The committed tests already build a temp `env`; this catches the next one that forgets.
- Any write outside `os.tmpdir()` needs `allowRealStore: true`, which **only the dashboard handler**
  passes. This is the rule that matters: a bare `node -e` probe has no `NODE_TEST_CONTEXT` at all
  (verified on Node 24 — `undefined` under `-e`, `child-v8` inside a test file), so the marker alone
  could not have prevented the incident.

A write that leaves no provider entries still warns, and when it is not a deliberate clear it also
appends `action: "set"`, `actor: "probe"`, `fingerprint: null`, `result.state: "unconfigured"` to
`auth-audit.jsonl` — an emptied store can no longer pass for a clear.

## Key Runtime Gotchas

- **`NODE_ENV=production` in Docker:** `Dockerfile` sets `ENV NODE_ENV=production`. Any `pnpm install` invoked at runtime (such as `seedSlot()` in `bootstrap.ts`) must override `NODE_ENV=development` (and unset `npm_config_production`) or pnpm will omit `devDependencies` (`oxlint`, `oxfmt`, `typescript`).
- **No `.git` in `/app`:** The Docker image copies source files without `.git`. The agent's `deploy-report.ts` resolves git metadata from the workspace clone under `PHOENIX_WORKSPACE_DIR` (`/home/phoenix/workspace/pi-durable-phoenix`), probing one directory level down.
- **Persistent volumes:** `phoenix_runtime` (`/app/runtime`), `phoenix_home` (`/home/phoenix`), `phoenix_opt` (`/opt/phoenix`), `phoenix_pnpm_store` (`/pnpm-store`). Rebuilding the image leaves the persistent slots in place. Use the staged redeploy above to update agent code and toolchain while preserving the previous slot. `bootstrap.ts --force` replaces both slots and is reserved for an intentional reset.
- **Custom system packages:** Persist container `apt` installs in `/app/runtime/data/init.sh` (replayed by `deploy/entrypoint.sh` on boot) or add to `deploy/apt-packages.txt`. Prefer the image file for anything you want on every boot; `init.sh` costs boot time and hides the dependency.

### Privilege model (decided, do not "fix" it accidentally)

The container **starts as root** and drops to `phoenix` (uid 1001) in `deploy/entrypoint.sh`:
root is needed to replay `/app/runtime/data/init.sh` (apt installs, `/etc` tweaks, locale) on every
boot before `exec su -s /bin/bash phoenix`. The `phoenix` user has passwordless `sudo`, and
`docker-compose.yml` sets **no** `cap_drop`, **no** `security_opt`, and no `no-new-privileges`
(verified in-container: `NoNewPrivs: 0`, default `CapBnd`, `sudo -n id -u` → `0`).

This is **intentional**: the owner grants the agent the ability to modify the container OS hot, so
diagnostics can be installed mid-session and persisted through `init.sh`. Consequences to keep in
mind:

- `sudo` in `deploy/apt-packages.txt` is load-bearing, not dead weight. Removing it would not harden
  anything while the root start remains — it would only break hot package installs.
- A rootless variant (`USER phoenix` + no `init.sh` root replay) was considered and rejected for
  now: it trades a real capability (hot OS repair) for a smaller threat model that the trusted
  single-tenant host does not currently require. Revisit only together with the container-escape
  surface as a whole, and then move package installs to build time.
- Because capabilities are default-on, `strace -p <pid>` works today. If you ever add
  `cap_drop: [ALL]`/`no-new-privileges`, attach breaks with EPERM (trace a child, or add
  `SYS_PTRACE`) — noted in `apt-packages.txt` next to the packages it affects.

### Baked diagnostics tooling (#55)

`Dockerfile` (`git`, `curl`, etc.) and `deploy/apt-packages.txt` (`jq`, `rg`, `gh`, `sudo`, `procps`, `less`, `btop`, `xxd`, etc.) ship the build/run essentials plus a diagnostics tier that exists purely so failures are _observable_:

- `sqlite3` — read `agent.sqlite` / sessions / `deploy-history.jsonl` neighbours without node one-liners.
- `iproute2` (`ss`, `ip`), `lsof`, `strace`, `psmisc`, `netcat-openbsd`, `iputils-ping` — ports, sockets, fds, hung processes.
- `bind9-dnsutils` (`dig`/`host`) — provider/DNS failures. Debian 13 dropped the `dnsutils` metapackage.
- `zip` (only `unzip` existed), `nano` (no editor at all), `tree`, `pv`, `ncdu`, `zstd`, `fd-find`, `moreutils`, `yq`.

Deliberately excluded, with the reasoning recorded in the file itself: **Playwright's bundled browser
download** (672 MB — `chromium` itself ships for the desktop, so drive the installed browser over CDP;
verify dashboard/SSE auth with `curl -N -H 'Cookie: …'` instead), `shellcheck` (CI's job — it runs
there on `deploy/*.sh`), `htop`/`vim-tiny`/`python3-pip`/`git-delta` (redundant), `restic` (backup
strategy is a separate decision).

Debian's `yq` is the jq-syntax wrapper (3.4.3), **not** mikefarah's Go `yq` — dot paths read the same, operators do not.

## Optional Pi Env Workspace Pilot

The [Compose overlay](../../docker-compose.pi-env.yml) adds an SSH execution service on a private
network with no published port. Use the base Compose file with this overlay. The Tailscale overlay
uses shared network mode and requires separate network wiring. The runner mounts its workspace,
host keys, and an authorized public key. Keep provider and Telegram credentials and the harness
database on the Phoenix side.

1. Generate a dedicated SSH keypair. Set `PHOENIX_PI_ENV_PUBLIC_KEY_FILE` to the host's public key
   path and start `phoenix-pi-exec` with the overlay. Keep the private key in the controller only,
   readable by the `phoenix` OS user with mode 0600.
2. Read the host public key from the runner at
   `/var/lib/pi-env-host-keys/ssh_host_ed25519_key.pub` through the trusted Docker control plane.
   Put its key type and public key in a controller-side known-hosts file prefixed with
   `phoenix-pi-env`. Preserve the runner's host-key volume across recreates.
3. Stage and activate this worker version using the normal release procedure. Configure the
   controller with these variables. The two key paths are paths inside the controller container.

   | Variable                          | Pilot value                                                                                             |
   | --------------------------------- | ------------------------------------------------------------------------------------------------------- |
   | `PHOENIX_PI_ENV_HOST`             | `phoenix-pi-exec`                                                                                       |
   | `PHOENIX_PI_ENV_USER`             | `worker`                                                                                                |
   | `PHOENIX_PI_ENV_CONVERSATION_ID`  | `root` or the explicit positive conversation ID under test                                              |
   | `PHOENIX_PI_ENV_LOCAL_CWD`        | The selected conversation's exact current cwd, such as `/app/runtime/slots/green` when green is staging |
   | `PHOENIX_PI_ENV_REMOTE_CWD`       | `/workspace`                                                                                            |
   | `PHOENIX_PI_ENV_IDENTITY_FILE`    | Absolute path to the dedicated private key                                                              |
   | `PHOENIX_PI_ENV_KNOWN_HOSTS_FILE` | Absolute path to the pinned known-hosts file                                                            |
   | `PHOENIX_PI_ENV_PORT`             | Optional, defaults to `22`                                                                              |

4. Confirm a built-in shell or file tool reads and writes in the runner, and confirm the worker
   remains healthy. Update the local cwd guard if a slot swap moves the selected workspace. A guard
   mismatch or SSH failure fails the selected tool call. Remove `PHOENIX_PI_ENV_HOST` and restart
   to return to local execution.

The pilot routes built-in tools that use `ExecutionEnv`. Custom tools that call Node directly,
trusted extension imports, the watchdog and host deployment still run on the controller. Promote
candidate extensions through the existing trusted release path. The default deployment uses local
execution.

### Session state compatibility

Deploy the Control UI reader that tolerates unknown session states before a runtime emitting
`interrupted`. An older watchdog drops a snapshot containing a state it does not recognize. Once
the reader is deployed, later state additions can ship with an agent slot swap.

## Budget guard (#129)

The agent registers an opt-in Pi Durable extension. Add a `budget` section to
`phoenix.config.json` after deploying the agent code. The running agent reloads settings and
starts the task within the next heartbeat maintenance tick.

```json
{
  "budget": {
    "enabled": true,
    "monthlyUsd": 100,
    "monthlyTokens": 10000000000,
    "period": "calendar-month",
    "timezone": "Europe/Berlin",
    "thresholds": [0.5, 0.8, 0.95],
    "notify": "both",
    "hardStopUsd": null
  }
}
```

Set `period` to `monthly-reset` and specify `resetDay` from 1 to 28 for another monthly
reset. Both windows use local midnight in the configured timezone. The timezone defaults to UTC.
Choose a token allowance that fits your usage. A sample with tokens and no price in any model or
tool bucket switches warnings to tokens, keeps the known USD subtotal visible, and issues a
pricing notice. Without `monthlyTokens`, the pricing notice still appears and token thresholds
are inactive. Mixed paid and unpriced calls inside the same cumulative bucket can only be detected
when a sampled delta has tokens and zero price.

Use the owner-only `budget_status` tool for the assumed window, coverage start, pace, cost and
token breakdowns, and top tracked Phoenix sessions. The global total also includes durable usage
from conversations outside the Phoenix session index. Notices can go to `telegram`, `audit`, or
`both`. Telegram delivery uses the existing persistent outbox.

`hardStopUsd` is optional and applies to new owner Telegram and Control UI prompts. It uses
confirmed USD spend, including the latest committed usage. Requests already admitted and steers
to active runs can still proceed. Raise or clear the setting in the config to open admission
again. The guard uses monthly windows and does not enforce provider quota.

## Decision model pilot (#135)

The classifier is off by default. To try it, add a `decisionModel` section to
`phoenix.config.json` and point it at a trusted endpoint that is reachable from the agent container.

```json
{
  "decisionModel": {
    "enabled": true,
    "provider": "kev",
    "timeoutMs": 1500,
    "confidenceThreshold": 0.6,
    "providers": {
      "kev": {
        "baseUrl": "http://host.docker.internal:8009",
        "model": "kev-latest"
      }
    },
    "hooks": { "cronGate": true }
  }
}
```

The example host and model are installation-specific. A provider id of `kev` selects the native
adapter (`GET /v1/models` health probe, `POST /v1/systemone` with one `choice` question); any other
id is treated as OpenAI-compatible (`GET /models`, enum-constrained JSON Schema on
`POST /chat/completions`). The timeout defaults to 1500 ms and is capped at 2000 ms by config.
`confidenceThreshold` (0–1, absent or 0 = disabled) returns the caller's fallback when the model is
unsure instead of using a low-confidence label; on `kev-latest`, unambiguous commands score
0.82–1.0 while `git push --force` and `curl … | bash` sit near 0.25–0.7. Provider settings reload
with the rest of the behavior config. The owner sees provider health and process-local decision
counts in Telegram `/status` and in the Control UI Overview usage card.

Three layers, each proving something the others cannot. `decision-model-kev.test.ts` hand-writes
HTTP bodies to prove every fallback path (unreachable, non-2xx, deadline, garbage, out-of-enum,
low confidence, redaction). `decision-model-kev-recorded.test.ts` replays **verbatim recordings** from
the live classifier (`packages/agent/test/fixtures/kev/`) through the real adapter, so the wire shape
— `answers.<question>`, `probabilities`, `latency_ms`, the question key and its ordered criteria — is
covered in CI with no model and no network. The live matrix below covers what neither can: whether
the model's _judgement_ is still right. Do not mock that one; a fake built to answer "deny" only
proves the fake agrees with itself.

The approval matrix is a **live** evaluation and therefore opt-in: `pnpm eval:decision`
(`KEV_EVAL=1`) runs it against the classifier and prints choice, confidence and latency per case;
a plain `pnpm test` skips it, and so does a run where a call gets no answer within the budget —
the box being slow is an environment fact, not a regression. `KEV_EVAL_STRICT=1` turns label drift
into a failure; `KEV_EVAL_TIMEOUT_MS` (default 30 s) widens the per-call budget.

Only the built-in heartbeat is eligible for the pilot. Phoenix sends its redacted checklist to
the classifier and accepts an explicit `skip`. A timeout, invalid answer, missing provider, or
oversized checklist leaves the heartbeat's usual path in effect. An enabled model with
`cronGate` absent or false can be health-checked before enabling the pilot.

- [Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility)
