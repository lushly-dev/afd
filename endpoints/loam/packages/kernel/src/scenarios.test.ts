/**
 * Loam's scenario runner in the kernel's units (phase 4 specification, Jobs and scenarios; phase 5 specification, the
 * same and P5-A1). Each file tagged `loam-runner` runs on a fresh seed from `kernel/scenarios/seeds.ts` (`seed:<name>`,
 * default its phase's: `p4-base` or `p5-base`). Each phase's files stay in its `docs/phases/<phase>/scenarios/`, where
 * phase 5's step 1 left its own, and run from there as their commands are built. The runner and its directives are
 * `kernel/scenarios/runner.ts`, which Chromium's and the desktop's runners share; here its host is the seed's kernel in
 * this process, and `[caller: <instance>, inactive]` opens `console`, the seed's plain app.
 *
 * A file runs once its commands exist: {@link RUNS} names the step that makes each pending file runnable, and a file in
 * neither list fails, so none is skipped by accident.
 */

import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { readDirectives } from '../scenarios/directives.js';
import { MODEL_SCRIPTS } from '../scenarios/model-scripts.js';
import { GROCERIES, P7_OWNER, P7_SEEDS } from '../scenarios/p7-drafts.js';
import {
	namesTagged,
	readScenario,
	runScenario,
	type ScenarioHost,
	scenarioNames,
	seedOf,
} from '../scenarios/runner.js';
import { P4_PERSON, P4_PROJECTS, P4_SEED, SEEDS, type SeededKernel } from '../scenarios/seeds.js';
import { whenAutomationsIdle } from './automations/automation-commands.js';
import type { LoamKernel } from './types.js';

const PHASE_3 = fileURLToPath(
	new URL('../../../docs/phases/3-identity/scenarios/', import.meta.url)
);
const PHASE_4 = fileURLToPath(
	new URL('../../../docs/phases/4-settings/scenarios/', import.meta.url)
);
const PHASE_5 = fileURLToPath(
	new URL('../../../docs/phases/5-copilot/scenarios/', import.meta.url)
);
const PHASE_7 = fileURLToPath(
	new URL('../../../docs/phases/7-builder/scenarios/', import.meta.url)
);
const PHASE_7_B = `${PHASE_7}milestone-b/`;
const PHASE_7_C = `${PHASE_7}milestone-c/`;
const MAIL_F8 = fileURLToPath(
	new URL('../../../plugins/mail/docs/tasks/scenarios/', import.meta.url)
);
const MENUS = fileURLToPath(new URL('../../../docs/menus/scenarios/', import.meta.url));

/**
 * Phase 4's files, by the step that makes each runnable (its section 20). Step 1 built the settings core and
 * `p4-base`; step 2 the settings section, the palette's setting rows, hello's sections and `p4-base`'s apps, so the
 * three settings jobs run; step 5 the inbox and hello's guest book, so its two jobs run; step 8 autonomy, with the
 * second app's reset command, so the three autonomy jobs run; step 6 confirmations, with the reset command's
 * `confirm_prompt`, and the palette's input prompt, so their two jobs run; step 10 the limits, with step 5 merged, so
 * `limit-refuses-call` runs; step 7 the keybindings, so `rebind-a-chord` runs; step 9 the experiments, with hello's
 * `hello.inspector-v2`, so both experiment jobs run. Every phase 4 file runs.
 */
const RUNS_4: Readonly<Record<string, string>> = Object.freeze({
	'setting-per-project': 'now',
	'setting-from-palette': 'now',
	'agent-changes-setting': 'now',
	'autonomy-per-command': 'now',
	'know-my-mode': 'now',
	'owner-ceiling': 'now',
	'opt-into-experiment': 'now',
	'workspace-experiment-opt-out': 'now',
	'decline-confirmation': 'now',
	'palette-prompts-for-input': 'now',
	'inbox-action': 'now',
	'agent-leaves-notice': 'now',
	'rebind-a-chord': 'now',
	'reserved-keys': 'now',
	// Its steps push notices against the fixed rate of `notification-push`, step 5's, which has merged; step 10's own
	// limits are P4-E10's units and Chromium (`late/limits.test.ts`, `web/test/browser/limits.test.ts`).
	'limit-refuses-call': 'now',
});

