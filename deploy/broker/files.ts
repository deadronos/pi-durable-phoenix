import { closeSync, mkdirSync, openSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8" });
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
