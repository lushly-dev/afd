# Capture at scale: step 4 of a match reads by term

- Date: 2026-12-05
- Area: the ideas plugin and its host records
- Branch: `t3/umbel-4022-capture-scale`
- Issue: [#4022](https://github.com/lushly-dev/afd/issues/4022)

Run on `random`, a Mac mini (Apple M4, 10 cores, 24 GB), chosen by the owner because it was
idle. The plan was the owner's latest comment on the issue: measure first, then the term-driven
plan, then measure again, and keep a bound.

**Measured first.** `tests/it/records_scale.rs` gained two ignored release cases,
`ideas_capture_at_25k` and `ideas_capture_at_100k`: an Ideas-shaped kind of invented short
sentences with Zipf-distributed words (TaPaCo-like frequencies, no one's text), and capture's one
match of 64 new sentences with its `/role` key filter, timed through `lane_match_timed`. On
`main` at `90cf30c7a`, at a 1-minute load of 2.4, the match took 4.8 s at 25 000 records (step
4, the query direction, 4.0 s of it, 84%) and 7.4 s at 100 000 (5.6 s, 76%). Both are well
inside the 25-second deadline on an idle machine. The load of the dev run that failed at 23 680
ideas was not recorded; the runs of 2026-12-04 that failed after 6 080 and 1 600 ideas shared a
host at a load of 36 to 57.

**Changed.** Step 4 has a second plan, by term: each asked term's postings as a range of
`record_terms`' primary key, probed against the candidate set (one JSON array through
`json_each`), under the same three clauses. The store chooses it when the asked terms' counts,
scaled by the kind's postings over the reader's tokens, are at most 32 a candidate; the ratio
comes from per-text timings of both plans. Scores are now added over a candidate's own terms,
which are asked terms in the same order, so long texts no longer loop over every asked term per
candidate. `GATHER_POSTINGS` and `MAX_MATCH_TEXTS` are unchanged.

**Measured after**, words alone at loads of 2.3 to 3.0: 2.0 s at 25 000 (step 4 1.1 s) and 3.4 s
at 100 000 (step 4 1.8 s). With 256-dimension vectors, 2.7 s at 25 000 (load 4.26, above the
asked 4, so supplementary) and 6.4 s at 100 000 (load 2.54). The full table with
the load beside each figure is in the
[specification's amendments for #4022](../plugins/ideas/host-records.spec.md#amendments-from-4022-capture-at-scale).
The ignored cases now assert that both plans give one answer at scale, that the chosen step 4's
median takes at most half of step 4 by lane's (three warm runs of each, interleaved, after the
landing review below), and that the median match stays under 12.5 s, a guard against disaster
only.

**Verified** on 2026-12-05: `cargo test --locked -p umbel-store-embedded --test it --
lane_query_direction` (the conformance `lane` and `matching` groups under each forced plan, and
matches and ranked finds over a seeded store and a match of 600 distinct terms, all equal;
removing the by-lane fallback, changing one frequency or reading only the first 500 terms fails
them), the store crates' full tests, `cargo clippy` and `cargo fmt` on the store.

**Reviewed** by Claude Opus 5.5 (high, approve) and GPT-6 Astra (high, standing in for GPT-6.2
Astra, which this host's plan does not carry; revise). Astra's blocker: the specification gave
the 23 680-idea failure the load of a later run (36 to 57, 2026-12-04, failures after 6 080 and
1 600 ideas); that run's load was not recorded, and the text now says so. The other findings
were wording (the ratio's figures, the vector run's load, the bound's reach, the choice leaning
to by lane for narrow readers, now a follow-up) and a test over more than one statement's worth
of terms, added. Making the plan type public only with `testkit` was declined: its forced
variants would then be dead code in other builds.

**Left.** The TaPaCo dev run has not been run again (a follow-up row). If a loaded host still
passes the deadline, the gather, the counts and the vector scan are what remain. The plan
choice could read by term for more narrow readers (same follow-up row).

**Prepared for landing** by a later session on `shadow-1` (2026-12-05), after the owner's decision that
interactive branches land through GitHub's merge queue rather than the factory lane (#4366), with
the branch folded onto `main` and a fresh first review: Claude Opus 5.5 (high, no blockers) and
GPT-6.2 Astra (high). Astra found that an asked term held only by records the reader may not read
has a count of 0, which made the plan by term look free for the meaning pool's lanes and scanned
that term's postings for nothing; step 4 now leaves such terms out of both plans. Two cases read
a new `testkit` count of step 4's reads by plan, since the pages cannot tell the plans apart. The
scale cases now compare warm medians of both plans, and the docs say the match, not the whole
call, was timed and that 100 000 is the largest size measured. Astra's request to time a whole
capture through the host, and sizes past 100 000, are
[#4369](https://github.com/lushly-dev/afd/issues/4369). Both ignored release cases passed on
`shadow-1` (Intel i9-7900X): the chosen step 4 took 27% of by lane's at 25 000 and 38% at
100 000, and the match took 7.8 s words alone and 15.7 s with vectors at 100 000 (the
specification's second-machine table).
