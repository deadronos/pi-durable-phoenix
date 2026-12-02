import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export interface BrokerRebuildRequest {
  id: string;
  ref: string;
  reason: string;
  resyncSlots: boolean;
  approvedByOwner: boolean;
  requestedAt: number;
  requestedFromSlot?: string;
  requestedFromGeneration?: number;
}

export interface BrokerRebuildResult {
  id: string;
  status: "succeeded" | "rolled_back" | "rejected" | "failed";
  ref: string;
  resolvedSha?: string;
  summary: string;
  completedAt: number;
}

const VALID_GIT_REF = /^[a-zA-Z0-9._/-]{1,80}$/;
export const SHA_REGEX = /^[0-9a-f]{40}$/i;

export function isValidRef(ref: string): boolean {
  if (!VALID_GIT_REF.test(ref)) return false;
  if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.endsWith(".lock")) return false;
  return true;
}

/** A rebuild request is a small JSON object; anything bigger is not one. */
export const MAX_REQUEST_BYTES = 64 * 1024;

/**
 * Read the request with a hard byte cap. The bound is enforced twice — on `fstat` size and on the
 * bytes actually read — because the file can grow between the two (it is written by another process).
 */
export function readRequest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Deploy request must be a regular file.");
    if (stat.size > MAX_REQUEST_BYTES) {
      throw new Error(`Deploy request is larger than ${String(MAX_REQUEST_BYTES)} bytes.`);
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_REQUEST_BYTES) + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const chunk = readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (chunk === 0) break;
      filled += chunk;
    }
    if (filled > MAX_REQUEST_BYTES) {
      throw new Error(`Deploy request is larger than ${String(MAX_REQUEST_BYTES)} bytes.`);
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function requestDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
