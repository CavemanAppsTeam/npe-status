/**
 * Public relay for Upptime custom webhooks (npe-status).
 * Stores alerts in KV and emails recipients via Resend.
 *
 * Auth: Authorization: Bearer <UPTIME_RELAY_TOKEN> only (constant-time compare).
 *       Query-string tokens (?token=) are rejected.
 * POST / or /ingest — ingest alert → English email + KV
 * GET  /pending     — list pending alerts
 * POST /claim       — { ids: string[] } mark delivered
 * POST /email       — { text } classify up/down; send English alert email
 * POST /digest      — always send the English daily digest
 * GET  /digest-status — last digest-sent KV timestamp (auth)
 * GET  /summary     — preview auto digest text
 * GET  /health      — ok (includes recipientCount)
 * POST /test-alert  — { kind: "down"|"up"|"security" } send one "(test)" email (auth)
 * Cron: 3x/day, 12,17,22 UTC (single cron trigger in wrangler.toml) —
 *   every run      : uptime probes on the 5 .upptimerc.yml sites (PROBE_CONFIRMATIONS=1 in wrangler.toml: alert on first failure)
 *   minute % 15==0 : security aggregates from Cloudflare GraphQL Analytics
 *   first run >= 09:00 Seattle (America/Los_Angeles): daily digest (KV dedupe)
 *
 * Outbound mail bodies are Worker-authored English only. Caller text is never pasted.
 *
 * Secrets (Wrangler): UPTIME_RELAY_TOKEN, RESEND_API_KEY, GITHUB_TOKEN,
 *                     ALERT_TO, DIGEST_TO, RESEND_FROM, RESEND_FROM_NAME, CF_ANALYTICS_TOKEN
 * Vars (wrangler.toml, non-secret): CF_ZONE_TAG, PROBE_*, SECURITY_*
 * Local copies live in a secrets file outside git (see scripts/sync-secrets.ps1).
 */

import { isAuthorized } from "./auth.mjs";
import { PROBE_TARGETS, runProbes } from "./probes.mjs";
import {
  composeSecurityBody,
  runSecurityCheck,
  securityConfig,
  securitySubject,
  syntheticSecurityAggregates,
} from "./security.mjs";
import { safeLog } from "./safe-log.mjs";
import { formatSeattleLabeled } from "./mail-time.mjs";

// Characters that never belong in a recipient list and are typical console
// debris: C0/C1 controls (incl. CR/LF/TAB), zero-width chars, bidi marks,
// line/paragraph separators, word joiner and the BOM (U+FEFF).
const RECIPIENT_JUNK_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2028\u2029\u2060-\u2064\uFEFF]/g;
// Conservative address: local part of letters/digits/._%+-, dotted domain, alpha TLD.
const EMAIL_SRC = "[A-Za-z0-9_%+-]+(?:\\.[A-Za-z0-9_%+-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\\.[A-Za-z]{2,24}";
const PLAIN_EMAIL_RE = new RegExp(`^${EMAIL_SRC}$`);
// "Display Name <email>": name without quotes, angle brackets, @, comma or semicolon.
const NAMED_EMAIL_RE = new RegExp(`^[^<>"'@,;]{1,64}<${EMAIL_SRC}>$`);

