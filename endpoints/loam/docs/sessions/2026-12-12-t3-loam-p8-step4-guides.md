# Phase 8 step 4: generated references, guide set, guide-walk and builder walkthrough

- Date: 2026-12-12
- Branch: `t3/loam-p8-step4-guides`
- Area: phase 8, guides and the first consumer
- Issue: [#4991](https://github.com/lushly-dev/afd/issues/4991) (epic [#4986](https://github.com/lushly-dev/afd/issues/4986))
- Pull request: [#5039](https://github.com/lushly-dev/afd/pull/5039)

## Summary

Implemented Phase 8 step 4 (`P8-G2`, `P8-G3`, `P8-G4`; D242) from `endpoints/loam/docs/phases/8-guides/spec.md` §3:

1. **Generated reference pages (`P8-G2`):** Added `endpoints/loam/packages/cli/scripts/generate-guide-refs.mjs` (plus `.d.mts` declarations) and generated the four live reference pages under `endpoints/loam/docs/guides/reference/`: `surfaces.md`, `grants.md`, `manifest.md`, and `kit.md`. Added `endpoints/loam/packages/testing/src/guide-refs.test.ts` asserting byte-for-byte freshness (`LOAM_UPDATE_GUIDES=1` rewrites in place) and `--check` exit 0.
2. **Authoring guide set and existing-guide updates:** Added `README.md`, `quickstart-app.md`, `quickstart-builder.md`, `app-kinds.md`, `surfaces-and-compositions.md`, `documents-and-automations.md`, `testing-and-affordance.md`, and `plugins-and-desktop.md` under `endpoints/loam/docs/guides/`. Updated `deploy.md` (added `[skills] emit` / `[host] skills`, private `<data>/skills/` storage, v5 worker apps `sandbox/renderer/` CSP note, reader header, and `not-run` fence annotations) and `desktop-store.md` (reader header and `not-run` fence annotations). Updated `endpoints/loam/README.md` and `.claude/skills/loam-apps/SKILL.md` links.
3. **Offline guide-walk test (`P8-G3`):** Added `endpoints/loam/packages/testing/src/guide-walk.test.ts` verifying every guide page names its reader in its first paragraph, annotates every shell fence (`<!-- guide-run -->` or `<!-- not-run: <reason> -->`), stays within its committed `NOT_RUN_ALLOWANCE` (`quickstart-app.md` = 0), and executes every runnable block sequentially offline against workspace-built packages with zero network access.
4. **Chromium builder walkthrough (`P8-G4`):** Added `endpoints/loam/packages/web/test/browser/apps/builder-guide.test.ts` executing `quickstart-builder.md` end to end in Playwright (`New -> App`, `app-create`, `app-draft-write` with intentional `APP_GRANT_REFUSED` finding and fix, `app-check`, `app-preview` Console + View on sandbox origin + `app-draft-log-list`, `app-publish` + live command call, `Download .zip` / `app-export`, and offline `vite build` + `loam app check`).

## Verification

- Local: `@lushly-dev/loam-testing` tests (`P8-G1`, `P8-G2`, `P8-G3`, `P8-S1`, including offline external-egress guard), `@lushly-dev/loam-web` Chromium (`test/browser/apps/builder-guide.test.ts`: both `P8-G4` builder walkthrough and `P8-G3` `quickstart-app.md` Console boot), `@lushly-dev/loam-testing` & `@lushly-dev/loam-web` typechecks, `pnpm check:boundaries`, `node scripts/check-doc-lines.mjs`, `node scripts/check-doc-links.mjs`, and `pnpm check`.
- Remote CI (`loam.yml`, `ci.yml`): confirms all unit, Chromium shard, budget, and repository gates on the PR head.
