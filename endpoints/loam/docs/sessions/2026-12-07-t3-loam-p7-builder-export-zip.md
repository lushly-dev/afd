# Phase 7 step 10b, the builder's `.zip` and Promote

- Date: 2026-12-07
- Area: phase 7, builder (`@lushly-dev/loam-chrome`)
- Issue: [#4592](https://github.com/lushly-dev/afd/issues/4592), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Pull request: on `t3/loam-p7-builder-export-zip`

Built 11.1's `.zip` download and 11.3's Promote in the builder section, which step 10 left to the section (its
follow-up of 2026-12-07). The stage has a fourth tab, Export (`chrome/src/builder/stage-export.ts`), loaded as a chunk of
its own when the tab first opens: it chooses the draft or a version (`app-version-list`, newest first, a changelog as
text), runs `app-export` and writes the package in the page as a stored `.zip` (`zip.ts`: CRC-32, UTF-8 names, a fixed
1980 time so the same files make the same bytes, every file under a folder named for the instance, and a path that
would leave the folder refused), saved as `<instance>-draft-r<revision>.zip` or `<instance>-v<version>.zip`. Promote
stands beside Check and Run, opens Export with focus on 11.3's four steps and calls nothing. What was built is in the
specification's [11.3](../phases/7-builder/spec.md#113-promotion) and its status block.

The section's `builder` chunk had 402 bytes of headroom (20,398 of 20,800). The Export tab alone took it over, so the
tab is its own chunk (`stage-export.ts`) and step 7's preview console moved to one too. The review found those two
chunks measured by no row, so a new row, `builderStageMinified`, measures them. Step 9 (#4633) then landed and raised
`builderMinified` to 21,330 for its own work; merged with it, the `builder` chunk measured 21,871, so step 7's view of
a running preview moved out beside its console (`preview-surface.ts`). The `builder` chunk now measures 21,240 of
21,330 and no ceiling is raised; the new row is 7,622 of 7,780, at its measurement plus about 2% under the
coordinator's standing approval ([14.10](../phases/7-builder/spec.md#1410-amended-2026-12-07-the-builders-export-and-promote)).

The first review (Opus 5.5 high and Gemini 4 Neon high) found the unmeasured chunks; Run from the Export tab putting
the console in its panel; an Export load or export started before a change of person or a leaving still landing; the
console chunk's refusal unhandled; Promote without an id and loading twice; an older versions read overwriting a
newer; `aria-disabled` never drawn; the archive's folder and control characters unchecked; the desktop claim
untested; and two stale comments or rows. Each was fixed; the desktop's download is a follow-up in the
specification.
A focused third pass (Opus 5.5 high) approved the fixes and found three more: a failed Export load left the
panel on "Loading…" for good, the new row's check passed with one of its two chunks missing, and the branch's ceiling
section (now 14.10) misstated
the approval. Each was fixed; the panel now says why and leaving the tab tries again. A fourth pass (Opus 5.5 high) on those fixes found
the note could land on a tab the person had moved to, a refused versions read said nothing, and the failure had no
test; each was fixed, and a browser test now aborts the `stage-export` chunk and loads it on coming back. A
fifth pass found a stale panel's says could land on the next stage, the test's failure came only on the Export tab,
and the stage row's ceiling no longer matched its rule; each was fixed.

A browser publish needs the shell's app runtime, which a deployment listing no app never loads (the specification's
follow-up of 2026-12-07, step 8's), so the browser test's Export case runs on a deployment that lists `hello`.

Verified 2026-12-07 on Linux, Node 26.14.0: `zip.test.ts` (7 tests, each archive read back by its central directory
and checked against Node's CRC-32; one also passed `unzip -t`); `web/test/browser/apps/builder.test.ts` in Chromium,
6 tests, the new three downloading the draft's and version 1's `.zip` and comparing each entry with `app-export`'s
files, with axe on the Export tab, the failed load, and Run from Export; `worker-app.test.ts`; `node scripts/budget.mjs` in `web` (`builder` 21,240 of
21,330, `builderStage` 7,622 of 7,780).
