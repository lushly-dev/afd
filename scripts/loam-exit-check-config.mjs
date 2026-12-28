/**
 * Declarative workflow, place, exit-row, budget and phase definitions for scripts/loam-exit-check.mjs.
 * Split from scripts/loam-exit-check.mjs by responsibility (tables vs log parsing, checks and CLI).
 */

export const REPOSITORY = 'lushly-dev/afd';

/** The runs' workflows, by the name `gh run view` reports, and the jobs a manual run of each has. */
export const WORKFLOWS = {
	loam: {
		name: 'Loam',
		file: 'loam.yml',
		// Reusable queue.yml jobs appear as "<caller> / <callee>" in `gh run view --json jobs`.
		jobAliases: { 'Merge queue paths / Merge queue paths': 'Merge queue paths' },
		jobs: [
			// The merge queue's gate: it runs on every event and passes a manual run straight through.
			'Merge queue paths',
			'Affected units',
			'Build, unit and Chromium',
			// #902: the Chromium suite's other three shards, beside the first in "Build, unit and Chromium", and the walk's.
			'Chromium suite, shard 2 of 4',
			'Chromium suite, shard 3 of 4',
			'Chromium suite, shard 4 of 4',
			'Editor walk, shard 1 of 3',
			'Editor walk, shard 2 of 3',
			'Editor walk, shard 3 of 3',
			// #875: the daily and manual long editor walk, beside the pull-request shards.
			'Editor walk (long), shard 1 of 3',
			'Editor walk (long), shard 2 of 3',
			'Editor walk (long), shard 3 of 3',
			// #706: the mount, the view and phase 4's I8 chord in Firefox and in WebKit.
			'Firefox suites',
			'WebKit suites',
			'Mounted against Umbel',
			// Phase 6's step 2: the hosted criterion against the development profile.
			'Hosted development profile',
			// Phase 6's step 9: the hosted server OCI image (P6-I1).
			'OCI image',
		],
		// The jobs after #902's shards and before #875's daily/manual long walk: the runs phase 7's exit was recorded on.
		beforeLongWalkJobs: [
			'Merge queue paths',
			'Affected units',
			'Build, unit and Chromium',
			'Chromium suite, shard 2 of 4',
			'Chromium suite, shard 3 of 4',
			'Chromium suite, shard 4 of 4',
			'Editor walk, shard 1 of 3',
			'Editor walk, shard 2 of 3',
			'Editor walk, shard 3 of 3',
			'Firefox suites',
			'WebKit suites',
			'Mounted against Umbel',
			'Hosted development profile',
			'OCI image',
		],
		// The jobs before the Chromium suite and the walk were split, with the whole suite in "Build, unit and Chromium"
		// and every seed in "Editor walk": the runs phase 6's exit was recorded on. Accepted for any phase but one marked
		// `shardsOnly` (phase 7), though the runs
		// recorded for phases 3 to 5 and for phase 6's M1 have fewer jobs still and were refused before this list too. No
		// split run can be read as one, since none has an "Editor walk". #3996's two shards of 2026-12-03 had no manual run.
		beforeShardsJobs: [
			'Merge queue paths',
			'Affected units',
			'Build, unit and Chromium',
			'Editor walk',
			'Firefox suites',
			'WebKit suites',
			'Mounted against Umbel',
			'Hosted development profile',
			'OCI image',
		],
		// The exact four jobs `loam.yml` had at phase 2's exit on 2026-11-09, before "Merge queue paths",
		// "Firefox suites", "WebKit suites", and "Hosted development profile" were added (#2181). Accepted for
		// standalone `--phase 2` only.
		phase2HistoricalJobs: [
			'Affected units',
			'Build, unit and Chromium',
			'Editor walk',
			'Mounted against Umbel',
		],
	},
	// Phase 6's steps 11 and 12: the desktop suite and installers (specification, 10.7 and 11.3). Read under
	// `--phase 5` (including `--milestone a` and `--milestone b`, phase 5's section 18), and by phase 6's exit, step 13 (its section 19).
	desktop: {
		name: 'Loam desktop',
		file: 'loam-desktop.yml',
		jobAliases: { 'Merge queue paths / Merge queue paths': 'Merge queue paths' },
		jobs: [
			'Merge queue paths',
			'Affected units',
			'Desktop on Linux',
			'Desktop on Windows',
			'Desktop on macOS',
		],
	},
	// Phase 5's milestone B (`--phase 5 --milestone b`, section 18, D109): the plugins workflow, where Health (P5-B9) runs.
	plugins: {
		name: 'Loam plugins',
		file: 'loam-plugins.yml',
		jobAliases: { 'Merge queue paths / Merge queue paths': 'Merge queue paths' },
		jobs: [
			'Merge queue paths',
			'Affected plugins',
			'Mail engine (fmt, clippy, test)',
			'Mail engine on macOS',
			'Mail engine on Windows',
			'Mail app (build, typecheck, tests, pack)',
			'Violet plugin (scenarios, Specimen, pack)',
			'Health native app (build, parity, axe, pack)',
		],
	},
	// A manual run's matrix (ci.yml): Node 22, 24 and 26. Pull-request-only jobs are skipped on workflow_dispatch.
	ci: {
		name: 'CI',
		file: 'ci.yml',
		skippedJobs: ['Pull request title'],
		jobs: ['TypeScript (Node 22.x)', 'TypeScript (Node 24.x)', 'TypeScript (Node 26.x)'],
	},
};

