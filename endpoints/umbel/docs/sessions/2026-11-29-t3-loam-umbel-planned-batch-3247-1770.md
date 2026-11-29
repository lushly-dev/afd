# Loam OS hardening and Umbel journal lifecycle

- Date: 2026-11-29
- Area: every other area
- Branch: `t3/loam-umbel-planned-batch-3247-1770`

A planned batch of five issues.

[#3247](https://github.com/lushly-dev/afd/issues/3247): Loam OS records now keep a persisted
per-machine run index at `state/loamos/records/by-machine/<machine-id>.json` and a separate
active-run index at `state/loamos/records/active/<machine-id>.json` (removed when empty so policy
checks never deserialize retained run history), both gated on an atomic `by-machine/.ready`
completion marker so an interrupted backfill retries safely. Per-machine callers
(`machine-inspect`, `machine-get`, `machine-create`, `machine-destroy`, `run-start`,
`free_machine`) use `Records::machine_runs` or `Records::active_machine_runs` instead of scanning
every run on disk, and `run-start` checks run id collisions via O(1) `records.run(&id)`. Verified
2026-11-29 on Windows with `FileRecords::record_reads` unit and integration tests
(`endpoints/loam-os`).

[#3240](https://github.com/lushly-dev/afd/issues/3240): `run-start` refuses concurrent runs on
live machines of the same repository when any step of either run allows a different normalized
network host set, returning retryable `POLICY_CONFLICT` with `details.reason =
"shared-cache-policy"`. Unconfirmed stops (`run-stop` with runtime or machine-record errors, and
supervisor final `stop_steps` failures settled via `run-settle`) retain the guard until a retry
confirms termination or the machine is destroyed; M1 single-workspace scope is documented in
`endpoints/loam-os/README.md`. Verified 2026-11-29 on Windows (`tests/it/network.rs`).

[#3212](https://github.com/lushly-dev/afd/issues/3212): closed the post-lock-check bearer-token
window with a same-connection HTTP/1.1 keep-alive HMAC-SHA256 loopback challenge
(`x-umbel-challenge` / `x-umbel-challenge-proof`) bound to the listener's actual `SocketAddr` (so a
proof from a live host on another port cannot be replayed on a stale listener) in
`endpoints/umbel/src/surfaces/http.rs` and `endpoints/loam-os/src/forward.rs`. Forwarded read-only
commands (`forward::READ_ONLY`, pinned to the sealed registry by a test) now return retryable
`TIMEOUT` or `CONNECTION_ERROR` on a lost answer while mutations, batches and unlisted names fail
closed to `OUTCOME_UNKNOWN`; malformed `server.json` paths return `SERVICE_UNAVAILABLE` rather
than `UNAUTHORIZED`; and `spec/error-codes.md` lists `Loam OS CLI` beside the other MCP clients.
Verified 2026-11-29 on Windows (`tests/it/forward.rs`, `surfaces::http::tests`).

[#1770](https://github.com/lushly-dev/afd/issues/1770): Umbel journal lifecycle (D230). Added
additive v9 `[journal]` keys (`reads`, `segment_bytes`, `max_segments`, `max_age_days`, `sync`),
defaulting to `reads = "off"` (recording mutations, gated/audit/preview commands and embedder
`JournalPolicies`), 16 MiB rotated segments in `state/journal/seg-<first>-<last>.jsonl`,
contiguous-prefix retention by count and age with a per-space pending-marker safety floor
(retaining the newest closed segment as sequence anchor), panic-safe leader-follower group commit
(`sync = "group"`), per-space projection locks (`state/spaces/<space>/projection.lock`) placed
outside `PolicySink`'s queue mutex, O(1)-memory streamed catch-up / `event-rebuild` (preserving
validated pre-retention prefixes and streaming `events.idx`) / `workspace-doctor` (O(spaces)
streaming merge-join + `IndexChecker`) / `store-check`, segmented `Workspace::journal_sink()`,
backup/restore support for closed segments, and digest mode on all 12 `knowledge` inspect
commands. Verified 2026-11-29 on Windows including `journal_scale` in release at 1,000,000 entries
(514.9 MiB across 32 closed segments + active): `event-rebuild` 7.61 s (0.2 MiB RSS delta, 27.9
MiB peak working set vs 27.5 MiB baseline), append + catch-up at seq 1,000,001 in 122.47 ms,
`workspace-doctor` 11.07 s (28.1 MiB peak working set, +0.23 MiB peak delta).

[#1931](https://github.com/lushly-dev/afd/issues/1931): nothing to do yet. Generated surfaces landed
in #2649; the collapse to one v1 and its migrator wait for phase 7's first step (D213), and phases
5 and 6 have not exited.
