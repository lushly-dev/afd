# 2026-12-02 — Phase 6 Step 13: Full exit check and Phase 6 exit (#3843)

- Date: 2026-12-02
- Area: phase 6, hosts and distribution
- Issue: [#3843](https://github.com/lushly-dev/afd/issues/3843) (Epic [#1545](https://github.com/lushly-dev/afd/issues/1545))
- Pull request: [#3853](https://github.com/lushly-dev/afd/pull/3853) (part 1); part 2 (this pull request)
- Branch: `t3/loam-p6-step13-exit-record` (part 2; part 1 was `t3/loam-p6-step13-exit`)

## Summary

Completed Loam Phase 6 step 13 across two pull requests:

1. **Exit-check wiring ([#3853](https://github.com/lushly-dev/afd/pull/3853), merged as `6da106d8`):** wired full `--phase 6` across `loam.yml`, `ci.yml`, and `loam-desktop.yml` in `scripts/loam-exit-check.mjs` (extracting declarative tables into `scripts/loam-exit-check-config.mjs` to stay within the 1,500-line file-size gate), covering all M1 rows, post-M1 rows (`P6-E6`, `P6-H9`–`H11`, `P6-M1`, `P6-I1`, `P6-D1`–`D8`, `P6-X1`), all 8 section 14 browser bundle budget rows, and `P6-E8` reusing Phase 3 (local + hosted) and Phase 2 (including `P2-E13` for Phases 0–1); aligned section 19's Place column in `endpoints/loam/docs/phases/6-hosts/spec.md`; and added unit and parity tests (94/94 pass).
2. **Exit runs, real minimums, follow-ups, and Phase 6 exit record (this pull request, closing #3843):**
   - Executed manual `workflow_dispatch` runs on `main` at `6da6dc4a` (`6da6dc4ae2c6085a3d6d261799d3ad0e15c4ca9c`):
     - `loam.yml` [46966910664](https://github.com/lushly-dev/afd/actions/runs/46966910664) — attempt 1, all 9 jobs `success`
     - `ci.yml` [46966917226](https://github.com/lushly-dev/afd/actions/runs/46966917226) — attempt 1, Node 22.x / 24.x / 26.x `success` (`Pull request title` skipped by design)
     - `loam-desktop.yml` [46966924344](https://github.com/lushly-dev/afd/actions/runs/46966924344) — attempt 1, all 5 jobs `success` (Linux, Windows, macOS)
   - Populated real `exit` minimums (`E6`, `H9`–`H11`, `M1`, `I1`, `D1`–`D8`, `X1`) in `scripts/loam-exit-check.p6.minimums.json` and removed `"placeholder"`.
   - Verified `node scripts/loam-exit-check.mjs 46966910664 46966917226 46966924344 --phase 6` exits 0 on attempt 1 (and `--phase 6 --milestone m1` exits 0 on the same runs) across all 31 Phase 6 rows, all 8 section 14 browser budgets, and all reused Phase 3 and Phase 2 / Phases 0–1 rows.
   - Tracked all remaining open Phase 6 follow-ups under [#3396](https://github.com/lushly-dev/afd/issues/3396): filed as [#3825](https://github.com/lushly-dev/afd/issues/3825)–[#3842](https://github.com/lushly-dev/afd/issues/3842), [#3859](https://github.com/lushly-dev/afd/issues/3859), [#3860](https://github.com/lushly-dev/afd/issues/3860), and [#3862](https://github.com/lushly-dev/afd/issues/3862)–[#3864](https://github.com/lushly-dev/afd/issues/3864) (`#3864` deferred to operator GPU measurement), with desktop inbound content labels already tracked by [#3580](https://github.com/lushly-dev/afd/issues/3580); verified 0 label violations with `scripts/issue-labels.mjs check`.
   - Recorded Phase 6 exit in `endpoints/loam/docs/STATUS.md` and `endpoints/loam/docs/phases/6-hosts/spec.md`, unblocking Phase 7 and the collaboration service.