const LOAM_JOB = 'Build, unit and Chromium';
const WALK_STEP =
	"The editor area's seeded walk, one shard of the seeds, thirteen invariants after each step";

/**
 * Where an exit row's tests run: a job of `loam.yml` and its step, by the names `gh run view --log` prints.
 * "Units" is the `loam` job's unit step and "Chromium" its `test:browser` step (section 15's preamble).
 * `budget` is read from the budget script's own rows, since `budget` is a measure and not a test.
 */
export const LOCATIONS = {
	units: { label: 'Units', job: LOAM_JOB, step: 'Unit suites with coverage' },
	lean: { label: "AFD's lean path", job: LOAM_JOB, step: "AFD's lean path" },
	// One place in four jobs since #902: the suite's first shard and conformance in the `loam` job, the others in their
	// own. A title counts in any; each shard's step must pass and print a Vitest result line, so a shard that ran
	// nothing is not hidden by the others' titles. A run from before the split has the first job alone.
	chromium: {
		label: 'Chromium',
		job: LOAM_JOB,
		step: "Chromium suite against the built shell (phase 0's E1 to E10, phase 1's so far, A1 to A3; the walk is its own job)",
		silent: 'that shard of the Chromium suite printed no result the check can read',
		also: [2, 3, 4].map((shard) => ({
			job: `Chromium suite, shard ${shard} of 4`,
			step: 'Chromium suite against the built shell, one shard',
		})),
	},
	budget: { label: 'Bundle budget', job: LOAM_JOB, step: 'Bundle budget', evidence: 'budget' },
	// Phase 7's P7-A5: the 2 MiB draft's timing, in a step of its own with coverage off (#4489).
	p7a5Timing: {
		label: "P7-A5's timing",
		job: LOAM_JOB,
		step: "P7-A5's timing, uninstrumented",
		silent: "P7-A5's timing printed no result the check can read",
	},
	// #706's engines, where phase 7's renderer suite (P7-A2, P7-A3) runs beside the web host's.
	firefox: {
		label: 'Firefox',
		job: 'Firefox suites',
		step: 'The mount, the view and the chord in Firefox',
		silent: 'the Firefox suites printed no result the check can read',
	},
	webkit: {
		label: 'WebKit',
		job: 'WebKit suites',
		step: 'The mount, the view and the chord in WebKit',
		silent: 'the WebKit suites printed no result the check can read',
	},
	// As the Chromium suite's, in three jobs since #902. `before` is where a run from before the split walked every seed.
	walk: {
		label: 'Editor walk',
		job: 'Editor walk, shard 1 of 3',
		step: WALK_STEP,
		silent: 'that shard of the walk printed no result the check can read',
		also: [2, 3].map((shard) => ({ job: `Editor walk, shard ${shard} of 3`, step: WALK_STEP })),
		before: {
			job: 'Editor walk',
			step: "The editor area's seeded walk, every seed, thirteen invariants after each step",
		},
	},
	mounted: {
		label: 'Mounted',
		job: 'Mounted against Umbel',
		step: "E3, E4 and E9's mounted part, through a test-only relay",
	},
	// Phase 3's E9: afd-server's and afd-auth's authorization suites (its specification, section 18).
	identity: { label: 'Identity path', job: LOAM_JOB, step: "AFD's identity path" },
	// Phase 3's E8: the unit step, but only the file its row names, so another suite's titles cannot stand in for it.
	handler: {
		label: 'Units, `identity/src/mcp-identity.test.ts`',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/identity test:\s+\S+\s+src\/mcp-identity\.test\.ts > /,
	},
	// Phase 6's section 19, whose frozen lane (D162; its CI split, #2287, 2026-11-23) runs in its own job: `loam-host`'s half of
	// "Units", P6-E7's `local-db` SQLite contract, and the hosted criterion.
	hostUnits: {
		label: 'Units, `loam-host`',
		job: 'Hosted development profile',
		step: "The hosted server's unit suites with coverage",
	},
	host: { label: 'Host path', job: 'Hosted development profile', step: "AFD's host path" },
	hosted: {
		label: 'Hosted',
		job: 'Hosted development profile',
		step: 'Hosted criterion against the development profile',
	},
	production: {
		label: 'Production',
		job: 'Hosted development profile',
		step: 'Production profile on TLS files and behind a proxy',
	},
	hostedMounted: {
		label: 'Mounted (hosted relay)',
		job: 'Hosted development profile',
		step: 'Mounted suite through the hosted relay',
	},
	image: {
		label: 'Image',
		job: 'OCI image',
		step: 'Build and run the image',
	},
	// Phase 5's section 18: per-package unit places in the unit step, so one package's titles cannot stand in for another's.
	kernelUnits: {
		label: 'Kernel units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/kernel test: /,
	},
	manifestUnits: {
		label: 'Manifest units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/manifest test: /,
	},
	cliUnits: {
		label: 'CLI units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/cli test: /,
	},
	consoleUnits: {
		label: 'Console units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/console test: /,
	},
	identityUnits: {
		label: 'Identity units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/identity test: /,
	},
	webUnits: {
		label: 'Web units',
		job: LOAM_JOB,
		step: 'Unit suites with coverage',
		within: /^endpoints\/loam\/packages\/web test: /,
	},
	// Phase 5's milestone B (P5-B9, D109): Health native app units and browser accessibility suite in `loam-plugins.yml`.
	healthPlugin: {
		label: 'Health plugin units',
		workflow: 'plugins',
		job: 'Health native app (build, parity, axe, pack)',
		step: 'Unit, parity, and manifest tests',
	},
	healthPluginBrowser: {
		label: 'Health plugin browser',
		workflow: 'plugins',
		job: 'Health native app (build, parity, axe, pack)',
		step: 'Browser accessibility tests (light, dark, high contrast)',
		silent: 'the Health browser accessibility suite printed no result the check can read',
	},
	// Phase 5's desktop suite, in `loam-desktop.yml`'s run and log (`workflow`): both jobs run a step of one
	// name, so a place names its job too. `silent` is what a step that printed no Vitest result line says.
	desktopLinux: {
		label: 'Desktop on Linux',
		workflow: 'desktop',
		job: 'Desktop on Linux',
		step: 'Desktop suite under tauri-driver',
		silent: 'the WebKitGTK suite printed no result the check can read',
	},
	desktopWindows: {
		label: 'Desktop on Windows',
		workflow: 'desktop',
		job: 'Desktop on Windows',
		step: 'Desktop suite under tauri-driver',
		silent:
			"the step runs `test:desktop` through its medium-integrity launcher (CreateProcessAsUserW, which passes no standard handles of its own): if the step's log holds none of the suite's output, the child's output did not reach the log, which is no test result",
	},
	desktopMacos: {
		label: 'Desktop on macOS',
		workflow: 'desktop',
		job: 'Desktop on macOS',
		step: 'WKWebView frame-to-IPC barrier (D153 and P6-D4)',
		silent: 'the macOS WKWebView suite printed no result the check can read',
	},
	desktopStoreLinux: {
		label: 'Desktop store on Linux',
		workflow: 'desktop',
		job: 'Desktop on Linux',
		step: 'The store file against the Rust store (P6-D8)',
		silent: 'the Linux store-file suite printed no result the check can read',
	},
	desktopStoreWindows: {
		label: 'Desktop store on Windows',
		workflow: 'desktop',
		job: 'Desktop on Windows',
		step: 'The store file against the Rust store (P6-D8)',
		silent: 'the Windows store-file suite printed no result the check can read',
	},
	desktopStoreMacos: {
		label: 'Desktop store on macOS',
		workflow: 'desktop',
		job: 'Desktop on macOS',
		step: 'The store file against the Rust store (P6-D8)',
		silent: 'the macOS store-file suite printed no result the check can read',
	},
	desktopBuildLinux: {
		label: 'Desktop build on Linux',
		workflow: 'desktop',
		job: 'Desktop on Linux',
		step: 'Build the installers',
		silent: 'the Linux installer suite printed no result the check can read',
	},
	desktopBuildWindows: {
		label: 'Desktop build on Windows',
		workflow: 'desktop',
		job: 'Desktop on Windows',
		step: 'Build the installers',
		silent: 'the Windows installer suite printed no result the check can read',
	},
	desktopBuildMacos: {
		label: 'Desktop build on macOS',
		workflow: 'desktop',
		job: 'Desktop on macOS',
		step: 'Build the installers',
		silent: 'the macOS installer suite printed no result the check can read',
	},
};

