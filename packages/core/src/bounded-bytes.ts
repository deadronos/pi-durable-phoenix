/**
 * Collect an async byte stream up to `limit` bytes. `undefined` means the stream exceeded the
 * limit; request-specific policy (headers, status codes, and parsing) belongs to the caller.
 */
export async function collectBoundedBytes(
  chunks: AsyncIterable<Uint8Array>,
  limit: number,
): Promise<Buffer | undefined> {
  const collected: Buffer[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > limit) return undefined;
    collected.push(bytes);
  }
  return Buffer.concat(collected, total);
}