/**
 * Phase 3's files: it exited before its jobs were written as files, so each is a later change's. #2781 wrote
 * `sponsor-withdraws-agent` with `agent-member-withdraw`, on `p4-base`, a local workspace whose one person is an owner.
 * #2784's `narrow-connected-agent` needs a hosted provider with a connected agent, which no seed holds: it is not tagged
 * `loam-runner`, and `identity/src/mcp-identity.test.ts` (P3-E8) runs its steps against a real provider.
 */
const RUNS_3: Readonly<Record<string, string>> = Object.freeze({
	'sponsor-withdraws-agent': 'now',
	'narrow-connected-agent': 'P3-E8, identity/src/mcp-identity.test.ts',
	'export-account':
		'D184, identity/src/account-lifecycle.test.ts & host/src/account-lifecycle.test.ts',
	'delete-account':
		'D184, identity/src/account-lifecycle.test.ts & host/src/account-lifecycle.test.ts',
});

/**
 * Phase 5's files, by the step that makes each runnable: step 1 ran 6 and 8; step 3 enforcement, the suggestion records
 * and `p5-base`'s apps and rows, so 1 and 5 run; step 4 2 and 7; step 5 3 and 9. The rest wait for the commands, fixtures and taint their steps build
 * (the specification's section 19).
 */
const RUNS: Readonly<Record<string, string>> = Object.freeze({
	'stop-the-copilot': 'now',
	'no-model-configured': 'now',
	'copilot-drives-shell': 'now',
	'copilot-suggests-only': 'now',
	// Step 4's: mailfix mounted, labels and taint, and mounted tools listed.
	'approval-health': 'now',
	'mail-cannot-act-elsewhere': 'now',
	// Step 5's: mounted approvals, with the send's preview and the shell as mailfix's approver.
	'approve-mail-send': 'now',
	'person-sends-mail': 'now',
	// Step 6's: fresh-context units.
	'reply-set-fresh-context': 'now',
	// Step 10's (milestone B, P5-B4): native calls grants and `event-list`, then `shell-open` in its third part.
	'app-call-needs-grant': 'now',
	'events-since-cursor': 'now',
	'plugin-catches-up-from-engine': 'now',
	'open-what-was-asked': 'now',
	// Step 11a's (milestone B, P5-B5): confirmation groups (plan approval).
	'confirmation-group-answer': 'now',
	// Step 11b's (milestone B, P5-B5): specialists runtime, copilot-delegate, taint & agent-member checks.
	'specialist-delegation-budget': 'now',
	// Step 12's (milestone B, P5-B7): deployer-installed agent packs, pack-list/pack-get, candidate connectors & pack specialist delegation.
	'agent-pack-loads': 'now',
	// Step 14's (milestone B, P5-B10): durable runs, run-list/run-get/run-share/run-stop.
	'run-list-share-stop': 'now',
});

/**
 * Phase 7's files, by the step that makes each runnable (its section 20). Step 1 wrote the seeds' content
 * (`kernel/scenarios/p7-drafts.ts`) and the scripts; nothing of the builder exists yet, so every file waits. A file
 * moves to `'now'` in the step its row names, which registers its seed in `seeds.ts` if it is not there yet.
 */
const RUNS_7: Readonly<Record<string, string>> = Object.freeze({
	// Step 6: worker apps, `app-preview`, `app-draft-log-list` and the `[copy: preview]` directive.
	'draft-cannot-leave': 'now',
	'draft-checked-before-run': 'now',
	'draft-on-console': 'now',
	// Step 8: versions, publish to self and usage.
	'publish-to-self': 'now',
	'usage-by-surface': 'now',
	// Step 9: the builder profile, whose session plays `build-pantry`.
	'describe-an-app': 'now',
	// Step 10: export and import, after step 8's `app-publish` for its first version.
	'export-and-import': 'now',
});

/**
 * Milestone B's three (steps 11 to 13, after B0), on `p7-team` and its overlays, with the `[person: <name>]`
 * directive: team publication and approval in step 11, install in 12, revocation in 13.
 */
const RUNS_7_B: Readonly<Record<string, string>> = Object.freeze({
	'team-publish-approved': 'now',
	'install-a-team-app': 'now',
	'revoke-a-version': 'now',
});

