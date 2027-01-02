/**
 * The one place D115's end date and the amendments that raise a ceiling after it are recorded (Loam's D161,
 * D163, #1929). `scripts/ceiling-raises.mjs` reads both; `budget` runs it.
 *
 * `D115_ENDS_ON` is the last day, in UTC, on which D115 lets a pull request raise a ceiling with no approval.
 * Set to `'2026-11-30'` by the owner's decision (2026-11-27, recorded in #2260); D161 in `endpoints/loam/docs/decisions.md`
 * records it, as "D115 ends on YYYY-MM-DD", and the check refuses a date D161 does not hold.
 * Once `main` holds a date, a change that moves or unsets it must rewrite D161's "D115 ends on <date>" too. If set to `null`,
 * the check says it is inert; it still reads the base's date, so a change cannot unset one `main` holds.
 *
 * From the day after it, the rules D115 amended apply again as they were written: phase 0's 8.1 ("raising a
 * ceiling needs an amendment with the reason"), phase 2's 2.4 (a step over its allowance moves code out or
 * amends the table first) and phase 3's 13 (an allowance the coordinator approved). A pull request that raises,
 * adds or removes a ceiling then carries one entry here per row it changes, other than a lowering:
 *
 *   {
 *     row: 'jsGzip',                   // the key in `budget.mjs`'s `CEILINGS` or the paint ceiling's object
 *     from: 108_800,                   // the ceiling on the base, or `null` for a new row
 *     to: 109_400,                     // the ceiling this pull request sets, or `null` for a removed row
 *     measured: 109_012,               // what the step measured; above `from` and at or under `to`
 *     reason: 'Why the step needs it, in words a reviewer can check against the diff',
 *     amendment: 'endpoints/loam/docs/phases/2-scope-projects/spec.md#24-the-budget-and-the-rule',
 *     approvedBy: 'coordinator',       // or 'owner'
 *     approval: 'https://github.com/lushly-dev/afd/pull/1234#issuecomment-1', // or a decision, 'D170'
 *     approvedOn: '2026-12-01',
 *   }
 *
 * The amendment is a section of a Loam specification under `endpoints/loam/docs/phases/`, named by its heading's
 * anchor, that names the row and writes the new ceiling with its thousands separated ("109,400"). An approval
 * that names a decision (`D170`) needs that decision's row to name the row. One run spanning several merged pull
 * requests accepts a chain of entries (108,800 to 109,400, then 109,400 to 110,000). Entries stay as the ledger of raises after D115.
 *
 * Planned headroom (#4669) is an entry with `headroom: true`, granted only by an owner decision that `ceiling-raises.mjs`'s
 * `HEADROOM_DECISIONS` lists with its rows: `approval` and `approvedOn` name it, `approvedBy` is `'owner'`, the row is one of
 * its rows and one of `budget.mjs`'s `CEILINGS`, and the ledger holds one such entry per row, covering its raise alone.
 * The row is not over and within 1% of `from`, and `to` is at most the measurement plus 2% rounded up to 10 bytes, held
 * to what `budget` measures on the build. Once on `main`, an entry is spent: it stays as it is, and its row takes no
 * headroom again. New headroom needs a new owner decision added to `HEADROOM_DECISIONS`.
 */

/** @type {string | null} */
export const D115_ENDS_ON = '2026-11-30';

