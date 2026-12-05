/**
 * Plain-text helpers for outbound e-mail copy. Presentation only.
 */

/** Collapse whitespace/newlines (incl. CR/LF/TAB) so a value can never split or fake a line. */
export function oneLine(value, max = 40) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max) || "?";
}
