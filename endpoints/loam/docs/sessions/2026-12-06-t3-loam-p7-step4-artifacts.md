# Phase 7, step 4: app artifacts, draft store and commands

- Date: 2026-12-06
- Area: phase 7, builder artifacts (`@lushly-dev/loam-kernel`)
- Issue: [#4412](https://github.com/lushly-dev/afd/issues/4412), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Pull request: [#4425](https://github.com/lushly-dev/afd/pull/4425)
- Branch: `t3/loam-p7-step4-artifacts`

Built section 20 step 4 of the [phase 7 specification](../phases/7-builder/spec.md):

- New stage-B kernel domain `endpoints/loam/packages/kernel/src/builder/` (registered in `scripts/check-kernel-domains.mjs`), dynamically imported by `late/index.ts` so first paint and `late` stay within D161 ceilings without raising any ceiling.
- Store tables (`app_artifact`, `app_artifact_version`, `app_artifact_store`), `AppArtifactV1` and `AppVersionV1` shapes, limits (200 files, 224 KiB per file, 2 MiB draft, 20 versions), and D215's `measureJson()` input bound (`APP_INPUT_TOO_LARGE`) plus synchronous SHA-256 journal redaction of `app-draft-read` results (`testing.ts` replay-compatible).
- Seven shell commands in `SHELL_COMMAND_NAMES`: `app-create`, `app-artifact-list`, `app-artifact-get`, `app-draft-read`, `app-draft-write`, `app-artifact-delete`, and `app-kit-list`.
- Amendments applied: D219 optional `artifact` input shapes for bound commands (validation refusal when omitted unbound, ready for step 9's session binding), D220 `purgePersonStore` deleting drafts, self versions and personal artifact store namespaces while retaining team versions, D221 `isWorkerAppManifest` guard, and 3.7 `artifact:<id>` copilot taint on artifact reads.
- Registered `p7-base` in `kernel/scenarios/seeds.ts` with `GROCERIES` from `p7-drafts.ts`; `P7_AUTONOMY` is deferred to step 6 once worker apps load (recorded in `p7-drafts.ts` and `spec.md`'s Follow-ups).
- Parallel step 2 (`packages/renderer`) had not landed on `origin/main`, so `app-kit-list` serves an injected `kitAllowList` source (defaulting to 4.2's 11 Violet elements without `autocomplete` and 16 HTML tags); the P7-A2 equality check against `allow.generated.json` is recorded in `spec.md`'s Follow-ups.
