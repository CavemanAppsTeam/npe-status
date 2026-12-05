/**
 * Security spike alert (every 15 minutes) using the Cloudflare GraphQL
 * Analytics API for the NPE zone.
 *
 * Datasets (docs: developers.cloudflare.com/analytics/graphql-api):
 *  - firewallEventsAdaptive        raw firewall events; all plans.
 *    (firewallEventsAdaptiveGroups is Pro+ only, so events are aggregated here.)
 *  - httpRequestsAdaptiveGroups    aggregated HTTP requests; all plans.
 *    Filtered to edgeResponseStatus 403 / 429.
 *
 * Output is aggregates only: counts, top paths, countries, actions.
 * Nothing is written to the repo, the status page, or logs.
 *
 * Config:
 *  - secret CF_ANALYTICS_TOKEN  (read-only Zone Analytics Read, NPE zone only)
 *  - var    CF_ZONE_TAG         (zone ID of northpacificelectric.com)
 *  - vars   SECURITY_*          thresholds / window / cooldown
 */

import { intVar } from "./probes.mjs";
import { formatSeattleTime } from "./mail-time.mjs";
import { oneLine } from "./mail-text.mjs";

export const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
export const SECURITY_COOLDOWN_KEY = "security:v1:cooldown";

export const SECURITY_QUERY = `query NpeSecurityAggregates($zoneTag: string, $start: Time, $end: Time, $limit: Int) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      firewallEventsAdaptive(
        filter: { datetime_geq: $start, datetime_lt: $end }
        limit: $limit
        orderBy: [datetime_DESC]
      ) {
        action
        clientCountryName
        clientRequestPath
      }
      blocked: httpRequestsAdaptiveGroups(
        filter: {
          datetime_geq: $start
          datetime_lt: $end
          OR: [{ edgeResponseStatus: 403 }, { edgeResponseStatus: 429 }]
        }
        limit: 50
        orderBy: [count_DESC]
      ) {
        count
        dimensions {
          edgeResponseStatus
          clientRequestPath
          clientCountryName
        }
      }
    }
  }
}`;

/** Treat committed placeholders (REPLACE_WITH_...) as unset. */
export function realValue(value) {
  const v = String(value || "").trim();
  return /^REPLACE_WITH_/i.test(v) ? "" : v;
}

export function securityConfig(env) {
  return {
    zoneTag: realValue(env.CF_ZONE_TAG),
    token: String(env.CF_ANALYTICS_TOKEN || "").trim(),
    windowMinutes: intVar(env.SECURITY_WINDOW_MINUTES, 15, { min: 5, max: 1440 }),
    firewallThreshold: intVar(env.SECURITY_FIREWALL_EVENTS_THRESHOLD, 50, { min: 1 }),
    httpThreshold: intVar(env.SECURITY_HTTP_403_429_THRESHOLD, 100, { min: 1 }),
    cooldownMinutes: intVar(env.SECURITY_COOLDOWN_MINUTES, 60, { min: 1, max: 10080 }),
    eventsLimit: intVar(env.SECURITY_FIREWALL_EVENTS_LIMIT, 1000, { min: 10, max: 10000 }),
    topN: intVar(env.SECURITY_TOP_N, 5, { min: 1, max: 20 }),
  };
}

/** Keep a path printable and short; drop any query string. */
export function sanitizePath(path) {
  let p = String(path ?? "");
  const q = p.indexOf("?");
  if (q >= 0) p = p.slice(0, q);
  p = p.replace(/[^\x21-\x7e]/g, "?");
  if (p.length > 80) p = `${p.slice(0, 77)}...`;
  return p || "/";
}

function sanitizeLabel(value, max = 32) {
  const s = String(value ?? "").replace(/[^\x21-\x7e ]/g, "?").trim();
  return (s || "unknown").slice(0, max);
}

function topCounts(map, n) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, n)
    .map(([key, count]) => ({ key, count }));
}