function stripWrappingQuotes(value) {
  let v = value;
  for (let i = 0; i < 3; i += 1) {
    const m = /^(["'])([\s\S]*)\1$/.exec(v);
    if (!m) break;
    v = m[2].trim();
  }
  return v;
}

function cleanRecipientText(value) {
  return stripWrappingQuotes(String(value).replace(RECIPIENT_JUNK_RE, "").replace(/\u00A0/g, " ").trim());
}

export function isValidRecipient(item) {
  const v = String(item || "");
  if (v.length > 320) return false;
  return PLAIN_EMAIL_RE.test(v) || NAMED_EMAIL_RE.test(v);
}

/**
 * Parse a comma-separated recipient list from a secret.
 * Removes BOM/control/zero-width debris, surrounding whitespace and wrapping
 * quotes, splits ONLY on commas, and validates every item.
 * Returns { valid: string[], invalidCount: number }. Never logs values.
 */
export function parseRecipients(raw) {
  const cleaned = cleanRecipientText(raw === undefined || raw === null ? "" : raw);
  const valid = [];
  let invalidCount = 0;
  for (const part of cleaned.split(",")) {
    const item = cleanRecipientText(part).replace(/\s*</, " <").replace(/^ </, "<");
    if (!item) continue;
    if (isValidRecipient(item)) valid.push(item);
    else invalidCount += 1;
  }
  return { valid, invalidCount };
}

/** Back-compat helper: only the valid recipients. */
export function parseAlertRecipients(raw) {
  return parseRecipients(raw).valid;
}

/**
 * Recipient lists come ONLY from Worker secrets/env, never from code:
 *   ALERT_TO  -> technical alerts (DOWN, UP, SECURITY, /test-alert, /email, /ingest)
 *   DIGEST_TO -> Daily status digest
 * The two are independent: alerts never read DIGEST_TO and the digest never
 * reads ALERT_TO. There is no default address; a missing list fails closed.
 */
export const MAIL_CHANNELS = Object.freeze({ alert: "ALERT_TO", digest: "DIGEST_TO" });

export function mailConfigFromEnv(env, channel = "alert") {
  const varName = MAIL_CHANNELS[channel];
  const { valid: to, invalidCount } = varName ? parseRecipients(env[varName]) : { valid: [], invalidCount: 0 };
  const fromEmail = String(env.RESEND_FROM || "").trim();
  const fromName = String(env.RESEND_FROM_NAME || "NPE Status").trim() || "NPE Status";
  return { to, invalidCount, fromEmail, fromName };
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

function unauthorized() {
  return json({ error: "unauthorized" }, 401);
}

/** Bearer-only auth (see auth.mjs). Kept async because the compare hashes both sides. */
export async function authed(request, env) {
  return isAuthorized(request, env);
}

/**
 * Public view of a send result: never includes the provider response body
 * (audit finding M1). Shape: { ok, provider }.
 */
export function publicEmailResult(email) {
  return { ok: Boolean(email && email.ok), provider: "resend" };
}

/** Classify webhook/caller text into a fixed alert kind. Raw text is never emailed. */
export function alertKindFromText(text) {
  const t = String(text || "");
  if (/\bUP\b|recovered|back online|restored/i.test(t)) return "up";
  if (/\bDOWN\b|degraded|offline|failed/i.test(t)) return "down";
  return "generic";
}

export function subjectFromText(text) {
  const kind = alertKindFromText(text);
  if (kind === "up") return "[NPE] UP / monitor recovered";
  if (kind === "down") return "[NPE] DOWN / monitor alert";
  return "[NPE] Status alert";
}

export function englishAlertLine(kind) {
  if (kind === "up") return "Monitor recovered (UP).";
  if (kind === "down") return "Monitor alert (DOWN).";
  return "Status alert.";
}

export function composeAlertBody(kind, summary) {
  return `${englishAlertLine(kind)}\n\n${summary}`;
}

export function composeDigestIntro(day) {
  return `NPE status / daily digest / ${day} / 09:00 Seattle time:`;
}

export function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * HTML part of every outbound e-mail. One block element per text line, so a
 * client-side translator (e.g. Gmail "Translate message") treats each monitor
 * line as its own unit instead of one <br>-joined paragraph. The message is
 * marked lang="en" / notranslate (best effort: clients may ignore it).
 * Every dynamic value is HTML-escaped (& < > " ') before it is interpolated.
 */
export function composeEmailHtml(text) {
  const lines = String(text || "").trim().split(/\r?\n/);
  const blocks = lines.map((line) =>
    line.trim() === ""
      ? `<div style="height:0.75em;line-height:0.75em;">&nbsp;</div>`
      : `<div>${escapeHtml(line)}</div>`,
  );
  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head><meta charset="utf-8"><meta name="google" content="notranslate"><meta http-equiv="Content-Language" content="en"></head>`,
    `<body class="notranslate" translate="no">`,
    `<div class="notranslate" translate="no" lang="en" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111;">`,
    ...blocks,
    `</div>`,
    `</body>`,
    `</html>`,
  ].join("\n");
}

async function sendResend(env, subject, text, channel = "alert") {
  // Fail closed: no recipient list for this channel -> nothing is sent and the
  // only thing logged is the fixed event name (never an address).
  const { to, invalidCount, fromEmail, fromName } = mailConfigFromEnv(env, channel);
  if (invalidCount > 0) {
    // Malformed items are dropped, never sent; only the channel and count are logged.
    safeLog("warn", "invalid_recipient", { channel, count: invalidCount });
  }
  if (!to.length) {
    safeLog("warn", "missing_recipient", { channel });
    return { ok: false, skipped: "missing_recipient" };
  }
  const key = String(env.RESEND_API_KEY || "").trim();
  if (!key) return { ok: false, skipped: "no-resend-key" };
  if (!fromEmail) return { ok: false, skipped: "no-resend-from" };
  const plain = String(text || "").trim();
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `${fromName} <${fromEmail}>`,
      to,
      subject,
      text: plain,
      html: composeEmailHtml(plain),
    }),
  });
  // Read the body only to extract the message id; never return or log it.
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, status: res.status, provider: "resend" };
  const id = data && typeof data.id === "string" ? data.id : undefined;
  return { ok: true, provider: "resend", id };
}

