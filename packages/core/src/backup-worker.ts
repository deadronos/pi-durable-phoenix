/**
 * Worker entry for `createBackupSetAsync()` (#116): the byte-copying, `PRAGMA integrity_check` and
 * retention work of one backup set, off the agent's event loop.
 *
 * It deliberately calls the same `createBackupSet()` / `pruneBackupSets()` the synchronous path
 * uses, so there is exactly one implementation of the semantics #57/#85 established. Nothing in
 * here may import the harness, the config store or anything else that expects a main thread.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
  createBackupSet,
  pruneBackupSets,
  type BackupSource,
  type BackupWorkerMessage,
} from "./backups.ts";

interface BackupWorkerData {
  sources: readonly BackupSource[];
  backupsDir: string;
  stamp?: string;
  retainCount?: number;
}

function run(): BackupWorkerMessage {
  const data = workerData as BackupWorkerData;
  try {
    const set = createBackupSet(
      data.sources,
      data.backupsDir,
      data.stamp === undefined ? {} : { stamp: data.stamp },
    );
    // Pruning belongs to the same off-thread pass: it unlinks a whole stale set (up to a few hundred
    // MB of `agent-*.sqlite` copies), and doing it on the main thread afterwards would reintroduce
    // the stall the copy no longer causes. It runs after the new set is written, so retention always
    // counts the set it just produced.
    const pruned =
      data.retainCount === undefined ? [] : pruneBackupSets(data.backupsDir, data.retainCount);
    return { ok: true, result: { set, pruned } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port, not a window
parentPort?.postMessage(run());
