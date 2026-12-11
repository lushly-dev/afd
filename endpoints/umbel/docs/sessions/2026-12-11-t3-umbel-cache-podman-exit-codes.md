# Close #4422 on PR #4754's statement-log proof and 2026-12-09 loaded A/B

- Date: 2026-12-11
- Area: phase 6, backends
- Pull request: [#4937](https://github.com/lushly-dev/afd/pull/4937), on `t3/umbel-cache-podman-exit-codes`
- Issue: [#4422](https://github.com/lushly-dev/afd/issues/4422)
- Prior fix: [#4754](https://github.com/lushly-dev/afd/pull/4754) (`028eeda414`, merged 2026-12-10; [session](2026-12-09-t3-umbel-window-cache-keyset-epoch.md))

The fix for the 30 s keyring-reload window re-fetch storm merged in [#4754](https://github.com/lushly-dev/afd/pull/4754) on 2026-12-10, leaving [#4422](https://github.com/lushly-dev/afd/issues/4422) open only for a quiet-host interleaved A/B throughput run on Linux.

Two idle-host attempts on 2026-12-11 built distinct pre- and post-[#4754](https://github.com/lushly-dev/afd/pull/4754) release binaries on PostgreSQL 16.16 and waited 15 minutes each for `load1 < 2.0`, with zero runs executed because concurrent fleet workloads kept every linked Linux host busy (`shadow-1`: load 7.89-38.91; `shadow-3`: load 3.96-14.71; `shadow-2` and `ghostwheel` also under sustained load).

Owner decision (2026-12-11): waive the separate quiet-host run and close [#4422](https://github.com/lushly-dev/afd/issues/4422) on the evidence already collected for [#4754](https://github.com/lushly-dev/afd/pull/4754):
- Statement logs from the logged release pair on PostgreSQL 16: at the 28-29 s, 58-60 s and 89 s reload marks, pre-[#4754](https://github.com/lushly-dev/afd/pull/4754) issued `WHERE id = ANY($1)` window fetches of 6,100 to 15,300 ids (160,000 total window rows), whereas post-[#4754](https://github.com/lushly-dev/afd/pull/4754) had a maximum single fetch of 95 ids (33,000 total rows) and no full-window re-fetch storm at any reload mark.
- Interleaved 8-run `A B B A A B B A` loaded A/B on 2026-12-09 (15 bursts each, PostgreSQL 16, release builds, 4-run medians recorded on [#4422](https://github.com/lushly-dev/afd/issues/4422#issuecomment-7567889117)): bursts 6-7 stayed flat against bursts 3-5 in B (228 vs 228 cmd/s) while A fell 4% (224 vs 234 cmd/s), bursts 8-10 fell a further 3% from bursts 6-7 in B (222 cmd/s) vs 14% in A (193 cmd/s), and steady-state bursts 1-5 were 5% higher in B (239 vs 228 cmd/s).
- Not done (waived): both builds fell equally to ~140 cmd/s at bursts 11-15 (4-run medians: A 138, B 140) in every run, attributed to host load during that 2026-12-09 run rather than the window caches; the quiet-host confirmation was not completed and is waived by the owner's 2026-12-11 decision.
