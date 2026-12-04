# Loam's Chromium suite in four shards and the walk in three (#902)

- Date: 2026-12-04
- Area: CI (`loam.yml`, `specimen.yml`, `loam-plugins.yml`) and the exit check, after phase 6's exit
- Pull request: [#4060](https://github.com/lushly-dev/afd/pull/4060)

[#902](https://github.com/lushly-dev/afd/issues/902), which the owner un-deferred on 2026-12-04, because Loam's longest
jobs set the merge queue's pace. After [#3996](https://github.com/lushly-dev/afd/issues/3996)'s two shards, on the runs
of 2026-12-03 that ran them, "Build, unit and Chromium" took 12 to 16 minutes, shard 2 of 2 took 16 to 20 and the editor
walk 20 to 25.

- **The shards are split by time.** Vitest's `--shard` splits by a hash of the path, which gave one half twice the
  other's time. `test/browser/shards.ts` holds the seconds of the slow files (the median of five runs; a file's time
  varied by a few seconds between them) and gives each file to the shard with the least so far, counting what else that
  shard's job does. A file with no weight takes a default, so a new test needs no edit. `vitest.browser.config.ts` uses it
  for `--shard`.
- **Four Chromium shards:** the first stays in "Build, unit and Chromium", by the same step name; "Chromium suite, shard 2
  of 4" to "4 of 4" are a matrix.
- **Three walk jobs**, "Editor walk, shard 1 of 3" to "3 of 3", each its share of the same fifteen seeds
  (`documents/walks.ts`, `LOAM_WALK_SHARD`). A seed's path is unchanged. A value that names no shard is refused.
- **One shard builds Specimen's host.** Every file that imports `@lushly-dev/specimen` is in shard 2, the only Chromium
  job with the Rust toolchain.
- **The host's cargo cache was empty.** The jobs that build Specimen's host share one `rust-cache` entry, and it held 1
  KB: about 200 s of every Chromium job was the host built from nothing. `specimen.yml`'s Patterns job (#3902) has two
  `rust-cache` steps, and the second one's cleanup deleted the runner's `cargo`, so the first's emptied its target
  directory and saved that. The second now has `cache-bin: 'false'`, `scripts/merge-group-contract.mjs` refuses a job
  without it, and the entry has a new name, `specimen-host-linux`, since an exact hit on the old one saves nothing.

The exit check's **Chromium** and **Editor walk** places read every shard: a title counts in any, and each must pass and
print a result. A run from just before the shards is still accepted, so phase 2's and phase 6's recorded exit runs still check; those of
phases 3 to 5 and of phase 6's M1 have fewer jobs still and were refused before this too. The two-shard shape of
2026-12-03 is not accepted, as no manual run had it. No minimum changed. The place tables of phases 3, 5 and 6 name the jobs.

Left: the queue verdict's median and p90 over a week after this lands, against 18.6 and 31.3 minutes before (2026-11-27
to 12-04), which #902 asks for.