function bump(map, key, by = 1) {
  map.set(key, (map.get(key) || 0) + by);
}

export function aggregateFirewallEvents(events, topN = 5) {
  const list = Array.isArray(events) ? events : [];
  const actions = new Map();
  const paths = new Map();
  const countries = new Map();
  for (const e of list) {
    bump(actions, sanitizeLabel(e?.action));
    bump(paths, sanitizePath(e?.clientRequestPath));
    bump(countries, sanitizeLabel(e?.clientCountryName, 8));
  }
  return {
    count: list.length,
    actions: topCounts(actions, topN),
    paths: topCounts(paths, topN),
    countries: topCounts(countries, topN),
  };
}

export function aggregateHttpGroups(groups, topN = 5) {
  const list = Array.isArray(groups) ? groups : [];
  const statuses = new Map();
  const paths = new Map();
  const countries = new Map();
  let total = 0;
  for (const g of list) {
    const c = Number(g?.count) || 0;
    const d = g?.dimensions || {};
    total += c;
    bump(statuses, sanitizeLabel(d.edgeResponseStatus, 4), c);
    bump(paths, sanitizePath(d.clientRequestPath), c);
    bump(countries, sanitizeLabel(d.clientCountryName, 8), c);
  }
  return {
    count: total,
    statuses: topCounts(statuses, topN),
    paths: topCounts(paths, topN),
    countries: topCounts(countries, topN),
  };
}

/**
 * Query Cloudflare GraphQL. Returns { ok, firewall, http, truncatedFirewall }
 * or { ok:false, reason } with a generic reason (never the provider body).
 */
