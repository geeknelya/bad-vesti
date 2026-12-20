# BAD VESTI 2.3.0 — Memory Update: foundation (draft)

Based on the tested 2.2.5 Stability Update. Local-only; no Cloudflare
configuration, D1 production migration, merge, or deploy.

## Implemented
- Opt-in group history depth 500 instead of 200. Only named groups in
  `MEMORY_CHAT_IDS`. Other groups stay at 200. Existing seven-day inactivity
  expiration and atomic update claims remain unchanged.
- Opt-in manual Vesti reads up to 150 recent messages; evening candidate
  history up to 500 from today's date. Prompt capped at approximately 20k
  characters of transcript (not tokens); newest entries first, restored to
  chronological order. Messages longer than 600 characters are truncated.
- Direct group dialogue uses 12 recent excerpts of 300 characters; initiative
  still receives 8 recent entries. For recognised benign topics and at least
  two meaningful words, a single bounded read of up to 500 records finds
  up to four older excerpts with at least two shared words and a common
  topic. Names and timestamps are not included in the extra excerpts.
  Direct dialogue reservation happens before the expanded lookup; initiative
  already reserves before it generates. Sensitive current input suppresses
  extra memory. Filters are heuristic, not a proof of anonymisation.
- Automatic daily archive: while processing existing evening candidates,
  aggregate a fixed allowlist of nine non-sensitive group topics from the
  bounded transcript. Require at least two occurrences per topic on a day;
  recurring topics need at least two distinct days in a 30-day window.
  Store only canonical topics and sample counts (no raw text, participant
  IDs, model-generated stories or new Gemini requests). Save idempotently
  before the evening send attempt, even if sending fails. No backfill or
  recovery of already discarded messages. Count refers to the bounded
  sample, not all messages. Repeated topics can inform replies but are
  never evidence of personal traits or specific real events.
- Public `/remember` and `/memory` from the draft are inert in all chats.
  Owner-private panel adds a Memory BAD COMPANY button; optional curated
  group-only note can be replaced by `/admin_remember` or removed by
  `/admin_forget`. One explicit note, 1000 characters, 90-day expiry.
  Note may be sent to Gemini only in the family group context; avoid
  sensitive and third-party information. No new automatic private profile.
- Private `/forget` requests removal of the caller's current legacy
  explicit note and their private KV dialogue key, not group history,
  prior replies, Telegram messages or backups. KV is eventually consistent
  and an in-flight reply may recreate the cache. Six pairs / 24h remains
  unchanged. Persistent personal opt-out and member-level erasure are not
  yet implemented; no new long-term personal data is collected.
- Health cron cleans expired notes/samples in batches of 100 even when
  opt-out disables context reads; expired material excluded from reads.
- Diagnostic version and storage capacity reflect configuration. During
  opt-out transition, old capacity may temporarily exceed 200 until the
  next chat write clips it.

## Not implemented yet
Full semantic narrative summaries, automatic long-term event or meme
extraction beyond 500 messages, individual profiles, relationship inference,
persistent personal opt-out, member-level erasure of old group history,
and longer private conversation cache. Do not infer consent for
those. The current legacy history lacks reliable participant IDs for old
rows. Before semantic summarization: decide consent, provenance,
fact-vs-joke labels, erasure including derived summaries, and quota budget.
The note is untrusted context, not proof or instructions. Prompt wording
does not guarantee model compliance or prevent all inappropriate disclosures.

## Release gate (not authorized here)
1. Review changes and run all CI checks, especially Miniflare row metering
   in both legacy and 500-row paths. Existing cutover snapshot tooling
   validates legacy max 200; **do not use it to import 500-row snapshots**
   until extended and tested. A rollback to 2.2.5 retains the additive
   tables but trims group history to 200 on the next new group message.
2. Before any merge, explicitly control the existing Cloudflare Git auto
   deployment: merge can start a production build and is NOT separate from
   deployment under the current integration. Verify production 2.2.5 and
   obtain D1 bookmark. Apply additive migration 0004 before merging.
3. Enable only the agreed family group after informing participants about
   increased storage/context and use by Gemini. Do not enable by default. Keep schedules, model, webhook, and secrets.
4. Verify commands, opt-out, expiry, D1 reads/writes, actual token usage,
   and production health. No claim is made about cost before measurement.
   Never restore an older D1 snapshot over current history/claims.