/**
 * Each exit row and where its row says it runs. E1 to E14 are the "Job" column of
 * endpoints/loam/docs/phases/2-scope-projects/spec.md, section 15; D1 to D10 are the "Job" column of
 * endpoints/loam/docs/phases/2-documents/spec.md, section 14. Change a row here only with its spec row.
 */
export const ROWS = [
	{ row: 'E1', in: ['chromium'] },
	// "`loam` job's "Bundle budget" step; Chromium; `loam` job's "AFD's lean path" step for `entry-points.test.ts`"
	{ row: 'E2', in: ['budget', 'chromium', 'lean'] },
	{ row: 'E3', in: ['chromium'] },
	{ row: 'E4', in: ['units', 'chromium'] },
	// "Units: `kernel/src/mcp-scope.test.ts`"
	{ row: 'E5', in: ['units'] },
	{ row: 'E6', in: ['mounted'] },
	{ row: 'E7', in: ['units', 'chromium'] },
	{ row: 'E8', in: ['units', 'chromium'] },
	{ row: 'E9', in: ['chromium'] },
	{ row: 'E10', in: ['units', 'chromium'] },
	// "Units; `loam` job's "AFD's lean path" step for `scripts/plugin-manifest.test.mjs`"
	{ row: 'E11', in: ['units', 'lean'] },
	{ row: 'E12', in: ['chromium'] },
	// Phases 0's and 1's exit tests, titled `P2-E13: E<n>:` over their own labels.
	{ row: 'E13', in: ['chromium', 'mounted', 'units'] },
	// "The exit step": this check itself.
	{ row: 'E14', in: [] },
	{ row: 'D1', in: ['chromium'] },
	{ row: 'D2', in: ['chromium', 'units'] },
	{ row: 'D3', in: ['units'] },
	{ row: 'D4', in: ['units'] },
	// "Units; Chromium", and the seeded walk, which left the Chromium step for a job of its own after the
	// specification was written.
	{ row: 'D5', in: ['units', 'chromium', 'walk'] },
	{ row: 'D6', in: ['units', 'chromium'] },
	{ row: 'D7', in: ['chromium'] },
	{ row: 'D8', in: ['chromium'] },
	{ row: 'D9', in: ['units', 'chromium'] },
	{ row: 'D10', in: ['chromium', 'units'] },
];

