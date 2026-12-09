/**
 * @fileoverview P7-C3's kernel half (phase 7 specification, 13.3; D233; Q13 (a)): `tests/affordance.json`'s rules,
 * a pick's correctness, `gradeAffordanceCore`, and `app-check`'s grade on `p7-affordance` through the copilot's own
 * runtime and phase 5's test provider (`grade-groceries`, one round per prompt): the 0.75 threshold and
 * `APP_AFFORDANCE_LOW` as a warning, the grade kept by digest beside `check`, a changed model grading again, `ungraded`
 * with no provider and when it fails, an artifact shown 3.7's form, and no picked command run.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import { AFFORDANCE_MARK, type TestProviderV1 } from '@lushly-dev/loam-copilot/test-provider';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScenarioProvider } from '../../scenarios/model-scripts.js';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { builderOptions, SEEDS, type SeededKernel } from '../../scenarios/seeds.js';
import { createCopilotHost, pickBodyIs } from '../copilot/host.js';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment, createSeededRandom, replayKernel } from '../testing.js';
import type { LoamKernel } from '../types.js';
import {
	AFFORDANCE_FILE,
	AFFORDANCE_LIMITS,
	AFFORDANCE_SYSTEM,
	type AffordancePromptV1,
	declaredCommands,
	deploymentAffordanceTools,
	gradeAffordanceCore,
	pickIsCorrect,
	readAffordanceFile,
} from './affordance.js';
import {
	type AppCheckFindingV1,
	type AppCheckReportV1,
	ARTIFACT_TABLE,
	type StoredAppArtifactV1,
} from './records.js';
import { artifactAffordanceTools } from './versions.js';

const ART = GROCERIES.id;

let seeded: SeededKernel | undefined;
let rebooted: LoamKernel | undefined;
afterEach(async () => {
	await rebooted?.dispose();
	rebooted = undefined;
	await seeded?.dispose();
	seeded = undefined;
});

async function seed(): Promise<SeededKernel> {
	seeded = await (SEEDS['p7-affordance'] as () => Promise<SeededKernel>)();
	return seeded;
}

/** The grading requests a provider was sent (13.3), by their fixed system line. */
const grading = (provider: TestProviderV1 | undefined) =>
	(provider?.bodies ?? []).filter((body) =>
		JSON.stringify(body.system ?? '').includes(AFFORDANCE_MARK)
	);

async function check(kernel: LoamKernel): Promise<AppCheckReportV1> {
	const checked = await kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: ART });
	expect(checked.success, JSON.stringify(checked.error)).toBe(true);
	return (checked.data as { report: AppCheckReportV1 }).report;
}

async function write(kernel: LoamKernel, files: Record<string, string | null>): Promise<void> {
	const row = await kernel.call<{ artifact: { revision: number } }>('app-artifact-get', {
		artifact: ART,
	});
	const written = await kernel.call('app-draft-write', {
		artifact: ART,
		expectedRevision: row.data?.artifact.revision,
		files,
	});
	expect(written.success, JSON.stringify(written.error)).toBe(true);
}

const stored = async (store: SeededKernel['store']) =>
	(await store?.get<StoredAppArtifactV1>(ARTIFACT_TABLE, ART)) as StoredAppArtifactV1;

const codes = (findings: AppCheckFindingV1[]) => findings.map((finding) => finding.code);

/**
 * A later boot on the seed's store, with the copilot's provider at `model` (none when undefined) answering through
 * `send`, by default a test provider playing `grade-groceries`.
 */
