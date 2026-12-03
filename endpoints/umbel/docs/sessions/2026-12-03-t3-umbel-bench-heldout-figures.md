# The retrieval benchmark, slice 4: sightings scored, and the first figures

- Date: 2026-12-03
- Area: every other area
- Pull request: [#4011](https://github.com/lushly-dev/afd/pull/4011) (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

Slice 4 of the [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552),
after the owner's [decisions on slice 3's open rows](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224).

- **Sightings scored.** A PAWS-Wiki pair whose side A repeats an earlier pair's side A is no
  longer counted and left out: `ideas-capture` answers it as a sighting with the id of the idea
  captured at that sentence's first sighting (earlier in the same call or in an earlier one), and
  that idea is the pair's partner when side B is matched. The `ideas-match` report moves to
  format 2: `excluded` no longer has `sighting`, each per-pair row says `sighting`, and
  `pairs.sightingsScored` counts them. Both rows slice 3 left open in STATUS are closed, citing
  the decision.
- **Figures.** STATUS's [Retrieval benchmark](../STATUS.md#retrieval-benchmark) section holds
  them, with how to reproduce them. `memory-recall` on LongMemEval and `ideas-match` on PAWS-Wiki
  ran on dev and once on held-out; their two held-out lines are committed in
  `held-out-runs.jsonl`, each with its SHA-256 in the record's test. The LongMemEval held-out run
  was made from a clean checkout of `main` at `8446911c5`, whose `memory-recall` code this slice
  does not change, so the commit it names stays on `main`; the PAWS-Wiki one needed the sightings
  change and was made on the branch, at `2976346a3` (a follow-up row asks how such runs should be
  made). The run order was dev, then held-out, and nothing changed after a held-out figure was
  read.
- **TaPaCo.** The full dev run stopped after capturing 23,680 of 31,022 side A statements, in 45
  minutes: the next `ideas-capture` of 64 passed the host's 25-second compiled-call deadline and
  was answered `OUTCOME_UNKNOWN`. Each capture asks for one candidate, and finding it reads more
  of the store as the store grows. The mapping was not changed in this slice; dev is recorded on
  its first 8,000 pairs (`--max-pairs 8000`, the size of a PAWS-Wiki side), and held-out was not
  run, since it takes no subset. A follow-up row asks the owner how to proceed.

Verified 2026-12-03: `cargo test --locked -p umbel-bench` (110 passed, 3 ignored), `cargo clippy
--locked -p umbel-bench --all-targets -- -D warnings` and `cargo fmt --check`; the three ignored
end-to-end tests pass against the release `umbel-first-party`, the pairs test now asserting that
a sighting is scored against its first sighting's idea. The runs' wall times are in STATUS, each
on a machine running the other runs beside it.