/**
 * Phase 3's exit rows: section 18 of endpoints/loam/docs/phases/3-identity/spec.md, by its "Place" column.
 * E12 reuses phase 2's rows and minimums (`reuse`); E16 is this check. Change a row here only with its spec
 * row. The hosted part, step 10's, is {@link P3_HOSTED_ROWS}.
 */
export const P3_ROWS = [
	{ row: 'E1', in: ['chromium', 'units'] },
	{ row: 'E2', in: ['units', 'chromium'] },
	{ row: 'E3', in: ['chromium'] },
	{ row: 'E4', in: ['units', 'chromium'] },
	{ row: 'E5', in: ['chromium', 'units'] },
	{ row: 'E6', in: ['units', 'chromium'] },
	{ row: 'E7', in: ['chromium', 'units'] },
	// "Units (`identity/src/mcp-identity.test.ts`)", through a test-only handler: every unit, and that file's own.
	{ row: 'E8', in: ['units', 'handler'] },
	{ row: 'E9', in: ['identity'] },
	{ row: 'E10', in: ['budget', 'chromium'] },
	{ row: 'E11', in: ['chromium'] },
	// "Phase 2's places and minimums": every row of ROWS, with no `P3-E12:` title.
	{ row: 'E12', in: [], reuse: 2 },
	{ row: 'E13', in: ['units'] },
	{ row: 'E14', in: ['chromium', 'units'] },
	{ row: 'E15', in: ['chromium', 'units'] },
	// "The exit step": this check itself.
	{ row: 'E16', in: [] },
	{ row: 'E17', in: ['chromium', 'units'] },
	{ row: 'E18', in: ['chromium', 'units'] },
	{ row: 'E19', in: ['units', 'chromium'] },
	{ row: 'E20', in: ['chromium', 'units'] },
];

/**
 * Phase 3's hosted part (step 10): section 18's `P3-H` rows, and E8's "Hosted", the two cases step 7 left to the
 * server, each in the hosted criterion's step. Read only when phase 3 is checked as itself (`ownRows`).
 */
export const P3_HOSTED_ROWS = [
	{ row: 'E8', in: ['hosted'] },
	{ row: 'H1', in: ['hosted'] },
	{ row: 'H2', in: ['hosted'] },
	{ row: 'H3', in: ['hosted'] },
	{ row: 'H4', in: ['hosted'] },
	{ row: 'H5', in: ['hosted'] },
];

/** The two ceilings E2 names, as the budget script prints their rows. */
export const BUDGET_ROWS = [
	{ label: 'JavaScript, minified', ceiling: 300_000 },
	{ label: 'JavaScript, gzip', ceiling: 91_000 },
];

/**
 * The rows of phase 3's section 13, by the start of the label the budget script prints: first paint's two,
 * then each chunk row the section names. Under D115 a ceiling is whatever the script holds, so none is a
 * figure here. E12's P2-E2 reads the first two the same way.
 */
export const P3_BUDGET_ROWS = [
	'JavaScript, minified',
	'JavaScript, gzip',
	'@lushly-dev/loam-kernel alone',
	"The kernel's `late` chunk",
	"The kernel's `late-identity` chunk",
	'The `auth` chunk',
	'The `sign-in` chunk',
	'The `account-menu` chunk',
	'The `account` chunk',
	"The kernel's `apps` chunks",
	"The chrome's `surfaces` chunk",
];

/**
 * Phase 4's exit rows: section 19 of endpoints/loam/docs/phases/4-settings/spec.md, by its "Place" column.
 * E11 is withdrawn (menus are deferred); E14 reuses phase 3's local rows, which reuse phase 2's (`reuse`);
 * E16 is `scenarios.test.ts` in Units, then this check. Change a row here only with its spec row.
 */
export const P4_ROWS = [
	{ row: 'E1', in: ['chromium', 'units'] },
	{ row: 'E2', in: ['units'] },
	{ row: 'E3', in: ['units', 'chromium'] },
	{ row: 'E4', in: ['units', 'chromium'] },
	{ row: 'E5', in: ['chromium', 'units'] },
	{ row: 'E6', in: ['chromium', 'units'] },
	{ row: 'E7', in: ['chromium', 'units'] },
	{ row: 'E8', in: ['chromium', 'units'] },
	{ row: 'E9', in: ['chromium', 'units'] },
	{ row: 'E10', in: ['chromium', 'units'] },
	// "Withdrawn": menus are deferred (section 9, D127), so the row has no place and no title.
	{ row: 'E11', in: [], withdrawn: true },
	{ row: 'E12', in: ['budget', 'chromium'] },
	{ row: 'E13', in: ['chromium'] },
	// "Earlier phases' places": phase 3's local rows, whose E12 is phase 2's, each at its own minimums.
	{ row: 'E14', in: [], reuse: 3 },
	{ row: 'E15', in: ['units'] },
	// "Units; the exit step": the scenario runner's titles, then this check.
	{ row: 'E16', in: ['units'] },
	{ row: 'E17', in: ['units'] },
];