export async function fetchSecurityAggregates(cfg, { start, end, fetchImpl = fetch }) {
  if (!cfg.token) return { ok: false, reason: "no-analytics-token" };
  if (!cfg.zoneTag) return { ok: false, reason: "no-zone-tag" };
  let res;
  try {
    res = await fetchImpl(GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: SECURITY_QUERY,
        variables: {
          zoneTag: cfg.zoneTag,
          start: start.toISOString(),
          end: end.toISOString(),
          limit: cfg.eventsLimit,
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return { ok: false, reason: "network-error" };
  }
  if (!res.ok) return { ok: false, reason: "http-error", httpStatus: res.status };
  const body = await res.json().catch(() => null);
  if (!body || (Array.isArray(body.errors) && body.errors.length)) {
    return { ok: false, reason: "graphql-error" };
  }
  const zone = body?.data?.viewer?.zones?.[0];
  if (!zone) return { ok: false, reason: "zone-not-visible" };
  const fw = Array.isArray(zone.firewallEventsAdaptive) ? zone.firewallEventsAdaptive : [];
  return {
    ok: true,
    firewall: aggregateFirewallEvents(fw, cfg.topN),
    truncatedFirewall: fw.length >= cfg.eventsLimit,
    http: aggregateHttpGroups(zone.blocked, cfg.topN),
  };
}

export function evaluateSecurityThresholds(agg, cfg) {
  const reasons = [];
  if (agg.firewall.count >= cfg.firewallThreshold) reasons.push("firewall-events");
  if (agg.http.count >= cfg.httpThreshold) reasons.push("http-403-429");
  return { triggered: reasons.length > 0, reasons };
}

function lines(title, items) {
  if (!items.length) return [`${title} none`];
  // API values (paths, countries, actions, statuses) are collapsed to one line
  // so a value containing CR/LF cannot split or fake a line in text/plain.
  return [title, ...items.map((i) => `- ${oneLine(i.key, 200)}: ${oneLine(i.count, 20)}`)];
}

export function composeSecurityBody({ agg, cfg, start, end, reasons, test = false }) {
  const out = [];
  if (test) out.push("TEST: synthetic data, not a real security event.", "");
  out.push(`NPE security / zone northpacificelectric.com`);
  out.push(`Window (Seattle time): ${formatSeattleTime(start)} to ${formatSeattleTime(end)} (${cfg.windowMinutes} min)`);
  out.push(`Triggered by: ${reasons.length ? reasons.join(", ") : "none"}`);
  out.push(
    `Thresholds: firewall events >= ${cfg.firewallThreshold}, HTTP 403/429 >= ${cfg.httpThreshold}`,
  );
  out.push("");
  out.push(`Firewall events: ${agg.firewall.count}${agg.truncatedFirewall ? "+ (query limit reached)" : ""}`);
  out.push(...lines("Actions:", agg.firewall.actions));
  out.push(...lines("Top paths:", agg.firewall.paths));
  out.push(...lines("Countries:", agg.firewall.countries));
  out.push("");
  out.push(`HTTP 403/429 responses: ${agg.http.count}`);
  out.push(...lines("By status:", agg.http.statuses));
  out.push(...lines("Top paths:", agg.http.paths));
  out.push(...lines("Countries:", agg.http.countries));
  out.push("");
  out.push("Counts come from sampled adaptive datasets and may be estimates.");
  return out.join("\n");
}

export function securitySubject(reasons, test = false) {
  const label = reasons.length ? reasons.join(", ") : "summary";
  return `[NPE] SECURITY / ${label}${test ? " (test)" : ""}`;
}

/** Synthetic aggregates for the "(test)" e-mail. No external call. */
export function syntheticSecurityAggregates() {
  return {
    ok: true,
    truncatedFirewall: false,
    firewall: {
      count: 3,
      actions: [{ key: "block", count: 2 }, { key: "managed_challenge", count: 1 }],
      paths: [{ key: "/wp-login.php", count: 2 }, { key: "/admin", count: 1 }],
      countries: [{ key: "US", count: 3 }],
    },
    http: {
      count: 4,
      statuses: [{ key: "403", count: 3 }, { key: "429", count: 1 }],
      paths: [{ key: "/api/cms/login", count: 3 }, { key: "/", count: 1 }],
      countries: [{ key: "US", count: 2 }, { key: "BR", count: 2 }],
    },
  };
}

async function cooldownActive(kv, now) {
  const raw = await kv.get(SECURITY_COOLDOWN_KEY);
  if (!raw) return false;
  const until = Date.parse(raw);
  return Number.isFinite(until) && until > now.getTime();
}

/**
 * Scheduled security check. Sends at most one e-mail per cooldown period.
 */
export async function runSecurityCheck(env, { sendEmail, fetchImpl = fetch, now = new Date(), log = () => {} }) {
  const cfg = securityConfig(env);
  const end = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const start = new Date(end.getTime() - cfg.windowMinutes * 60000);

  const agg = await fetchSecurityAggregates(cfg, { start, end, fetchImpl });
  if (!agg.ok) {
    log("warn", "security_check_skipped", { reason: agg.reason, httpStatus: agg.httpStatus });
    return { ran: false, reason: agg.reason };
  }
  const evalResult = evaluateSecurityThresholds(agg, cfg);
  if (!evalResult.triggered) {
    log("log", "security_check_ok", { count: agg.firewall.count + agg.http.count });
    return { ran: true, triggered: false };
  }
  if (await cooldownActive(env.ALERTS, now)) {
    log("log", "security_alert_cooldown", { skipped: true });
    return { ran: true, triggered: true, sent: false, cooldown: true };
  }
  const email = await sendEmail(
    env,
    securitySubject(evalResult.reasons),
    composeSecurityBody({ agg, cfg, start, end, reasons: evalResult.reasons }),
  );
  if (email && email.ok) {
    const until = new Date(now.getTime() + cfg.cooldownMinutes * 60000).toISOString();
    await env.ALERTS.put(SECURITY_COOLDOWN_KEY, until, {
      expirationTtl: Math.max(60, cfg.cooldownMinutes * 60),
    });
  }
  log(email && email.ok ? "log" : "warn", "security_alert", { sent: Boolean(email && email.ok) });
  return { ran: true, triggered: true, sent: Boolean(email && email.ok) };
}
