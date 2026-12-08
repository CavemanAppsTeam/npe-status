# npe-status operations

## Probe location

Uptime checks run on GitHub-hosted Actions runners. They are **not** pinned to Seattle via Globalping. Digest copy that mentions “09:00 Seattle time” refers only to the Worker cron timezone (`America/Los_Angeles`).

## GH_PAT (Upptime write access)

All generated Upptime workflows that commit (uptime history, graphs, README, status site / `gh-pages`) need a working `GH_PAT` repository secret.

Required capabilities (classic PAT or fine-grained equivalent):

- **Contents:** read and write (push commits to `master` / history files)
- **Actions:** read and write (workflow updates from Setup / Update Template)
- **Pages:** write (Static Site CI push to `gh-pages`)
- **Metadata:** read

Without these scopes, workflows fail with `403` / `Permission ... denied to github-actions[bot]` (seen during initial bootstrap on 2026-11-14).

Rotate or recreate the secret in GitHub → Settings → Secrets and variables → Actions → `GH_PAT` if pushes start failing again.

## Relay health and digest verification

```powershell
# After syncing secrets (or anytime):
powershell -File scripts/smoke-relay-health.ps1

# Last digest marker (auth required; no recipient PII):
# GET /digest-status with Authorization: Bearer <UPTIME_RELAY_TOKEN>
```

`GET /health` returns `recipientCount` only (never email addresses).

## Workers observability

`relay-worker/wrangler.toml` enables Cloudflare Workers Logs and Issues for `npe-uptime-relay`. After deploy, review errors in the Cloudflare dashboard under Workers → npe-uptime-relay → Observability / Logs. Check at least weekly for elevated exception or 5xx rates.

## Custom-domain-only production

Production for North Pacific Electric is the custom domain only:
`https://northpacificelectric.com/`. The `www` hostname redirects to that apex.
Active monitors are the four URLs on that domain (homepage, `/estimate/`,
`/services/`, `/contact/`).

Do not enable `workers_dev` or `preview_urls` on the production Worker. An HTTP
404 from a disabled `workers.dev` hostname is not uptime, and must not be
treated as up.

## Retired hostname and the relay

`https://north-pacific-electric.gabriel-049.workers.dev/` is the retired
production Worker hostname. Production `wrangler.jsonc` in
`CavemanAppsTeam/north-pacific-electric-prod` sets `workers_dev` false and
`preview_urls` false, so that URL is intentionally disabled.

`https://npe-uptime-relay.gabriel-049.workers.dev` is a different service: the
uptime relay. It stays. Do not confuse the two hostnames.

## Incident history

The recorded 404 is kept in
`docs/incidents/2026-12-06-retired-worker-monitor/`. That copy was taken from
`history/npe-worker-homepage.yml` at commit
`97cb781713da1e4ca472ee2745408157bb550d02` (`status: down`, `code: 404`).

Upptime's summary run deletes `history/<slug>.yml` after a site is removed from
`.upptimerc.yml`, so the live history file is not the retained record. The
archive is. It is not a live monitor.

That archive is not a live monitor. GitHub issue #4 stays open until a later
approved close.

## Changing probe targets

Future target changes must update `.upptimerc.yml` and `PROBE_TARGETS` in
`relay-worker/src/probes.mjs` together. `relay-worker/test/probes.test.mjs`
compares the two lists (name and URL, same order). Do not enable `workers_dev`,
and do not treat HTTP 404 as up.