/**
 * The rows of phase 4's section 14, by the start of the label the budget script prints: first paint's two, then
 * each chunk row the section names. Under D115, as phase 3's: printed once, at or under its own ceiling.
 */
export const P4_BUDGET_ROWS = [
	'JavaScript, minified',
	'JavaScript, gzip',
	"The kernel's `late` chunk",
	"The kernel's `late-settings` chunk",
	'The `settings` chunk',
	"The chrome's `inbox` chunk",
	"The chrome's `overlays` chunk",
	"The kernel's `apps` chunks",
];

/**
 * Milestone M1's rows: section 19 of endpoints/loam/docs/phases/6-hosts/spec.md, by its "Place" column, for
 * the rows 5.3 lists. E6 is M4's and every `P6-H` row past H8 M2's or M4's. E8 is this check. Change a row
 * here only with its spec row.
 */
export const P6_M1_ROWS = [
	// "Units" is two steps since D162: `loam-host`'s suites run in the hosted job, every other package's in the
	// `loam` job. Each row names the halves its test files are in, so a half that drops its suites fails.
	{ row: 'E1', in: ['units', 'hostUnits'] },
	{ row: 'E2', in: ['hostUnits'] },
	{ row: 'E3', in: ['units', 'hostUnits'] },
	{ row: 'E4', in: ['units'] },
	{ row: 'E5', in: ['units', 'hostUnits'] },
	{ row: 'E7', in: ['host'] },
	// "The exit step": this check itself, with `--milestone m1`.
	{ row: 'E8', in: [] },
	// "Budget; Chromium; Hosted".
	{ row: 'E9', in: ['budget', 'chromium', 'hosted'] },
	{ row: 'H1', in: ['hosted'] },
	{ row: 'H2', in: ['hosted'] },
	{ row: 'H3', in: ['hosted'] },
	{ row: 'H4', in: ['hosted'] },
	{ row: 'H5', in: ['hosted'] },
	{ row: 'H6', in: ['hosted'] },
	{ row: 'H7', in: ['hosted'] },
	{ row: 'H8', in: ['hosted'] },
];

/**
 * Phase 6's post-M1 exit rows (step 13): section 19 of endpoints/loam/docs/phases/6-hosts/spec.md for M2
 * (`H9`, `H10`, `M1`), M3 (`D1` to `D8`), M4 (`E6`, `H11`, `I1`), and the cross-phase hosted copilot row (`X1`).
 * Change a row here only with its spec row.
 */
export const P6_EXIT_ROWS = [
	{ row: 'E6', in: ['hostUnits'] },
	{ row: 'H9', in: ['production'] },
	{ row: 'H10', in: ['production'] },
	{ row: 'H11', in: ['hosted'] },
	{ row: 'M1', in: ['hostedMounted'] },
	{ row: 'I1', in: ['image'] },
	{ row: 'D1', in: ['desktopLinux', 'desktopWindows'] },
	{ row: 'D2', in: ['desktopLinux', 'desktopWindows'] },
	{ row: 'D3', in: ['desktopLinux', 'desktopWindows'] },
	{ row: 'D4', in: ['desktopLinux', 'desktopWindows', 'desktopMacos'] },
	{ row: 'D5', in: ['desktopBuildLinux', 'desktopBuildWindows', 'desktopBuildMacos'] },
	{ row: 'D6', in: ['desktopLinux', 'desktopWindows', 'desktopMacos'] },
	{ row: 'D7', in: ['desktopLinux', 'desktopWindows', 'desktopMacos'] },
	{
		row: 'D8',
		in: [
			'desktopLinux',
			'desktopWindows',
			'desktopStoreLinux',
			'desktopStoreWindows',
			'desktopStoreMacos',
		],
	},
	{ row: 'X1', in: ['hosted'] },
];

/**
 * Section 14's browser rows, which P6-E9 names for M1, by the start of the label the budget script prints: first
 * paint's two, `late`, `late-hosted`, and the projection validator's chunk, which is the kernel's `apps` chunks
 * (step 3's measurement). Under D115, as phase 3's: printed once, at or under its own ceiling.
 */
export const P6_BUDGET_ROWS = [
	'JavaScript, minified',
	'JavaScript, gzip',
	"The kernel's `late` chunk",
	"The kernel's `late-hosted` chunk",
	"The kernel's `apps` chunks",
];

/** Section 14's full browser rows for phase 6's exit (`--phase 6`), adding M3's three desktop chunks. */
export const P6_EXIT_BUDGET_ROWS = [
	...P6_BUDGET_ROWS,
	"The desktop's `inbound` chunk",
	"The desktop's `desktop-store` chunk",
	"The desktop's `desktop-move` chunk",
];

/**
 * Milestone A's rows: section 18 of endpoints/loam/docs/phases/5-copilot/spec.md, by its Place column. Change a
 * row here only with its spec row.
 */
