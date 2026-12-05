/**
 * Human-readable English timestamps for outbound e-mail copy.
 * Presentation only: never used for probe logic, KV state or cron decisions.
 */

const SEATTLE = "America/Los_Angeles";

/** "Dec 5, 2026, 9:00 AM PST" (en-US, Seattle zone). Unparseable input -> "unknown time". */
export function formatSeattleTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown time";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: SEATTLE,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

/** Same, with an explicit zone label: "Dec 5, 2026, 9:00 AM PST (Seattle time)". */
export function formatSeattleLabeled(value) {
  return `${formatSeattleTime(value)} (Seattle time)`;
}
