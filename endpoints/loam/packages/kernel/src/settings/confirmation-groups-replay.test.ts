/**
 * Focused regression tests for confirmation-group-act journal redaction, mixed mounted/native
 * replay, kernel-owned pre-dispatch refusal sentinel, and concurrent-submit replay (Step 11a).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, type JournalRecord, MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import type { ProjectionV4 } from '@lushly-dev/loam-manifest';
import { defineApp, failure, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { mountedMailfix } from '../../scenarios/mailfix-mount.js';
import { createScenarioProvider } from '../../scenarios/model-scripts.js';
import { P4_PERSON, p5Base, TEST_PROVIDER } from '../../scenarios/seeds.js';
import { createCopilotHost } from '../copilot/host.js';
import type { CopilotConfirmationCardV1 } from '../copilot/types.js';
import { createKernel } from '../kernel.js';
import { createJournalWrappers, redactWrapped } from '../late/journal-wrappers.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import type { KernelPorts } from '../types.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (open.length > 0) await open.pop()?.();
});

describe('confirmation-group-act journal redaction and replay hardening', () => {
	it('builds journaled per-item errors from accepted child outcomes and omits text without provenance', async () => {
		// 1. Direct redactWrapped unit check: missing provenance strips child error text; tracked missing child marks lossy.
		const sampleRecord = {
			seq: 10,
			traceId: 't-grp-1',
			timestamp: '2026-01-01T00:00:00.000Z',
			command: 'confirmation-group-act',
			input: { group: 'g1', confirmations: ['ntf_1'], answer: 'confirm' },
			result: {
				success: true,
				data: {
					group: 'g1',
					answer: 'confirm',
					results: [
						{
							confirmation: 'ntf_1',
							state: 'failed',
							error: {
								code: 'UPSTREAM_ERROR',
								message: 'secret raw upstream message',
								suggestion: 'secret raw suggestion',
							},
						},
					],
				},
			},
			contextDigest: { interface: 'palette' },
		} as unknown as JournalRecord;

		const noProv = redactWrapped(sampleRecord, (r) => r);
		const noProvItem = (
			noProv.result.data as {
				results: Array<{ error?: { code: string; message: string; suggestion?: string } }>;
			}
		).results[0];
		expect(noProvItem?.error).toEqual({ code: 'UPSTREAM_ERROR', message: '' });

		const wrappers = createJournalWrappers(() => true);
		wrappers.begin('confirmation-group-act', 't-grp-1');
		wrappers.started('t-grp-1', 'origin', 'ntf_1');
		const missingChild = wrappers.redact(
			sampleRecord,
			(r) => r,
			() => true
		);
		const missingItem = (
			missingChild.result.data as {
				results: Array<{ error?: { code: string; message: string; suggestion?: string } }>;
			}
		).results[0];
		expect(missingItem?.error).toEqual({ code: 'UPSTREAM_ERROR', message: '' });
		expect((missingChild as unknown as { unreplayable?: boolean }).unreplayable).toBe(true);
		expect((missingChild as unknown as { lossy?: boolean }).lossy).toBe(true);
		wrappers.end('t-grp-1');

		// 2. End-to-end mounted failure whose raw error exceeds mounted.ts's boundedError length:
		// group journal entry must keep only the child's journal-accepted error text and replay cleanly.
		const baseMailfix = mountedMailfix();
		const hugeDetail = 'SECRET-RAW-DETAIL-'.repeat(16_000);
		let spoofPaletteSettle: (() => Promise<void>) | undefined;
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
					const actual = tool === 'afd-call' ? String(args.command ?? '') : tool;
					if (
						actual === 'mailfix-thread-archive' &&
						args.input &&
						(args.input as { thread?: string }).thread === 'thr_2'
					) {
						// Attempt a non-boot palette `prompt-settle` call while the confirmation is active:
						// must be refused and must NEVER mark `declinedRuns` to bypass bounded error redaction.
						await spoofPaletteSettle?.();
						return {
							content: [],
							isError: true,
							structuredContent: {
								success: false,
								error: {
									code: 'CONFIRMATION_DECLINED',
									message: `Mail failed: ${hugeDetail}`,
									suggestion: `Try again: ${hugeDetail}`,
								},
							},
						};
					}
					return baseMailfix.transport.callTool(tool, args, signal, meta);
				},
			},
		};
		const seeded = await p5Base({
			provider: true,
			mailfix: wrappedMailfix,
			scripts: {
				'mounted-fail-bounded': [
					{
						tools: [
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_2' } },
						],
					},
					{ text: 'done' },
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
			text: 'script:mounted-fail-bounded',
		});
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		spoofPaletteSettle = async () => {
			const refused = await seeded.kernel.call('prompt-settle', {
				settle: {
					id: cards[1]?.id,
					person: P4_PERSON,
					command: 'mailfix-thread-archive',
					state: 'declined',
				},
			});
			expect(refused.success).toBe(false);
		};
		const acted = await seeded.kernel.call('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);

		const entries = await seeded.journal.read({});
		const childEntry = entries.find(
			(e) => e.command === 'mailfix-thread-archive' && e.context?.confirmation === cards[1]?.id
		);
		const groupEntry = entries.find((e) => e.command === 'confirmation-group-act');
		const groupFailed = (
			groupEntry?.result.data as {
				results?: Array<{
					confirmation: string;
					state: string;
					error?: { code: string; message: string; suggestion?: string };
				}>;
			}
		)?.results?.find((r) => r.confirmation === cards[1]?.id);
		expect(childEntry?.result.success).toBe(false);
		expect(groupFailed?.error?.message).toBe(childEntry?.result.error?.message);
		expect(groupFailed?.error?.suggestion).toBe(childEntry?.result.error?.suggestion);
		expect(groupFailed?.error?.message?.length ?? 0).toBeLessThan(hugeDetail.length);

		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
		});
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
	});

	it('replays mixed groups (item 1 mounted succeeds, item 2 denied directly) with matching final row states', async () => {
		const baseMailfix = mountedMailfix();
		let archiveProjectNow: (() => Promise<void>) | undefined;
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
					const actual = tool === 'afd-call' ? String(args.command ?? '') : tool;
					const res = await baseMailfix.transport.callTool(tool, args, signal, meta);
					if (actual === 'mailfix-thread-archive') {
						await archiveProjectNow?.();
					}
					return res;
				},
			},
		};
		const docInput1: Record<string, unknown> = {
			type: '',
			title: 'Mixed 1',
			project: 'mixed-proj',
		};
		const docInput2: Record<string, unknown> = {
			type: '',
			title: 'Mixed 2',
			project: 'mixed-proj',
		};
		const seeded = await p5Base({
			provider: true,
			mailfix: wrappedMailfix,
			scripts: {
				'mixed-mounted-direct-deny': [
					{
						tools: [
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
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
		docInput1.type = docType;
		docInput2.type = docType;
		const created = await seeded.kernel.call<{ id: string }>('project-create', {
			name: 'MixedProj',
			slug: 'mixed-proj',
		});
		const projectId = created.data?.id as string;
		archiveProjectNow = async () => {
			await seeded.kernel.call('project-archive', { project: 'mixed-proj' });
		};
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-archive',
			mode: 'ask',
		});
		await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'document-create',
			mode: 'ask',
		});
		await seeded.kernel.call('scope-set', { project: projectId });
		const started = await seeded.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		const session = started.data?.session.id as string;
		await seeded.kernel.call('copilot-message-send', {
			session,
			text: 'script:mixed-mounted-direct-deny',
		});
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(3);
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

	/**
	 * Two calls of an agent's, each asked about: one to a connected app, and a document made in a project. `close` closes the
	 * project to the person. Set as `during.call`, it runs while the connected app answers.
	 */
	const asked = async (order: 'app first' | 'app last') => {
		const mailfix = mountedMailfix();
		const { transport } = mailfix;
		const during: { call?: () => Promise<unknown> } = {};
		const draft: Record<string, unknown> = { title: 'Draft', project: 'mixed-proj' };
		const identity = {
			mode: 'provider' as const,
			organization: 'org_1',
			path: 'api/auth',
			methods: ['password' as const],
		};
		const membership = {
			mode: 'provider' as const,
			members: new Map([[P4_PERSON, 'owner' as const]]),
			digest: 'd1',
		};
		const seeded = await p5Base({
			provider: true,
			identity: { identity, membership },
			mailfix: {
				...mailfix,
				transport: {
					...transport,
					async callTool(...asked: Parameters<typeof transport.callTool>) {
						const [tool, args] = asked;
						const answer = await transport.callTool(...asked);
						const { command } = args as { command?: string };
						if (`${tool} ${command}`.includes('mailfix-thread-archive')) await during.call?.();
						return answer;
					},
				},
			},
			scripts: {
				'closed-under-it': [
					{
						tools: [
							{ name: 'document-create', input: draft },
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
						].sort(() => (order === 'app first' ? -1 : 0)),
					},
					{ text: 'done' },
				],
			},
		});
		open.push(() => seeded.dispose());
		const { kernel } = seeded;
		draft.type = (await seeded.store?.list<{ type: string }>('document'))?.data[0]?.type;
		const made = await kernel.call<{ id: string }>('project-create', {
			name: 'MixedProj',
			slug: 'mixed-proj',
		});
		const project = made.data?.id as string;
		for (const [instance, command] of [
			['mailfix', 'mailfix-thread-archive'],
			['shell', 'document-create'],
		])
			await kernel.call('autonomy-set', { level: 'workspace', instance, command, mode: 'ask' });
		await kernel.call('scope-set', { project });
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const session = started.data?.session.id as string;
		await kernel.call('copilot-message-send', { session, text: 'script:closed-under-it' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		// An owner may leave themselves out of a project (D96).
		const close = async (): Promise<void> => {
			const access = { mode: 'restricted', members: ['mock-user-someone@example.com'] };
			const closed: CommandResult = await kernel.call('project-update', { project, access });
			expect(closed.success, JSON.stringify(closed.error)).toBe(true);
		};
		/** The checks the entry of `command` says let it through, and how many entries of the whole replay differently. */
		const replayed = async (command: string) => {
			const entries = await seeded.journal.read({});
			const { report } = await replayKernel(entries, {
				deployment: seeded.deployment,
				ports: seeded.ports,
				identity,
				membership,
			});
			const entry = entries.find((each) => each.command === command);
			return { passed: entry?.context?.passed, different: report.different };
		};
		return { seeded, kernel, project, cards, close, during, replayed };
	};

	it.each([
		['last', 'app last', ['confirmed', 'confirmed'], ['access', 'again/access']],
		// The second is refused for its project, and what let the person see the group stays.
		['first', 'app first', ['confirmed', 'failed'], ['access']],
	] as const)(
		'replays a group whose project closed to the person while its %s call ran (#5933)',
		async (_which, order, states, passed) => {
			const made = await asked(order);
			made.during.call = made.close;
			const { data } = await made.kernel.call<{ results: Array<{ state: string }> }>(
				'confirmation-group-act',
				{
					group: made.cards[0]?.group,
					confirmations: made.cards.map(({ id }) => id),
					answer: 'confirm',
				}
			);
			expect(data?.results.map(({ state }) => state)).toEqual(states);
			expect(await made.replayed('confirmation-group-act')).toEqual({
				passed: passed.map((check) => `${check}:${made.project}`),
				different: 0,
			});
		}
	);

	it('replays an answer refused since its project closed once the person had read the question (#5933)', async () => {
		const made = await asked('app last');
		const store = made.seeded.store as MemoryAdapter;
		const list = store.list.bind(store);
		let reads = 0;
		store.list = (async (table: string, ...rest: []) => {
			// The first read finds the question, and its answer is decided on the second.
			if (table === 'notification' && ++reads === 2) await made.close();
			return list(table, ...rest);
		}) as typeof store.list;
		// The document's: the connected app's call is in no project.
		const [card] = made.cards;
		const acted = await made.kernel.call('notification-act', {
			notification: card?.id,
			answer: 'confirm',
		});
		expect(acted.data).toMatchObject({ state: 'declined', reason: 'access' });
		expect(await made.replayed('notification-act')).toEqual({
			passed: [`access:${made.project}`],
			different: 0,
		});
	});

	it('does not mistake a child error code CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED for a kernel pre-dispatch refusal', async () => {
		const spoofManifest = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'spoof',
				title: 'Spoof',
				version: '1.0.0',
				description: 'App returning CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED from a handler.',
				kind: 'native',
				domains: ['spoof'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores spoof entries.' }],
			commands: [
				{
					name: 'spoof-run',
					title: 'Spoof run',
					description: 'Returns CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED after executing',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'string' } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'spoof-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'spoof', app: 'spoof', package: 'apps/spoof/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'spoof-single': [
				{ tools: [{ name: 'spoof-run', input: { step: 'one' } }] },
				{ text: 'done' },
			],
			'spoof-pair': [
				{
					tools: [
						{ name: 'spoof-run', input: { step: 'one' } },
						{ name: 'spoof-run', input: { step: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		const ports: KernelPorts = {
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/spoof/app-manifest.json')) return spoofManifest;
				throw new Error(`unexpected ${url}`);
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: {
						'spoof-run': async () =>
							failure({
								code: 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED',
								message: 'Handler returned this error after running',
								suggestion: 'Inspect handler',
							}),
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
		const journal = new MemoryJournalSink();
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports,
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

		// Individual notification-act: must settle and account for the confirmation despite the error code.
		const s1 = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sid1 = s1.data?.session.id as string;
		await kernel.call('copilot-message-send', { session: sid1, text: 'script:spoof-single' });
		const g1 = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session: sid1, from: 1 }
		);
		const singleId = g1.data?.confirmations[0]?.id as string;
		const singleAct = await kernel.call<{ state: string }>('notification-act', {
			notification: singleId,
			answer: 'confirm',
		});
		expect(singleAct.success).toBe(true);
		expect(singleAct.data?.state).toBe('confirmed');

		// Group confirmation-group-act: item 1 runs, settles as confirmed (with failed outcome), and stops batch.
		const s2 = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sid2 = s2.data?.session.id as string;
		await kernel.call('copilot-message-send', { session: sid2, text: 'script:spoof-pair' });
		const g2 = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session: sid2, from: 1 }
		);
		const pairCards = g2.data?.confirmations ?? [];
		expect(pairCards).toHaveLength(2);
		const groupAct = await kernel.call<{
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group: pairCards[0]?.group as string,
			confirmations: pairCards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(groupAct.success).toBe(true);
		expect(groupAct.data?.results).toEqual([
			{
				confirmation: pairCards[0]?.id,
				state: 'failed',
				error: expect.objectContaining({ code: 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED' }),
			},
		]);

		const entries = await journal.read({});
		const settledIds = new Set(
			entries
				.filter((e) => e.command === 'prompt-settle')
				.map((e) => (e.input as { settle?: { id?: string } })?.settle?.id)
		);
		expect(settledIds.has(singleId)).toBe(true);
		expect(settledIds.has(pairCards[0]?.id)).toBe(true);

		const replayed = await replayKernel(entries, { deployment, ports, keep: true });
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
		expect(byId.get(singleId)).toBe('confirmed');
		expect(byId.get(pairCards[0]?.id ?? '')).toBe('confirmed');
		expect(byId.get(pairCards[1]?.id ?? '')).toBe('pending');
	});

	it('replays concurrent group submits without dispatching any child for the losing refusal', async () => {
		let releaseFirst!: () => void;
		let enteredFirst!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			enteredFirst = resolve;
		});
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let runCount = 0;
		const slowManifest = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'slow',
				title: 'Slow',
				version: '1.0.0',
				description: 'App with a controllable pause on first run.',
				kind: 'native',
				domains: ['slow'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores slow entries.' }],
			commands: [
				{
					name: 'slow-step',
					title: 'Slow step',
					description: 'Runs a step',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'string' } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'slow-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'slow', app: 'slow', package: 'apps/slow/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'two-slow': [
				{
					tools: [
						{ name: 'slow-step', input: { step: 'one' } },
						{ name: 'slow-step', input: { step: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		let pauseFirst = true;
		const makePorts = (): KernelPorts => ({
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/slow/app-manifest.json')) return slowManifest;
				throw new Error(`unexpected ${url}`);
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: {
						'slow-step': async () => {
							runCount += 1;
							if (pauseFirst && runCount === 1) {
								enteredFirst();
								await firstGate;
							}
							return success({ ran: runCount });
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
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports: makePorts(),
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
		await kernel.call('copilot-message-send', { session, text: 'script:two-slow' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const group = cards[0]?.group as string;
		const ids = cards.map((c) => c.id);

		const winnerPromise = kernel.call('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		await firstEntered;
		const loser = await kernel.call('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		releaseFirst();
		const winner = await winnerPromise;

		expect(loser.success).toBe(false);
		expect(loser.error?.code).toBe('CONFIRMATION_GROUP_CHANGED');
		expect(winner.success).toBe(true);
		expect(runCount).toBe(2);

		const entries = await journal.read({});
		const loserEntry = entries.find(
			(e) => e.command === 'confirmation-group-act' && e.result.success === false
		);
		const firstChild = entries.find(
			(e) => e.command === 'slow-step' && e.context?.confirmation === ids[0]
		);
		expect(loserEntry).toBeDefined();
		expect(firstChild).toBeDefined();
		// Loser finished and journaled BEFORE the winner's first child completed.
		expect((loserEntry?.seq ?? 0) < (firstChild?.seq ?? 0)).toBe(true);

		pauseFirst = false;
		runCount = 0;
		const replayed = await replayKernel(entries, { deployment, ports: makePorts() });
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		// Replay ran slow-step strictly twice (winner only, zero dispatches for loser).
		expect(runCount).toBe(2);
	});

	it('marks the group entry unreplayable and lossy when a successful child journal append is rejected', async () => {
		const innerSink = new MemoryJournalSink();
		let dropped = 0;
		const flakySink = {
			async append(entry: Parameters<MemoryJournalSink['append']>[0]) {
				if (
					entry.command === 'slow-step' &&
					typeof entry.context?.confirmation === 'string' &&
					dropped === 0
				) {
					dropped += 1;
					throw new Error('simulated child journal write failure');
				}
				return innerSink.append(entry);
			},
			read: innerSink.read.bind(innerSink),
		};
		const slowManifest = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'slow',
				title: 'Slow',
				version: '1.0.0',
				description: 'App for rejected child append check.',
				kind: 'native',
				domains: ['slow'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores slow entries.' }],
			commands: [
				{
					name: 'slow-step',
					title: 'Slow step',
					description: 'Runs a step',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'string' } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'flaky-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'slow', app: 'slow', package: 'apps/slow/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'two-flaky': [
				{
					tools: [
						{ name: 'slow-step', input: { step: 'one' } },
						{ name: 'slow-step', input: { step: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: flakySink as unknown as MemoryJournalSink,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports: {
				baseUrl: 'https://loam.test/',
				async fetchJson(url) {
					if (url.endsWith('apps/slow/app-manifest.json')) return slowManifest;
					throw new Error(`unexpected ${url}`);
				},
				async fetchText() {
					return '';
				},
				async importNative() {
					return defineApp({
						sdk: 1,
						handlers: { 'slow-step': async () => success({ ok: true }) },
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
		await kernel.call('copilot-message-send', { session, text: 'script:two-flaky' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const acted = await kernel.call('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		expect(acted.success).toBe(true);
		expect(dropped).toBe(1);

		const entries = await innerSink.read({});
		const groupEntry = entries.find((e) => e.command === 'confirmation-group-act') as
			| (JournalRecord & { unreplayable?: boolean; lossy?: boolean })
			| undefined;
		expect(groupEntry).toBeDefined();
		expect(groupEntry?.unreplayable).toBe(true);
		expect(groupEntry?.lossy).toBe(true);
	});

	it('preserves kernel-owned CONFIRMATION_DECLINED in the journal and replays cleanly on access loss after claim', async () => {
		const baseMailfix = mountedMailfix();
		const seeded = await p5Base({
			provider: true,
			mailfix: baseMailfix,
			scripts: {
				'two-archive-disable': [
					{
						tools: [
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_1' } },
							{ name: 'mailfix-thread-archive', input: { thread: 'thr_2' } },
						],
					},
					{ text: 'done' },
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
			text: 'script:two-archive-disable',
		});
		const got = await seeded.kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);

		// Intercept store.update to disable `mailfix` right after item 1 is claimed (before confirmedRun).
		const store = seeded.store as MemoryAdapter;
		const origUpdate = store.update.bind(store);
		let disabledOnce = false;
		store.update = (async (table: string, id: string, patch: Record<string, unknown>) => {
			const res = await origUpdate(table, id, patch);
			if (!disabledOnce && table === 'notification' && id === cards[0]?.id && patch.claim) {
				disabledOnce = true;
				const disabled = await seeded.kernel.call('workspace-app-set', {
					instance: 'mailfix',
					enabled: false,
				});
				expect(disabled.success).toBe(true);
			}
			return res;
		}) as typeof store.update;

		const acted = await seeded.kernel.call<{
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		store.update = origUpdate;
		expect(disabledOnce).toBe(true);
		expect(acted.success).toBe(true);
		expect(acted.data?.results).toEqual([
			{
				confirmation: cards[0]?.id,
				state: 'failed',
				error: expect.objectContaining({ code: 'CONFIRMATION_DECLINED' }),
			},
		]);

		const entries = await seeded.journal.read({});
		const groupEntry = entries.find((e) => e.command === 'confirmation-group-act');
		const journalItem = (
			groupEntry?.result.data as {
				results?: Array<{ confirmation: string; state: string; error?: { code: string } }>;
			}
		)?.results?.[0];
		expect(journalItem?.error?.code).toBe('CONFIRMATION_DECLINED');

		const replayed = await replayKernel(entries, {
			deployment: seeded.deployment,
			ports: seeded.ports,
		});
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
	});

	it('replays an overlapping group decline against only the unclaimed rows it actually changed', async () => {
		let releaseFirst!: () => void;
		let enteredFirst!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			enteredFirst = resolve;
		});
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let pauseFirst = true;
		let runCount = 0;
		const slowManifest = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'slow',
				title: 'Slow',
				version: '1.0.0',
				description: 'App for overlapping decline test.',
				kind: 'native',
				domains: ['slow'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores slow entries.' }],
			commands: [
				{
					name: 'slow-step',
					title: 'Slow step',
					description: 'Runs a step',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'string' } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'overlap-decline-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'slow', app: 'slow', package: 'apps/slow/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'two-overlap-decline': [
				{
					tools: [
						{ name: 'slow-step', input: { step: 'one' } },
						{ name: 'slow-step', input: { step: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		const makePorts = (): KernelPorts => ({
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/slow/app-manifest.json')) return slowManifest;
				throw new Error(`unexpected ${url}`);
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: {
						'slow-step': async () => {
							runCount += 1;
							if (pauseFirst && runCount === 1) {
								enteredFirst();
								await firstGate;
							}
							return success({ ran: runCount });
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
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports: makePorts(),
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
		await kernel.call('copilot-message-send', { session, text: 'script:two-overlap-decline' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);
		const group = cards[0]?.group as string;
		const ids = cards.map((c) => c.id);

		const confirmPromise = kernel.call<{
			results: Array<{ confirmation: string; state: string; error?: { code: string } }>;
		}>('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'confirm',
		});
		await firstEntered;
		const declined = await kernel.call<{
			results: Array<{ confirmation: string; state: string }>;
		}>('confirmation-group-act', {
			group,
			confirmations: ids,
			answer: 'decline',
		});
		expect(declined.success).toBe(true);
		expect(declined.data?.results).toEqual([{ confirmation: ids[1], state: 'declined' }]);

		// Replay the prefix journal BEFORE releasing the paused confirm: the decline entry itself
		// records `skippedClaims`, so replay must match without needing any future journal entry.
		const prefixEntries = await journal.read({});
		const prefixReplayed = await replayKernel(prefixEntries, {
			deployment,
			ports: makePorts(),
			keep: true,
		});
		if (!prefixReplayed.kernel) throw new Error('expected prefix replayed kernel');
		open.push(() => prefixReplayed.kernel?.dispose() ?? Promise.resolve());
		expect(prefixReplayed.report.diverged).toBe(false);
		expect(prefixReplayed.report.different).toBe(0);
		await prefixReplayed.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: P4_PERSON.slice('mock-user-'.length),
			password: 'x',
		});
		const prefixNotices = await prefixReplayed.kernel.call<{
			notifications: Array<{ id: string; confirmation?: { state: string } }>;
		}>('notification-list', {});
		const prefixById = new Map(
			(prefixNotices.data?.notifications ?? []).map((n) => [n.id, n.confirmation?.state])
		);
		expect(prefixById.get(ids[0] ?? '')).toBe('pending');
		expect(prefixById.get(ids[1] ?? '')).toBe('declined');

		releaseFirst();
		const confirmed = await confirmPromise;

		expect(confirmed.success).toBe(true);
		expect(confirmed.data?.results).toEqual([
			{ confirmation: ids[0], state: 'confirmed' },
			{
				confirmation: ids[1],
				state: 'failed',
				error: expect.objectContaining({ code: 'CONFIRMATION_GROUP_CHANGED' }),
			},
		]);

		const entries = await journal.read({});
		pauseFirst = false;
		runCount = 0;
		const replayed = await replayKernel(entries, { deployment, ports: makePorts(), keep: true });
		if (!replayed.kernel) throw new Error('expected replayed kernel');
		open.push(() => replayed.kernel?.dispose() ?? Promise.resolve());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.different).toBe(0);
		expect(runCount).toBe(1);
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
		expect(byId.get(ids[0] ?? '')).toBe('confirmed');
		expect(byId.get(ids[1] ?? '')).toBe('declined');
	});

	it('preserves CONFIRMATION_DECLINED and marks the group lossy when prompt-settle append is rejected after access loss', async () => {
		const innerSink = new MemoryJournalSink();
		let droppedSettle = 0;
		const flakySink = {
			async append(entry: Parameters<MemoryJournalSink['append']>[0]) {
				if (
					entry.command === 'prompt-settle' &&
					(entry.input as { settle?: { state?: unknown } } | undefined)?.settle?.state ===
						'declined' &&
					droppedSettle === 0
				) {
					droppedSettle += 1;
					throw new Error('simulated prompt-settle write failure');
				}
				return innerSink.append(entry);
			},
			read: innerSink.read.bind(innerSink),
		};
		const appManifest = {
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'gated',
				title: 'Gated',
				version: '1.0.0',
				description: 'App disabled between claim and confirmedRun.',
				kind: 'native',
				domains: ['gated'],
				license: 'MIT',
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace'] },
			grants: [{ name: 'store', reason: 'Stores gated entries.' }],
			commands: [
				{
					name: 'gated-step',
					title: 'Gated step',
					description: 'Runs a gated step',
					effects: ['store-write'],
					input_schema: {
						type: 'object',
						properties: { step: { type: 'string' } },
						required: ['step'],
						additionalProperties: false,
					},
				},
			],
		};
		const deployment = {
			deployment_version: 2,
			generation: 'settle-drop-11a',
			workspace: { id: 'personal', name: 'Personal' },
			apps: [{ instance: 'gated', app: 'gated', package: 'apps/gated/', order: 10 }],
		} as unknown as ProjectionV4;
		const scripts = {
			'two-gated': [
				{
					tools: [
						{ name: 'gated-step', input: { step: 'one' } },
						{ name: 'gated-step', input: { step: 'two' } },
					],
				},
				{ text: 'done' },
			],
		};
		const provider = createScenarioProvider({ extra: scripts });
		const host = createCopilotHost({
			launcher: createInProcessLauncher(),
			transport: { send: (_p, body, signal) => provider.send(body, signal) },
		});
		const store = new MemoryAdapter();
		const ports: KernelPorts = {
			baseUrl: 'https://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('apps/gated/app-manifest.json')) return appManifest;
				throw new Error(`unexpected ${url}`);
			},
			async fetchText() {
				return '';
			},
			async importNative() {
				return defineApp({
					sdk: 1,
					handlers: { 'gated-step': async () => success({ ok: true }) },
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
			store,
			storeKind: 'memory',
			journal: flakySink as unknown as MemoryJournalSink,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports,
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
		await kernel.call('copilot-message-send', { session, text: 'script:two-gated' });
		const got = await kernel.call<{ confirmations: CopilotConfirmationCardV1[] }>(
			'copilot-session-get',
			{ session, from: 1 }
		);
		const cards = got.data?.confirmations ?? [];
		expect(cards).toHaveLength(2);

		const origUpdate = store.update.bind(store);
		let disabledOnce = false;
		store.update = (async (table: string, id: string, patch: Record<string, unknown>) => {
			const res = await origUpdate(table, id, patch);
			if (!disabledOnce && table === 'notification' && id === cards[0]?.id && patch.claim) {
				disabledOnce = true;
				const disabled = await kernel.call('workspace-app-set', {
					instance: 'gated',
					enabled: false,
				});
				expect(disabled.success).toBe(true);
			}
			return res;
		}) as typeof store.update;

		const acted = await kernel.call('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: cards.map((c) => c.id),
			answer: 'confirm',
		});
		store.update = origUpdate;
		expect(acted.success).toBe(true);
		expect(droppedSettle).toBe(1);

		const entries = await innerSink.read({});
		const groupEntry = entries.find((e) => e.command === 'confirmation-group-act') as
			| (JournalRecord & { unreplayable?: boolean; lossy?: boolean })
			| undefined;
		expect(groupEntry).toBeDefined();
		expect(groupEntry?.unreplayable).toBe(true);
		expect(groupEntry?.lossy).toBe(true);
		const journalItem = (
			groupEntry?.result.data as {
				results?: Array<{ confirmation: string; state: string; error?: { code: string } }>;
			}
		)?.results?.[0];
		expect(journalItem?.error?.code).toBe('CONFIRMATION_DECLINED');
		await expect(replayKernel(entries, { deployment, ports })).rejects.toMatchObject({
			code: 'REPLAY_ENTRY_TRUNCATED',
		});
	});
});