export const P5_A_ROWS = [
	{ row: 'A1', in: ['kernelUnits', 'chromium', 'desktopLinux', 'desktopWindows'] },
	// "Chromium, WebView2, WebKitGTK": the unit titles of P5-A2 (the CLI's, the copilot's, `loam-host`'s in the
	// hosted job) are read by condition 3 and counted in no place.
	{ row: 'A2', in: ['chromium', 'desktopLinux', 'desktopWindows'] },
	// "Desktop": the desktop suite, both jobs; the Rust host's own tests are `cargo test`, with no title read.
	{ row: 'A3', in: ['desktopLinux', 'desktopWindows'] },
	{ row: 'A4', in: ['kernelUnits', 'chromium'] },
	{ row: 'A5', in: ['kernelUnits'] },
	{ row: 'A6', in: ['kernelUnits', 'desktopLinux', 'desktopWindows'] },
	{ row: 'A7', in: ['kernelUnits'] },
	{ row: 'A8', in: ['chromium', 'desktopLinux', 'desktopWindows'] },
	{ row: 'A9', in: ['desktopLinux', 'desktopWindows'] },
];

/**
 * Milestone B's rows: section 18 of endpoints/loam/docs/phases/5-copilot/spec.md (`P5-B1` to `P5-B10`; `P5-B-opt`
 * is excluded per D149). Change a row here only with its spec row.
 */
export const P5_B_ROWS = [
	{ row: 'B1', in: ['kernelUnits', 'manifestUnits'] },
	{ row: 'B2', in: ['kernelUnits', 'chromium'] },
	{ row: 'B3', in: ['kernelUnits', 'chromium'] },
	{ row: 'B4', in: ['kernelUnits', 'chromium'] },
	{ row: 'B5', in: ['kernelUnits', 'manifestUnits', 'chromium'] },
	{ row: 'B6', in: ['kernelUnits', 'chromium'] },
	{ row: 'B7', in: ['cliUnits', 'manifestUnits', 'kernelUnits'] },
	{ row: 'B8', in: ['consoleUnits', 'kernelUnits', 'chromium', 'desktopLinux', 'desktopWindows'] },
	{ row: 'B9', in: ['healthPlugin', 'healthPluginBrowser'] },
	{ row: 'B10', in: ['kernelUnits', 'chromium'] },
];

/**
 * Milestone C's rows: section 18 of endpoints/loam/docs/phases/5-copilot/spec.md (`P5-C1` to `P5-C6`, plus
 * `P6-X1`, the hosted copilot end-to-end row shared with phase 6's step 13). Change a row here only with its
 * spec row.
 */
export const P5_C_ROWS = [
	{ row: 'C1', in: ['kernelUnits', 'hostUnits'] },
	{ row: 'C2', in: ['kernelUnits', 'hostUnits'] },
	{ row: 'C3', in: ['hostUnits', 'identityUnits'] },
	{ row: 'C4', in: ['manifestUnits', 'cliUnits', 'hostUnits'] },
	{ row: 'C5', in: ['hostUnits', 'webUnits'] },
	{ row: 'C6', in: ['hostUnits', 'identityUnits', 'kernelUnits'] },
	// Phase 6's cross-phase hosted copilot row (`P6-X1`), read in the hosted criterion step under prefix `'P6'`.
	{ row: 'X1', prefix: 'P6', in: ['hosted'] },
];

/**
 * Section 16's `budget` rows, by the start of the label the budget script prints: first paint's two, which the
 * section keeps, then the copilot's panel and its runtime per provider kind. Under D115, as phase 6's.
 */
export const P5_BUDGET_ROWS = [
	'JavaScript, minified',
	'JavaScript, gzip',
	'The `copilot-panel` chunk',
	'The copilot runtime for `anthropic` and `test`, gzip',
	'The copilot runtime for the OpenAI kinds',
];

/**
 * Phase 7's rows: section 19 of endpoints/loam/docs/phases/7-builder/spec.md, by its Place column. "Units" is both
 * halves since D162, the `loam` job's unit step and `loam-host`'s in the hosted job, each named where its row has
 * titles; P7-A5's adds the step its timing runs in. "Browsers" is Chromium, and Firefox and WebKit where the row says
 * all three engines or its tests run there; "Desktop" the desktop workflow's three jobs; "Hosted" the hosted
 * criterion. A row's scenarios run in the unit step (`kernel/src/scenarios.test.ts`), titled with their rows. Change a
 * row here only with its spec row.
 */
export const P7_ROWS = [
	{ row: 'A1', in: ['units'] },
	// "Browsers, all three engines": the renderer's own suite in each; its units (P7-A2's `app-kit-list`) in the unit step.
	{ row: 'A2', in: ['units', 'chromium', 'firefox', 'webkit'] },
	{
		row: 'A3',
		in: [
			'units',
			'hostUnits',
			'chromium',
			'firefox',
			'webkit',
			'desktopLinux',
			'desktopWindows',
			'desktopMacos',
		],
	},
	{ row: 'A4', in: ['units', 'hostUnits', 'chromium', 'firefox', 'webkit'] },
	{ row: 'A5', in: ['units', 'p7a5Timing'] },
	{ row: 'A6', in: ['units', 'chromium'] },
	{ row: 'A7', in: ['units'] },
	{ row: 'A8', in: ['units'] },
	{ row: 'A9', in: ['units'] },
	{ row: 'B1', in: ['units', 'hostUnits', 'hosted'] },
	{ row: 'B2', in: ['units', 'hostUnits'] },
	{ row: 'B3', in: ['units', 'hosted'] },
	{ row: 'B4', in: ['units', 'hosted'] },
	{ row: 'C1', in: ['units', 'chromium'] },
	{ row: 'C2', in: ['units', 'hostUnits', 'chromium', 'hosted'] },
	{ row: 'C3', in: ['units', 'hostUnits'] },
];