/** Technical alerts: recipients from ALERT_TO only. */
async function sendEmail(env, subject, text) {
  return sendResend(env, subject, text, "alert");
}

/** Daily status digest: recipients from DIGEST_TO only. */
async function sendDigestEmail(env, subject, text) {
  return sendResend(env, subject, text, "digest");
}

const PACIFIC = "America/Los_Angeles";

function pacificNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
  };
}

async function sendAlertEmail(env, text) {
  const kind = alertKindFromText(text);
  const summary = await buildStatusSummary(env);
  return sendEmail(env, subjectFromText(text), composeAlertBody(kind, summary));
}

const DIGEST_MONITORS = [
  { slug: "npe-production-homepage", label: "NPE production homepage" },
  { slug: "npe-worker-homepage", label: "NPE Worker homepage" },
  { slug: "estimate", label: "Estimate" },
  { slug: "services", label: "Services" },
  { slug: "contact", label: "Contact" },
];

async function githubRawJson(env, path) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  if (!token) return null;
  const res = await fetch(
    `https://api.github.com/repos/CavemanAppsTeam/npe-status/contents/${path}`,
    {
      headers: {
        Accept: "application/vnd.github.raw",
        Authorization: `Bearer ${token}`,
        "User-Agent": "npe-uptime-relay",
      },
    },
  );
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/** Collapse whitespace/newlines so a metric value can never split a monitor line. */
function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim().slice(0, 40) || "?";
}

export const MONITOR_SUMMARY_HEADING = "Monitors:";

async function buildStatusSummary(env) {
  const lines = [MONITOR_SUMMARY_HEADING];
  let any = false;
  for (const m of DIGEST_MONITORS) {
    const up = await githubRawJson(env, `api/${m.slug}/uptime.json`);
    const rt = await githubRawJson(env, `api/${m.slug}/response-time.json`);
    const upMsg = up && up.message ? oneLine(up.message) : "?";
    const rtMsg = rt && rt.message ? oneLine(rt.message) : "?";
    lines.push(`- ${m.label}: uptime ${upMsg}, response ${rtMsg}`);
    if (up || rt) any = true;
  }
  if (!any) {
    lines.push("Metrics unavailable.");
  }
  return lines.join("\n");
}

async function sendDailyDigest(env) {
  const { day } = pacificNow();
  const summary = await buildStatusSummary(env);
  return sendDigestEmail(
    env,
    `[NPE] Daily status / ${day}`,
    `${composeDigestIntro(day)}\n\n${summary}`,
  );
}

async function markDigestSent(env, day, at = new Date().toISOString()) {
  const key = `digest-sent:${day}`;
  await env.ALERTS.put(key, at, { expirationTtl: 60 * 60 * 36 });
  return { key, day, sentAt: at };
}

export async function pickLatestDigestSent(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let latest = null;
  for (const entry of list) {
    const name = String(entry?.name || "");
    const day = name.startsWith("digest-sent:") ? name.slice("digest-sent:".length) : "";
    const sentAt = String(entry?.value || "").trim();
    if (!day || !sentAt) continue;
    if (!latest || sentAt > latest.sentAt || (sentAt === latest.sentAt && day > latest.day)) {
      latest = { day, sentAt, key: name };
    }
  }
  return latest;
}

