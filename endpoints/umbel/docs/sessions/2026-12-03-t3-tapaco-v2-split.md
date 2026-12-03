# The retrieval benchmark: TaPaCo's v2 split and its dev figure

- Date: 2026-12-03
- Area: every other area
- Pull request: [#4028](https://github.com/lushly-dev/afd/pull/4028), on `t3/tapaco-v2-dev-benchmark` (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

After the owner's [decisions on slice 4's open rows](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656):
TaPaCo gets a smaller split, the capture mapping stays at 64 a call, and capture slowing with the
store is [#4022](https://github.com/lushly-dev/afd/issues/4022).

- **The split.** `splits/tapaco-en.v2.json` takes 8,000 sets a side, a third of the 23,680 ideas at
  which a capture of 64 passed the host's 25-second deadline, and the size of a PAWS-Wiki side. It
  is cut inside v1: dev from v1's dev side and held-out from v1's held-out side, each by the
  smallest v2 key, group by group, and the other 46,045 sets are left out. v1's dev side has been
  run and read; its held-out side never has, so v2's is as unseen. v1 stays committed for the
  record, and its SHA-256 test is unchanged.
- **The harness.** `SplitSpec` gains `within` (the earlier version and held-out's size), and a
  split file's method gains two optional fields, `within` and `leftOut`, which a split covering
  its dataset does not write, so the v1 files are byte for byte the same. `check_covers` holds a
  split to its `leftOut` count, and `split::committed` refuses a file whose units changed sides
  between the versions (`SPLIT_NOT_WITHIN`). `split-check` reproduces v2 from the pinned file
  with no sentence on both sides. A held-out run on a split cut inside an earlier version is
  stamped `afterFailuresRead` when failures were read on that earlier version too.
- **The figure.** Dev on v2 ran to the end; STATUS's
  [Retrieval benchmark](../STATUS.md#retrieval-benchmark) holds it. Held-out was not run here: by
  the owner's decision it is run from `main` after this lands, in a pull request of its own,
  together with the re-run of PAWS-Wiki's held-out side.

Verified 2026-12-03: `cargo test --locked -p umbel-bench` (118 passed, 3 ignored), `cargo clippy
--locked -p umbel-bench --all-targets -- -D warnings` and `cargo fmt --check`; the three ignored
end-to-end tests pass against the release `umbel-first-party`; `split-check` reproduces
`tapaco-en.v2.json` from the pinned file with no shared sentence, and still reproduces the
PAWS-Wiki and LongMemEval splits. The v2 dev run took 12 minutes with no other run beside it.
