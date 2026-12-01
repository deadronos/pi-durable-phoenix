/**
 * Child process for the two-process deploy-lock race test (#110 review).
 *
 * Waits for a per-round barrier file, races another process for the deploy lock, records
 * `acquire`/`release` events in a shared log, and moves on. Run by
 * `deploy-lock-race.test.ts`; not a test file itself.
 *
 * Usage: node deploy-lock-child.ts <lockPath> <workDir> <rounds> <holdMs>
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireDeployLock } from "../../../deploy/host-deploy-broker.ts";

const [lockPath, workDir, roundsRaw, holdRaw] = process.argv.slice(2);
if (lockPath === undefined || workDir === undefined) {
  console.error("usage: deploy-lock-child.ts <lockPath> <workDir> <rounds> <holdMs>");
  process.exit(2);
}
const rounds = Number(roundsRaw ?? 40);
const holdMs = Number(holdRaw ?? 10);
const eventsPath = join(workDir, "events.log");
const sleeper = new Int32Array(new SharedArrayBuffer(4));

const logEvent = (event: string) => {
  // One short O_APPEND write per line: atomic enough for two writers on Linux.
  appendFileSync(eventsPath, `${event} ${String(process.pid)} ${String(Date.now())}\n`, "utf8");
};

for (let round = 0; round < rounds; round += 1) {
  const barrier = join(workDir, `go-${String(round)}`);
  const barrierDeadline = Date.now() + 20_000;
  while (!existsSync(barrier) && Date.now() < barrierDeadline) {
    Atomics.wait(sleeper, 0, 0, 1);
  }
  if (!existsSync(barrier)) break;

  // Both processes must reach the "this lock is stale" decision before either mutates it: that is
  // the interleaving the review reproduced (A removes the stale dir, B removes A's fresh lock).
  const rendezvous = () => {
    writeFileSync(join(workDir, `ready-${String(round)}-${String(process.pid)}`), "");
    const release = join(workDir, `release-${String(round)}`);
    const releaseDeadline = Date.now() + 20_000;
    while (!existsSync(release) && Date.now() < releaseDeadline) {
      Atomics.wait(sleeper, 0, 0, 1);
    }
  };

  try {
    const lock = acquireDeployLock(lockPath, { retryBudgetMs: 2_000, onDetectStale: rendezvous });
    logEvent("acquire");
    Atomics.wait(sleeper, 0, 0, holdMs);
    logEvent("release");
    lock.release();
  } catch (error) {
    logEvent(`denied:${error instanceof Error ? error.message.slice(0, 60) : "unknown"}`);
  }
  writeFileSync(join(workDir, `done-${String(round)}-${String(process.pid)}`), "");
}