/**
 * Section 14's rows, by the start of the label the budget script prints: first paint's two, which 14.1 keeps, then
 * each row phase 7 added (14.2, and the amendments 14.4 to 14.18). Under D115, as phase 6's.
 */
export const P7_BUDGET_ROWS = [
	'JavaScript, minified',
	'JavaScript, gzip',
	"The renderer frame's `bootstrap.js`, minified",
	"The renderer frame's `kit.js`, the 18 Violet elements",
	"The chrome's `worker` chunk",
	"The chrome's `builder` chunk",
	"The builder stage's `stage-export` and `preview-surface` chunks",
	"The builder's `stage-team` chunk",
	"The kernel's `copilot-builder` chunks",
	"The kernel's `app-events` chunk",
	"The kernel's `kit-content` chunk",
	"The chrome's `kit-editors` chunk",
	"The kernel's `automation-wiring` and `-executor` chunks",
	"The chrome's `automations` chunk",
];

/**
 * Phase 8's rows: section 6.1 of endpoints/loam/docs/phases/8-guides/spec.md, by its Place column. "Units" is both
 * halves, the `loam` job's unit step and `loam-host`'s in the hosted job, each named where its row has titles;
 * "Chromium" the Chromium suite; "Hosted" the hosted criterion; "Desktop" the desktop workflow's Linux and Windows
 * jobs, where the desktop suite runs (macOS runs only the WKWebView barrier). `ci.yml`'s part of P8-S1 and P8-C2
 * (`scripts/affected.test.mjs`, `pnpm check:boundaries`) is read as its jobs' conclusions, as every phase reads
 * `ci.yml`. Change a row here only with its spec row.
 */
export const P8_ROWS = [
	{ row: 'G1', in: ['units'] },
	{ row: 'G2', in: ['units'] },
	{ row: 'G3', in: ['units', 'chromium'] },
	{ row: 'G4', in: ['chromium'] },
	{ row: 'S1', in: ['units'] },
	{ row: 'S2', in: ['units', 'hostUnits', 'hosted'] },
	{ row: 'S3', in: ['units', 'desktopLinux', 'desktopWindows'] },
	{ row: 'C1', in: ['desktopLinux', 'desktopWindows'] },
	{ row: 'C2', in: ['units'] },
];

/**
 * Section 7's rows: phase 7's (section 14 of its specification, first paint and the builder's chunks among them),
 * then the desktop's `inbound` chunk and phase 8's lazy `inbound-skills` chunk (7.1). Under D115, as phase 7's.
 */
export const P8_BUDGET_ROWS = [
	...P7_BUDGET_ROWS,
	"The desktop's `inbound` chunk and its imports",
	"The desktop's lazy `inbound-skills` chunk",
];

/** The committed minimum count of passing titles for each row and place (see the file's `about`). */
export const MINIMUMS_FILE = 'loam-exit-check.minimums.json';
/** Phase 3's, in the same shape; E12 reads phase 2's file. */
export const P3_MINIMUMS_FILE = 'loam-exit-check.p3.minimums.json';
/** Phase 4's, in the same shape; E14 reads phase 3's file, and through it phase 2's. */
export const P4_MINIMUMS_FILE = 'loam-exit-check.p4.minimums.json';
/** Phase 6's, one object per milestone under `minimums`: `{ "minimums": { "m1": { "E1": { "units": n } } } }`. */
export const P6_MINIMUMS_FILE = 'loam-exit-check.p6.minimums.json';
/** Phase 5's, in phase 6's shape, by milestone: `{ "minimums": { "a": { "A1": { "kernelUnits": n } } } }`. */
export const P5_MINIMUMS_FILE = 'loam-exit-check.p5.minimums.json';
/** Phase 7's, in phase 6's shape, by milestone: `{ "minimums": { "a": { "A1": { "units": n } } } }`. */
export const P7_MINIMUMS_FILE = 'loam-exit-check.p7.minimums.json';
/** Phase 8's, in phase 4's shape, one object for the whole exit: `{ "minimums": { "G1": { "units": n } } }`. */
export const P8_MINIMUMS_FILE = 'loam-exit-check.p8.minimums.json';

/**
 * Each phase the check reads, by its number: its title prefix, its rows, its minimums file, and its budget.
 * A phase with `budgetRows` reads them under D115 (`readBudgetWithin`); phase 2 holds its own figures
 * (`readBudget`) when checked as itself, and D115's first-paint rows when another phase reuses it. A row with
 * `reuse: <n>` is phase n's whole check, nested under it; `line` is what a row with no place prints. Phase 6's
 * milestones are entries of their own, `'6-<milestone>'`, whose minimums are `minimumsKey`'s object in the file.
 */
