/**
 * Shared, parser-based URL allowlist for relay-supplied content links
 * (tasks, worksheets, inbox items, class notes, Drive folders).
 *
 * One implementation, used everywhere: `safeHref` for renderable hrefs and
 * `isValidDriveUrl` for Drive/Docs checks. Both go through the same `URL`
 * parser — never compare raw strings or regexes against untrusted input.
 */

const DRIVE_DOCS_HOSTS = new Set(["drive.google.com", "docs.google.com"]);

/** Same-origin relative paths a rendered href may point at. */
const SAFE_RELATIVE_PREFIXES = ["/api/", "/extensions/"] as const;

/** Strip whitespace and control characters that let URLs smuggle past checks. */
function cleanRaw(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\s\u0000-\u001f\u007f]/g, "");
  return cleaned || null;
}

/**
 * True when the path still carries traversal after parser normalization:
 * literal `..` segments, backslashes, or any (even multiply-encoded) `%2e`.
 * Decoding loops until stable (capped) so `%252e%252e` etc. can't hide; a
 * malformed encoding fails closed.
 */
function hasTraversal(pathname: string): boolean {
  let decoded = pathname;
  for (let i = 0; i < 8; i++) {
    const lowered = decoded.toLowerCase();
    if (lowered.includes("..") || lowered.includes("%2e") || decoded.includes("\\")) return true;
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return true; // malformed percent-encoding: fail closed
    }
    if (next === decoded) return false;
    decoded = next;
  }
  return true; // still changing after 8 rounds: fail closed
}

/**
 * The only hrefs the UI will open:
 * - relative `/api/…` or `/extensions/…` paths, but only when the URL parser's
 *   normalized path stays under those prefixes with zero `..` / `%2e` / `\`
 *   traversal and the raw value is not protocol-relative (`//host/...`);
 * - `https://` URLs whose hostname is exactly `drive.google.com` or
 *   `docs.google.com` with no embedded userinfo (`user:pass@`).
 * Everything else — `javascript:`, `data:`, other hosts, credentials,
 * protocol-relative links — fails closed to `null`.
 */
export function safeHref(raw: unknown): string | null {
  const cleaned = cleanRaw(raw);
  if (!cleaned) return null;
  if (cleaned.startsWith("//")) return null; // protocol-relative: scheme is attacker-chosen

  if (SAFE_RELATIVE_PREFIXES.some((p) => cleaned.startsWith(p))) {
    let u: URL;
    try {
      // Parse against a throwaway origin so `..`, `\` and `%2e` segments are
      // normalized by the URL parser, not by hand-rolled string surgery.
      u = new URL(cleaned, "https://relay.invalid");
    } catch {
      return null;
    }
    if (u.hostname !== "relay.invalid") return null; // escaped to another origin
    if (!u.pathname.startsWith("/api/") && !u.pathname.startsWith("/extensions/")) return null;
    if (hasTraversal(u.pathname)) return null;
    return cleaned;
  }

  if (!cleaned.startsWith("https://")) return null;
  let u: URL;
  try {
    u = new URL(cleaned);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (!DRIVE_DOCS_HOSTS.has(u.hostname)) return null;
  return cleaned;
}

/**
 * True only for a well-formed `https://` Drive/Docs URL. Same parser and host
 * allowlist as `safeHref` — no duplicated regex logic.
 */
export function isValidDriveUrl(raw: unknown): boolean {
  const cleaned = cleanRaw(raw);
  if (!cleaned || !cleaned.startsWith("https://")) return false;
  try {
    const u = new URL(cleaned);
    return u.protocol === "https:" && DRIVE_DOCS_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}
