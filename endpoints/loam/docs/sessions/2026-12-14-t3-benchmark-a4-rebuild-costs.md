# Loam: A4 IndexedDB rebuild comparison on Chromium 156 vs 159

- Date: 2026-12-14
- Area: every other area
- Issue: [#3371](https://github.com/lushly-dev/afd/issues/3371)
- Pull request: [#5173](https://github.com/lushly-dev/afd/pull/5173), on `t3/benchmark-a4-rebuild-costs`

Investigated why Loam's A4 accelerator row (`createDocumentIndex` rebuilding the reference index over
2,000 documents and 20,000 links in `IndexedDbAdapter`) slowed ~4.3× in CI when Playwright 1.65.1
upgraded Chromium from 156.0.8078.4 to 159.0.8154.6 ([#3350](https://github.com/lushly-dev/afd/pull/3350)),
where the owner raised the budget from 500 ms to 1,000 ms on 2026-11-29.

## Controlled measurements

Added a repeatable 3-trial interleaved benchmark script
([a4-chromium-156-vs-159.mjs](../phases/0-kernel-chrome/measurements/a4-chromium-156-vs-159.mjs)) and
retained its JSON output
([a4-chromium-156-vs-159.json](../phases/0-kernel-chrome/measurements/results/a4-chromium-156-vs-159.json)),
run on 2026-12-14 on Linux (`i7-4930K`, 12 CPUs, load average 18–27) against Chromium `156.0.8078.4`
and `159.0.8154.6`:

- **Exact A4 vs memory control (incognito `browser.newContext()`):** `a4IdbMs` median 587.7 ms (156)
  vs 2,224.5 ms (159, 3.79×); second warm rebuild 622.2 vs 2,221.5 ms (3.57×); `MemoryAdapter`
  control 178.8 vs 97.3 ms (0.54×).
- **Isolated operation costs:** database reopen inside the live context 2.0 vs 1.4 ms (0.70×);
  median per `readonly` transaction across 10 single-key reads 0.60 vs 0.60 ms (1.00×); `count` 3.8
  vs 4.0 ms (index) and 3.6 vs 2.9 ms (primary-key range); `index('table').getAllKeys` 197.9 vs
  205.3 ms (1.04×); primary-key range `getAllKeys` 165.9 vs 179.0 ms (1.08×); row unwrap 2.5 vs
  1.1 ms; JS `Map` build 45.4 vs 34.6 ms; pure-JS `structuredClone` (20,000 calls) 166.1 vs 180.0 ms
  (1.08×). Every 20,000-record value fetch slowed sharply: `index('table').getAll` 533.6 vs
  2,245.4 ms (4.21×), primary-key range `getAll` 515.8 vs 2,189.6 ms (4.25×), dedicated unindexed
  store holding raw links 479.8 vs 2,101.8 ms (4.38×), and `openCursor` reading `cursor.value.row`
  1,333.4 vs 2,874.8 ms (index, +28% over Part 1 `getAll`) and 1,174.6 vs 2,893.4 ms (primary-key
  range, +32%).
- **Backend and flag isolation (5 rotated configurations):** persistent Chromium 156 and 159 profiles
  defaulted to LevelDB with no regression (156 median 886.0 ms vs 159 median 735.1 ms, 0.83×).
  Passing `--enable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout` created a single SQLite
  file (verified by its 16-byte `SQLite format 3\0` header) in both builds: Chromium 156 SQLite
  ran in median 625.2 ms while Chromium 159 SQLite ran in median 2,258.7 ms (3.61× slower than 156
  SQLite and 3.07× slower than 159 LevelDB). Passing
  `--disable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout` in Chromium 159 incognito
  brought no recovery (median 2,070.1 ms).
- **Per-record value scaling:** reading 20,000 copies of the integer `42` via `getAll` slowed 6.85×
  (252.5 vs 1,730.5 ms) while `getAllKeys` stayed fast (30.5 vs 42.3 ms); packing the same 20,000
  links into 200 records of 100 dropped 159 `getAll` to 103.4 ms (vs 59.7 ms on 156, 18× faster than
  20,000 individual link records on 159).
- **Read-API candidates tested on Chromium 159 (against matched 156 medians 295.2–451.5 ms):**
  `index('table').getAll` (1,947.8 ms, 5.36×), primary-key range `getAll` (1,762.8 ms, 5.39×),
  `durability: 'relaxed'` control (a no-op on `readonly`: 1,726.3 ms, 5.80×), `getAllRecords` on
  store (1,727.2 ms, 5.53×) and index (1,862.7 ms, 4.97×), chunked `getAll(..., 2000)` (1,486.6 ms,
  3.29×; 1,430.5–2,239.1 ms as host load shifted), 4 parallel `readonly` transactions (1,874.9 ms,
  6.35×), and 4 ranges in 1 transaction (1,783.7 ms, 4.93×). None recovered Chromium 156's speed.

## Changes

- Added `endpoints/loam/docs/phases/0-kernel-chrome/measurements/a4-chromium-156-vs-159.mjs` and
  `endpoints/loam/docs/phases/0-kernel-chrome/measurements/results/a4-chromium-156-vs-159.json`.
- Updated `endpoints/loam/docs/phases/0-kernel-chrome/spec.md` section 8.2 to record the diagnosis,
  explain why the 1,000 ms A4 budget stays, and fix the Measurement bullet from "A1 to A3" to "A1 to
  A4" (#3350 review follow-up).
- Updated `endpoints/loam/docs/phases/2-documents/spec.md` section 9.3 to fix the path to
  `kernel/src/documents/links.ts` and point to the confirmed section 8.2 record.
- Recorded the 2026-11-29 raise and #3371 conclusion in `endpoints/loam/docs/STATUS.md` (#3350 review
  follow-up).

## Verification

- `node endpoints/loam/docs/phases/0-kernel-chrome/measurements/a4-chromium-156-vs-159.mjs --trials 3`
  (2026-12-14)
- `pnpm exec biome check` on the new measurement files, `node scripts/check-doc-lines.mjs`,
  `pnpm verify` (2026-12-14)
