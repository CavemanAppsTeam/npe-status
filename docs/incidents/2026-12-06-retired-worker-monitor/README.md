# Retired Worker monitor (2026-12-06)

This folder is **not** a live monitor. It snapshots commit
`97cb781713da1e4ca472ee2745408157bb550d02` before Upptime regenerates
`history/summary.json`.

## What is archived

- `npe-worker-homepage.yml` is a byte-for-byte copy of
  `history/npe-worker-homepage.yml` at that commit. It still records
  `status: down` and `code: 404`.
- Upptime's later summary commit removed `history/npe-worker-homepage.yml`
  because the site is no longer in `.upptimerc.yml`. This archive is the
  retained copy.
- `summary-entry.json` is the object in `history/summary.json` whose slug is
  `npe-worker-homepage`. It was extracted without modifying
  `history/summary.json`.

## Why the partial outage was false

The false partial outage was a monitoring mismatch. Production
`wrangler.jsonc` in `CavemanAppsTeam/north-pacific-electric-prod` sets
`workers_dev` false and `preview_urls` false, so
`https://north-pacific-electric.gabriel-049.workers.dev/` is intentionally
disabled. Production is only `https://northpacificelectric.com/`, and `www`
redirects to that apex.

The independent relay `https://npe-uptime-relay.gabriel-049.workers.dev` is a
different service and stays.

GitHub issue #4 stays open until a later approved close.
