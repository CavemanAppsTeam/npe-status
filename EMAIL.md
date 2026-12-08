# NPE status email (Resend)

Standalone email path for this repository. It does **not** depend on Larry-Brain, WhatsApp, Gmail OAuth, or n8n.

## Flow

```text
Cloudflare Worker cron (relay-worker/)
  crons = ["0 12,17,22 * * *"]
  → probes the four active custom-domain targets in .upptimerc.yml
    (NPE production homepage, Estimate, Services, Contact)
  → PROBE_CONFIRMATIONS=1: alerts on the first failed check and recovers on the first good one
  → "[NPE] DOWN / monitor alert" / "[NPE] UP / monitor recovered" via Resend
  → technical-alert recipients from Worker secret ALERT_TO only

Security aggregates run on those same ticks, because each cron fires at UTC minute 0
and the handler runs security when the UTC minute modulo 15 is 0.
  → Cloudflare GraphQL Analytics (firewallEventsAdaptive + httpRequestsAdaptiveGroups 403/429)
  → "[NPE] SECURITY / ..." via Resend, aggregates only, cooldown in KV
  → recipients from ALERT_TO only

Daily digest (always, all monitors up or down):
  Same cron 0 12,17,22 * * *. First tick at or after 09:00 Seattle time
  (America/Los_Angeles) sends the digest; later ticks that day are skipped.
  → sendDailyDigest
  → recipients from DIGEST_TO only (not ALERT_TO; no fallback)

Upptime (GitHub Actions) remains the status page and history.
Its custom-webhook notification to the relay is NOT used for auth anymore (see below).

Every alert and digest email includes only the monitor results
(uptime + response time for each site). No Status page, repo, or
internal setup notes are appended.
```

The four active targets are custom-domain URLs on `https://northpacificelectric.com/`
(homepage, `/estimate/`, `/services/`, `/contact/`). The old production Worker
hostname `https://north-pacific-electric.gabriel-049.workers.dev/` is retired and
is not a current monitor. Production `wrangler.jsonc` in
`CavemanAppsTeam/north-pacific-electric-prod` sets `workers_dev` false and
`preview_urls` false, so that hostname is intentionally disabled. Production is
only `https://northpacificelectric.com/`, and `www` redirects to that apex. That
hostname is not the relay. The independent relay
`https://npe-uptime-relay.gabriel-049.workers.dev` is a different service and stays.

Email is sent **only** through Resend. There is no Mailchannels fallback and no parallel n8n alert path.

Outbound messages are multipart (`text` + `html`) with the same monitor-only copy in both parts.

## Relay authentication

The relay accepts **only** `Authorization: Bearer <UPTIME_RELAY_TOKEN>` (constant-time compare).
A token in the query string (`?token=...`) is rejected with 401.

Example (no value shown):

```text
POST https://npe-uptime-relay.gabriel-049.workers.dev/ingest
Authorization: Bearer <UPTIME_RELAY_TOKEN>
```

### Upptime custom webhook cannot send headers

Checked in `upptime/uptime-monitor` v1.46.5 (the version pinned in `.github/workflows/uptime.yml`):
the custom-webhook sender (`src/helpers/notifme.ts`) posts to `NOTIFICATION_CUSTOM_WEBHOOK_URL`
with only `Content-Type: application/json`. There is no `NOTIFICATION_CUSTOM_WEBHOOK_HEADERS`
variable in the code, in `action.yml`, or in the Upptime notifications docs.

Consequence: after this change the Upptime webhook would get 401 from the relay. Recommended:

1. Set the GitHub Actions secret `NOTIFICATION_CUSTOM_WEBHOOK` to `false` (or delete it) so Upptime
   stops calling the relay. Upptime keeps updating the status page.
2. Relay cron probes are the source of DOWN/UP emails.

Alternatives if Upptime emails are still wanted: a separate workflow owned by this repo (not generated
by Upptime) that runs `curl -H "Authorization: Bearer $UPTIME_RELAY_TOKEN"`; or upgrading Upptime if a
future release adds webhook headers (none found in v1.46.5).

## English-only outbound copy

The Worker authors every outbound subject and body in English. Webhook or API caller text is used only to classify the alert as UP, DOWN, or generic. Raw caller strings (including Portuguese Upptime secrets such as `NOTIFICATIONS_DOWN_MESSAGE` / `NOTIFICATIONS_UP_MESSAGE`) are never pasted into the email.

`POST /digest` always sends the fixed English daily digest. Custom `summary` / `text` bodies are ignored.

