/**
 * Relay authentication: Authorization: Bearer <UPTIME_RELAY_TOKEN> only.
 *
 * - Query-string tokens (?token=) are NOT accepted (audit finding A1).
 * - Comparison is constant-time over fixed-length SHA-256 digests, so neither
 *   the token length nor a matching prefix changes the timing.
 */

const encoder = new TextEncoder();

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** Constant-time equality of two strings (via SHA-256 digests of equal length). */
export async function timingSafeEqualStrings(a, b) {
  const [da, db] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  const subtle = crypto.subtle;
  if (typeof subtle.timingSafeEqual === "function") {
    // Cloudflare Workers extension to Web Crypto.
    return subtle.timingSafeEqual(da, db);
  }
  // Portable fallback (Node test runner): XOR-accumulate over all bytes.
  let diff = 0;
  for (let i = 0; i < da.length; i += 1) diff |= da[i] ^ db[i];
  return diff === 0;
}

/** Extract the bearer credential, or "" when the header is absent/malformed. */
export function bearerFromHeader(headerValue) {
  const header = String(headerValue || "");
  const match = /^Bearer[ ]+([^\s]+)$/i.exec(header.trim());
  return match ? match[1] : "";
}

/**
 * True only when the request carries `Authorization: Bearer <token>` matching
 * env.UPTIME_RELAY_TOKEN. Any query parameter is ignored.
 */
export async function isAuthorized(request, env) {
  const expected = String(env.UPTIME_RELAY_TOKEN || "").trim();
  if (!expected) return false;
  const presented = bearerFromHeader(request.headers.get("Authorization"));
  const same = await timingSafeEqualStrings(presented, expected);
  return presented.length > 0 && same;
}