/** Milestone C's three (steps 14 to 17, after C0). */
const RUNS_7_C: Readonly<Record<string, string>> = Object.freeze({
	// Step 15: the document type kit, on `p7-doctype`.
	'declared-document-type': 'now',
	// Step 16: automations, on `p7-events`.
	'automation-runs': 'now',
	// Step 17: affordance grading, on `p7-affordance` with the test provider playing `grade-groceries` (13.3).
	'affordance-graded': 'now',
});

/** Mail F8's scenarios (tasks/spec.md §12.1–§12.2): all 8 non-hosted run on `f8-base`; `another-person-cannot-read` runs on `f8-hosted` (F8d). */
const RUNS_F8: Readonly<Record<string, string>> = Object.freeze({
	'follow-a-long-sync': 'now',
	'still-running-after-reload': 'now',
	'cancel-a-long-sync': 'now',
	'agent-resumes-by-id': 'now',
	'my-tasks-stay-mine': 'now',
	'only-what-can-be-a-task': 'now',
	'finished-while-away': 'now',
	'an-unreadable-task-says-so': 'now',
	'another-person-cannot-read': 'now',
});
/** Phase 7's milestone A slice (P7-A6): the files tagged `slice`. */
const P7_SLICE_JOBS = [
	'describe-an-app',
	'draft-cannot-leave',
	'draft-checked-before-run',
	'draft-on-console',
	'publish-to-self',
];

/** Milestone B's jobs, 10 to 17 (the specification's section 18): each file's run claims its exit row. */
const MILESTONE_B_ROWS: Readonly<Record<string, string>> = Object.freeze({
	'app-call-needs-grant': 'P5-B4: ',
	'events-since-cursor': 'P5-B4: ',
	'open-what-was-asked': 'P5-B4: ',
	'plugin-catches-up-from-engine': 'P5-B4: ',
	'confirmation-group-answer': 'P5-B5: ',
	'specialist-delegation-budget': 'P5-B5: ',
	'agent-pack-loads': 'P5-B7: ',
	'run-list-share-stop': 'P5-B10: ',
});

/** Milestone A's jobs (the specification's "The slice"), the files tagged `slice`: P5-A1's, in every place it names. */
const SLICE_JOBS = [
	'approval-health',
	'approve-mail-send',
	'copilot-drives-shell',
	'copilot-suggests-only',
	'mail-cannot-act-elsewhere',
	'no-model-configured',
	'person-sends-mail',
	'reply-set-fresh-context',
	'stop-the-copilot',
];

async function runFile(
	directory: string,
	file: string,
	fallback: string
): Promise<{ passed: boolean; detail: string }> {
	const scenario = readScenario(directory, file);
	const make = SEEDS[seedOf(scenario, fallback)];
	if (!make) throw new Error(`${file}: no seed '${seedOf(scenario, fallback)}'`);
	seeded = await make();
	const { kernel } = seeded;
	if (scenario.job === 'reserved-keys') kernel.bindShellKeys?.(() => true);
	const options = (scope?: { workspace: 'personal'; project: string }) => (scope ? { scope } : {});
	const hostOver = (getKernel: () => LoamKernel): ScenarioHost => ({
		inactiveApp: 'console',
		call: (command, input, scope) => getKernel().call(command, input, options(scope)),
		agent: (command, input, scope) => getKernel().agent.call(command, input, options(scope)),
		copy: (command, input, scope) =>
			getKernel().call(command, input, { ...options(scope), copy: 'preview' }),
		port(instance, command, input, scope) {
			const port = getKernel().appPort(instance);
			return (
				scope ? port.surface({ scope }).call(command, input) : port.call(command, input)
			) as Promise<CommandResult<unknown>>;
		},
	});
	const person = seeded.person?.bind(seeded);
	const currentSeed = seeded;
	const sharedControls = (): Pick<ScenarioHost, 'reload' | 'restart' | 'setClock'> => ({
		...(currentSeed.reload ? { reload: () => currentSeed.reload?.() as Promise<void> } : {}),
		...(currentSeed.restart
			? { restart: (inst: string) => currentSeed.restart?.(inst) as Promise<void> }
			: {}),
		...(currentSeed.setClock
			? {
					setClock: (ms: number) => {
						currentSeed.setClock?.(ms);
					},
				}
			: {}),
	});
	return runScenario(scenario, {
		...hostOver(() => currentSeed.kernel),
		...(person
			? {
					person: async (name: string) => {
						const k = await person(name);
						return { ...hostOver(() => k), ...sharedControls() };
					},
				}
			: {}),
		...sharedControls(),
		idle: whenAutomationsIdle,
	});
}

