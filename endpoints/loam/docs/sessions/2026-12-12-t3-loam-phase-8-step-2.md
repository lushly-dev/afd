# Loam phase 8 step 2: authoring skills and CI watch (P8-S1)

- Date: 2026-12-12
- Area: phase 8, guides and the first consumer
- Branch: `t3/loam-phase-8-guides-mail-1` (based on `origin/main` at `eb1190071`)
- Issue: `#4989` (sub-issue of `#4986`)

Implemented Phase 8 step 2 (`P8-S1`, D240):

- **Repository authoring skill** (`.claude/skills/loam-apps/SKILL.md`, `skills/exports.json`):
  added `.claude/skills/loam-apps/SKILL.md` (6,043 B, < 8 KiB) covering `loam app new|check|pack`,
  `loam deployment check|write`, native, frame-view and mounted apps, v5 kit and custom document
  types, `@lushly-dev/loam-testing` (`createAppTestKernel`, `replay()`, `gradeAffordance`),
  `.loam-plugin` bundles (`loam plugin check|pack`), agent packs (`loam pack check`), and
  `loam copilot key set`, linking to live catalogs and existing guides under
  `endpoints/loam/docs/guides/`. Registered `loam-apps` under `profiles.afd.local` in
  `skills/exports.json` and trimmed redundant wording from four verbose local skill descriptions
  (`afd-rust`, `afd-cpp`, `end-session`, `afd-site-design`), bringing `pnpm check:skills` to
  7,209 of 7,300 characters across 30 skills while leaving `builder-preamble.ts` and
  `copilotBuilderMinified` at +0 B.
- **Skill link & CLI subcommand check (`P8-S1`)** (`endpoints/loam/packages/cli/src/cli.ts`,
  `index.ts`, `endpoints/loam/packages/testing/src/skills-links.test.ts`): exported
  `CLI_SUBCOMMANDS` from `@lushly-dev/loam-cli` and added `skills-links.test.ts` verifying
  `loam-apps/SKILL.md` size, registration, exclusion from `builder-preamble.mjs`, existence of
  every linked guide/local path, and parity of every named `loam` CLI subcommand against
  `CLI_SUBCOMMANDS` (plus violating-fixture assertions).
- **CI watch & affected scope** (`scripts/ci/workflow-graph.mjs`, `.github/workflows/loam.yml`,
  `scripts/affected/scope.mjs`, `scripts/affected.test.mjs`): added
  `endpoints/loam/docs/guides/**`, `.claude/skills/loam-sdk/**`, `.claude/skills/loam-builder/**`,
  `.claude/skills/loam-design/references/worker-views.md`, and `.claude/skills/loam-apps/**` to
  `loam.yml` via `pnpm ci:sync`; added `ownTests: true` `EXTRA_INPUTS` entries (without
  `except: PROSE`) mapping builder preamble sources to `@lushly-dev/loam-kernel`, `loam-apps`
  and `endpoints/loam/docs/guides/` to `@lushly-dev/loam-testing`, and
  `endpoints/loam/docs/guides/quickstart-builder.md` to `@lushly-dev/loam-web`, keeping
  `@lushly-dev/loam-cli` and the frozen `hosted` lane closed on guide/skill-only edits.