Times in e-mail copy are English and labeled with the Seattle zone (America/Los_Angeles): the Daily intro says `09:00 Seattle time`, DOWN/UP show `Checked at: Dec 5, 2026, 9:00 AM PST (Seattle time)` and SECURITY shows `Window (Seattle time): Dec 5, 2026, 9:00 AM PST to ...`. The Daily subject keeps the ISO Seattle day: `[NPE] Daily status / 2026-12-05`.

Monitor names in the e-mail are the English names of the four active custom-domain targets from `.upptimerc.yml` (`NPE production homepage`, `Estimate`, `Services`, `Contact`). Do not rename them there: the Upptime slug (and `history/`) derives from the name. `NPE Worker homepage` is not a current monitor name.

The HTML part puts every text line in its own block element (one `<div>` per line, so one monitor per line) and escapes every dynamic value (`& < > " '`). It is marked `lang="en"` / `notranslate` (best effort). If a message shows up in Portuguese in the inbox, that is the mail client's own "Translate message" feature: the delivered message is English.

## Manual test alerts ("(test)")

Authenticated `POST /test-alert` with JSON body `{ "kind": "down" }`, `{ "kind": "up" }` or
`{ "kind": "security" }` sends one email with ` (test)` appended to the subject. It never runs by
itself. The security test uses synthetic aggregates and does not call the Cloudflare API.

| kind | Subject |
| --- | --- |
| `down` | `[NPE] DOWN / monitor alert (test)` |
| `up` | `[NPE] UP / monitor recovered (test)` |
| `security` | `[NPE] SECURITY / firewall-events, http-403-429 (test)` |

## HTTP responses

Relay responses that involve sending email return only `{ ok, id, provider }` (or `{ ok, provider }`
when there is no alert id). The Resend response body is never returned or logged.

## Verify last digest

Authenticated `GET /digest-status` returns the latest `digest-sent:*` marker from KV (`seattleDay`, `sentToday`, `lastDigest.sentAt`) with no recipient emails.

## Resend

| Setting | Value |
| --- | --- |
| From / To | Worker secrets `RESEND_FROM`, `RESEND_FROM_NAME`, `ALERT_TO` (DOWN/UP/SECURITY/test alerts), `DIGEST_TO` (Daily status only) (not stored in this repo) |

## Secrets (protected, outside git)

Worker secrets are set only with `npx wrangler secret put <NAME>` from the Windows machine.
They are never written to `wrangler.toml`, committed, or added to the Upptime `SECRETS_CONTEXT`.

Worker secrets: `UPTIME_RELAY_TOKEN`, `RESEND_API_KEY`, `GITHUB_TOKEN`, `ALERT_TO`, `DIGEST_TO`, `RESEND_FROM`, `RESEND_FROM_NAME`, `CF_ANALYTICS_TOKEN`.

Non-secret vars in `relay-worker/wrangler.toml`: `CF_ZONE_TAG` (zone ID placeholder), `PROBE_*`, `SECURITY_*`.

`scripts/sync-secrets.ps1` finishes with `scripts/smoke-relay-health.ps1` (`GET /health`, `recipientCount >= 1`).

## GitHub Actions secrets (this repo)

| Name | Purpose |
| --- | --- |
| `GH_PAT` | Token Upptime uses to push history/graphs/site (see [docs/ops.md](docs/ops.md)) |
| `NOTIFICATION_CUSTOM_WEBHOOK` | Set to `false` (Upptime cannot send the Bearer header; see above) |
| `NOTIFICATION_CUSTOM_WEBHOOK_URL` | Relay URL **without** query string, e.g. `https://npe-uptime-relay.gabriel-049.workers.dev/` (never append `?token=`) |

## Recipients (fail closed)

- `ALERT_TO` receives every technical alert: DOWN, UP, SECURITY, `/test-alert`, `/email`, `/ingest`.
- `DIGEST_TO` receives only the Daily status. Alerts never read it, and the digest never reads `ALERT_TO`.
- Values are cleaned (BOM, control/zero-width chars, CR/LF, edge spaces, wrapping quotes), split only on commas, and each item must be `email@domain.tld` or `Name <email@domain.tld>`. Invalid items are dropped and logged as `invalid_recipient` (channel + count only). `GET /health` shows `alertToValid` / `digestToValid`.
- No address lives in the repo or as a code default. If the list for a channel is empty or unset, nothing is sent and the only log is `{"event":"missing_recipient","channel":"alert|digest"}`.
- Set both with `wrangler secret put` (value typed at the prompt) before deploying this version.
