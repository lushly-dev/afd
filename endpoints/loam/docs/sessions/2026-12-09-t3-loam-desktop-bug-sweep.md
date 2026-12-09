# Frame builds that cannot empty each other's output

- Date: 2026-12-09
- Area: every other area
- Issue: [#4766](https://github.com/lushly-dev/afd/issues/4766); [#4461](https://github.com/lushly-dev/afd/issues/4461) and [#4432](https://github.com/lushly-dev/afd/issues/4432) reviewed, left open
- Branch: `t3/loam-desktop-bug-sweep`

The renderer's and the copilot's `scripts/build-frame.mjs` emptied their output folder, wrote
`bootstrap.js` into it and read it back for `modules.json`. Nothing in the build graph builds either
package twice, and `pnpm verify` runs its steps one at a time, so the failure needs a second build in
the same checkout, such as a background `pnpm verify` beside the pre-push hook's checks. Two runs of
the renderer's script started 0 to 400 ms apart reproduced it: 10 of 20 pairs failed with the issue's
`ENOENT ... dist/sandbox/renderer/bootstrap.js`.

Both scripts now build through `renderer/scripts/frame-out.mjs`'s `buildInto`. It writes into a
hidden folder of its own beside the output, then swaps it in whole. The current output is renamed
aside, never emptied in place, so a build that swapped in a moment earlier loses no file. If another
build's swap gets between the two renames, it waits a little longer on each try and tries again, so
the last build to finish wins. A failed build leaves the last output in place. Hosts copy only
`dist/frame/` and `dist/sandbox/renderer/`, never the staging folder.

Verified 2026-12-09 on shadow-3:

- The same race over 30 pairs for each package: none failed. The output is byte-identical to a
  single build's, and no staging folder is left behind.
- `renderer/test/frame-out.test.ts` passes, 10 runs of 10. Its first two tests fail against the old
  in-place pattern, one of them with the same `ENOENT`. Its test of four builds swapping in at once,
  50 rounds, fails against the first reviewed version, which emptied the output in place before the
  rename. Four processes looping 150 builds each on one folder: none failed, and the output was one
  build's, whole.
- The renderer's and the copilot's unit suites and the renderer's typecheck pass.

#4461 and #4432 are unchanged. The owner's decision of 2026-12-09 on #4432 is to wait for the next
`Desktop on Linux` stall, whose message now names each process's wait channel and the driver's
stderr (#4753, #4768). None of the 60 `loam-desktop` runs from 12:25Z to 18:38Z on 2026-12-09
failed, so there is no new evidence to act on.
