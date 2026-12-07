/**
 * Uptime probes run by the relay cron (3x/day: 12, 17, 22 UTC).
 *
 * Targets mirror the `sites:` list in .upptimerc.yml (checked by
 * test/probes.test.mjs). A transition is confirmed only after
 * PROBE_CONFIRMATIONS consecutive checks agree (wrangler.toml sets 1;
 * code default 2 if the var is missing), and each
 * confirmed transition sends at most one e-mail (dedupe via KV state).
 *
 * KV key: monitor:v1:<slug>
 *   { confirmed: "up"|"down"|null, pending: "up"|"down"|null,
 *     pendingCount: n, changedAt: iso, lastHttpStatus: n }
 * Written only when confirmed/pending/pendingCount change (lastCheckedAt is
 * not stored; lastHttpStatus is refreshed only on those writes).
 */

export const PROBE_TARGETS = [
  { slug: "npe-production-homepage", name: "NPE production homepage", url: "https://northpacificelectric.com/" },
  { slug: "npe-worker-homepage", name: "NPE Worker homepage", url: "https://north-pacific-electric.gabriel-049.workers.dev/" },
  { slug: "estimate", name: "Estimate", url: "https://northpacificelectric.com/estimate/" },
  { slug: "services", name: "Services", url: "https://northpacificelectric.com/services/" },
  { slug: "contact", name: "Contact", url: "https://northpacificelectric.com/contact/" },
];

// Same default list Upptime uses (uptime-monitor v1.46.5, src/update.ts): 2xx and 3xx = up.
export const DEFAULT_UP_STATUS_CODES = [
  200, 201, 202, 203, 204, 205, 206, 207, 208, 226,
  300, 301, 302, 303, 304, 305, 306, 307, 308,
];

export const PROBE_STATE_PREFIX = "monitor:v1:";

export function intVar(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number.parseInt(String(value ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

export function probeConfig(env) {
  return {
    confirmations: intVar(env.PROBE_CONFIRMATIONS, 2, { min: 1, max: 10 }),
    timeoutMs: intVar(env.PROBE_TIMEOUT_MS, 10000, { min: 1000, max: 60000 }),
  };
}

/**
 * One HTTP check. Redirects are followed (like curl -L). Returns
 * { up: boolean, httpStatus: number } — httpStatus 0 means network error/timeout.
 */
export async function checkTarget(target, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(target.url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": "npe-uptime-relay-probe" },
    });
    // Drain/cancel body so the connection can be reused.
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { up: DEFAULT_UP_STATUS_CODES.includes(res.status), httpStatus: res.status };
  } catch {
    return { up: false, httpStatus: 0 };
  }
}

function emptyState() {
  return {
    confirmed: null,
    pending: null,
    pendingCount: 0,
    changedAt: null,
    lastCheckedAt: null,
    lastHttpStatus: null,
  };
}

/**
 * Pure state transition. Returns { state, transition } where transition is
 * "down" (confirmed outage started), "up" (confirmed recovery) or null.
 */
export function applyProbeResult(prev, observed, confirmations, nowIso) {
  const state = { ...emptyState(), ...(prev && typeof prev === "object" ? prev : {}) };
  const obs = observed === "up" ? "up" : "down";
  state.lastCheckedAt = nowIso;

  if (state.confirmed === null) {
    // No baseline yet. "up" becomes the baseline silently; "down" goes through
    // the normal confirmation counter so a site that is already down when the
    // monitor starts still alerts after `confirmations` checks.
    if (obs === "up") {
      state.confirmed = "up";
      state.pending = null;
      state.pendingCount = 0;
      state.changedAt = nowIso;
      return { state, transition: null };
    }
  } else if (obs === state.confirmed) {
    state.pending = null;
    state.pendingCount = 0;
    return { state, transition: null };
  }

  if (state.pending === obs) state.pendingCount += 1;
  else {
    state.pending = obs;
    state.pendingCount = 1;
  }

  if (state.pendingCount >= confirmations) {
    state.confirmed = obs;
    state.pending = null;
    state.pendingCount = 0;
    state.changedAt = nowIso;
    return { state, transition: obs };
  }
  return { state, transition: null };
}

export async function loadProbeState(kv, slug) {
  const raw = await kv.get(`${PROBE_STATE_PREFIX}${slug}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * True when the persisted state must be rewritten: only confirmed, pending or
 * pendingCount count. Volatile fields (lastCheckedAt, lastHttpStatus) are not
 * compared and lastCheckedAt is not stored, so a steady monitor costs zero KV writes per tick (free plan
 * allows 1,000 writes/day; 5 targets x 288 ticks would be 1,440).
 */
const PERSISTED_KEYS = ["confirmed", "pending", "pendingCount"];

export function probeStateChanged(prev, next) {
  if (!prev || typeof prev !== "object") return true;
  for (const k of PERSISTED_KEYS) {
    if ((prev[k] ?? null) !== (next[k] ?? null)) return true;
  }
  return false;
}

export async function saveProbeState(kv, slug, state) {
  const { lastCheckedAt: _volatile, ...persisted } = state;
  await kv.put(`${PROBE_STATE_PREFIX}${slug}`, JSON.stringify(persisted));
}

/**
 * Run all probes. `sendTransition(kind, target, info)` sends the e-mail and
 * returns { ok }. If sending fails the state is NOT advanced, so the alert is
 * retried on the next run.
 */
export async function runProbes(env, { sendTransition, fetchImpl = fetch, now = new Date(), log = () => {} }) {
  const cfg = probeConfig(env);
  const nowIso = now.toISOString();
  const results = [];

  const checks = await Promise.all(
    PROBE_TARGETS.map((t) => checkTarget(t, { timeoutMs: cfg.timeoutMs, fetchImpl })),
  );

  for (let i = 0; i < PROBE_TARGETS.length; i += 1) {
    const target = PROBE_TARGETS[i];
    const check = checks[i];
    const prev = await loadProbeState(env.ALERTS, target.slug);
    const observed = check.up ? "up" : "down";
    const { state, transition } = applyProbeResult(prev, observed, cfg.confirmations, nowIso);
    state.lastHttpStatus = check.httpStatus;

    let sent = false;
    if (transition) {
      const email = await sendTransition(transition, target, {
        httpStatus: check.httpStatus,
        at: nowIso,
        confirmations: cfg.confirmations,
      });
      sent = Boolean(email && email.ok);
      if (!sent) {
        // Keep previous state so the transition is re-evaluated next run.
        log("warn", "probe_alert_send_failed", { slug: target.slug, transition });
        results.push({ slug: target.slug, observed, transition, sent: false });
        continue;
      }
    }
    if (probeStateChanged(prev, state)) await saveProbeState(env.ALERTS, target.slug, state);
    log("log", "probe_checked", {
      slug: target.slug,
      httpStatus: check.httpStatus,
      confirmed: state.confirmed,
      transition: transition || undefined,
      sent: transition ? sent : undefined,
    });
    results.push({ slug: target.slug, observed, transition, sent });
  }
  return results;
}
