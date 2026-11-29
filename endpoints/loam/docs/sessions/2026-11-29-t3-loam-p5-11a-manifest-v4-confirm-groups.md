# Loam Phase 5 Milestone B Step 11a: Manifest v4, `copilot.turn.*` settings, and confirmation groups

- Date: 2026-11-29
- Area: phase 5, milestone B, step 11a
- Branch: `lush/loam-p5-11a-manifest-v4-confirm-groups` (base `origin/main` at `e1b12884b`, after B0b `#2852`)

Step 11 was split into **11a** (this pull request) and **11b** (specialist delegation, agent members `#2772`, and provider swap) so each part stays reviewable for trust review.

## What landed in Step 11a

- **Manifest v4 `agents[]` (`packages/manifest`, `packages/cli`, `packages/sdk`, `packages/testing`, `packages/host`, `packages/kernel`):**
  - Added `schemas/app-manifest.v4.json` (on `plugin-manifest.core.v2.json`, closed at every depth with `unevaluatedProperties: false`), widening `manifest_version` to `1 | 2 | 3 | 4` and adding optional top-level `agents` (0..16 closed `SpecialistManifestV1` objects with `SpecialistBudgetV1` and `SPECIALIST_BUDGET_DEFAULTS_V1`).
  - Regenerated `src/_generated/{types,facts}.ts` and `dist/` validators via `scripts/compile.mjs`.
  - Updated `loam-rules.ts` and `refusal-map.ts`: `VERSION_FOUR_KEYS` refuses `/agents` on v1–v3 with `MANIFEST_SURFACE_UNAVAILABLE` (`"Set manifest_version = 4."`), `'/agent'` points to `[[agents]]` at `manifest_version = 4`, `agents` on `plugin.kind === 'mounted'` is refused with `MANIFEST_AGENTS_MOUNTED_FORBIDDEN`, every tool in `agents[i].tools` must match a same-manifest `[[commands]]` entry with `expose.agent !== false` (`MANIFEST_SPECIALIST_TOOL_INVALID`), `input_schema` requires `type: "object"`, depth `<= 6`, serialized `<= 16,384` bytes, and forbids top-level `sessionId`/`background`, and `title`/`description`/`instructions` forbid Cc/Cf/Bidi_Control (allowing `\n`/`\t` in `instructions`).
  - Updated `packages/cli` (`app pack` and `app check`) to resolve and inline relative `agents[].input_schema` files under path-containment and schema rules.
  - Bumped `KERNEL_INTERFACE_VERSION = 7`, `ShellInfoV7` (`kernelInterface: 7`, `manifestVersion: 4`), widened kernel/sdk/testing/host manifest unions to `ManifestV4`, and added `specialists` (`{ id, qualifiedId, title, description, tools, budget, hasInputSchema }`) to `app-get` for ready apps.
- **`copilot.turn.*` workspace owner settings (`packages/kernel`):**
  - Added workspace-only `copilot.turn` section (`calls`, `iterations`, `seconds`, `inputTokens`, `outputTokens`, `units`, `delegations`) to `SHELL_SECTIONS`, routed `copilot.` sections as shell-owned alongside `loam.`, wired `setting-set`/`setting-reset` (owner-only; non-owners get `OWNER_REQUIRED`) into live `copilot-message-send` / `copilot-turn-continue` enforcement (`limits` snapshotted on `CopilotRunV1`). Closes step 6's B12 follow-up.
