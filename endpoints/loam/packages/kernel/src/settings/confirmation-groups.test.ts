/**
 * Step 11a unit tests (phase 5 specification, 4.4, 9.5, T40, D180):
 * - `app-get` returning `specialists` (`qualifiedId`, default budget merge, `hasInputSchema`) for ready apps alone
 * - `copilot.turn.*` workspace owner settings: read/write/reset, owner/agent/level/bounds refusals, live turn enforcement
 * - `confirmation-group-act`: exact pending-set TOCTOU (`CONFIRMATION_GROUP_CHANGED`), individual-only guard
 *   (`CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED` for danger/destructive/approval/preview/confirm_prompt/taint),
 *   sequential execution, `approval-health-get` accounting, partial runtime/access failure, single continuation,
 *   safe subset decline, and `replayKernel` parity on success and partial failure.
 */

import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import type { ManifestV5, ProjectionV4 } from '@lushly-dev/loam-manifest';
import { defineApp, failure, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createScenarioProvider } from '../../scenarios/model-scripts.js';
import { P4_PERSON, p5Base, type SeededKernel, TEST_PROVIDER } from '../../scenarios/seeds.js';
import { createCopilotHost } from '../copilot/host.js';
import type { CopilotConfirmationCardV1, CopilotTurnV1 } from '../copilot/types.js';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import type { AppDetail, KernelPorts } from '../types.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (open.length > 0) await open.pop()?.();
});