async function getDigestStatus(env) {
  const listed = await env.ALERTS.list({ prefix: "digest-sent:", limit: 30 });
  const entries = [];
  for (const key of listed.keys) {
    const value = await env.ALERTS.get(key.name);
    entries.push({ name: key.name, value: value || "" });
  }
  const latest = await pickLatestDigestSent(entries);
  const { day } = pacificNow();
  return {
    ok: true,
    seattleDay: day,
    sentToday: Boolean(latest && latest.day === day),
    lastDigest: latest,
  };
}

async function listPending(env, limit = 50) {
  const listed = await env.ALERTS.list({ prefix: "pending:", limit });
  const out = [];
  for (const key of listed.keys) {
    const raw = await env.ALERTS.get(key.name);
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      out.push({ id: key.name, text: raw });
    }
  }
  out.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  return out;
}

/** Subject for probe transitions. Test mode appends " (test)". */
export function monitorSubject(kind, test = false) {
  const base = kind === "up" ? "[NPE] UP / monitor recovered" : "[NPE] DOWN / monitor alert";
  return `${base}${test ? " (test)" : ""}`;
}

/** "Confirmed by 1 consecutive check." / "Confirmed by N consecutive checks." (N > 1). */
export function confirmationsLine(n) {
  return `Confirmed by ${n} consecutive ${Number(n) > 1 ? "checks" : "check"}.`;
}

export function composeMonitorTransitionBody(kind, target, info = {}) {
  const lines = [];
  if (info.test) lines.push("TEST: manual test alert, not a real outage.", "");
  lines.push(englishAlertLine(kind));
  lines.push("");
  lines.push(`Monitor: ${target.name}`);
  lines.push(`URL: ${target.url}`);
  if (info.httpStatus !== undefined) {
    lines.push(`HTTP status: ${info.httpStatus === 0 ? "no response (timeout/network error)" : info.httpStatus}`);
  }
  if (info.confirmations) lines.push(confirmationsLine(info.confirmations));
  if (info.at) lines.push(`Checked at: ${formatSeattleLabeled(info.at)}`);
  return lines.join("\n");
}

async function sendMonitorTransition(env, kind, target, info = {}) {
  return sendEmail(env, monitorSubject(kind, info.test), composeMonitorTransitionBody(kind, target, info));
}

async function runDailyDigestIfDue(env, now = new Date()) {
  const { hour, day } = pacificNow(now);
  // First run at/after 09:00 Seattle (cron runs only 3x/day, and 17 UTC is
  // 10:00 in PDT), so the digest still goes out once a day year-round.
  if (hour < 9) return;
  const key = `digest-sent:${day}`;
  if (await env.ALERTS.get(key)) return;
  const email = await sendDailyDigest(env);
  if (!email.ok) throw new Error("daily digest email failed");
  await markDigestSent(env, day);
}

/** Which jobs run for a scheduled tick (UTC minute of the scheduled time). */
export function scheduledSlots(scheduledTimeMs) {
  const minute = new Date(scheduledTimeMs).getUTCMinutes();
  return { probes: true, security: minute % 15 === 0 };
}