async function reboot(
	from: SeededKernel,
	copilot?: { model: string; send?: TestProviderV1['send'] }
): Promise<{ kernel: LoamKernel; provider: TestProviderV1 }> {
	await from.kernel.dispose();
	const { appCheck } = await builderOptions();
	const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
	const send = copilot?.send ?? provider.send;
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: { send: (_provider, body, signal) => send(body, signal) },
	});
	rebooted = await createKernel({
		store: from.store as NonNullable<SeededKernel['store']>,
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: from.auth as NonNullable<SeededKernel['auth']>,
		environment: createFixedEnvironment(),
		host: 'test',
		...(from.deployment ? { deployment: from.deployment } : {}),
		...(from.ports ? { ports: from.ports } : {}),
		appCheck,
		...(copilot
			? {
					copilot: {
						providers: [{ id: 'test', kind: 'test' as const, model: copilot.model }],
						default: 'test',
						runner: host,
					},
				}
			: {}),
	});
	return { kernel: rebooted, provider };
}

/**
 * A kernel on an empty store with the copilot's test provider answering grading requests through `send` (by default
 * `grade-groceries`), signed in, with Groceries imported carrying `prompts`: what a journal replays from its start.
 */
async function freshKernel(
	prompts: AffordancePromptV1[],
	send?: TestProviderV1['send'],
	pick?: ReturnType<typeof createCopilotHost>['pick']
): Promise<{
	kernel: LoamKernel;
	journal: MemoryJournalSink;
	provider: TestProviderV1;
	id: string;
	appCheck: Awaited<ReturnType<typeof builderOptions>>['appCheck'];
}> {
	const { appCheck } = await builderOptions();
	const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
	const answer = send ?? provider.send;
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: { send: (_provider, body, signal) => answer(body, signal) },
	});
	const journal = new MemoryJournalSink();
	let now = 1_700_000_000_000;
	const kernel = await createKernel({
		store: new MemoryAdapter(),
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		clock: () => now++,
		random: createSeededRandom('affordance-replay'),
		identity: { mode: 'local' },
		appCheck,
		copilot: {
			providers: [{ id: 'test', kind: 'test' as const, model: 'scripted' }],
			default: 'test',
			runner: pick ? { ...host, pick } : host,
		},
	});
	rebooted = kernel;
	const signed = await kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'ada@example.com',
		password: 'x',
	});
	expect(signed.success, JSON.stringify(signed.error)).toBe(true);
	const imported = await kernel.call<{ artifact: { id: string } }>('app-import', {
		files: { ...GROCERIES.files, [AFFORDANCE_FILE]: JSON.stringify({ prompts }) },
	});
	expect(imported.success, JSON.stringify(imported.error)).toBe(true);
	return { kernel, journal, provider, id: imported.data?.artifact.id as string, appCheck };
}

