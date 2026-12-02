/**
 * Cache semantics shared by the two static routes on the dashboard: the Control UI shell (`/`) and
 * the noVNC assets (`/desktop/*`). Both serve bytes that only change on a rebuild, so both want the
 * same three things — a validator, a `Vary`, and gzip for text.
 */

/** Compare the opaque part only: `W/` marks a validator as weak, and we compare weak-to-weak. */
function opaqueValidator(value: string): string {
  return value.trim().replace(/^W\//, "");
}

/** `if-none-match` may carry a list, weak validators, or `*` = "any current representation". */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const target = opaqueValidator(etag);
  return header.split(",").some((value) => {
    const candidate = value.trim();
    return candidate === "*" || opaqueValidator(candidate) === target;
  });
}

/** Parses `accept-encoding` for gzip; q=0 means "not acceptable". */
export function acceptsGzip(header: string | undefined): boolean {
  if (header === undefined) return false;
  for (const part of header.split(",")) {
    const [coding, ...params] = part.trim().toLowerCase().split(";");
    if (coding !== "gzip" && coding !== "x-gzip") continue;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    if (q === undefined) return true;
    const value = Number.parseFloat(q.slice(2));
    return Number.isFinite(value) ? value > 0 : true;
  }
  return false;
}
