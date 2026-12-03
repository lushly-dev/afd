# Loam's Chromium suite split in two jobs (#3996)

- Date: 2026-12-03
- Area: CI (`loam.yml`) and the exit check, after phase 6's exit
- Pull request: on `lush/loam-3996-split-chromium`

Fixed [#3996](https://github.com/lushly-dev/afd/issues/3996). The **Build, unit and Chromium** job ran into its
30-minute limit and took #3970 out of the merge queue: on a recent run the Chromium step alone took 1,286 s of about
28 minutes, the other steps about 7. The suite is 58 files, run one at a time (`fileParallelism: false`).

The suite is now split with Vitest's `--shard` (by file):

- **Build, unit and Chromium** keeps its Chromium step, by the same name, running shard 1 and the browser
  conformance suite (`test:conformance`, about a second);
- a new job, **Chromium suite, shard 2 of 2**, builds the shell (with the hosted gate's `!loam-host` filter), installs
  Playwright and the Rust toolchain (for Specimen's host), and runs shard 2.

Vitest shards by a hash of each file's path, not by time, so the halves are uneven: 29 files each, but with that run's
test times about 322 s in shard 1 and 711 s in shard 2, which holds `editor.test.ts` and `specimen.test.ts`. That puts
the `loam` job near 14 minutes and the new job near 18, both well under the 30-minute limit, which is unchanged. Three
shards would even them out (about 223, 338 and 472 s) at the cost of a third job; worth it only if the suite grows. `pnpm verify` still runs the whole
suite locally, as `test:browser` (`scripts/sync-ci.mjs`).

The exit check's **Chromium** place now names both steps (`LOCATIONS.chromium.also`): a title counts in either, each
step must pass and each is read for silence. A run from before the split, without the second job, is still accepted
for every phase (`WORKFLOWS.loam.beforeChromiumSplitJobs`), so the recorded exit runs still check. The phase 6
specification's places table and the first-paint ceiling's note name the second job.