const DECLARED = new Map<string, unknown>([
	[
		'groceries-item-add',
		{ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
	],
	['groceries-item-list', { type: 'object', properties: {} }],
]);

const ADD = { prompt: 'Put milk on the list', expect: 'groceries-item-add' };

describe('P7-C3: tests/affordance.json', () => {
	const cases: Array<[string, string, string, number | undefined]> = [
		['is not JSON', '{ "prompts": [', 'json', undefined],
		['is an array', '[]', 'shape', undefined],
		['has another key', JSON.stringify({ prompts: [ADD], notes: 'x' }), 'shape', undefined],
		['has no prompts', JSON.stringify({ prompts: [] }), 'count', undefined],
		['has 21 prompts', JSON.stringify({ prompts: Array(21).fill(ADD) }), 'count', undefined],
		['holds a prompt that is not an object', JSON.stringify({ prompts: [ADD, 'x'] }), 'prompt', 1],
		['gives a prompt another key', JSON.stringify({ prompts: [{ ...ADD, why: 'x' }] }), 'keys', 0],
		['gives an empty prompt', JSON.stringify({ prompts: [{ ...ADD, prompt: '' }] }), 'prompt', 0],
		[
			'gives a prompt of 501 characters',
			JSON.stringify({ prompts: [ADD, { ...ADD, prompt: 'a'.repeat(501) }] }),
			'prompt',
			1,
		],
		[
			'expects a command the manifest does not declare',
			JSON.stringify({ prompts: [{ ...ADD, expect: 'groceries-item-take' }] }),
			'expect',
			0,
		],
		[
			'expects a command by a name without its domain',
			JSON.stringify({ prompts: [{ ...ADD, expect: 'item-add' }] }),
			'expect',
			0,
		],
		[
			'gives an input that is not an object',
			JSON.stringify({ prompts: [{ ...ADD, input: ['milk'] }] }),
			'input',
			0,
		],
		[
			'gives an input over 1,024 bytes',
			JSON.stringify({ prompts: [{ ...ADD, input: { name: 'm'.repeat(1_020) } }] }),
			'input',
			0,
		],
		[
			'gives an input key the command’s schema does not name',
			JSON.stringify({ prompts: [{ ...ADD, input: { name: 'milk', count: 2 } }] }),
			'input',
			0,
		],
	];

	it.each(cases)(
		'P7-C3: is refused with APP_AFFORDANCE_INVALID when it %s',
		(_name, text, rule, prompt) => {
			const read = readAffordanceFile(text, DECLARED);
			expect('refusals' in read).toBe(true);
			const [refusal] = 'refusals' in read ? read.refusals : [];
			expect(refusal).toMatchObject({
				code: 'APP_AFFORDANCE_INVALID',
				path: AFFORDANCE_FILE,
				details: { rule, ...(prompt !== undefined ? { prompt } : {}) },
			});
			expect(refusal?.suggestion).toBeTruthy();
		}
	);

	it('P7-C3: reads 1 to 20 prompts, an input of the command’s own properties included', () => {
		const prompts = [
			ADD,
			{ prompt: 'Add bread', expect: 'groceries-item-add', input: { name: 'bread' } },
			{ prompt: 'What is on the list?', expect: 'groceries-item-list' },
		];
		expect(readAffordanceFile(JSON.stringify({ prompts }), DECLARED)).toEqual({ prompts });
		expect(
			readAffordanceFile(JSON.stringify({ prompts: Array(20).fill(ADD) }), DECLARED)
		).toMatchObject({ prompts: Array(20).fill(ADD) });
	});

	it('P7-C3: app-check refuses a draft whose prompt file breaks a rule, and grades nothing', async () => {
		const { kernel, copilot } = await seed();
		await write(kernel, {
			[AFFORDANCE_FILE]: JSON.stringify({
				prompts: [ADD, { prompt: 'Read it back', expect: 'groceries-list' }],
			}),
		});
		const report = await check(kernel);
		expect(report.ok).toBe(false);
		expect(report.refusals).toContainEqual(
			expect.objectContaining({
				code: 'APP_AFFORDANCE_INVALID',
				key: 'prompts[1].expect',
				details: { rule: 'expect', prompt: 1 },
			})
		);
		expect(report.affordance).toBeUndefined();
		expect(grading(copilot?.provider)).toHaveLength(0);
	});
});

describe('P7-C3: a pick and the grade', () => {
	const withInput: AffordancePromptV1 = {
		prompt: 'Add two loaves of bread',
		expect: 'groceries-item-add',
		input: { name: 'bread', extra: { a: 1, b: [2, 3] } },
	};

	it('P7-C3: a pick is right by its name alone without input, and by each input key’s equal value with it', () => {
		expect(pickIsCorrect(ADD, { name: 'groceries-item-add', input: { name: 'anything' } })).toBe(
			true
		);
		expect(pickIsCorrect(ADD, { name: 'groceries-item-list', input: {} })).toBe(false);
		expect(pickIsCorrect(ADD, null)).toBe(false);
		// JSON equality, whatever the key order; other keys of the call are not compared.
		expect(
			pickIsCorrect(withInput, {
				name: 'groceries-item-add',
				input: { extra: { b: [2, 3], a: 1 }, name: 'bread', note: 'two' },
			})
		).toBe(true);
		expect(
			pickIsCorrect(withInput, {
				name: 'groceries-item-add',
				input: { name: 'bread', extra: { a: 1, b: [3, 2] } },
			})
		).toBe(false);
		expect(pickIsCorrect(withInput, { name: 'groceries-item-add', input: { name: 'bread' } })).toBe(
			false
		);
	});

	it('P7-C3: an input compares every own key, `__proto__` included', () => {
		const proto = (text: string) => JSON.parse(text) as Record<string, unknown>;
		const prompt: AffordancePromptV1 = {
			...ADD,
			input: { name: 'milk', extra: proto('{"__proto__": 1}') },
		};
		expect(
			pickIsCorrect(prompt, { name: 'groceries-item-add', input: { name: 'milk', extra: {} } })
		).toBe(false);
		expect(
			pickIsCorrect(prompt, {
				name: 'groceries-item-add',
				input: { name: 'milk', extra: proto('{"__proto__": 1}') },
			})
		).toBe(true);
	});

	it('P7-C3: shows only the commands the agent is shown, and a pick of a hidden one is never right', async () => {
		const manifest = {
			commands: [
				{ name: 'groceries-item-add', description: 'Add', input_schema: { type: 'object' } },
				{ name: 'groceries-item-purge', expose: { agent: false } },
				{ name: 'groceries-item-peek', tool_meta: { ui: { visibility: ['app'] } } },
				{ name: 'groceries-item-list', tool_meta: { ui: { visibility: ['model', 'app'] } } },
			],
		};
		const shown = ['groceries-item-add', 'groceries-item-list'];
		expect([...declaredCommands(manifest).keys()]).toEqual(shown);
		expect(deploymentAffordanceTools(manifest).map((tool) => tool.name)).toEqual(shown);
		// A prompt cannot expect a hidden command: the grading model is never shown it.
		const hidden = readAffordanceFile(
			JSON.stringify({ prompts: [{ prompt: 'Empty the list', expect: 'groceries-item-purge' }] }),
			declaredCommands(manifest)
		);
		expect(hidden).toMatchObject({
			refusals: [{ code: 'APP_AFFORDANCE_INVALID', details: { rule: 'expect', prompt: 0 } }],
		});
		expect(artifactAffordanceTools(manifest, 'groceries').map((tool) => tool.name)).toEqual(shown);
		const score = await gradeAffordanceCore({
			commands: deploymentAffordanceTools(manifest),
			prompts: [{ prompt: 'Empty the list', expect: 'groceries-item-purge' }],
			pick: async () => ({ name: 'groceries-item-purge', input: {} }),
		});
		expect(score).toMatchObject({
			correct: 0,
			misses: [{ prompt: 0, expected: 'groceries-item-purge', picked: null }],
		});
	});

	it('P7-C3: grades the share picked right, a text answer or an undeclared name a miss with nothing picked', async () => {
		const asked: string[] = [];
		const answers = [
			{ name: 'groceries-item-add', input: { name: 'milk' } },
			null,
			{ name: 'groceries-item-remove', input: {} },
			{ name: 'groceries-item-add', input: {} },
		];
		const score = await gradeAffordanceCore({
			commands: [
				{ name: 'groceries-item-add', description: '', inputSchema: { type: 'object' } },
				{ name: 'groceries-item-list', description: '', inputSchema: { type: 'object' } },
			],
			prompts: [
				ADD,
				{ prompt: 'What is on it?', expect: 'groceries-item-list' },
				{ prompt: 'Take the milk off', expect: 'groceries-item-add' },
				{ prompt: 'Show me the list', expect: 'groceries-item-list' },
			],
			async pick(prompt) {
				asked.push(prompt);
				return answers[asked.length - 1] ?? null;
			},
		});
		expect(asked).toEqual([
			'Put milk on the list',
			'What is on it?',
			'Take the milk off',
			'Show me the list',
		]);
		expect(score).toEqual({
			prompts: 4,
			correct: 1,
			grade: 0.25,
			threshold: 0.75,
			misses: [
				{ prompt: 1, expected: 'groceries-item-list', picked: null },
				{ prompt: 2, expected: 'groceries-item-add', picked: null },
				{ prompt: 3, expected: 'groceries-item-list', picked: 'groceries-item-add' },
			],
		});
	});

	it('P7-C3: a grading request sends its own context alone (the trusted half’s check)', () => {
		const pick = {
			system: AFFORDANCE_SYSTEM,
			prompt: 'Put milk on the list',
			tools: ['groceries-item-add', 'groceries-item-list'],
		};
		const body = {
			system: [{ type: 'text', text: AFFORDANCE_SYSTEM }],
			messages: [{ role: 'user', content: [{ type: 'text', text: pick.prompt }] }],
			tools: [{ name: 'groceries-item-list' }, { name: 'groceries-item-add' }],
		};
		expect(pickBodyIs(body, pick)).toBe(true);
		expect(
			pickBodyIs(
				{
					...body,
					messages: [...body.messages, { role: 'assistant', content: 'groceries-item-add' }],
				},
				pick
			)
		).toBe(false);
		expect(pickBodyIs({ ...body, tools: [...body.tools, { name: 'document-list' }] }, pick)).toBe(
			false
		);
		expect(pickBodyIs({ ...body, tools: body.tools.slice(1) }, pick)).toBe(false);
		expect(pickBodyIs({ ...body, system: 'You are helpful.' }, pick)).toBe(false);
		// The OpenAI shape: the system line as a message and each tool as a function.
		expect(
			pickBodyIs(
				{
					messages: [
						{ role: 'system', content: AFFORDANCE_SYSTEM },
						{ role: 'user', content: pick.prompt },
					],
					tools: pick.tools.map((name) => ({ type: 'function', function: { name } })),
				},
				pick
			)
		).toBe(true);
	});
});

describe('P7-C3: app-check grades a draft', () => {
	it('P7-C3: grades p7-affordance at 0.75 with no warning, the artifact shown 3.7’s form, nothing run', async () => {
		const { kernel, copilot, journal } = await seed();
		const report = await check(kernel);
		expect(report.ok).toBe(true);
		expect(report.affordance).toMatchObject({
			prompts: 4,
			correct: 3,
			grade: 0.75,
			threshold: 0.75,
			misses: [{ prompt: 3, expected: 'groceries-item-list', picked: 'groceries-item-add' }],
			model: 'scripted',
		});
		expect((report.affordance as { digest: string }).digest).toMatch(/^sha256-/);
		expect(codes(report.warnings)).not.toContain('APP_AFFORDANCE_LOW');
		const bodies = grading(copilot?.provider);
		expect(bodies).toHaveLength(4);
		for (const body of bodies) {
			const shown = JSON.stringify(body.tools);
			// 3.7: the names, the shell's line and the structural schemas; never the author's description or title.
			expect(shown).toContain('A command of groceries, an app built in this workspace');
			expect(shown).not.toContain('Add an item to the shopping list by name.');
			expect(shown).not.toContain('Add an item"');
			expect((body.tools as unknown[]).length).toBe(2);
			expect(body.messages).toHaveLength(1);
		}
		// No picked command ran: none was journaled, and Groceries has no items.
		const entries = await journal.read();
		expect(entries.filter((entry) => entry.command.startsWith('groceries-'))).toEqual([]);
		expect(await stored(seeded?.store)).toMatchObject({
			draft: 'checked',
			affordance: report.affordance,
		});
	});

	it('P7-C3: a grade below 0.75 is the warning APP_AFFORDANCE_LOW, and the check still passes', async () => {
		const { kernel } = await seed();
		await write(kernel, {
			[AFFORDANCE_FILE]: JSON.stringify({
				prompts: [
					ADD,
					{ prompt: 'What is on it?', expect: 'groceries-item-list' },
					{ prompt: 'Read me the list', expect: 'groceries-item-list' },
					{ prompt: 'Note down shopping bags', expect: 'groceries-item-add' },
				],
			}),
		});
		const report = await check(kernel);
		expect(report.ok).toBe(true);
		expect(report.affordance).toMatchObject({ prompts: 4, correct: 2, grade: 0.5 });
		expect(report.warnings).toContainEqual(
			expect.objectContaining({ code: 'APP_AFFORDANCE_LOW', path: AFFORDANCE_FILE })
		);
		expect(report.refusals).toEqual([]);
		expect((await stored(seeded?.store)).draft).toBe('checked');
	});

	it('P7-C3: an unchanged digest makes no model request, a README-only write keeps the grade, and new prompts grade again', async () => {
		const { kernel, copilot, store } = await seed();
		const first = await check(kernel);
		expect(grading(copilot?.provider)).toHaveLength(4);
		const again = await check(kernel);
		expect(grading(copilot?.provider)).toHaveLength(4);
		expect(again.affordance).toEqual(first.affordance);
		// A write clears the check and keeps the grade beside it, which no read shows.
		await write(kernel, { 'README.md': '# Groceries\n\nA shorter list.\n' });
		const kept = await stored(store);
		expect(kept.check).toBeNull();
		expect(kept.affordance).toEqual(first.affordance);
		const got = await kernel.call<{ artifact: Record<string, unknown> }>('app-artifact-get', {
			artifact: ART,
		});
		expect(got.data?.artifact).not.toHaveProperty('affordance');
		const afterReadme = await check(kernel);
		expect(grading(copilot?.provider)).toHaveLength(4);
		expect(afterReadme.affordance).toEqual(first.affordance);
		// A change to the prompts is a new digest: four more requests.
		await write(kernel, {
			[AFFORDANCE_FILE]: JSON.stringify({
				prompts: [ADD, { prompt: 'Add eggs', expect: 'groceries-item-add' }],
			}),
		});
		const regraded = await check(kernel);
		expect(grading(copilot?.provider)).toHaveLength(6);
		expect(regraded.affordance).toMatchObject({ prompts: 2 });
		expect((regraded.affordance as { digest: string }).digest).not.toBe(
			(first.affordance as { digest: string }).digest
		);
	});

	it('P7-C3: a changed model grades again, and the same model reuses the grade after a reboot', async () => {
		const from = await seed();
		const first = await check(from.kernel);
		const same = await reboot(from, { model: 'scripted' });
		expect((await check(same.kernel)).affordance).toEqual(first.affordance);
		expect(grading(same.provider)).toHaveLength(0);
		await same.kernel.dispose();
		rebooted = undefined;
		const other = await reboot({ ...from, kernel: same.kernel }, { model: 'scripted-2' });
		const regraded = await check(other.kernel);
		expect(grading(other.provider)).toHaveLength(4);
		expect(regraded.affordance).toMatchObject({ grade: 0.75, model: 'scripted-2' });
		expect((regraded.affordance as { digest: string }).digest).not.toBe(
			(first.affordance as { digest: string }).digest
		);
	});

	it('P7-C3: with no provider the check passes ungraded (no-model), with the warning, and keeps no grade', async () => {
		const from = await seed();
		const { kernel } = await reboot(from);
		const report = await check(kernel);
		expect(report.ok).toBe(true);
		expect(report.affordance).toEqual({ state: 'ungraded', reason: 'no-model' });
		expect(report.warnings).toContainEqual(
			expect.objectContaining({ code: 'APP_AFFORDANCE_UNGRADED', path: AFFORDANCE_FILE })
		);
		expect((await stored(from.store)).affordance).toBeUndefined();
	});

	it('P7-C3: a failed provider request is ungraded (provider-failed), never cached, and a later check grades', async () => {
		const from = await seed();
		let fail = true;
		const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
		const { kernel } = await reboot(from, {
			model: 'scripted',
			async send(body, signal) {
				if (fail) return { status: 529, body: (async function* () {})() };
				return provider.send(body, signal);
			},
		});
		const failed = await check(kernel);
		expect(failed.ok).toBe(true);
		expect(failed.affordance).toEqual({ state: 'ungraded', reason: 'provider-failed' });
		expect(codes(failed.warnings)).toContain('APP_AFFORDANCE_UNGRADED');
		expect((await stored(from.store)).affordance).toBeUndefined();
		fail = false;
		const graded = await check(kernel);
		expect(graded.affordance).toMatchObject({ grade: 0.75 });
		expect(grading(provider)).toHaveLength(4);
	});

	it('P7-C3: a grade that outlasts its bound is ungraded (provider-failed), so the queue is held no longer', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
		try {
			let asked = 0;
			const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
			const { kernel, id } = await freshKernel([ADD, ADD, ADD, ADD], async (body, signal) => {
				asked += 1;
				// Each pick is well within its own minute, and four of them outlast the grade's two.
				await new Promise((resolve) => setTimeout(resolve, AFFORDANCE_LIMITS.gradeMs / 3));
				return provider.send(body, signal);
			});
			const checking = kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id });
			for (let step = 0; step < 8; step++)
				await vi.advanceTimersByTimeAsync(AFFORDANCE_LIMITS.gradeMs / 6);
			const checked = await checking;
			expect(checked.success, JSON.stringify(checked.error)).toBe(true);
			expect(checked.data?.report.affordance).toEqual({
				state: 'ungraded',
				reason: 'provider-failed',
			});
			expect(checked.data?.report.ok).toBe(true);
			expect(asked).toBeLessThan(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('P7-C3: a runner that ignores the signal still ends at the bound, and the queue takes the next write', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
		try {
			let asked = 0;
			const { kernel, id } = await freshKernel([ADD], undefined, () => {
				asked += 1;
				return new Promise(() => undefined);
			});
			const checking = kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id });
			for (let step = 0; step < 3; step++)
				await vi.advanceTimersByTimeAsync(AFFORDANCE_LIMITS.gradeMs / 2);
			const checked = await checking;
			expect(checked.data?.report.affordance).toEqual({
				state: 'ungraded',
				reason: 'provider-failed',
			});
			expect(asked).toBe(1);
			const read = await kernel.call<{ artifact: { revision: number; check: unknown } }>(
				'app-artifact-get',
				{ artifact: id }
			);
			expect(read.data?.artifact.check).not.toBeNull();
			const written = await kernel.call('app-draft-write', {
				artifact: id,
				expectedRevision: read.data?.artifact.revision,
				files: { 'README.md': '# Groceries\n\nWritten after the bound.\n' },
			});
			expect(written.success, JSON.stringify(written.error)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('P7-C3: the caller stopping a check mid-grade ends it provider-failed, records the check and asks no more', async () => {
		let asked = 0;
		const stop = new AbortController();
		const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
		const { kernel, id } = await freshKernel([ADD, ADD, ADD], async (body, signal) => {
			asked += 1;
			stop.abort();
			return provider.send(body, signal);
		});
		const checked = await kernel.call<{ report: AppCheckReportV1 }>(
			'app-check',
			{ artifact: id },
			{ signal: stop.signal }
		);
		expect(checked.success, JSON.stringify(checked.error)).toBe(true);
		expect(checked.data?.report.affordance).toEqual({
			state: 'ungraded',
			reason: 'provider-failed',
		});
		expect(asked).toBe(1);
		const read = await kernel.call<{ artifact: { check: { ok: boolean } | null } }>(
			'app-artifact-get',
			{ artifact: id }
		);
		expect(read.data?.artifact.check?.ok).toBe(true);
	});

	it('P7-C3: a read and a write while the model is asked journal in the store’s order, and the journal replays', async () => {
		const provider = createScenarioProvider({ grade: 'grade-groceries', delayMs: 0 });
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached: (() => void) | undefined;
		const asking = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const { kernel, journal, id, appCheck } = await freshKernel([ADD], async (body, signal) => {
			reached?.();
			await held;
			return provider.send(body, signal);
		});
		const checking = kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id });
		await asking;
		// A read meanwhile sees the draft before the check; a write waits for the check's turn of the queue.
		const read = await kernel.call<{ artifact: { revision: number; check: unknown } }>(
			'app-artifact-get',
			{ artifact: id }
		);
		expect(read.data?.artifact.check).toBeNull();
		const writing = kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: read.data?.artifact.revision,
			files: { 'README.md': '# Groceries\n\nWritten while grading.\n' },
		});
		release?.();
		const checked = await checking;
		expect(checked.data?.report.affordance).toMatchObject({ grade: 1 });
		const written = await writing;
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		const replayed = await replayKernel(await journal.read(), { appCheck });
		expect(replayed.report.diverged, JSON.stringify(replayed.report)).toBe(false);
	});

	it('P7-C3: a graded check replays from its journal entry, asking no model, with no divergence', async () => {
		const { kernel, journal, provider, id, appCheck } = await freshKernel([
			ADD,
			{ prompt: 'What is on it?', expect: 'groceries-item-list' },
		]);
		const checked = await kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id });
		expect(checked.data?.report.affordance).toMatchObject({ prompts: 2, correct: 1, grade: 0.5 });
		expect(codes(checked.data?.report.warnings ?? [])).toContain('APP_AFFORDANCE_LOW');
		const before = grading(provider).length;
		const replayed = await replayKernel(await journal.read(), { appCheck });
		expect(replayed.report.diverged, JSON.stringify(replayed.report)).toBe(false);
		expect(grading(provider)).toHaveLength(before);
	});

	it('P7-C3: a renamed import’s prompts still name its commands, so its check passes and grades them', async () => {
		const prompts = [ADD, { prompt: 'What is on it?', expect: 'groceries-item-list' }];
		const { kernel, provider } = await freshKernel(prompts);
		const copy = await kernel.call<{
			artifact: { id: string };
			renamed?: { from: string; to: string };
		}>('app-import', {
			files: { ...GROCERIES.files, [AFFORDANCE_FILE]: JSON.stringify({ prompts }) },
		});
		expect(copy.success, JSON.stringify(copy.error)).toBe(true);
		expect(copy.data?.renamed).toEqual({ from: 'groceries', to: 'groceries2' });
		const id = copy.data?.artifact.id as string;
		const read = await kernel.call<{ files: Record<string, string> }>('app-draft-read', {
			artifact: id,
		});
		expect(
			(
				JSON.parse(read.data?.files[AFFORDANCE_FILE] ?? '{}') as { prompts: AffordancePromptV1[] }
			).prompts.map((prompt) => prompt.expect)
		).toEqual(['groceries2-item-add', 'groceries2-item-list']);
		const checked = await kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id });
		expect(checked.data?.report.ok).toBe(true);
		expect(codes(checked.data?.report.refusals ?? [])).not.toContain('APP_AFFORDANCE_INVALID');
		expect(checked.data?.report.affordance).toMatchObject({ prompts: 2 });
		// The model is shown the copy's own commands.
		expect(JSON.stringify(grading(provider).at(-1)?.tools)).toContain('groceries2-item-add');
	});

	it('P7-C3: grading an installed copy’s draft runs none of the commands it picks', async () => {
		const { kernel, copilot, store } = await seed();
		await check(kernel);
		const published = await kernel.call('app-publish', {
			artifact: ART,
			revision: (await stored(store)).revision,
			changelog: 'First.',
		});
		expect(published.success, JSON.stringify(published.error)).toBe(true);
		expect(await kernel.call('groceries-item-list', {})).toMatchObject({
			success: true,
			data: { items: [] },
		});
		// New prompts grade again with the installed copy's commands registered: each pick names groceries-item-add.
		await write(kernel, {
			[AFFORDANCE_FILE]: JSON.stringify({
				prompts: [
					ADD,
					{ prompt: 'Add eggs', expect: 'groceries-item-add', input: { name: 'eggs' } },
				],
			}),
		});
		const regraded = await check(kernel);
		expect(regraded.affordance).toMatchObject({ prompts: 2 });
		expect(grading(copilot?.provider)).toHaveLength(6);
		expect(await kernel.call('groceries-item-list', {})).toMatchObject({
			success: true,
			data: { items: [] },
		});
	});
});
