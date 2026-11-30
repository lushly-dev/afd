# 2026-11-30 — Phase 5 Step 18: Milestone C check and Phase 5 exit (#3390)

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#3390](https://github.com/lushly-dev/afd/issues/3390) (Epic [#1544](https://github.com/lushly-dev/afd/issues/1544))
- Branch: `t3/loam-p5-step18-exit`

## Summary

Completed Loam Phase 5 step 18 across two pull requests:

1. **Exit-check wiring ([#3562](https://github.com/lushly-dev/afd/pull/3562), merged as `347f005e`):** wired `--phase 5 --milestone c` (`P5-C1`–`P5-C6` and cross-phase `P6-X1`) and combined `--phase 5` (Milestones A, B, and C across all four workflows) into `scripts/loam-exit-check.mjs`, extended Condition 3 to catch `P5-S9-<n>` titles, added `identityUnits` and `webUnits` locations, filled in Section 18's Place table in `endpoints/loam/docs/phases/5-copilot/spec.md`, aligned Step 16 test title prefixes, and added Milestone C / combined Phase 5 tests (91/91 pass).
2. **Exit runs, real minimums, follow-ups, and Phase 5 exit record (this pull request, closing #3390):**
   - Executed manual `workflow_dispatch` runs on `main` at `8d30b54a` (`8d30b54a24142daeedfbc42c9d05e4f9e0ece99f`):
     - `loam.yml` [46486463628](https://github.com/lushly-dev/afd/actions/runs/46486463628) — attempt 1, all 8 jobs `success`
     - `ci.yml` [46486469290](https://github.com/lushly-dev/afd/actions/runs/46486469290) — attempt 1, Node 22.x / 24.x / 26.x `success` (`Pull request title` skipped by design)
     - `loam-desktop.yml` [46486475903](https://github.com/lushly-dev/afd/actions/runs/46486475903) — attempt 2 after `Desktop on Windows` hit `P6-D1` D52 S1 hosted-runner noise (`56.30 ms` vs `50 ms`, filed as [#3592](https://github.com/lushly-dev/afd/issues/3592), zero `P5-*` failures); Linux and macOS attempt 1, Windows attempt 2 all `success`
     - `loam-plugins.yml` [46486482132](https://github.com/lushly-dev/afd/actions/runs/46486482132) — attempt 1, all 6 jobs `success`
   - Populated real Milestone C minimums (`C1`–`C6`, `X1`) in `scripts/loam-exit-check.p5.minimums.json` and removed `"placeholder"`.
   - Verified `node scripts/loam-exit-check.mjs 46486463628 46486469290 --phase 5 --milestone c` exits 0 on attempt 1 and `node scripts/loam-exit-check.mjs 46486463628 46486469290 46486475903 46486482132 --phase 5 --allow-rerun` exits 0 across all 26 rows and section 16 budgets.
   - Filed all remaining open Phase 5 follow-ups as [#3571](https://github.com/lushly-dev/afd/issues/3571)–[#3586](https://github.com/lushly-dev/afd/issues/3586) and [#3592](https://github.com/lushly-dev/afd/issues/3592) under [#3396](https://github.com/lushly-dev/afd/issues/3396) (and [#3575](https://github.com/lushly-dev/afd/issues/3575) under [#3473](https://github.com/lushly-dev/afd/issues/3473)), verified 0 label violations with `scripts/issue-labels.mjs check`.
   - Recorded Phase 5 exit in `endpoints/loam/docs/STATUS.md` and `endpoints/loam/docs/phases/5-copilot/spec.md`, unblocking Phase 6's step 13 and Phase 7.