let seeded: SeededKernel | undefined;

afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

/**
 * The exit rows the runner's titles claim. Phase 4's (its section 19): every phase 4 file is P4-E16's, and P4-E4's row
 * names the `autonomy-per-command` and `owner-ceiling` cases as its own too. Phase 5's (its section 18): every file
 * tagged `slice` is P5-A1's, milestone A's jobs, and milestone B's jobs 10 to 17 claim their row via {@link MILESTONE_B_ROWS}.
 */
const P4_ROWS_OF: Readonly<Record<string, string>> = Object.freeze({
	'autonomy-per-command': 'P4-E4: ',
	'owner-ceiling': 'P4-E4: ',
});
const SLICE = new Set(namesTagged(PHASE_5, 'slice'));
/**
 * Phase 7's (its section 19), each file the row's Test column names: the slice and `describe-an-app` are P7-A6's, each
 * of milestone B's three is its row's and P7-B2's (their agent steps), and each of milestone C's is its row's.
 * `usage-by-surface` and `export-and-import` run under no row: P7-A9's and P7-A8's name none.
 */
const P7_ROWS_OF: Readonly<Record<string, string>> = Object.freeze({
	...Object.fromEntries(P7_SLICE_JOBS.map((name) => [name, 'P7-A6: '])),
	'team-publish-approved': 'P7-B1: P7-B2: ',
	'install-a-team-app': 'P7-B3: P7-B2: ',
	'revoke-a-version': 'P7-B4: P7-B2: ',
	'declared-document-type': 'P7-C1: ',
	'automation-runs': 'P7-C2: ',
	'affordance-graded': 'P7-C3: ',
});

for (const [phase, directory, runs, fallback, row] of [
	['phase 3', PHASE_3, RUNS_3, 'p4-base', ''],
	['phase 4', PHASE_4, RUNS_4, 'p4-base', 'P4-E16: '],
	['phase 5', PHASE_5, RUNS, 'p5-base', ''],
	['phase 7', PHASE_7, RUNS_7, 'p7-base', ''],
	["phase 7's milestone B", PHASE_7_B, RUNS_7_B, 'p7-base', ''],
	["phase 7's milestone C", PHASE_7_C, RUNS_7_C, 'p7-base', ''],
] as const) {
	describe(`${row}Loam's runner: ${phase}'s scenarios`, () => {
		it(`${row}knows every file, so none is left out by accident`, () => {
			expect(scenarioNames(directory)).toEqual(Object.keys(runs).sort());
		});

		// P4-E16: "no job was skipped": every phase 4 file runs now, so a file set back to a later step fails here.
		if (row)
			it(`${row}runs every file, none left for a later step`, () => {
				expect(Object.entries(runs).filter(([, when]) => when !== 'now')).toEqual([]);
			});

		for (const name of Object.keys(runs).filter((key) => runs[key] === 'now')) {
			const rows = row
				? `${row}${P4_ROWS_OF[name] ?? ''}`
				: SLICE.has(name)
					? 'P5-A1: '
					: (MILESTONE_B_ROWS[name] ?? P7_ROWS_OF[name] ?? '');
			it(`${rows}passes ${name}`, async () => {
				const { passed, detail } = await runFile(directory, `${name}.scenario.yaml`, fallback);
				expect(passed, detail).toBe(true);
			}, 30_000);
		}
	});
}

// P5-A1: "every scenario tagged slice passes": the slice is the nine jobs of milestone A (its Jobs and scenarios), each
// running now, so a file tagged `slice` that is set back to a later step, or a job dropped from the slice, fails here.
describe("P5-A1: Loam's runner: phase 5's slice", () => {
	it('P5-A1: tags the nine jobs of milestone A slice, and runs each now', () => {
		expect([...SLICE].sort()).toEqual(SLICE_JOBS);
		expect(SLICE_JOBS.filter((name) => RUNS[name] !== 'now')).toEqual([]);
	});
});

