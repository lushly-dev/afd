# The retrieval benchmark: `ideas-match` with a meaning lane

- Date: 2026-12-04
- Area: every other area
- Pull request: [#4064](https://github.com/lushly-dev/afd/pull/4064), on `lush/umbel-bench-fused` (part of [#4038](https://github.com/lushly-dev/afd/issues/4038))

`umbel-bench run --model <id>` runs `ideas-match` with the records host's gate for `fused` between
capture and match. It records no figure: the dev and held-out runs are made from `main`, with one
build, in a pull request of their own.

- **The build.** `umbel-first-party` forwards `embed-static`, `embed-onnx` and `embed-http` to
  `umbel`. None is on by default.
- **The models.** `bench/models.toml` pins two static models, `potion-base-8m` and
  `potion-base-32m`, by the SHA-256 of each file. No transformer model is pinned: the `onnx`
  provider stops with an illegal instruction on a CPU without AVX2, such as the one this was
  written on ([#4045](https://github.com/lushly-dev/afd/issues/4045)).
- **The gate.** Dev makes a probes file from its own captured paraphrases, at most 1,000 of them
  (a fixed sample by hash, chosen for time and before any figure was recorded), runs
  `store-records-eval` and starts the server again. Held-out makes none: it takes the report of
  the whole dev side, and only one measured by the same `umbel-first-party` binary, since the host
  binds a report to the lane's settings and not to its ranking code. The harness checks that the
  host would serve `fused` before it records the held-out run.
- **One converter.** The probes file is made by `probes::probes_file`, which
  [#4053](https://github.com/lushly-dev/afd/pull/4053) landed for a deployer's pairs.
  `dev_probes` adds the rule that the benchmark's come from dev alone.
- **What the report says.** Format 3 adds `model` and `gate`, and `lane` is read from what each
  match answered, so a run that fell back to words part-way is `mixed`.

Two whole dev runs with `potion-base-8m`, one after the other, stopped with an `ideas-capture`
answered `OUTCOME_UNKNOWN`: TaPaCo's after 6,080 of 8,000 statements, then PAWS-Wiki's after 1,600.
That is the host's 25-second deadline. The load was 36 to 57 on 12 cores, from other work and a
TaPaCo run with `potion-base-32m`, which did capture all 8,000 and was stopped by its time limit after
100 minutes of measuring the gate with 5,000 probes. Whether the model's work adds to the
load's was not measured. The runs from `main` need a quiet machine, since a held-out line is recorded
before the run starts.

Verified 2026-12-04: `cargo test --locked -p umbel-bench` (141 passed, 4 ignored) and `cargo clippy
--locked -p umbel-bench --all-targets -- -D warnings`; the four ignored end-to-end tests pass
against a release `umbel-first-party` with `embed-static` and `potion-base-8m`.
