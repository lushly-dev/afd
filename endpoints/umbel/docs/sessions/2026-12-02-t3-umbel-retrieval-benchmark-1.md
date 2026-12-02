# The retrieval benchmark, slice 2: the driver and `memory-recall`

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3856](https://github.com/lushly-dev/afd/pull/3856) (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

Slice 2 of the [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552),
with the owner's [abstention-pair decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7356586666).

- **Split v1, re-cut.** Each `_abs` question is assigned by its base question's id (its group), so
  the two share a side; each type's dev share is filled with whole groups in key order. Nine
  questions moved each way; no figure was recorded on v1, so it stays v1. A test refuses a split
  pair and was seen red on slice 1's file.
- **The driver.** `umbel-bench run` makes a temporary directory per question, runs
  `umbel-first-party init`, enables `memory`, serves it over MCP stdio with every inherited
  `UMBEL_*` variable cleared, and refuses a store `memory-status` does not report empty. No flag
  names a workspace, and the crate still links no Umbel crate. It speaks MCP's JSON-RPC lines
  itself, so it adds no dependency (`tempfile` moved from a dev-dependency to a dependency).
- **The mapping.** One session is one capture window in parts under 60 KiB, `startedAt` from
  `haystack_dates` as UTC, the key `bench:<question>:<position>:<session>:c<call>`, record ids
  mapped to sessions on the client side, the question's distinct words (at most 32) as the query,
  `memory-recall` at `limit` 20 with its 64,000-byte budget, and hits collapsed to sessions. The
  episode subject is the constant `Haystack session`: every evidence session id in
  `longmemeval_s` starts with `answer_` and no distractor's does, so a subject holding the id
  would put the label in ranked text.
- **Abstention questions** are counted, never run or scored, as LongMemEval's authors do in their
  own retrieval evaluation (each refers to an event the haystack does not hold).
- **Held-out** refuses a dirty tree, appends its stamp to `bench/held-out-runs.jsonl` before it
  starts (a test holds each line's SHA-256), and lists per-question ranks only with
  `--show-failures`, which marks every later report on the split version.

Verified 2026-12-02: `cargo test --locked -p umbel-bench` passes on invented fixtures; the two
ignored end-to-end tests pass against a release `umbel-first-party`, and the one that sets
`UMBEL_METRICS_BIND` to an address Umbel refuses failed when the driver kept `UMBEL_*` variables.
Each new test was seen red against a broken input (key without the position, empty-store check,
dirty tree, held-out rows, rank cut-off, collapse order, long-turn cut, query repeats, option
refusals, plugin overwrite, redaction counts). A by-hand dev run of the 95 scored dev questions on
a cached copy of the pinned file took seven minutes: 4,488 sessions in 4,490 parts, no unmapped
hit, no `RESULTS_LIMITED`, one turn cut. No figure is recorded here; slice 4 records the first.

Review (Claude Opus 5.5 and Gemini 4 Neon, both high) found the session file missing behind the
status link, the episode subject carrying the `answer_` label, and `memory-status`'s empty check
reading only `counts.total` (a provisioned store, or unreadable records, passed); all fixed. Also
fixed: `UMBEL_*` matched in any case, as Windows reads names; the idempotency key uses the session
label, not the raw id; the query holds at most 1,024 characters; the question plan and the
held-out start moved into the library with tests; and README and status claims corrected (the
split table's key, stdout's summary, what a held-out stamp's commit names, how the record's digest
is enforced, and that these figures are not the LongMemEval authors' own, whose averages also leave
out questions with no user turn marked as evidence).