// Phase 7's step 1: every file is held to the step that builds its commands, on a seed whose content is written
// (`p7-drafts.ts`), so none runs on a state written only in a comment (D222).
describe("Loam's runner: phase 7's jobs and seeds", () => {
	const files = [
		...scenarioNames(PHASE_7).map((name) => [PHASE_7, name] as const),
		...scenarioNames(PHASE_7_B).map((name) => [PHASE_7_B, name] as const),
		...scenarioNames(PHASE_7_C).map((name) => [PHASE_7_C, name] as const),
	];

	it('holds the 13 jobs, each tagged loam-runner, on a seed phase 7 writes or one registered', () => {
		expect(files).toHaveLength(13);
		for (const [directory, name] of files) {
			const scenario = readScenario(directory, `${name}.scenario.yaml`);
			expect(scenario.job, name).toBe(name);
			expect(scenario.tags, name).toContain('loam-runner');
			const seed = seedOf(scenario, 'p7-base');
			expect(P7_SEEDS[seed] ?? SEEDS[seed], `${name}: seed ${seed}`).toBeDefined();
		}
	});

	it("tags milestone A's five slice jobs, and no later milestone's", () => {
		expect(namesTagged(PHASE_7, 'slice')).toEqual(P7_SLICE_JOBS);
		expect([...namesTagged(PHASE_7_B, 'slice'), ...namesTagged(PHASE_7_C, 'slice')]).toEqual([]);
	});

	it("registers each file's seed no later than the step that runs the file", () => {
		const runs: Readonly<Record<string, string>> = { ...RUNS_7, ...RUNS_7_B, ...RUNS_7_C };
		const step = (when: string) => Number(when.replace('step ', ''));
		for (const [directory, name] of files) {
			const seedName = seedOf(readScenario(directory, `${name}.scenario.yaml`), 'p7-base');
			const seed = P7_SEEDS[seedName];
			// A file that runs now runs on a registered seed, which the runner's own case shows.
			if (!seed || SEEDS[seedName] || runs[name] === 'now') continue;
			expect(step(seed.registeredBy), name).toBeLessThanOrEqual(step(runs[name] ?? ''));
		}
	});

	it("plays build-pantry as describe-an-app's turn asserts: its calls in order, at the revisions it names", () => {
		const turn = readScenario(PHASE_7, 'describe-an-app.scenario.yaml').steps.find(
			(step) => step.command === 'copilot-message-send'
		);
		expect(JSON.stringify(turn?.input)).toContain('script:build-pantry');
		const asserted =
			(
				turn?.expect as unknown as
					| { data: { turn: { calls: Record<string, { command?: string }> } } }
					| undefined
			)?.data.turn.calls ?? {};
		const calls = (MODEL_SCRIPTS['build-pantry'] ?? []).flatMap((round) =>
			'tools' in round ? round.tools : []
		);
		expect(calls.map(({ name }) => name)).toEqual(
			Object.values(asserted).flatMap(({ command }) => (command ? [command] : []))
		);
		// The write starts from app-create's revision 1, so the preview names the revision it made and checked.
		expect(calls[1]?.input).toMatchObject({ expectedRevision: 1 });
		expect(calls[3]?.input).toEqual({ revision: 2 });
	});

	it('waits with a reply before each answered mark, which is never played (ScriptRoundV1)', () => {
		for (const [name, script] of Object.entries(MODEL_SCRIPTS))
			script.forEach((round, index) => {
				if ('answered' in round) expect(script[index - 1], name).toHaveProperty('text');
			});
	});

	it("gives each seed's script and handlers to the file that needs them", () => {
		for (const { scripts = [] } of Object.values(P7_SEEDS))
			for (const script of scripts) expect(MODEL_SCRIPTS[script], script).toBeDefined();
		// p7-events: item-add publishes the trigger automation-runs connects, and returns the event's id (13.2).
		const events = P7_SEEDS['p7-events']?.drafts[0]?.files ?? {};
		const handlers = events['src/handlers.js'] ?? '';
		expect(handlers).not.toBe(GROCERIES.files['src/handlers.js']);
		expect(handlers).toContain("ctx.events.publish('item-added'");
		expect(handlers).toContain('event: published.id');
		expect(events['loam-app.toml']).toContain('[[ui.automations.triggers]]');
		expect(events['loam-app.toml']).toContain('event = "item-added"');
		expect(events['loam-app.toml']).toContain('name = "events"');
		// One app's one add command, named in the seed alone (no shell file names an app, E5).
		expect(Object.values(P7_SEEDS['p7-events']?.automationActions ?? {})).toEqual([
			[expect.stringMatching(/-add$/)],
		]);
		// p7-affordance: four prompts, the last one's command the one grade-groceries misses.
		const prompts = JSON.parse(
			P7_SEEDS['p7-affordance']?.drafts[0]?.files['tests/affordance.json'] ?? '{}'
		) as { prompts: Array<{ expect: string }> };
		expect(prompts.prompts.map(({ expect: command }) => command)).toEqual([
			'groceries-item-add',
			'groceries-item-add',
			'groceries-item-add',
			'groceries-item-list',
		]);
	});

	it('names, for each seed not yet registered, the step that registers it', () => {
		for (const [name, seed] of Object.entries(P7_SEEDS)) {
			if (SEEDS[name]) continue;
			expect(seed.registeredBy, name).toMatch(/^step \d+$/);
			expect(P7_SEEDS[seed.base] ?? SEEDS[seed.base], `${name}'s base`).toBeDefined();
		}
	});

	it("seeds Groceries as the files say: Ada's, checked headless at revision 3, with its two commands", () => {
		expect(P7_OWNER).toBe(P4_PERSON);
		expect(GROCERIES).toMatchObject({
			id: 'art_groceriesaaaaaaaaaaa',
			instance: 'groceries',
			revision: 3,
			owner: P4_PERSON,
			headless: true,
		});
		expect(GROCERIES.id).toMatch(/^art_[a-z2-7]{20}$/);
		const manifest = GROCERIES.files['loam-app.toml'] ?? '';
		// D212: the full version 5 manifest, with the description the core schema requires.
		for (const line of [
			'manifest_version = 5',
			'id = "groceries"',
			'kind = "view"',
			'runtime = "worker"',
			'handlers = "dist/handlers.js"',
			'name = "store"',
			'name = "groceries-item-add"',
			'name = "groceries-item-list"',
		])
			expect(manifest).toContain(line);
		expect(manifest).toMatch(/^description = ".+"$/m);
		expect(Object.keys(GROCERIES.files).filter((path) => path.startsWith('dist/'))).toEqual([]);
	});

	it('registers p7-base in SEEDS with the Groceries draft readable through artifact commands', async () => {
		expect(SEEDS['p7-base']).toBeDefined();
		seeded = await (SEEDS['p7-base'] as () => Promise<SeededKernel>)();
		const { kernel } = seeded;
		const got = await kernel.call<{
			artifact: {
				id: string;
				instance: string;
				draft: string;
				publication: string;
				revision: number;
				owner: string;
				files?: unknown;
			};
		}>('app-artifact-get', { artifact: GROCERIES.id });
		expect(got.success, JSON.stringify(got.error)).toBe(true);
		expect(got.data?.artifact).toMatchObject({
			id: GROCERIES.id,
			instance: 'groceries',
			draft: 'checked',
			publication: 'none',
			revision: 3,
			owner: P4_PERSON,
		});
		expect('files' in (got.data?.artifact ?? {})).toBe(false);
		const read = await kernel.call<{ revision: number; files: Record<string, string> }>(
			'app-draft-read',
			{ artifact: GROCERIES.id }
		);
		expect(read.success, JSON.stringify(read.error)).toBe(true);
		expect(read.data?.revision).toBe(3);
		expect(read.data?.files).toEqual(GROCERIES.files);
	});
});