export default {
  async scheduled(controller, env, _ctx) {
    const scheduledTime = Number(controller?.scheduledTime) || Date.now();
    const slots = scheduledSlots(scheduledTime);
    const cron = String(controller?.cron || "");
    const log = (level, event, fields = {}) => safeLog(level, event, { ...fields, cron });

    const tasks = [];
    if (slots.probes) {
      tasks.push(
        runProbes(env, {
          sendTransition: (kind, target, info) => sendMonitorTransition(env, kind, target, info),
          log,
        }),
      );
    }
    if (slots.security) {
      tasks.push(runSecurityCheck(env, { sendEmail, log }));
    }
    tasks.push(runDailyDigestIfDue(env, new Date(scheduledTime)));

    const settled = await Promise.allSettled(tasks);
    for (const r of settled) {
      if (r.status === "rejected") log("error", "scheduled_task_failed");
    }
  },

  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      const alert = mailConfigFromEnv(env, "alert");
      const digest = mailConfigFromEnv(env, "digest");
      return json({
        ok: true,
        service: "npe-uptime-relay",
        recipientCount: alert.to.length,
        digestRecipientCount: digest.to.length,
        alertToValid: alert.to.length > 0 && alert.invalidCount === 0,
        digestToValid: digest.to.length > 0 && digest.invalidCount === 0,
      });
    }

    if (!(await authed(request, env))) return unauthorized();

    if (request.method === "POST" && (url.pathname === "/" || url.pathname === "/ingest")) {
      const contentType = request.headers.get("Content-Type") || "";
      let text = "";
      let payload = null;
      if (contentType.includes("application/json")) {
        payload = await request.json().catch(() => null);
        text =
          (payload && (payload.text || payload.message || payload.content)) ||
          JSON.stringify(payload);
      } else {
        text = await request.text();
      }
      text = String(text || "").trim();
      if (!text) return json({ error: "empty body" }, 400);

      const id = crypto.randomUUID();
      const record = {
        id,
        at: new Date().toISOString(),
        source: "upptime",
        text: text.slice(0, 4000),
        payload: payload && typeof payload === "object" ? payload : undefined,
      };
      await env.ALERTS.put(`pending:${id}`, JSON.stringify(record), {
        expirationTtl: 60 * 60 * 24 * 7,
      });

      const email = await sendAlertEmail(env, record.text);
      if (email.ok) {
        await env.ALERTS.put(`done:${id}`, JSON.stringify({ ...record, emailed: true }), {
          expirationTtl: 60 * 60 * 24 * 30,
        });
        await env.ALERTS.delete(`pending:${id}`);
      }

      const pub = publicEmailResult(email);
      return json({ ok: pub.ok, id, provider: pub.provider }, email.ok ? 200 : 502);
    }

    if (request.method === "GET" && url.pathname === "/pending") {
      const pending = await listPending(env);
      return json({ ok: true, count: pending.length, pending });
    }

    if (request.method === "POST" && url.pathname === "/claim") {
      const body = await request.json().catch(() => ({}));
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      let claimed = 0;
      for (const id of ids) {
        const key = id.startsWith("pending:") ? id : `pending:${id}`;
        const raw = await env.ALERTS.get(key);
        if (!raw) continue;
        await env.ALERTS.put(`done:${id.replace(/^pending:/, "")}`, raw, {
          expirationTtl: 60 * 60 * 24 * 30,
        });
        await env.ALERTS.delete(key);
        claimed += 1;
      }
      return json({ ok: true, claimed });
    }

    if (request.method === "POST" && url.pathname === "/email") {
      const body = await request.json().catch(() => ({}));
      const text = String(body.text || body.summary || "").trim();
      if (!text) return json({ error: "missing text" }, 400);
      const email = await sendAlertEmail(env, text);
      return json(publicEmailResult(email), email.ok ? 200 : 502);
    }

    if (request.method === "POST" && url.pathname === "/digest") {
      const email = await sendDailyDigest(env);
      if (!email.ok) return json(publicEmailResult(email), 502);
      const { day } = pacificNow();
      await markDigestSent(env, day);
      return json(publicEmailResult(email));
    }

    if (request.method === "GET" && url.pathname === "/digest-status") {
      const status = await getDigestStatus(env);
      return json(status);
    }

    if (request.method === "GET" && url.pathname === "/summary") {
      const summary = await buildStatusSummary(env);
      return json({ ok: true, summary });
    }

    if (request.method === "POST" && url.pathname === "/test-alert") {
      const body = await request.json().catch(() => ({}));
      const kind = String(body.kind || "").trim().toLowerCase();
      if (!["down", "up", "security"].includes(kind)) {
        return json({ error: "kind must be one of: down, up, security" }, 400);
      }
      let email;
      if (kind === "security") {
        const cfg = securityConfig(env);
        const end = new Date();
        const start = new Date(end.getTime() - cfg.windowMinutes * 60000);
        const reasons = ["firewall-events", "http-403-429"];
        email = await sendEmail(
          env,
          securitySubject(reasons, true),
          composeSecurityBody({
            agg: syntheticSecurityAggregates(),
            cfg,
            start,
            end,
            reasons,
            test: true,
          }),
        );
      } else {
        email = await sendMonitorTransition(env, kind, PROBE_TARGETS[0], {
          test: true,
          confirmations: 2,
          at: new Date().toISOString(),
        });
      }
      return json({ ok: Boolean(email && email.ok), kind, test: true, provider: "resend" }, email && email.ok ? 200 : 502);
    }

    return json({ error: "not found" }, 404);
  },
};