- **Confirmation groups (`confirmation-group-act`, T40, D180) and Job 15:**
  - Added `group?: string` to `CopilotConfirmationCardV1`, added `CONFIRMATION_GROUP_CHANGED` and `CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED`, registered `confirmation-group-act` in `SHELL_EXPOSE` + `HUMAN_COMMANDS`, and implemented `packages/kernel/src/settings/confirmation-groups.ts`.
  - Enforces exact sorted pending `ids` match, `<= 20` cap, no group confirm when any member is destructive, approval-held/previewed, or tainted (group decline stays allowed), sequential execution stopping at first runtime failure without swallowing prior settlements, per-item `approval-health-get` counting, and full `replayKernel` parity (both happy path and partial failure).
  - Promoted `endpoints/loam/docs/phases/5-copilot/scenarios/confirmation-group-answer.scenario.yaml` from `scenarios/milestone-b/`, added `plan-two-asks` in `scenarios/model-scripts.ts`, and left `specialist-delegation-budget.scenario.yaml` in `scenarios/milestone-b/` for Step 11b.
- **Panel confirmation group controls (`packages/chrome/src/copilot/`, `packages/web/test/browser/copilot-cards.test.ts`):**
  - Renders group header ("Confirm all N" / "Decline all N") when `>= 2` pending cards share a `group`, disables "Confirm all" with explicit reason when blocked (destructive/approval-held/tainted/`> 20`), chunks decline of first 20 when `> 20`, ignores untrusted synthetic clicks (`event.isTrusted`), and uses strictly `--violet-*` tokens.
  - Note per `loam-design`: the `umbel` MCP server (`components-brief`) was not loaded in this session; `panel.ts` reuses only existing `violet-button` and `violet-approval-card` elements (zero new `violet-*` imports), passes `lint:tokens` with zero violations, and passes axe in Chromium across light, dark, and high-contrast themes.

## Budgets under D115

Measured against `main` (`e1b12884b`) with `pnpm -F @lushly-dev/loam-web budget`:

- **First paint unchanged (0 bytes added):** `jsMinified` 356,948 / 357,400; `jsGzip` 106,879 / 107,100; `kernelMinified` 170,062 / 170,500; `lateMinified` 173,524 / 173,600; `copilotPanelGzip` 69,480 / 72,800.
- **Lazy chunk ceilings raised:**
  - `lateCopilotMinified`: 49,100 -> 51,000 (measured 50,487)
  - `lateSettingsMinified`: 130,500 -> 139,000 (measured 138,200)
  - `appsMinified`: 481,500 -> 498,000 (measured 496,855)

## Verification

Verified on 2026-11-29 on macOS (arm64) with Node 26.13.0:

- `@lushly-dev/loam-manifest`: 19 test files passed (including `version-four.test.ts`, `profile.test.ts`, `generated.test.ts`, `spec-cases.test.ts`)
- `@lushly-dev/loam-cli`: 14 test files, 398 tests passed
- `@lushly-dev/loam-kernel`: 88 test files, 1,916 tests passed (including `scenarios.test.ts` 39/39 with Job 15 `confirmation-group-answer`, `confirmation-groups.test.ts` 7/7, and `call-scope.test.ts`)
- `@lushly-dev/loam-chrome`: 32 test files, 331 tests passed; `lint:tokens` clean across 171 files
- `@lushly-dev/loam-web`: 19 unit test files, 171 tests passed; Chromium `test/browser/copilot-cards.test.ts` 3/3 passed (P5-B5 group controls, trusted clicks, blocked confirm-all reason, >20 chunked decline, axe in light/dark/high-contrast); `budget` passed with 0 bytes added to first paint
- `@lushly-dev/loam-host`: 23 test files, 341 tests passed
- Typecheck clean across all 18 Loam packages/apps plus `@lushly-dev/loam-web typecheck:hosted`
- Repo gates clean: `check-boundaries`, `check-file-size`, `check-doc-lines`, `check-doc-links`, `check-doc-scenarios`, Biome `lint`, `capabilities`, `ci-sync`, `maturity`, `orphan-files`, `portability`, `process`, `release-tracks`, `site`, `skills`, `spec-registry`
- Not run locally (covered by CI): full 53-file Chromium/Firefox/WebKit browser matrix, `test:hosted`, `loam-desktop` Rust/WebDriver suite, and `loam-plugins` Linux test-world run.