describe("Loam's runner: the p4-base seed", () => {
	it('holds a local workspace signed in as its one person, an owner, and Atlas and Beacon by fixed id', async () => {
		seeded = await (SEEDS['p4-base'] as () => Promise<SeededKernel>)();
		const { kernel } = seeded;
		const session = await kernel.call<{ user?: { id: string } }>('auth-session-get');
		expect(session.data?.user?.id).toBe(P4_PERSON);
		const listed = await kernel.call<{
			projects: Array<{ id: string; slug: string; createdBy: string }>;
		}>('project-list');
		expect(
			listed.data?.projects.map(({ id, slug, createdBy }) => ({ id, slug, createdBy }))
		).toEqual(P4_PROJECTS.map(({ id, slug }) => ({ id, slug, createdBy: P4_PERSON })));
		// An owner: a workspace value is theirs to set, in the project the directives name by id.
		const set = await kernel.call('setting-set', {
			section: 'loam.documents',
			key: 'trashDays',
			value: 14,
			level: 'workspace',
		});
		expect(set.success, JSON.stringify(set.error)).toBe(true);
		const scoped = await kernel.call(
			'setting-get',
			{ section: 'loam.documents', key: 'trashDays' },
			{ scope: { workspace: 'personal', project: 'prj_atlas' } }
		);
		expect(scoped.data).toMatchObject({ value: 14, from: 'workspace' });
	});

	it("holds its seed file's apps, enabled for both projects, and its documents and calls' results", async () => {
		seeded = await (SEEDS['p4-base'] as () => Promise<SeededKernel>)();
		const { kernel } = seeded;
		const instances = P4_SEED.apps.map(({ instance }) => instance);
		expect(instances).toHaveLength(4);
		const apps = await kernel.call<{ apps: Array<{ instance: string; state: string }> }>(
			'app-list'
		);
		expect(apps.data?.apps.map(({ instance, state }) => ({ instance, state }))).toEqual(
			instances.map((instance) => ({ instance, state: 'ready' }))
		);
		for (const project of ['prj_atlas', 'prj_beacon']) {
			for (const instance of instances) {
				const opened = await kernel.call(
					'app-open',
					{ instance },
					{ scope: { workspace: 'personal', project } }
				);
				expect(opened.success, `${instance} in ${project}: ${JSON.stringify(opened.error)}`).toBe(
					true
				);
			}
		}
		for (const document of P4_SEED.documents) {
			const read = await kernel.call(
				'document-get',
				{ document: document.id },
				document.project ? { scope: { workspace: 'personal', project: document.project } } : {}
			);
			expect(read.data).toMatchObject({ id: document.id, title: document.title });
		}
		expect(P4_SEED.checks.length).toBeGreaterThan(0);
		for (const check of P4_SEED.checks) {
			const read = await kernel.call(
				check.command,
				check.input,
				check.project ? { scope: { workspace: 'personal', project: check.project } } : {}
			);
			expect(read.data, `${check.command}: ${JSON.stringify(read.error)}`).toMatchObject(
				check.data as object
			);
		}
	});
});