export const PHASES = {
	2: { prefix: 'P2', rows: ROWS, minimumsFile: MINIMUMS_FILE, line: {} },
	3: {
		prefix: 'P3',
		rows: P3_ROWS,
		// Step 10's hosted part: read when phase 3 is checked as itself, never when another phase reuses its local rows.
		ownRows: P3_HOSTED_ROWS,
		minimumsFile: P3_MINIMUMS_FILE,
		budgetRows: P3_BUDGET_ROWS,
		line: { E16: 'this check, the local part' },
		ownLine: { E16: 'this check, both parts' },
	},
	4: {
		prefix: 'P4',
		rows: P4_ROWS,
		minimumsFile: P4_MINIMUMS_FILE,
		budgetRows: P4_BUDGET_ROWS,
		line: { E11: 'withdrawn, menus are deferred (section 9)' },
	},
	'6-m1': {
		prefix: 'P6',
		rows: P6_M1_ROWS,
		minimumsFile: P6_MINIMUMS_FILE,
		minimumsKey: 'm1',
		budgetRows: P6_BUDGET_ROWS,
		line: { E8: 'this check, milestone m1' },
	},
	// Phase 6 exit (step 13): M1 and post-M1 rows across loam, ci and desktop, section 14's full browser budget,
	// and P6-E8 reusing phase 3's full rows (local and hosted, and through P3-E12 phase 2 and phases 0-1).
	6: {
		prefix: 'P6',
		rows: [
			...P6_M1_ROWS.map((entry) =>
				entry.row === 'E8' ? { ...entry, reuse: 3, includeOwn: true } : entry
			),
			...P6_EXIT_ROWS,
		],
		minimumsFile: P6_MINIMUMS_FILE,
		milestoneKeys: { m1: P6_M1_ROWS, exit: P6_EXIT_ROWS },
		budgetRows: P6_EXIT_BUDGET_ROWS,
		desktop: true,
		line: {},
	},
	// Milestone A reads the desktop run too (`desktop`), and section 16's budget though no row names it
	// (`budgetLine`, the report's and each problem's label for it).
	'5-a': {
		prefix: 'P5',
		rows: P5_A_ROWS,
		minimumsFile: P5_MINIMUMS_FILE,
		minimumsKey: 'a',
		budgetRows: P5_BUDGET_ROWS,
		budgetLine: "Section 16's bundle rows",
		desktop: true,
		line: {},
	},
	// Milestone B reads the desktop and plugins runs too (`desktop`, `plugins`), with P5-B-opt excluded (D149).
	'5-b': {
		prefix: 'P5',
		rows: P5_B_ROWS,
		minimumsFile: P5_MINIMUMS_FILE,
		minimumsKey: 'b',
		budgetRows: P5_BUDGET_ROWS,
		budgetLine: "Section 16's bundle rows",
		desktop: true,
		plugins: true,
		line: {},
	},
	// Milestone C reads loam and ci runs alone (2 ids): P5-C1 to P5-C6 and P6-X1.
	'5-c': {
		prefix: 'P5',
		rows: P5_C_ROWS,
		minimumsFile: P5_MINIMUMS_FILE,
		minimumsKey: 'c',
		budgetRows: P5_BUDGET_ROWS,
		budgetLine: "Section 16's bundle rows",
		line: {},
	},
	// Phase 5 exit (step 18): milestones A, B and C together across all four runs.
	5: {
		prefix: 'P5',
		rows: [...P5_A_ROWS, ...P5_B_ROWS, ...P5_C_ROWS],
		minimumsFile: P5_MINIMUMS_FILE,
		milestoneKeys: { a: P5_A_ROWS, b: P5_B_ROWS, c: P5_C_ROWS },
		budgetRows: P5_BUDGET_ROWS,
		budgetLine: "Section 16's bundle rows",
		desktop: true,
		plugins: true,
		line: {},
	},
	// Phase 7 exit (step 18): section 19's rows across the loam, ci and desktop runs, and section 14's bundle rows,
	// though no row's place names the budget (`budgetLine`). Its minimums are kept by milestone, as section 1 has them.
	7: {
		prefix: 'P7',
		rows: P7_ROWS,
		minimumsFile: P7_MINIMUMS_FILE,
		milestoneKeys: {
			a: P7_ROWS.filter(({ row }) => row.startsWith('A')),
			b: P7_ROWS.filter(({ row }) => row.startsWith('B')),
			c: P7_ROWS.filter(({ row }) => row.startsWith('C')),
		},
		budgetRows: P7_BUDGET_ROWS,
		budgetLine: "Section 14's bundle rows",
		desktop: true,
		// Its runs postdate #902's shards, so a run with the Chromium suite in one job is refused.
		shardsOnly: true,
		line: {},
	},
	// Phase 8 exit (step 6): section 6.1's rows across the loam, ci and desktop runs, and section 7's bundle rows,
	// though no row's place names the budget (`budgetLine`).
	8: {
		prefix: 'P8',
		rows: P8_ROWS,
		minimumsFile: P8_MINIMUMS_FILE,
		budgetRows: P8_BUDGET_ROWS,
		budgetLine: "Section 7's bundle rows",
		desktop: true,
		shardsOnly: true,
		line: {},
	},
};

/** Each phase's milestones the check has rows for. */
export const PHASE_MILESTONES = { 5: ['a', 'b', 'c'], 6: ['m1'] };