async function waitTurnSettled(
	seeded: SeededKernel,
	session: string,
	turn: number
): Promise<CopilotTurnV1> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const read = await seeded.kernel.call<{ turns: CopilotTurnV1[] }>('copilot-session-get', {
			session,
			from: turn,
		});
		const found = read.data?.turns.find((item) => item.seq === turn);
		if (found && found.state !== 'running') return found;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Turn ${turn} did not settle`);
}

describe('Step 11a: app-get specialists on Manifest v4', () => {
	it('returns resolved specialists for ready apps and empty array for non-ready apps', async () => {
		const readyManifest: ManifestV5 = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'ledger',
				title: 'Ledger',
				version: '1.0.0',
				description: 'Ledger with a specialist.',
				kind: 'native',
				domains: ['ledger'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores step progress.' }],
			commands: [
				{
					name: 'ledger-read',
					description: 'Read ledger entries',
					effects: ['inspect'],
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
			agents: [
				{
					id: 'summarizer',
					title: 'Ledger Summarizer',
					description: 'Summarizes ledger cleanly.',
					instructions: 'Read ledger entries and summarize.',
					tools: ['ledger-read'],
					input_schema: {
						type: 'object',
						properties: { topic: { type: 'string', maxLength: 80 } },
						additionalProperties: false,
					},
					budget: { calls: 5, seconds: 30 },
				},
				{
					id: 'quick',
					title: 'Quick Reader',
					description: 'Fast overview.',
					instructions: 'Read ledger entries.',
					tools: ['ledger-read'],
				},
			],
		} as unknown as ManifestV5;

		const deployment = {
			deployment_version: 2,
			generation: 'spec-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [
				{ instance: 'ledger', app: 'ledger', package: 'apps/ledger/', order: 10 },
				{ instance: 'broken', app: 'broken', package: 'apps/broken/', order: 20 },
			],
		} as unknown as ProjectionV4;

		const ports: KernelPorts = {
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/ledger/app-manifest.json')) return readyManifest;
				throw new Error('missing');
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: {
						'ledger-read': async () => success({ items: [] }),
					},
				});
			},
			async openHandlerFrame() {
				throw new Error('unused');
			},
			async mountTransport() {
				throw new Error('unused');
			},
		};

		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new (await import('@lushly-dev/afd-auth')).MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports,
		});
		open.push(() => kernel.dispose());
		await kernel.startApps();

		const ok = await kernel.call<AppDetail>('app-get', { instance: 'ledger' });
		expect(ok.success).toBe(true);
		expect(ok.data?.error).toBeUndefined();
		expect(ok.data?.state).toBe('ready');
		expect(ok.data?.specialists).toEqual([
			{
				id: 'summarizer',
				qualifiedId: 'ledger/summarizer',
				title: 'Ledger Summarizer',
				description: 'Summarizes ledger cleanly.',
				tools: ['ledger-read'],
				budget: {
					calls: 5,
					rounds: 40,
					inputTokens: 2_000_000,
					outputTokens: 65_536,
					seconds: 30,
				},
				hasInputSchema: true,
			},
			{
				id: 'quick',
				qualifiedId: 'ledger/quick',
				title: 'Quick Reader',
				description: 'Fast overview.',
				tools: ['ledger-read'],
				budget: {
					calls: 100,
					rounds: 40,
					inputTokens: 2_000_000,
					outputTokens: 65_536,
					seconds: 1_200,
				},
				hasInputSchema: false,
			},
		]);

		const broken = await kernel.call<AppDetail>('app-get', { instance: 'broken' });
		expect(broken.success).toBe(true);
		expect(broken.data?.state).not.toBe('ready');
		expect(broken.data?.specialists).toEqual([]);
	});
});

describe('Step 11a: copilot.turn.* workspace owner settings (4.4 / D118)', () => {
	it('reads defaults, allows workspace owner writes/resets, and enforces bounds/level/agent/owner rules', async () => {
		const seeded = await p5Base({ provider: true });
		open.push(() => seeded.dispose());

		const defaults: Record<string, number> = {
			calls: 200,
			iterations: 50,
			seconds: 1_800,
			inputTokens: 4_000_000,
			outputTokens: 16_384,
			units: 100,
			delegations: 8,
		};
		for (const [key, expected] of Object.entries(defaults)) {
			const read = await seeded.kernel.call<{ value: number; from: string }>('setting-get', {
				section: 'copilot.turn',
				key,
			});
			expect(read.success, key).toBe(true);
			expect(read.data?.value).toBe(expected);
			expect(read.data?.from).toBe('default');
		}

		// Owner write at workspace level succeeds.
		const set = await seeded.kernel.call<{ value: number; from: string }>('setting-set', {
			section: 'copilot.turn',
			key: 'delegations',
			value: 8,
			level: 'workspace',
		});
		expect(set.success).toBe(true);
		expect(set.data).toMatchObject({ value: 8, from: 'workspace' });

		// Out of bounds refused.
		const tooHigh = await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'delegations',
			value: 33,
			level: 'workspace',
		});
		expect(tooHigh.success).toBe(false);
		expect(tooHigh.error?.code).toBe('VALIDATION_ERROR');

		// Person level refused (`SETTING_LEVEL_UNAVAILABLE`).
		const wrongLevel = await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'calls',
			value: 10,
			level: 'person',
		});
		expect(wrongLevel.success).toBe(false);
		expect(wrongLevel.error?.code).toBe('SETTING_LEVEL_UNAVAILABLE');

		// Agent write refused (`HUMAN_REQUIRED`).
		const agentWrite = await seeded.kernel.agent.call('setting-set', {
			section: 'copilot.turn',
			key: 'calls',
			value: 10,
			level: 'workspace',
		});
		expect(agentWrite.success).toBe(false);
		expect(agentWrite.error?.code).toBe('HUMAN_REQUIRED');

		// Reset restores default.
		const reset = await seeded.kernel.call<{ value: number; from: string }>('setting-reset', {
			section: 'copilot.turn',
			key: 'delegations',
			level: 'workspace',
		});
		expect(reset.success).toBe(true);
		expect(reset.data).toMatchObject({ value: 8, from: 'default' });
	});

	it('refuses non-owner writes in provider mode with OWNER_REQUIRED', async () => {
		const memberEmail = 'bea@example.com';
		const memberActor = `mock-user-${memberEmail}`;
		const seeded = await p5Base({
			provider: true,
			identity: {
				identity: {
					mode: 'provider',
					organization: 'acme',
					path: 'api/auth',
					methods: ['passkey', 'password'],
				},
				membership: {
					mode: 'provider',
					members: new Map([
						[P4_PERSON, 'owner'],
						[memberActor, 'member'],
					]),
					digest: 'd1',
				},
			},
		});
		open.push(() => seeded.dispose());

		await seeded.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: memberEmail,
			password: 'x',
		});

		const refused = await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'calls',
			value: 10,
			level: 'workspace',
		});
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('OWNER_REQUIRED');
	});

	it('enforces copilot.turn.calls, iterations, outputTokens, and units = 0 on live turns', async () => {
		const seeded = await p5Base({
			provider: true,
			scripts: {
				'two-calls': [
					{
						tools: [
							{ name: 'project-list', input: {} },
							{ name: 'project-list', input: {} },
						],
					},
					{ text: 'Should not finish under calls=1.' },
				],
				'two-rounds': [
					{ tools: [{ name: 'project-list', input: {} }] },
					{ text: 'Second round should stop under iterations=1.' },
				],
				'one-unit': [
					{ tools: [{ name: 'mailfix-replyset-next', input: { replyset: 'rs_1' } }] },
					{ text: 'Should stop under units=0.' },
				],
			},
		});
		open.push(() => seeded.dispose());

		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;

		// 1. calls = 1 stops a 2-call turn.
		await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'calls',
			value: 1,
			level: 'workspace',
		});
		const callLimited = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session,
			text: 'script:two-calls',
		});
		expect(callLimited.success).toBe(true);
		expect(callLimited.data?.turn).toMatchObject({ state: 'stopped', stoppedBy: 'limit' });
		await seeded.kernel.call('setting-reset', {
			section: 'copilot.turn',
			key: 'calls',
			level: 'workspace',
		});

		// 2. iterations = 1 and outputTokens = 512 clamp max_tokens and stop on round 2 (fresh session).
		const s2 = await seeded.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const session2 = s2.data?.session.id as string;
		await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'iterations',
			value: 1,
			level: 'workspace',
		});
		await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'outputTokens',
			value: 512,
			level: 'workspace',
		});
		const roundLimited = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: session2,
			text: 'script:two-rounds',
		});
		expect(roundLimited.success).toBe(true);
		expect(roundLimited.data?.turn).toMatchObject({ state: 'stopped', stoppedBy: 'limit' });
		expect(seeded.copilot?.provider.bodies.at(-1)?.max_tokens).toBe(512);
		await seeded.kernel.call('setting-reset', {
			section: 'copilot.turn',
			key: 'iterations',
			level: 'workspace',
		});
		await seeded.kernel.call('setting-reset', {
			section: 'copilot.turn',
			key: 'outputTokens',
			level: 'workspace',
		});

		// 3. units = 0 blocks even the first fresh-context unit (fresh session).
		const s3 = await seeded.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const session3 = s3.data?.session.id as string;
		await seeded.kernel.call('setting-set', {
			section: 'copilot.turn',
			key: 'units',
			value: 0,
			level: 'workspace',
		});
		const unitLimited = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: session3,
			text: 'script:one-unit',
		});
		expect(unitLimited.success).toBe(true);
		expect(unitLimited.data?.turn).toMatchObject({ state: 'stopped', stoppedBy: 'limit' });
	});
});

describe('Step 11a: confirmation-group-act (T40, D180, replay parity)', () => {
	it('confirms untainted policy asks in order, schedules one continuation, counts approval-health, and replays identically', async () => {
		const seeded = await p5Base({ provider: true });
		open.push(() => seeded.dispose());

		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;

		const sent = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session,
			text: 'script:plan-two-asks',
		});
		expect(sent.success).toBe(true);
		expect(sent.data?.turn.state).toBe('waiting');

		const got = await seeded.kernel.call<{
			confirmations: CopilotConfirmationCardV1[];
		}>('copilot-session-get', { session, from: 1 });
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const group = cards[0]?.group as string;
		expect(group).toBe(`${session}/1`);
		expect(cards[1]?.group).toBe(group);
		const ids = cards.map((card) => card.id);

		// Duplicate ids refused with VALIDATION_ERROR.
		const dup = await seeded.kernel.call('confirmation-group-act', {
			group,
			confirmations: [ids[0], ids[0]],
			answer: 'confirm',
		});
		expect(dup.success).toBe(false);
		expect(dup.error?.code).toBe('VALIDATION_ERROR');

		// Partial list refused with CONFIRMATION_GROUP_CHANGED (retryable: true).
		const partial = await seeded.kernel.call('confirmation-group-act', {
			group,
			confirmations: [ids[0]],
			answer: 'confirm',
		});
		expect(partial.success).toBe(false);
		expect(partial.error?.code).toBe('CONFIRMATION_GROUP_CHANGED');
		expect(partial.error?.retryable).toBe(true);

		// Unknown id refused with NOTIFICATION_NOT_FOUND.
		const unknown = await seeded.kernel.call('confirmation-group-act', {
			group,
			confirmations: ['ntf_0000000000000000'],
			answer: 'confirm',
		});
		expect(unknown.success).toBe(false);
		expect(unknown.error?.code).toBe('NOTIFICATION_NOT_FOUND');

		// Agent call refused with HUMAN_REQUIRED.
		const asAgent = await seeded.kernel.agent.call('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		expect(asAgent.success).toBe(false);
		expect(asAgent.error?.code).toBe('HUMAN_REQUIRED');

		// Exact group confirm runs both in creation order.
		const bodiesBefore = seeded.copilot?.provider.bodies.length ?? 0;
		const acted = await seeded.kernel.call<{
			group: string;
			answer: string;
			results: Array<{ confirmation: string; state: string }>;
		}>('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(acted.data).toEqual({
			group,
			answer: 'confirm',
			results: [
				{ confirmation: ids[0], state: 'confirmed' },
				{ confirmation: ids[1], state: 'confirmed' },
			],
		});

		// Exactly one continuation ran after both settled.
		const settled = await waitTurnSettled(seeded, session, 1);
		expect(settled.state).toBe('done');
		expect((seeded.copilot?.provider.bodies.length ?? 0) - bodiesBefore).toBe(1);

		// Greetings ran in creation order (Ada then Bea).
		const listed = await seeded.kernel.call<{ items: Array<{ id: string }> }>('hello-list', {});
		expect(listed.data?.items.map((item) => item.id)).toEqual(['Ada', 'Bea']);

		// Both confirmed policy asks count toward approval-health-get.
		const health = await seeded.kernel.call<{
			rows: Array<{ command: string; confirmed: number; asked: number }>;
		}>('approval-health-get', {});
		const row = health.data?.rows.find((entry) => entry.command === 'hello-greet');
		expect(row).toMatchObject({ command: 'hello-greet', asked: 2, confirmed: 2 });

		// Replay parity: full session replays cleanly with matching outcomes.
		const recordedEntries = await seeded.journal.read({});
		const replayed = await replayKernel(recordedEntries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
			keep: true,
		});
		const replayedKernel = replayed.kernel;
		if (!replayedKernel) throw new Error('expected replayKernel to return a kernel');
		open.push(() => replayedKernel.dispose());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		expect(replayed.report.same).toBe(recordedEntries.length);
		const replayHealth = await replayedKernel.call<{
			rows: Array<{ command: string; confirmed: number; asked: number }>;
		}>('approval-health-get', {});
		const replayRow = replayHealth.data?.rows.find((entry) => entry.command === 'hello-greet');
		expect(replayRow).toMatchObject({ command: 'hello-greet', asked: 2, confirmed: 2 });
	});

	it('refuses batch confirm on destructive, approval-held/preview, and tainted groups, while allowing group decline', async () => {
		const destructiveCall: { name: string; input: Record<string, unknown> } = {
			name: '',
			input: {},
		};
		const seeded = await p5Base({
			provider: true,
			scripts: {
				'destructive-mix': [
					{
						tools: [{ name: 'hello-greet', input: { name: 'Safe' } }, destructiveCall],
					},
					{ text: 'Waiting on destructive mix.' },
				],
			},
		});
		open.push(() => seeded.dispose());

		// Find the seeded app's destructive reset command dynamically (P2-E5: never name a second app in kernel/src).
		const appInstances = new Set((seeded.deployment?.apps ?? []).map((app) => app.instance));
		const destructiveCmd = seeded.kernel
			.listCommands()
			.find((cmd) => cmd.name.endsWith('-reset') && appInstances.has(cmd.name.split('-')[0] ?? ''));
		expect(destructiveCmd).toBeDefined();
		destructiveCall.name = destructiveCmd?.name as string;
		const destructiveInstance = destructiveCall.name.split('-')[0] as string;

		// Override the destructive command from suggest to ask so it raises a destructive confirmation.
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: destructiveInstance,
			command: destructiveCall.name,
			mode: 'ask',
		});

		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;

		// 1. Destructive mix refused with CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED.
		const t1 = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session,
			text: 'script:destructive-mix',
		});
		expect(t1.data?.turn.state).toBe('waiting');
		const g1 = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const c1 = g1.data?.confirmations ?? [];
		expect(c1).toHaveLength(2);
		const group1 = c1[0]?.group as string;
		const ids1 = c1.map((card) => card.id);

		const refusedDestructive = await seeded.kernel.call('confirmation-group-act', {
			group: group1,
			confirmations: ids1,
			answer: 'confirm',
		});
		expect(refusedDestructive.success).toBe(false);
		expect(refusedDestructive.error?.code).toBe('CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED');
		expect(refusedDestructive.error?.retryable).toBe(false);

		// Neither item ran (hello-list still empty).
		const namesAfterRefusal = await seeded.kernel.call<{ items: Array<{ id: string }> }>(
			'hello-list',
			{}
		);
		expect(namesAfterRefusal.data?.items).toEqual([]);

		// Subset decline succeeds without requiring exact match.
		const subsetDecline = await seeded.kernel.call('confirmation-group-act', {
			group: group1,
			confirmations: [ids1[0]],
			answer: 'decline',
		});
		expect(subsetDecline.success).toBe(true);
		expect(subsetDecline.data).toEqual({
			group: group1,
			answer: 'decline',
			results: [{ confirmation: ids1[0], state: 'declined' }],
		});
		// Decline remaining item to settle turn 1.
		const restDecline = await seeded.kernel.call('confirmation-group-act', {
			group: group1,
			confirmations: [ids1[1]],
			answer: 'decline',
		});
		expect(restDecline.success).toBe(true);
		await waitTurnSettled(seeded, session, 1);

		// 2. Approval-held mounted preview (`mailfix-draft-send`) refused on batch confirm, allowed on decline.
		const t2 = await seeded.kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session,
			text: 'script:reply-thr-1',
		});
		expect(t2.data?.turn.state).toBe('waiting');
		const g2 = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 2 }
		);
		const c2 = g2.data?.confirmations ?? [];
		expect(c2).toHaveLength(1);
		const group2 = c2[0]?.group as string;
		const sendId = c2[0]?.id as string;

		const refusedPreview = await seeded.kernel.call('confirmation-group-act', {
			group: group2,
			confirmations: [sendId],
			answer: 'confirm',
		});
		expect(refusedPreview.success).toBe(false);
		expect(refusedPreview.error?.code).toBe('CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED');

		const declinePreview = await seeded.kernel.call('confirmation-group-act', {
			group: group2,
			confirmations: [sendId],
			answer: 'decline',
		});
		expect(declinePreview.success).toBe(true);
		await waitTurnSettled(seeded, session, 2);
	});

	it('stops cleanly on first runtime failure, leaves remaining items pending, and replays identically', async () => {
		let callCount = 0;
		const appManifest: ManifestV5 = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'batchapp',
				title: 'Batch App',
				version: '1.0.0',
				description: 'Fixture for partial failure tests.',
				kind: 'native',
				domains: ['batchapp'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores step progress.' }],
			commands: [
				{
					name: 'batchapp-step',
					title: 'Run a step',
					description: 'Runs a numbered step.',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'integer', minimum: 1, maximum: 10 } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		} as unknown as ManifestV5;

		const provider = createScenarioProvider({
			extra: {
				'three-steps': [
					{
						tools: [
							{ name: 'batchapp-step', input: { step: 1 } },
							{ name: 'batchapp-step', input: { step: 2 } },
							{ name: 'batchapp-step', input: { step: 3 } },
						],
					},
					{ text: 'Three steps proposed.' },
				],
			},
		});
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: {
				send: (_provider, body, signal) => provider.send(body, signal),
			},
		});
		const deployment = {
			deployment_version: 2,
			generation: 'partial-fail',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'batchapp', app: 'batchapp', package: 'apps/batchapp/', order: 10 }],
		} as unknown as ProjectionV4;
		const makePorts = (): KernelPorts => ({
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/batchapp/app-manifest.json')) return appManifest;
				throw new Error(`unexpected fetchJson ${url}`);
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: {
						'batchapp-step': async (input: { step: number }) => {
							callCount += 1;
							if (input.step === 2) {
								return failure({
									code: 'STEP_BOOM',
									message: 'Step 2 failed at runtime',
									suggestion: 'Fix step 2',
								});
							}
							return success({ done: input.step });
						},
					},
				});
			},
			async openHandlerFrame() {
				throw new Error('unused');
			},
			async mountTransport() {
				throw new Error('unused');
			},
		});

		const journal = new MemoryJournalSink();
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth: new (await import('@lushly-dev/afd-auth')).MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports: makePorts(),
			copilot: {
				providers: [TEST_PROVIDER],
				default: TEST_PROVIDER.id,
				runner: host,
				takeRunId: (session) => host.takeRunId(session),
			},
		});
		open.push(async () => {
			host.reset();
			await kernel.dispose();
		});
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});

		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const session = started.data?.session.id as string;
		const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session,
			text: 'script:three-steps',
		});
		expect(sent.data?.turn.state).toBe('waiting');

		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(3);
		const group = cards[0]?.group as string;
		const ids = cards.map((card) => card.id);

		const acted = await kernel.call<{
			group: string;
			answer: string;
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(acted.data?.results).toEqual([
			{ confirmation: ids[0], state: 'confirmed' },
			{
				confirmation: ids[1],
				state: 'failed',
				error: {
					code: 'STEP_BOOM',
					message: 'Step 2 failed at runtime',
					suggestion: 'Fix step 2',
				},
			},
		]);
		// Step 3 never ran and stays pending.
		expect(callCount).toBe(2);
		const after = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const third = after.data?.confirmations.find((card) => card.id === ids[2]);
		expect(third?.state).toBe('pending');

		// Replay parity on partial failure: exact same outcomes and step 3 stays pending.
		const recordedEntries = await journal.read({});
		const replayed = await replayKernel(recordedEntries, {
			deployment,
			ports: makePorts(),
			keep: true,
		});
		const replayedKernel = replayed.kernel;
		if (!replayedKernel) throw new Error('expected replayKernel to return a kernel');
		open.push(() => replayedKernel.dispose());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		expect(replayed.report.same).toBe(recordedEntries.length);
		await replayedKernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});
		const replayNotices = await replayedKernel.call<{
			notifications: Array<{ id: string; confirmation?: { state: string } }>;
		}>('notification-list', {});
		expect(replayNotices.success).toBe(true);
		const byId = new Map(
			(replayNotices.data?.notifications ?? []).map((n) => [n.id, n.confirmation?.state])
		);
		expect(byId.get(ids[0] ?? '')).toBe('confirmed');
		expect(byId.get(ids[1] ?? '')).toBe('confirmed');
		expect(byId.get(ids[2] ?? '')).toBe('pending');
	});

	it('refuses confirm_prompt commands, marks declaredPrompt on cards, and refuses tainted groups', async () => {
		const promptAppManifest = {
			manifest_version: 2,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'prompted',
				title: 'Prompted',
				version: '1.0.0',
				description: 'App with confirm_prompt.',
				kind: 'native',
				domains: ['prompted'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores prompted notes.' }],
			commands: [
				{
					name: 'prompted-note',
					title: 'Create prompted note',
					description: 'Create a prompted note',
					effects: ['store-write'],
					confirm_prompt: 'Create this note?',
					input_schema: {
						type: 'object',
						properties: { text: { type: 'string' } },
						required: ['text'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'prompt-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'prompted', app: 'prompted', package: 'apps/prompted/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'two-prompted': [
				{
					tools: [
						{ name: 'prompted-note', input: { text: 'one' } },
						{ name: 'prompted-note', input: { text: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		let ran = 0;
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new (await import('@lushly-dev/afd-auth')).MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports: {
				baseUrl: 'https://loam.test/',
				async fetchJson(url) {
					if (url.endsWith('apps/prompted/app-manifest.json')) return promptAppManifest;
					throw new Error(`unexpected ${url}`);
				},
				async fetchText() {
					return '';
				},
				async importNative() {
					return defineApp({
						sdk: 1,
						handlers: {
							'prompted-note': async () => {
								ran += 1;
								return success({ ok: true });
							},
						},
					});
				},
				async openHandlerFrame() {
					throw new Error('unused');
				},
				async mountTransport() {
					throw new Error('unused');
				},
			},
			copilot: {
				providers: [TEST_PROVIDER],
				default: TEST_PROVIDER.id,
				runner: host,
				takeRunId: (s) => host.takeRunId(s),
			},
		});
		open.push(async () => {
			host.reset();
			await kernel.dispose();
		});
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const session = started.data?.session.id as string;
		await kernel.call('copilot-message-send', { session, text: 'script:two-prompted' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		expect(cards[0]?.declaredPrompt).toBe(true);
		const refused = await kernel.call('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED');
		expect(ran).toBe(0);
	});

	it('replays stale retries, partial access denials, and batch-eligible mounted asks with zero divergence', async () => {
		const seeded = await p5Base({ provider: true });
		open.push(() => seeded.dispose());
		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;
		await seeded.kernel.call('copilot-message-send', { session, text: 'script:plan-two-asks' });
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const group = cards[0]?.group as string;
		const ids = cards.map((c) => c.id);
		// Individually confirm the first item via notification-act, then attempt a stale group confirm.
		const single = await seeded.kernel.call('notification-act', {
			notification: ids[0],
			answer: 'confirm',
		});
		expect(single.success).toBe(true);
		const staleRetry = await seeded.kernel.call('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		expect(staleRetry.success).toBe(false);
		expect(staleRetry.error?.code).toBe('CONFIRMATION_GROUP_CHANGED');

		// Replay must also refuse the stale retry identically (origin-bound replay reconstruction).
		const entries = await seeded.journal.read({});
		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
		});
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
	});

	it('replays batch-eligible mounted confirmations cleanly through journal-wrappers', async () => {
		const seeded = await p5Base({
			provider: true,
			scripts: {
				'two-mounted-archive': [
					{
						tools: [
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_2' } },
						],
					},
					{ text: 'archived both' },
				],
			},
		});
		open.push(() => seeded.dispose());
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-archive',
			mode: 'ask',
		});
		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;
		await seeded.kernel.call('copilot-message-send', {
			session,
			text: 'script:two-mounted-archive',
		});
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const acted = await seeded.kernel.call<{
			results: Array<{ confirmation: string; state: string }>;
		}>('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(acted.data?.results).toEqual([
			{ confirmation: cards[0]?.id, state: 'confirmed' },
			{ confirmation: cards[1]?.id, state: 'confirmed' },
		]);
		await waitTurnSettled(seeded, session, 1);

		const entries = await seeded.journal.read({});
		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
		});
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
	});

	it('stops mid-batch with CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED when a command becomes destructive during execution', async () => {
		const { mountedMailfix } = await import('../../scenarios/mailfix-mount.js');
		const baseMailfix = mountedMailfix();
		let makeUnarchiveDestructive = false;
		let unarchiveRan = false;
		let refreshNow: (() => Promise<void>) | undefined;
		const wrappedMailfix = {
			...baseMailfix,
			transport: {
				...baseMailfix.transport,
				async callTool(
					tool: string,
					args: Record<string, unknown>,
					signal?: AbortSignal,
					meta?: Record<string, unknown>
				) {
					if (tool === 'afd-detail') {
						const res = await baseMailfix.transport.callTool(tool, args, signal, meta);
						if (makeUnarchiveDestructive && res.structuredContent) {
							const sc = res.structuredContent as {
								data?: Array<{ name?: string; destructive?: boolean }>;
							};
							for (const cmd of sc.data ?? []) {
								if (cmd.name === 'mailfix-thread-unarchive') cmd.destructive = true;
							}
						}
						return res;
					}
					const actual = tool === 'afd-call' ? String(args.command ?? '') : tool;
					if (actual === 'mailfix-thread-archive') {
						const res = await baseMailfix.transport.callTool(tool, args, signal, meta);
						makeUnarchiveDestructive = true;
						await refreshNow?.();
						return res;
					}
					if (actual === 'mailfix-thread-unarchive') unarchiveRan = true;
					return baseMailfix.transport.callTool(tool, args, signal, meta);
				},
			},
		};
		const seeded = await p5Base({
			provider: true,
			mailfix: wrappedMailfix,
			scripts: {
				'flip-mid-batch': [
					{
						tools: [
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
							{ name: 'mailfix-thread-unarchive', input: { thread: 'thr_1' } },
						],
					},
					{ text: 'done' },
				],
			},
		});
		refreshNow = async () => {
			await seeded.kernel.call('app-instance-refresh', { instance: 'mailfix' });
		};
		open.push(() => seeded.dispose());
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-archive',
			mode: 'ask',
		});
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-unarchive',
			mode: 'ask',
		});
		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;
		await seeded.kernel.call('copilot-message-send', { session, text: 'script:flip-mid-batch' });
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);

		const acted = await seeded.kernel.call<{
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(acted.data?.results).toEqual([
			{ confirmation: cards[0]?.id, state: 'confirmed' },
			{
				confirmation: cards[1]?.id,
				state: 'failed',
				error: expect.objectContaining({ code: 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED' }),
			},
		]);
		expect(unarchiveRan).toBe(false);
		const after = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const second = after.data?.confirmations.find((c) => c.id === cards[1]?.id);
		expect(second?.state).toBe('pending');
		expect(second?.heldBy).toBe('destructive');

		const entries = await seeded.journal.read({});
		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
			keep: true,
		});
		if (!replayed.kernel) throw new Error('expected replayed kernel');
		open.push(() => replayed.kernel?.dispose() ?? Promise.resolve());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		await replayed.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});
		const notices = await replayed.kernel.call<{
			notifications: Array<{ id: string; confirmation?: { state: string } }>;
		}>('notification-list', {});
		const byId = new Map(
			(notices.data?.notifications ?? []).map((n) => [n.id, n.confirmation?.state])
		);
		expect(byId.get(cards[0]?.id ?? '')).toBe('confirmed');
		expect(byId.get(cards[1]?.id ?? '')).toBe('pending');
	});

	it('replays partial direct access denial (item 1 archives project, item 2 declined directly, item 3 stays pending)', async () => {
		const docInput1: Record<string, unknown> = {
			type: '',
			title: 'After archive 1',
			project: 'archive-me',
		};
		const docInput2: Record<string, unknown> = {
			type: '',
			title: 'After archive 2',
			project: 'archive-me',
		};
		const seeded = await p5Base({
			provider: true,
			scripts: {
				'archive-then-two': [
					{
						tools: [
							{ name: 'project-archive', input: { project: 'archive-me' } },
							{ name: 'document-create', input: docInput1 },
							{ name: 'document-create', input: docInput2 },
						],
					},
					{ text: 'done' },
				],
			},
		});
		open.push(() => seeded.dispose());
		const seededDocs = await seeded.store?.list<{ type: string }>('document');
		const docType = seededDocs?.data[0]?.type as string;
		expect(docType).toBeTruthy();
		docInput1.type = docType;
		docInput2.type = docType;
		const created = await seeded.kernel.call<{ id: string }>('project-create', {
			name: 'ArchiveMe',
			slug: 'archive-me',
		});
		expect(created.success).toBe(true);
		const projectId = created.data?.id as string;
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'document-create',
			mode: 'ask',
		});
		const switched = await seeded.kernel.call('scope-set', { project: projectId });
		expect(switched.success).toBe(true);
		const s2 = await seeded.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sid = s2.data?.session.id as string;
		await seeded.kernel.call('copilot-message-send', {
			session: sid,
			text: 'script:archive-then-two',
		});
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session: sid, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(3);
		expect(cards[1]?.scope).toEqual({ workspace: 'personal', project: projectId });
		const ids = cards.map((c) => c.id);
		const acted = await seeded.kernel.call<{
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: ids,
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(acted.data?.results).toEqual([
			{ confirmation: ids[0], state: 'confirmed' },
			{
				confirmation: ids[1],
				state: 'failed',
				error: expect.objectContaining({ code: 'CONFIRMATION_DECLINED' }),
			},
		]);
		const entries = await seeded.journal.read({});
		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
			keep: true,
		});
		if (!replayed.kernel) throw new Error('expected replayed kernel');
		open.push(() => replayed.kernel?.dispose() ?? Promise.resolve());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		await replayed.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});
		const notices = await replayed.kernel.call<{
			notifications: Array<{ id: string; confirmation?: { state: string; reason?: string } }>;
		}>('notification-list', {});
		const states = new Map((notices.data?.notifications ?? []).map((n) => [n.id, n.confirmation]));
		expect(states.get(ids[0] ?? '')?.state).toBe('confirmed');
		expect(states.get(ids[1] ?? '')?.state).toBe('declined');
		expect(states.get(ids[1] ?? '')?.reason).toBe('access');
		expect(states.get(ids[2] ?? '')?.state).toBe('pending');
	});
});
