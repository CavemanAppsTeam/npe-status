/**
 * Structured logging that never emits URLs with query strings, Authorization
 * headers, e-mail addresses, tokens or provider responses.
 *
 * Only an allowlist of fields is kept, and every string value is scrubbed.
 */

const ALLOWED_FIELDS = new Set([
  "event",
  "cron",
  "slot",
  "slug",
  "status",
  "httpStatus",
  "count",
  "confirmed",
  "transition",
  "sent",
  "skipped",
  "reason",
  "durationMs",
  "truncated",
  "kind",
  "test",
  "channel",
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /bearer\s+[^\s"']+/gi;
const URL_QUERY_RE = /(https?:\/\/[^\s"'?#]*)\?[^\s"']*/gi;
const TOKEN_PARAM_RE = /token=[^\s&"']+/gi;

export function scrubString(value) {
  return String(value)
    .replace(URL_QUERY_RE, "$1?[redacted]")
    .replace(TOKEN_PARAM_RE, "token=[redacted]")
    .replace(BEARER_RE, "Bearer [redacted]")
    .replace(EMAIL_RE, "[email-redacted]");
}

export function safeFields(fields) {
  const out = {};
  if (!fields || typeof fields !== "object") return out;
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (value === null || value === undefined) continue;
    if (typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string") {
      out[key] = scrubString(value).slice(0, 120);
    }
  }
  return out;
}

export function safeLog(level, event, fields = {}) {
  const record = { ...safeFields(fields), event: scrubString(event).slice(0, 80) };
  const line = JSON.stringify(record);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