/** @type {readonly import('./ceiling-raises.mjs').CeilingAmendment[]} */
export const CEILING_AMENDMENTS = Object.freeze([
	{
		row: 'desktopStoreMinified',
		from: 10_000,
		to: 11_500,
		measured: 11_196,
		reason:
			"Phase 6 step 11e: the desktop boot's choice after the move from IndexedDB, its fallback, notices and the lazy load of the move's chunk",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#141-amended-2026-11-30-step-11es-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/3548#issuecomment-7281301238',
		approvedOn: '2026-11-30',
	},
	{
		row: 'desktopMoveMinified',
		from: null,
		to: 7_000,
		measured: 6_614,
		reason:
			"Phase 6 step 11e: the move from IndexedDB's own chunk, loaded only when IndexedDB holds something, with its synchronous SHA-256 and verified drop",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#141-amended-2026-11-30-step-11es-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/3548#issuecomment-7281301238',
		approvedOn: '2026-11-30',
	},
	{
		row: 'inboundMinified',
		from: 44_300,
		to: 44_700,
		measured: 44_508,
		reason:
			"#3430 (part of #3406): the desktop's `inbound` chunk carries afd-core's batch and pipeline executors and afd-server's tool router, which draw an independent opaque 128-bit trace id per call, batch item and pipeline step from Web Crypto and fail closed with COMMAND_EXECUTION_ERROR without entropy (spec/dispatch.md T1-T4)",
		amendment: 'endpoints/loam/docs/phases/6-hosts/spec.md#14-budgets',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/3430#issuecomment-7283919282',
		approvedOn: '2026-11-30',
	},
	{
		row: 'kernelMinified',
		from: 177_500,
		to: 177_600,
		measured: 177_511,
		reason:
			"#3833: `readBoot` records whether a version 4 or 5 projection's `host` names `hosted`, so the kernel routes to the server only when the projection backs the port; stage A's reader is in the kernel's own bundle (47 bytes)",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#143-amended-2026-12-03-the-boots-host-kind-3833',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/3833#issuecomment-7371817759',
		approvedOn: '2026-12-03',
	},
	{
		row: 'jsGzip',
		from: 109_600,
		to: 109_700,
		measured: 109_629,
		reason:
			"#2437: Violet's `defineVioletElement`, which first paint runs through Violet's define modules, defines a per-registry subclass in a scoped registry and caches the composing definition per class and registry, so concurrent define calls register one definition for a tag",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#145-amended-2026-12-05-violets-scoped-definitions-in-first-paint-2437',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4289#issuecomment-7442316792',
		approvedOn: '2026-12-05',
	},
	{
		row: 'inboundMinified',
		from: 44_700,
		to: 45_200,
		measured: 45_038,
		reason:
			"#4181: the desktop's inbound dispatcher labels each tools/call result with phase 5's 5.1 labels, failing closed to `unlabelled`, merging a meta-tool's, and cutting each command's result to what its labels cover",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#146-amended-2026-12-05-labels-on-inbound-results-4181',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4340#issuecomment-7447775012',
		approvedOn: '2026-12-05',
	},
	{
		row: 'lateCopilotMinified',
		from: 131_800,
		to: 132_200,
		measured: 132_050,
		reason:
			"#4181: the copilot's taint middleware labels an outside agent's top-level call on the desktop's inbound endpoint as it would a copilot call, its nested calls' sources included",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#146-amended-2026-12-05-labels-on-inbound-results-4181',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4340#issuecomment-7447775012',
		approvedOn: '2026-12-05',
	},
	{
		row: 'lateCopilotMinified',
		from: 132_200,
		to: 132_400,
		measured: 132_282,
		reason:
			"#4363: a copilot read of document-export, document-link-list or palette-search is marked from the stored record of each document it names, and an attached document's writers taint its turn",
		amendment:
			'endpoints/loam/docs/phases/6-hosts/spec.md#147-amended-2026-12-05-app-written-titles-read-without-their-records-4363',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4380#issuecomment-7450998874',
		approvedOn: '2026-12-05',
	},
	{
		row: 'rendererBootstrapMinified',
		from: null,
		to: 17_000,
		measured: 16_942,
		reason:
			"Phase 7 step 2: the renderer frame's bootstrap with D202's generated allow-list of closed attribute types, D203's ordered batches and resync, 4.6's host context and 4.1's limits; 14.2's 8,000 came from a prototype without them",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#144-amended-2026-12-05-the-renderer-bootstraps-ceiling',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7453901264',
		approvedOn: '2026-12-05',
	},
	{
		row: 'rendererKitGzip',
		from: null,
		to: 36_000,
		measured: 33_526,
		reason:
			"Phase 7 step 2: the renderer frame's kit chunk, the 11 Violet elements a worker app's view may use, as 14.2 set it with the specification's approval",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#142-new-rows',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/4298',
		approvedOn: '2026-12-05',
	},
	{
		row: 'jsMinified',
		from: 366_000,
		to: 366_500,
		measured: 366_430,
		reason:
			"#1745: the journal's context digest and context-field cap use afd-core's strict canonical JSON, which the kernel's direct registry bundles into first paint (+446 over main)",
		amendment:
			'endpoints/loam/docs/phases/0-kernel-chrome/spec.md#amendment-for-1745-one-canonical-json-in-the-journal',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/1745#issuecomment-7272637450',
		approvedOn: '2026-11-30',
	},
	{
		row: 'jsGzip',
		from: 109_700,
		to: 109_900,
		measured: 109_829,
		reason:
			'#1745: the same encoder in first paint, gzipped (+167 over main, which measures 109,662 of 109,700)',
		amendment:
			'endpoints/loam/docs/phases/0-kernel-chrome/spec.md#amendment-for-1745-one-canonical-json-in-the-journal',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/1745#issuecomment-7272637450',
		approvedOn: '2026-11-30',
	},
	{
		row: 'kernelMinified',
		from: 177_600,
		to: 178_300,
		measured: 178_231,
		reason:
			"#1745: the journal's context digest and context-field cap use afd-core's strict canonical JSON, which the kernel bundles through its direct registry (+664 over main)",
		amendment:
			'endpoints/loam/docs/phases/0-kernel-chrome/spec.md#amendment-for-1745-one-canonical-json-in-the-journal',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/1745#issuecomment-7272637450',
		approvedOn: '2026-11-30',
	},
	{
		row: 'jsMinified',
		from: 366_500,
		to: 366_600,
		measured: 366_503,
		reason:
			"Phase 7 step 6: first paint's share of the copy routing to a preview's registry and the dynamic imports of a worker app's view and handler worker",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'jsGzip',
		from: 109_900,
		to: 109_950,
		measured: 109_904,
		reason:
			"Phase 7 step 6: first paint's share of the copy routing to a preview's registry and a worker app's dynamic imports, gzip",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'kernelMinified',
		from: 178_300,
		to: 178_400,
		measured: 178_325,
		reason:
			"Phase 7 step 6: the kernel's `execute` routes a call with `CallOptions.copy: 'preview'` to the preview's registry (3.7)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'lateCopilotMinified',
		from: 132_400,
		to: 132_500,
		measured: 132_445,
		reason:
			"Phase 7 step 6: the copilot's gate asks at the preview's ceiling, a changed baseline or code (3.7)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'lateSettingsMinified',
		from: 150_000,
		to: 150_100,
		measured: 150_018,
		reason:
			"Phase 7 step 6: a confirmation's record carries the grants and commands an agent's `app-preview` asked for (3.7, section 6)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'viewMinified',
		from: 30_100,
		to: 30_900,
		measured: 30_797,
		reason:
			"Phase 7 step 6: the view frame starts a worker view, and the view's port opens a worker app's handler worker",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'workerMinified',
		from: null,
		to: 4_400,
		measured: 4_181,
		reason:
			"Phase 7 step 6: the chrome's `worker` chunk, a worker app's view and handler worker, loaded by `view` only for a worker app",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#145-amended-2026-12-06-step-6s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851',
		approvedOn: '2026-12-06',
	},
	{
		row: 'lateMinified',
		from: 199_800,
		to: 199_950,
		measured: 199_850,
		reason:
			"Phase 7 step 6's review fixes: the copilot's mutation and definition lookups reach a preview's commands (after the raises of #4314#issuecomment-7472213851)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#146-amended-2026-12-06-step-6s-review-fixes',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499',
		approvedOn: '2026-12-06',
	},
	{
		row: 'lateSettingsMinified',
		from: 150_100,
		to: 150_200,
		measured: 150_129,
		reason:
			"Phase 7 step 6's review fixes: an agent's read of a confirmation shows its grants' and commands' names alone (after the raises of #4314#issuecomment-7472213851)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#146-amended-2026-12-06-step-6s-review-fixes',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499',
		approvedOn: '2026-12-06',
	},
	{
		row: 'accountMinified',
		from: 53_500,
		to: 53_600,
		measured: 53_510,
		reason:
			"Phase 7 step 6's review fixes: the account's app tab gives a worker view the broker of the surface its view opened in",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#146-amended-2026-12-06-step-6s-review-fixes',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499',
		approvedOn: '2026-12-06',
	},
	{
		row: 'surfacesMinified',
		from: 105_300,
		to: 105_400,
		measured: 105_311,
		reason:
			"Phase 7 step 6's review fixes: an app's surface gives a worker view the broker of the surface its view opened in",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#146-amended-2026-12-06-step-6s-review-fixes',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499',
		approvedOn: '2026-12-06',
	},
	{
		row: 'viewMinified',
		from: 30_900,
		to: 31_050,
		measured: 30_991,
		reason:
			"Phase 7 step 6's review fixes: the view frame's `worker` option, a worker view's focus and its whole message to the broker (after the raise of #4314#issuecomment-7472213851)",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#146-amended-2026-12-06-step-6s-review-fixes',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499',
		approvedOn: '2026-12-06',
	},
	{
		row: 'builderMinified',
		from: null,
		to: 20_800,
		measured: 20_398,
		reason:
			"Phase 7 step 7: 14.2's builder row, set from its measure: the chrome's `builder` chunk, the section, its stage and its words, the console and the view frame imported dynamically",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#147-amended-2026-12-07-step-7s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'builderStageMinified',
		from: null,
		to: 7_780,
		measured: 7_622,
		reason:
			"#4592: a new row for the chunks the builder's stage loads when it needs them, the Export tab with its .zip writer and the preview's console and view moved out of the `builder` chunk, so it stays within step 9's ceiling, set at its measurement plus about 2%",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1410-amended-2026-12-07-the-builders-export-and-promote',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'kernelMinified',
		from: 178_400,
		to: 178_500,
		measured: 178_413,
		reason:
			"Phase 7 step 7: the kernel's `previewView` and `previewEnd`, which the builder's stage reaches a preview through, and `section-open`'s `builder`",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#147-amended-2026-12-07-step-7s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'lateMinified',
		from: 199_950,
		to: 200_100,
		measured: 200_034,
		reason:
			"Phase 7 step 7: the late parts' `previewView` and `previewEnd`, the builder's own closures",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#147-amended-2026-12-07-step-7s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'jsMinified',
		from: 366_600,
		to: 366_815,
		measured: 366_713,
		reason:
			"Phase 7 step 8's console and view surfaces counted by `app-usage-get`, and the step's shell command names",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#148-amended-2026-12-07-step-8s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'jsGzip',
		from: 109_950,
		to: 110_070,
		measured: 109_966,
		reason:
			"Phase 7 step 8's console and view surfaces counted by `app-usage-get`, and the step's shell command names, gzipped",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#148-amended-2026-12-07-step-8s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'kernelMinified',
		from: 178_500,
		to: 178_755,
		measured: 178_655,
		reason:
			"Phase 7 step 8's journaled `surface` context field, `CallOptions.surface` on `call`, and the step's four shell command names",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#148-amended-2026-12-07-step-8s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'lateMinified',
		from: 200_100,
		to: 200_330,
		measured: 200_228,
		reason:
			"Phase 7 step 8's installed versions loaded with the apps for the shell's person, the autonomy settle after `app-publish`, and `app-usage-get` checked at the call's scope",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#148-amended-2026-12-07-step-8s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-07',
	},
	{
		row: 'lateCopilotMinified',
		from: 132_500,
		to: 133_900,
		measured: 133_814,
		reason:
			"Phase 7 step 9's builder profile hooks in the copilot: `copilot-session-start`'s profile and artifact, the builder tools listed first, the bound call and `APP_NOT_BOUND`, 3.7's loop exemption in enforcement and the preamble sent with a turn",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#149-amended-2026-12-07-step-9s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7489743696',
		approvedOn: '2026-12-07',
	},
	{
		row: 'builderMinified',
		from: 20_800,
		to: 21_330,
		measured: 21_262,
		reason:
			'Phase 7 step 9\'s "Ask the builder to fix" on the stage: the action, opening the copilot panel and the panel bound to the shown artifact',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#149-amended-2026-12-07-step-9s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7489743696',
		approvedOn: '2026-12-07',
	},
	{
		row: 'copilotBuilderMinified',
		from: null,
		to: 20_810,
		measured: 20_450,
		reason:
			"Phase 7 step 9's copilot `builder` profile, lazily loaded: its tool lists, the binding to the session's artifact, 3.7's loop conditions and the preamble of its three skills",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#149-amended-2026-12-07-step-9s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7489743696',
		approvedOn: '2026-12-07',
	},
	{
		row: 'kernelMinified',
		from: 178_755,
		to: 179_110,
		measured: 179_007,
		reason:
			"Phase 7 step 11's eleven command names in first paint: the five team server commands in `SERVER_COMMANDS` and the routed set, and the six team shell command names",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'lateMinified',
		from: 200_330,
		to: 200_910,
		measured: 200_809,
		reason:
			"Phase 7 step 11's team wiring in the late chunk: the server's team versions behind the existing server import, the builder's transport and notices, the settle's copy, the journals' team-content digests, and the same command names, shared with first paint",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'lateIdentityMinified',
		from: 70_600,
		to: 70_720,
		measured: 70_619,
		reason: "Phase 7 step 11's team commands in `HUMAN_COMMANDS` and `OWNER_COMMANDS`",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'builderMinified',
		from: 21_330,
		to: 21_690,
		measured: 21_589,
		reason:
			"Phase 7 step 11's Team apps entry in the builder's list and the stage's swap to the Team view, whose chunk is measured by its own row",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'builderStageMinified',
		from: 7_780,
		to: 8_135,
		measured: 8_035,
		reason:
			"Phase 7 step 11's Offer to the team in the Export tab, on the hosted lane and for a version alone",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'builderTeamMinified',
		from: null,
		to: 7_860,
		measured: 7_780,
		reason:
			"Phase 7 step 11's `stage-team` chunk: the Team view, the approval view and its files' diff, approved at 7,760 with up to 100 bytes more for its review's fixes",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1411-amended-2026-12-08-step-11s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7512845409',
		approvedOn: '2026-12-08',
	},
	{
		row: 'jsMinified',
		from: 366_815,
		to: 374_050,
		measured: 366_713,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'jsGzip',
		from: 110_070,
		to: 112_170,
		measured: 109_966,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'fontsBytes',
		from: 116_000,
		to: 117_580,
		measured: 115_268,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'kernelMinified',
		from: 179_110,
		to: 182_590,
		measured: 179_007,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'lateMinified',
		from: 200_910,
		to: 204_830,
		measured: 200_808,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'lateDocumentsMinified',
		from: 13_800,
		to: 14_060,
		measured: 13_780,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'lateIdentityMinified',
		from: 70_720,
		to: 72_040,
		measured: 70_619,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'lateCopilotMinified',
		from: 133_900,
		to: 136_500,
		measured: 133_814,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'lateSettingsMinified',
		from: 150_200,
		to: 153_180,
		measured: 150_168,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'rendererBootstrapMinified',
		from: 17_000,
		to: 17_290,
		measured: 16_944,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'authMinified',
		from: 73_200,
		to: 74_600,
		measured: 73_130,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'accountMinified',
		from: 53_600,
		to: 54_590,
		measured: 53_510,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'urlMinified',
		from: 6_900,
		to: 7_010,
		measured: 6_864,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'surfacesMinified',
		from: 105_400,
		to: 107_510,
		measured: 105_398,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'viewMinified',
		from: 31_050,
		to: 31_620,
		measured: 30_991,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'inboundMinified',
		from: 45_200,
		to: 46_110,
		measured: 45_197,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'desktopStoreMinified',
		from: 11_500,
		to: 11_720,
		measured: 11_489,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'documentsMinified',
		from: 73_000,
		to: 73_980,
		measured: 72_520,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'newMinified',
		from: 17_366,
		to: 17_610,
		measured: 17_261,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'settingsMinified',
		from: 54_700,
		to: 55_770,
		measured: 54_671,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'inboxMinified',
		from: 13_400,
		to: 13_550,
		measured: 13_276,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'builderMinified',
		from: 21_690,
		to: 22_030,
		measured: 21_589,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'copilotBuilderMinified',
		from: 20_810,
		to: 21_020,
		measured: 20_607,
		reason: 'Planned headroom (owner 2026-12-08); byte savings tracked in #4668',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1412-amended-2026-12-08-planned-headroom',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490',
		approvedOn: '2026-12-08',
		headroom: true,
	},
	{
		row: 'builderTeamMinified',
		from: 7_860,
		to: 8_025,
		measured: 7_924,
		reason: "Phase 7 step 12's Install on an approved version in the Team view",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1414-amended-2026-12-08-step-12s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'appsMinified',
		from: 523_000,
		to: 528_570,
		measured: 528_473,
		reason:
			"Phase 7 step 14's manifest version 5 validator for kit document types and `ui.automations`, their rules in `document-rules.ts` and `automation-rules.ts`, and the app event port that loads the `app-events` chunk on a first publish",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1413-amended-2026-12-08-step-14',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7515786700',
		approvedOn: '2026-12-08',
	},
	{
		row: 'appEventsMinified',
		from: null,
		to: 5_090,
		measured: 5_078,
		reason:
			"Phase 7 step 14's app events, lazily loaded on an instance's first publish: the publish checks, the rates and `app-event-append`",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1413-amended-2026-12-08-step-14',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7515786700',
		approvedOn: '2026-12-08',
	},
	{
		row: 'appsMinified',
		from: 528_570,
		to: 528_680,
		measured: 528_578,
		reason:
			"Phase 7 step 12's `checkArtifactInstall` refusing an instance another artifact's loaded app holds, measured after the fold onto step 14",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1414-amended-2026-12-08-step-12s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'lateDocumentsMinified',
		from: 14_060,
		to: 14_190,
		measured: 14_154,
		reason:
			"Phase 7 step 15's kit branches of `document-create`, `-export`, `-import` and the trash's expiry, over by less than 200 bytes",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1415-amended-2026-12-08-step-15',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'editorMinified',
		from: 42_500,
		to: 42_620,
		measured: 42_540,
		reason:
			"Phase 7 step 15's way into the kit editors: `openFrame` reads a kit type's content and loads the `kit-editors` chunk, over by less than 200 bytes",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1415-amended-2026-12-08-step-15',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'kitContentMinified',
		from: null,
		to: 8_540,
		measured: 8_370,
		reason:
			"Phase 7 step 15's `kit-content` chunk, `document-content-get` and `-set` with their checks, new, set at its measurement plus about 2%",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1415-amended-2026-12-08-step-15',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'kitEditorsMinified',
		from: null,
		to: 232_560,
		measured: 228_383,
		reason:
			"Phase 7 step 15's `kit-editors` chunk, the shell's text and table editors with `violet-data-grid`, loaded with the first kit document, new, set at its measurement plus about 2%",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1415-amended-2026-12-08-step-15',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'lateHostedMinified',
		from: 16_300,
		to: 16_450,
		measured: 16_346,
		reason:
			"Phase 7 step 13's after-answer hook in `route()` for `app-revoke`, and the stale stop: the `staleSince` stamp a refresh reads before it fetches, and the refusal an oversized snapshot writes",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1416-amended-2026-12-08-step-13s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'appsMinified',
		from: 528_680,
		to: 529_640,
		measured: 529_533,
		reason:
			"Phase 7 step 13's stop of a running install, at once or after its last call, a stopped install loaded with no worker, and its port reading the stop from the store at each call and refusing every call while stopped",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1416-amended-2026-12-08-step-13s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7532807804',
		approvedOn: '2026-12-08',
	},
	{
		row: 'builderTeamMinified',
		from: 8_025,
		to: 9_200,
		measured: 9_095,
		reason:
			"Phase 7 step 13's Revoke in the Team view: its reason, the confirmation that names what stops, and its answer",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1416-amended-2026-12-08-step-13s-ceilings',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7532807804',
		approvedOn: '2026-12-08',
	},
	{
		row: 'lateMinified',
		from: 204_830,
		to: 205_100,
		measured: 204_996,
		reason:
			"Phase 7 step 16's automations' wiring in `createLateParts`, the gate's admission and the shell's four automation names, measured with step 13's revocation beside them; under 200 bytes over, so its measurement plus about 100",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1418-amended-2026-12-08-step-16',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'automationsMinified',
		from: null,
		to: 32_700,
		measured: 32_618,
		reason:
			"Phase 7 step 16's `automation-wiring` and `automation-executor` chunks, the automations' commands, their claim and settle, and the executor that runs them, new, set at its measurement plus about 2%",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1418-amended-2026-12-08-step-16',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'automationsSectionMinified',
		from: null,
		to: 4_415,
		measured: 4_326,
		reason:
			"Phase 7 step 16's `automations` chunk, the settings' Automations entry, loaded when it is first shown, new, set at its measurement plus about 2%",
		amendment: 'endpoints/loam/docs/phases/7-builder/spec.md#1418-amended-2026-12-08-step-16',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919',
		approvedOn: '2026-12-08',
	},
	{
		row: 'batchReviewMinified',
		from: null,
		to: 55_910,
		measured: 54_811,
		reason:
			"Mail step F9a's `batch-review` lazy kit chunk (`loam-batch-review` with its planner, sizing, approval digest, outcomes and word-diff), loaded only via `kit.define(['loam-batch-review'])`, new, set at its measurement plus about 2%",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1420-amended-2026-12-09-mail-step-f9a-batch-review-chunk',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/4722',
		approvedOn: '2026-12-09',
	},
	{
		row: 'appEventsMinified',
		from: 5_090,
		to: 7_350,
		measured: 7_188,
		reason:
			'#4690: store-backed cross-tab `app_event_rate` windows with ABA-safe CAS, async `commit()` draining pending publishes, and bounded `app_event_tombstone` keys for pruned-call replays',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1421-amended-2026-12-09-app-events-cross-tab-rates-and-replay-tombstones-4690',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4768#issuecomment-7559673013',
		approvedOn: '2026-12-09',
	},
	{
		row: 'newMinified',
		from: 17_610,
		to: 17_950,
		measured: 17_768,
		reason:
			"violet-elements' Controls phase C5 (#4226): `violet-menu`, which the `new` chunk carries, keeps a pending cause so each `open-change` carries a person's `reason` or a script's none",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1422-amended-2026-12-09-the-new-chunks-ceiling-for-violet-menu',
		approvedBy: 'owner',
		approval: 'D235',
		approvedOn: '2026-12-09',
	},
	{
		row: 'switcherColdMinified',
		from: 45_163,
		to: 45_900,
		measured: 45_408,
		reason:
			"FAST-AF #4815 / #4825: `fast-element`'s `Set`-backed `SubscriberSet` and bounded two-pass `repeat` recycling add 245 bytes to the cold `switcher` closure; new ceiling is the measurement plus about 1%",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1423-amended-2026-12-09-the-switcher-cold-and-kit-editors-ceilings-for-fast-element-and-violet-data-grid',
		approvedBy: 'owner',
		approval: 'D236',
		approvedOn: '2026-12-09',
	},
	{
		row: 'kitEditorsMinified',
		from: 232_560,
		to: 252_750,
		measured: 250_237,
		reason:
			"FAST-AF #4815 / #4825: `violet-data-grid`'s 2D column virtualization, stateless cell directive, interaction snapshot, window manager, and lazy row presentation grow the lazy `kit-editors` chunk; new ceiling is the measurement plus about 1%",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1423-amended-2026-12-09-the-switcher-cold-and-kit-editors-ceilings-for-fast-element-and-violet-data-grid',
		approvedBy: 'owner',
		approval: 'D236',
		approvedOn: '2026-12-09',
	},
	{
		row: 'lateMinified',
		from: 205_100,
		to: 205_300,
		measured: 205_121,
		reason:
			"#4358: `confirmation-list`, the read an app uses to find its waiting confirmations after a reload, in the shell's command lists (+113 over main)",
		amendment:
			'endpoints/loam/docs/phases/4-settings/spec.md#amendment-for-4358-the-confirmation-list',
		approvedBy: 'owner',
		approval: 'D238',
		approvedOn: '2026-12-09',
	},
	{
		row: 'appsMinified',
		from: 529_640,
		to: 529_740,
		measured: 529_677,
		reason: "#4358: `confirmation-list` in the app port's callable list (+73 over main)",
		amendment:
			'endpoints/loam/docs/phases/4-settings/spec.md#amendment-for-4358-the-confirmation-list',
		approvedBy: 'owner',
		approval: 'D238',
		approvedOn: '2026-12-09',
	},
	{
		row: 'lateMinified',
		from: 205_300,
		to: 227_100,
		measured: 222_641,
		reason:
			"Mail step F8c (#4075, approved in #4723): the kernel's `task` store table, `task-start`/`task-get`/`task-list`/`task-cancel`/`task-settle` commands, ownership and retention enforcement, and task poller grow the lazy `late` chunk",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1424-amended-2026-12-09-mail-step-f8c-mcp-tasks-in-the-kernel',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/4723',
		approvedOn: '2026-12-09',
	},
	{
		row: 'lateCopilotMinified',
		from: 136_500,
		to: 141_100,
		measured: 138_336,
		reason:
			'Mail step F8c (#4075, approved in #4723): copilot preflight wiring for `task-start`/`task-cancel`, specialist tool filtering for `task-*` commands, and tainting of upstream `statusMessage` strings grow the lazy `late-copilot` chunk',
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1424-amended-2026-12-09-mail-step-f8c-mcp-tasks-in-the-kernel',
		approvedBy: 'coordinator',
		approval: 'https://github.com/lushly-dev/afd/pull/4723',
		approvedOn: '2026-12-09',
	},
	{
		row: 'rendererBootstrapMinified',
		from: 17_290,
		to: 19_400,
		measured: 19_140,
		reason:
			"#4858: the allow-list's seven new worker-kit tags with their attributes, events and four enum types, the `open` of a dialog's `open-change`, and the focus rule for closing a dialog",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1425-amended-2026-12-10-the-renderer-frames-ceilings-for-4858s-elements',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4889#issuecomment-7602970447',
		approvedOn: '2026-12-10',
	},
	{
		row: 'rendererKitGzip',
		from: 36_000,
		to: 41_400,
		measured: 40_607,
		reason:
			"#4858: the seven worker-kit elements' definitions, styles and templates in the renderer frame's `kit.js`, and the `violet-card` an alert draws in",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1425-amended-2026-12-10-the-renderer-frames-ceilings-for-4858s-elements',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4889#issuecomment-7602970447',
		approvedOn: '2026-12-10',
	},
	{
		row: 'copilotBuilderMinified',
		from: 21_020,
		to: 22_820,
		measured: 22_452,
		reason:
			"#4858: the builder's generated preamble gains the worker-views reference's rows and event rules for the seven new elements, which a builder must know to draw them",
		amendment:
			'endpoints/loam/docs/phases/7-builder/spec.md#1425-amended-2026-12-10-the-renderer-frames-ceilings-for-4858s-elements',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4889#issuecomment-7602970447',
		approvedOn: '2026-12-10',
	},
	{
		row: 'inboundSkillsMinified',
		from: null,
		to: 119_260,
		measured: 116_919,
		reason:
			"Phase 8 step 3b (#4990, D241): the desktop's lazy `inbound-skills` chunk (`@lushly-dev/afd-server/direct-skills` frontmatter/URI validation, `skills-index.json` loader, and embedded `use-loam` skill), loaded dynamically on the first `skills/*` or `resources/*` request",
		amendment:
			'endpoints/loam/docs/phases/8-guides/spec.md#71-amended-2026-12-12-step-3bs-inboundskillsminified-ceiling',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/4985',
		approvedOn: '2026-12-12',
	},
	{
		row: 'builderMinified',
		from: 21_130,
		to: 22_400,
		measured: 22_170,
		reason:
			"Phase 8 step 6 (#4993, Trial B): the builder stage's Publish form, a changelog field that runs `app-publish` of the checked revision the stage shows",
		amendment:
			'endpoints/loam/docs/phases/8-guides/spec.md#72-amended-2026-12-20-step-6s-builderminified-ceiling',
		approvedBy: 'owner',
		approval: 'D250',
		approvedOn: '2026-12-20',
	},
	{
		row: 'lateMinified',
		from: 227_100,
		to: 230_000,
		measured: 227_987,
		reason:
			"#5633: the trust check in the gates of Loam's own agent, a nested call that sends and a full hosted source list among them, and what each connected app and its commands say of trust",
		amendment:
			'endpoints/loam/docs/phases/5-copilot/spec.md#531-amended-2026-12-23-a-trusted-apps-ceilings',
		approvedBy: 'owner',
		approval: 'D251',
		approvedOn: '2026-12-23',
	},
	{
		row: 'settingsMinified',
		from: 55_770,
		to: 56_650,
		measured: 56_090,
		reason: "#5633: the Autonomy section's Trusted apps switches, with their note and status lines",
		amendment:
			'endpoints/loam/docs/phases/5-copilot/spec.md#531-amended-2026-12-23-a-trusted-apps-ceilings',
		approvedBy: 'owner',
		approval: 'D251',
		approvedOn: '2026-12-23',
	},
	{
		row: 'connectedDocumentMinified',
		from: null,
		to: 10_580,
		measured: 10_078,
		reason:
			"#6078 step 2: the chrome's `connected-document` chunk, the tab of a document that a connected app keeps, loaded when the first one opens, new, set at its measurement plus 5%",
		amendment:
			'endpoints/loam/docs/phases/2-documents/spec.md#121-amended-2026-12-27-the-tab-of-a-connected-apps-document',
		approvedBy: 'coordinator',
		approval: 'D270',
		approvedOn: '2026-12-27',
	},
	{
		row: 'lateMenusMinified',
		from: null,
		to: 3_600,
		measured: 3_507,
		reason:
			"Menus specification (#6136, D245–D249, approved in #5197): the kernel's lazy `late-menus` chunk (`menu-list` and `menu-run`), separated from `late` in `STAGED_DOMAIN_CHUNKS` per section 13 step 4",
		amendment: 'endpoints/loam/docs/phases/2-scope-projects/spec.md#24-the-budget-and-the-rule',
		approvedBy: 'owner',
		approval: 'https://github.com/lushly-dev/afd/pull/5197',
		approvedOn: '2026-12-14',
	},
	{
		row: 'lateMinified',
		from: 230_000,
		to: 233_000,
		measured: 230_624,
		reason:
			'#6404: New reads the target project’s active documents and serializes presses to choose the first free title for the type',
		amendment: 'endpoints/loam/docs/phases/2-documents/spec.md#122-numbering-documents-in-new',
		approvedBy: 'owner',
		approval: 'D278',
		approvedOn: '2026-12-30',
	},
	{
		row: 'jsGzip',
		from: 102_330,
		to: 103_400,
		measured: 102_736,
		reason:
			'#6412 records the URL scope before the kernel answers its first call. The owner approved one first-paint limit for #6412 and #6437 together.',
		amendment: 'endpoints/loam/docs/phases/2-scope-projects/spec.md#24-the-budget-and-the-rule',
		approvedBy: 'owner',
		approval: 'D280',
		approvedOn: '2026-12-30',
	},
	{
		row: 'documentsMinified',
		from: 73_980,
		to: 74_300,
		measured: 74_221,
		reason:
			'#6725: `violet-tree`, carried by the `documents` chunk, observes `expanded` attribute changes to keep a visible Tab stop on programmatic collapse and guards `ArrowRight`/`ArrowLeft` on disabled branches (+288 bytes over base 73,933)',
		amendment:
			'endpoints/loam/docs/phases/2-documents/spec.md#123-violet-tree-collapse-and-disabled-arrows',
		approvedBy: 'owner',
		approval: 'D282',
		approvedOn: '2027-01-02',
	},
]);
