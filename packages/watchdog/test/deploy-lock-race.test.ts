import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "deploy-lock-child.ts");
/** Outside the kernel's pid range, so `process.kill(pid, 0)` reports it as gone. */
const DEAD_PID = 4_194_304;
/** 40 keeps CI fast (~2.5 s); `PHOENIX_LOCK_RACE_ROUNDS=200` for a local stress run. */
const ROUNDS = Number(process.env.PHOENIX_LOCK_RACE_ROUNDS ?? 40);

function seedStaleLock(lockPath: string): void {
  rmSync(lockPath, { recursive: true, force: true });
  rmSync(`${lockPath}.recovery`, { recursive: true, force: true });
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(
    join(lockPath, "owner.json"),
    `${JSON.stringify({ pid: DEAD_PID, host: "crashed", startedAt: 1 })}\n`,
  );
}

/**
 * Two real processes race for one deploy lock, N rounds, each round starting from a lock left
 * behind by a dead pid. The invariant is mutual exclusion: `acquire`/`release` must alternate,
 * so two consecutive `acquire` lines mean two processes held the lock at once (#110 review).
 */
describe("deploy lock: two-process stale-recovery race (#110)", () => {
  it(`never hands the lock to two processes across ${String(ROUNDS)} rounds`, async () => {
    const workDir = mkdtempSync(join(tmpdir(), "phoenix-lock-race-"));
    const lockPath = join(workDir, "deploy-active");
    const children = [0, 1].map(() =>
      spawn(process.execPath, [CHILD, lockPath, workDir, String(ROUNDS), "10"], {
        stdio: ["ignore", "ignore", "pipe"],
      }),
    );
    const exits = children.map(
      (child) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          let stderr = "";
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("close", (code) => resolve({ code, stderr }));
        }),
    );
    try {
      // Let both children boot and park on the first barrier before round 0 starts.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const count = (prefix: string) =>
        readdirSync(workDir).filter((name) => name.startsWith(prefix)).length;
      for (let round = 0; round < ROUNDS; round += 1) {
        seedStaleLock(lockPath);
        writeFileSync(join(workDir, `go-${String(round)}`), "");
        // Both processes report the stale decision, then the parent releases them together.
        const deadline = Date.now() + 10_000;
        while (count(`ready-${String(round)}-`) < 2 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(count(`ready-${String(round)}-`), 2, `round ${String(round)}: stale decision`);
        writeFileSync(join(workDir, `release-${String(round)}`), "");
        const doneDeadline = Date.now() + 10_000;
        while (count(`done-${String(round)}-`) < 2 && Date.now() < doneDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(count(`done-${String(round)}-`), 2, `round ${String(round)} did not finish`);
      }
      const results = await Promise.all(exits);
      assert.deepEqual(
        results.map((r) => r.code),
        [0, 0],
        results.map((r) => r.stderr).join("\n"),
      );

      const events = readFileSync(join(workDir, "events.log"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      const violations: string[] = [];
      let holding: string | undefined;
      for (const line of events) {
        const [kind, pid] = line.split(" ");
        if (kind === "acquire") {
          if (holding !== undefined)
            violations.push(`pid ${pid} acquired while ${holding} held it`);
          holding = pid;
        } else if (kind === "release") {
          if (holding !== pid) violations.push(`pid ${pid} released a lock held by ${holding}`);
          holding = undefined;
        }
      }
      assert.deepEqual(
        violations.slice(0, 5),
        [],
        `${String(violations.length)} double-hold(s) in ${String(ROUNDS)} rounds`,
      );
      // Every round must end with one owner (or none, after both released) — never two.
      const owners = events.filter((line) => line.startsWith("acquire ")).length;
      assert.ok(owners >= 1, "recovery must hand the lock to somebody");
    } finally {
      for (const child of children) child.kill("SIGKILL");
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
