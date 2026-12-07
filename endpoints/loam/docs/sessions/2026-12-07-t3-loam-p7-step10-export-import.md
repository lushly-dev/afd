# Phase 7 step 10, export and import

- Date: 2026-12-07
- Area: phase 7, builder (`@lushly-dev/loam-kernel`)
- Issue: [#4583](https://github.com/lushly-dev/afd/issues/4583), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Pull request: on `t3/loam-p7-step10-export-import`

Built section 11 of the [phase 7 specification](../phases/7-builder/spec.md#11-export-import-and-promotion-d197) and
D215's chunked import, in `kernel/src/builder/export.ts`, which loads with step 4's commands in the builder's chunk:
`app-export`, `app-import`, `app-import-chunk` and `app-import-finish`, the table `app_artifact_import`, and the codes
`APP_IMPORT_INVALID`, `APP_IMPORT_NOT_FOUND` and `APP_IMPORT_OUT_OF_ORDER`. What was decided while building is in the
specification's [record of step 10](../phases/7-builder/spec.md#as-built-by-step-10), and what is open in its
[follow-ups](../phases/7-builder/spec.md#follow-ups).

The export's `vite.config.js` uses Vite's app builder, the handlers as its `client` environment and the view as a
second, because Vite 8 and Rolldown refuse an IIFE build with two entries; prototyped against Vite 8.3.5 before it
was written. The round trip (`kernel/src/builder/export-roundtrip.test.ts`) writes a version's export beside the SDK,
runs the CLI's own Vite on it, then the CLI's `appCheck` and `appPack` from source, as `check.test.ts` loads the CLI,
so the kernel takes no package edge to the CLI (D213). It also runs D204's comparison: the shell's linked bundles and
Vite's answer the same handler calls, with the same store requests and console lines, and send the renderer the same
tree, for Groceries headless and with a view, Pantry as `build-pantry` writes it, and `app-create`'s starter.

Version rows are seeded in the tests as step 8's `app-publish` writes them (`artifactVersionRecordId`), since step 8
([#4585](https://github.com/lushly-dev/afd/pull/4585)) was not on `main` when they were written. Folded onto steps 7
and 8, `export-and-import` runs, its first step step 8's `app-publish`. The runner reads every `expect` key as a dotted
path, so the file's check of `package.json`'s text could not pass; its export step now checks the package's name, and
the runners' reading of a key is a follow-up.

The first review (GPT-6.2 Astra high and Opus 5.5 high) found the rename too broad (a grant named as the app was
renamed) and its check blind to `__proto__`, replay diverging on an export and unable to rerun an import, refusals
quoting the package's text, an oversized agent import reaching its confirmation, expired or refused parts held too
long, and the scenario's `handlers.js` check; each was fixed with a test that fails on the reviewed tree.

Verified 2026-12-07 on Windows (Hero), Node 26.13.1: the kernel's suite, 123 files and 2,477 tests after the fold,
passed; `node scripts/budget.mjs` in `web` passed with `lateMinified` raised 199,950 → 200,100 (measured
199,999) before the fold; folded onto steps 7 and 8, whose raises cover it (`late` 200,285 of 200,330), it raises nothing.

Milestone A's exit (sections 1 and 19) is not met by this step alone: with steps 7 and 8 on `main`, it still needs step 9 (the
builder profile: P7-A6, `describe-an-app`) and the builder section's `.zip` download and "Promote" action (11.1, 11.3).