describe("Loam's runner: the directives", () => {
	it('reads a caller, then a scope, and strips them', () => {
		expect(readDirectives('[agent] An agent cannot stop my turn')).toEqual({
			caller: { agent: true },
		});
		expect(readDirectives('[caller: hello, inactive] [scope: prj_atlas] text')).toEqual({
			caller: { instance: 'hello', inactive: true },
			scope: 'prj_atlas',
		});
		expect(readDirectives('No directive')).toEqual({});
	});

	it('fails an unknown directive, two callers, or a scope before a caller', () => {
		expect(() => readDirectives('[agents] x')).toThrow(/unknown directive/);
		expect(() => readDirectives('[agent] [caller: hello] x')).toThrow(/Two caller/);
		expect(() => readDirectives('[scope: prj_atlas] [agent] x')).toThrow(/scope before/);
		expect(() => readDirectives('[caller: hello, active] x')).toThrow(/malformed caller/);
		expect(readDirectives('[reload] An hour later')).toEqual({ reload: true });
		expect(readDirectives('[restart: mail] After restart')).toEqual({ restart: 'mail' });
		expect(() => readDirectives('[reload] [reload] x')).toThrow(/Two reload/);
		expect(() => readDirectives('[restart: Mail] x')).toThrow(/malformed restart/);
	});
});

describe('Mail F8 scenarios (tasks/spec.md)', () => {
	const files = scenarioNames(MAIL_F8);
	it('accounts for every Mail F8 scenario file', () => {
		expect(files.filter((name) => !(name in RUNS_F8))).toEqual([]);
	});
	for (const name of files) {
		if (RUNS_F8[name] !== 'now') continue;
		const scenario = readScenario(MAIL_F8, `${name}.scenario.yaml`);
		const fallback = (scenario.tags ?? []).includes('hosted') ? 'f8-hosted' : 'f8-base';
		it(`runs ${name}`, async () => {
			const ran = await runFile(MAIL_F8, `${name}.scenario.yaml`, fallback);
			expect(ran.passed, ran.detail).toBe(true);
		});
	}
});

describe('Menus scenario (docs/menus/spec.md)', () => {
	it('runs act-on-a-document-from-its-row on p4-base', async () => {
		const ran = await runFile(MENUS, 'act-on-a-document-from-its-row.scenario.yaml', 'p4-base');
		expect(ran.passed, ran.detail).toBe(true);
	});
});
