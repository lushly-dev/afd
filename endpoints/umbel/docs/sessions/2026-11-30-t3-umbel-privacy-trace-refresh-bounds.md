# Umbel hosted batch: record access inheritance, provenance trace redaction, refresh task counts, and timing bounds

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Pull request: [#3550](https://github.com/lushly-dev/afd/pull/3550), on `t3/umbel-privacy-trace-refresh-bounds`

Closed the four hosted-hardening issues in one batch ([#3417](https://github.com/lushly-dev/afd/issues/3417),
[#3406](https://github.com/lushly-dev/afd/issues/3406), [#3401](https://github.com/lushly-dev/afd/issues/3401),
and [#3298](https://github.com/lushly-dev/afd/issues/3298)):

- **#3417 (D169 amendment):** Added `meet_access`, `RecordRef`, `MAX_ACCESS_REFS`, `StoreError::AccessTargetInvalid`
  (`RECORD_ACCESS_TARGET_INVALID`), `LaneWrite::inherit_access_from`, and `RecordWriteServices::record_put_with`
  so new declared records about other declared records inherit the meet of their targets' stored access sets inside
  the write transaction (never widening past any target when `default_access` turns `space`, falling back to
  `principal:<writer>` if empty or excluding the writer). Hardened `plugins/ideas` across proposals (including held
  wordings), reviews (exact minimal narrowing subset), reworded/initial wordings, captured `offered` matches,
  `duplicate` audience checks, and topologically ordered `ideas-import`.
- **#3406:** Bumped `store.sqlite3` to v6 (`change_principal`, `unmark_document_own_by`) and `memory.sqlite3` to v2
  (`change_actor`, D214 pre-migration copy, archive round-trip), and redacted non-owned `traceId` / `session` values
  (plus `knowledge-changes` & `memory_changes` `trace` filtering, applied drafted proposal `envelope.session`, and
  `knowledge-proposal-show` `drafter.run` / `decision.traceId` / preview run suffix) for sealed callers.
- **#3401:** Scoped `sources-sync`'s `dev.umbel/trust: "content"` label to unsealed responses carrying raw
  filesystem paths (`skippedPaths`, dry-run `newPaths`, or unsealed limited `stoppedAfter`), so counts-and-ids syncs
  and `knowledge-refresh` tasks keep both `sources-sync` and `knowledge-index` counts without relaxing #3010.
- **#3298 (D232):** Added bounded per-`(SegmentId, delete_opstamp, access_token)` prefix vocabularies in
  `umbel-store-lexical` (`MAX_CACHED = 256`, zero hidden terms visited), a derived `events.vis.sqlite3` visibility
  index beside `events.jsonl` in `umbel-store-embedded` (D209 safety model, bounded 4,096-row batch flushes,
  transactional bounded stream-identity check without parsing hidden payloads, `-journal` cleanup, excluded from
  `workspace-backup` and cleared by `workspace-restore`, zero hidden lines visited), and nulled `durationMs` on
  `usage-list` for `own` readers (`usage-event.v1.json`).

Verification: `cargo check --locked --workspace --all-targets`, `cargo check --locked -p umbel-store-embedded --no-default-features`,
targeted work-done/conformance/hosted leak tests across `umbel-store-embedded`, `umbel`, `umbel-plugin-sources-filesystem`,
`umbel-plugin-ideas`, `umbel-plugin-knowledge`, and `umbel-first-party`, plus full `pnpm verify` (2026-11-30).
