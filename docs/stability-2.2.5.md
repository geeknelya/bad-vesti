# BAD VESTI 2.2.5 — Stability Update

Base: GitHub main ad26dc4c3020b00bd61e8eca1150dea9cfcc0c6b.
No production operations are included. Keep 21:00 Moscow cron, hosting,
Gemini model and existing bindings unchanged.

## Changes and operating assumptions

- Reuse Intl date formatters and one Moscow calendar calculation instead of
  creating formatters repeatedly. This reduces local JS work, not a measured
  production CPU guarantee. Additional D1 and metrics operations have costs.
- One retry on an explicit Gemini HTTP 503 with matching error code, after
  300–499 ms; max 2 requests per logical generation, 10 s network timeout per
  attempt. No retry on 429, ambiguous timeout, empty output or other errors.
  Metrics distinguish logical generations, retries and available usageMetadata
  token totals; old data is incomplete and sampled.
- Migration 0003 adds a small D1 table. Atomic reservations enforce initiative
  intervals across isolates; a KV marker is maintained for rollback compatibility.
  User generation limits per rolling window starting with the first request:
  dialogue 12/min, manual Vesti 4/min, predictions 6/min; horoscope one attempt
  per 120 s while pending (successful sends extend to Moscow midnight).
  Limits apply per user and per feature, not to the total Gemini account quota.
  Expired reservations are removed in bounded batches by the health cron.
  IDs are short-lived in D1 keys, not logged. Rate-limit failures fail closed.
- The owner-only diagnostics retain their existing legacy scalar alert markers.
  Confirmed Telegram rejection records a correlated retry marker, allowing the
  next scheduled check to retry. Unknown send outcomes never auto-retry.
  KV is still eventually consistent; alerts cannot promise globally atomic
  deduplication (especially during a D1 outage). An interrupted KV write or a
  crash may also prevent an alert. Planned admission closure remains silent.
- Owner statistics include today/7/30 calendar days (Moscow), per-feature
  generation starts, retry counts, rate limited counts and total tokens when
  supplied by Gemini. Weighted Analytics Engine estimates can disagree at
  the time boundary; show a warning rather than silently changing counts.
- Removed raw user ID from entertainment success log, and raw Gemini/API
  exception details from selected log paths. Older logs are not altered.

## Before any future production release (separate owner authorization)

1. Review draft PR, CI and migration 0003. Verify current version/backups.
2. Apply **only** the additive migration to D1 before deploying new code.
   Existing 2.2.4 tolerates extra table; do not restore an older database.
3. Deploy only after explicit approval and verify owner panel, actual
   Gemini request quota, D1/KV row usage, CPU (P50/P99/errors) and daily Vesti.
4. Roll back to 2.2.4-compatible code if required, retaining D1 and the new table.
   The older version does not enforce the new D1 generation limits; existing
   initiative and horoscope KV markers remain compatible. Do not delete the
   generation_limits table while 2.2.5 is running.
5. The local and CI tests are synthetic and not proof of actual production
   cost or distributed KV behavior.

## Tests

Run all existing suites plus `node tests/stability.mjs`; CI includes
Miniflare D1 metering and Wrangler dry-run only (no deployment).
