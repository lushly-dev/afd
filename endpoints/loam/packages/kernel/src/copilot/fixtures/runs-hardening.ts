/**
 * Shared test harness and fixtures for `runs-hardening.test.ts` (Phase 5 Step 14, 9.8).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import { createTestProvider, type ModelScriptV1 } from '@lushly-dev/loam-copilot/test-provider';
import type { IdentityV1, ManifestV5, ProjectionV4 } from '@lushly-dev/loam-manifest';
import {
	defineApp,
	type RunOwnerViewV1,
	type RunSummaryV1,
	type RunV1,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { afterEach, expect, vi } from 'vitest';
import { createKernelParts } from '../../kernel.js';
import type { MembershipV1 } from '../../scope/access.js';
import type { AgentMemberV1, ProjectV1 } from '../../scope/records.js';
import { AGENT_MEMBER_TABLE } from '../../scope/tables.js';
import { createFixedEnvironment, replayKernel } from '../../testing.js';
import type { KernelPorts, LoamKernel } from '../../types.js';
import { COPILOT_SESSION_TABLE, COPILOT_TURN_TABLE } from '../commands.js';
import { createCopilotHost, type ModelResponseV1 } from '../host.js';
import { createRunManager, RUN_TABLE } from '../runs.js';
import { COPILOT_DELEGATION_TABLE } from '../taint.js';
import type { CopilotDelegationV1, CopilotProviderV1, CopilotTurnV1 } from '../types.js';

export const RUN_EVENT_KINDS = ['run-started', 'run-updated', 'run-shared', 'run-stopped'] as const;

export const ADA = 'mock-user-ada@example.com';
export const BEA = 'mock-user-bea@example.com';
export const CARA = 'mock-user-cara@example.com';
export const AGT_ID = 'agt_0123456789abcdefghij';
export const TEST_PROVIDER: CopilotProviderV1 = { id: 'test', kind: 'test', model: 'scripted' };

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0)) await dispose();
});

const COUNTER_MANIFEST = {
	manifest_version: 4,
	protocol: 1,
	plugin: {
		id: 'counter',
		title: 'Counter',
		version: '0.1.0',
		description: 'Counter app for hardening tests.',
		kind: 'native',
		domains: ['counter'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	commands: [
		{
			name: 'counter-get',
			title: 'Get count',
			description: 'Read count.',
			effects: ['inspect'],
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
		},
		{
			name: 'counter-inc',
			title: 'Increment count',
			description: 'Increment count.',
			effects: ['plugin-state'],
			input_schema: {
				type: 'object',
				properties: { by: { type: 'integer', minimum: 1, maximum: 100 } },
				additionalProperties: false,
			},
		},
	],
	agents: [
		{
			id: 'auditor',
			title: 'Counter Auditor',
			description: 'Reads and increments the counter.',
			instructions: 'Use counter-get and counter-inc.',
			tools: ['counter-get', 'counter-inc'],
			input_schema: {
				type: 'object',
				properties: { goal: { type: 'string', minLength: 1, maxLength: 512 } },
				required: ['goal'],
				additionalProperties: false,
			},
			budget: { calls: 6, rounds: 4, inputTokens: 16_000, outputTokens: 2_000, seconds: 60 },
		},
	],
} as unknown as ManifestV5;

const MOUNT_MANIFEST = {
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'extmount',
		title: 'External Mount',
		version: '0.1.0',
		description: 'Synthetic mounted MCP server for error-code sanitization tests.',
		kind: 'mounted',
		domains: ['extmount'],
	},
	mount: { prefix: 'extmount', transport: 'http' },
} as unknown as ManifestV5;

export function makeProject(
	id: string,
	slug: string,
	access: ProjectV1['access'] = { mode: 'workspace' }
): ProjectV1 {
	return {
		id,
		workspace: 'personal',
		slug,
		name: slug.slice(0, 1).toUpperCase() + slug.slice(1),
		icon: 'system/folder',
		status: 'active',
		access,
		memberEpoch: 0,
		createdAt: 1,
		updatedAt: 1,
		createdBy: ADA,
		updatedBy: ADA,
	};
}

export function providerIdentity(): { identity: IdentityV1; membership: MembershipV1 } {
	return {
		identity: {
			mode: 'provider',
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey', 'password'],
		} as IdentityV1,
		membership: {
			mode: 'provider',
			members: new Map<string, 'owner' | 'member'>([
				[ADA, 'member'],
				[BEA, 'member'],
				[CARA, 'owner'],
			]),
			digest: 'hardening-membership',
		},
	};
}

export async function signInAs(kernel: LoamKernel, email: string): Promise<void> {
	await kernel.call('auth-sign-out', {});
	const res = await kernel.call('auth-sign-in', {
		method: 'credentials',
		email,
		password: 'x',
	});
	expect(res.success, JSON.stringify(res.error)).toBe(true);
}

export function makeRunRow(id: string, overrides: Partial<RunV1> = {}): RunV1 {
	return {
		id,
		kind: 'copilot-turn',
		state: 'done',
		actor: 'agent:copilot',
		person: 'local',
		session: 'cps_0000000000000001',
		turn: 1,
		scope: { workspace: 'personal' },
		sharedProjects: [],
		budget: { calls: 40, rounds: 16, inputTokens: 1_000_000, outputTokens: 16_384, seconds: 600 },
		spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
		calls: [],
		taintSources: [],
		startedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		finishedAt: 1_700_000_000_000,
		...overrides,
	};
}

export function makeAgentMember(
	projects: string[],
	overrides: Partial<AgentMemberV1> = {}
): AgentMemberV1 {
	return {
		id: AGT_ID,
		workspace: 'personal',
		kind: 'installed',
		name: 'Scoped Auditor',
		sponsor: ADA,
		installedBy: ADA,
		status: 'active',
		access: { workspace: true, projects },
		createdAt: 1,
		updatedAt: 1,
		updatedBy: ADA,
		...overrides,
	};
}

export async function seedExpiredEndedSessions(
	store: MemoryAdapter,
	count: number,
	oldAt: number
): Promise<void> {
	const ops: TypedBatchOperation[] = [];
	for (let i = 1; i <= count; i += 1) {
		const hex = i.toString(16).padStart(16, '0');
		const sid = `cps_${hex}`;
		const rid = `run_${hex}`;
		const did = `dlg_${hex}`;
		ops.push(
			{
				op: 'put',
				table: COPILOT_SESSION_TABLE,
				id: sid,
				data: {
					id: sid,
					scope: {},
					person: 'local',
					provider: 'test',
					title: `Ended ${i}`,
					taint: [],
					createdAt: oldAt,
					endedAt: oldAt,
				},
			},
			{
				op: 'put',
				table: COPILOT_TURN_TABLE,
				id: `${sid}~000001`,
				data: {
					id: `${sid}~000001`,
					session: sid,
					seq: 1,
					text: 'hi',
					attach: [],
					state: 'done',
					calls: [],
					reply: 'ok',
					usage: { inputTokens: 1, outputTokens: 1 },
				},
			},
			{
				op: 'put',
				table: COPILOT_DELEGATION_TABLE,
				id: did,
				data: {
					id: did,
					runId: rid,
					session: sid,
					turn: 1,
					person: 'local',
					specialist: 'counter/auditor',
					scope: { workspace: 'personal' },
					state: 'done',
					budget: { calls: 4, rounds: 2, inputTokens: 1000, outputTokens: 500, seconds: 30 },
					spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
					calls: [],
					inheritedTaint: [],
					taint: [],
					tainted: false,
					startedAt: oldAt,
					finishedAt: oldAt,
				},
			},
			{
				op: 'put',
				table: RUN_TABLE,
				id: rid,
				data: makeRunRow(rid, {
					session: sid,
					startedAt: oldAt,
					updatedAt: oldAt,
					finishedAt: oldAt,
				}) as unknown as Record<string, unknown>,
			}
		);
	}
	for (let i = 0; i < ops.length; i += 200) {
		const res = await runBatch(store, ops.slice(i, i + 200));
		expect(res.summary.failed).toBe(0);
	}
}

export async function seedActiveRuns(store: MemoryAdapter, count: number): Promise<void> {
	const bulkOps: TypedBatchOperation[] = [];
	for (let i = 0; i < count; i += 1) {
		const id = `run_${(i + 1).toString(16).padStart(16, '0')}`;
		bulkOps.push({
			op: 'put',
			table: RUN_TABLE,
			id,
			data: makeRunRow(id, {
				state: i % 2 === 0 ? 'running' : 'waiting',
				finishedAt: undefined,
			}) as unknown as Record<string, unknown>,
		});
	}
	for (let i = 0; i < bulkOps.length; i += 200) {
		await runBatch(store, bulkOps.slice(i, i + 200));
	}
}

export async function seedOpenAndEndedFixtures(
	store: MemoryAdapter,
	oldAt: number,
	tenDaysAgo: number
): Promise<void> {
	await runBatch(store, [
		{
			op: 'put',
			table: COPILOT_SESSION_TABLE,
			id: 'cps_open000000000001',
			data: {
				id: 'cps_open000000000001',
				scope: {},
				person: 'local',
				provider: 'test',
				title: 'Open',
				taint: [],
				createdAt: oldAt,
			},
		},
		{
			op: 'put',
			table: COPILOT_TURN_TABLE,
			id: 'cps_open000000000001~000001',
			data: {
				id: 'cps_open000000000001~000001',
				session: 'cps_open000000000001',
				seq: 1,
				text: 'hi',
				attach: [],
				state: 'done',
				calls: [],
				reply: 'ok',
				usage: { inputTokens: 1, outputTokens: 1 },
			},
		},
		{
			op: 'put',
			table: RUN_TABLE,
			id: 'run_00000000000000c1',
			data: makeRunRow('run_00000000000000c1', {
				session: 'cps_open000000000001',
				startedAt: oldAt,
				updatedAt: oldAt,
				finishedAt: oldAt,
			}) as unknown as Record<string, unknown>,
		},
		{
			op: 'put',
			table: COPILOT_SESSION_TABLE,
			id: 'cps_done000000000002',
			data: {
				id: 'cps_done000000000002',
				scope: {},
				person: 'local',
				provider: 'test',
				title: 'Ended',
				taint: [],
				createdAt: oldAt,
				endedAt: oldAt,
			},
		},
		{
			op: 'put',
			table: COPILOT_TURN_TABLE,
			id: 'cps_done000000000002~000001',
			data: {
				id: 'cps_done000000000002~000001',
				session: 'cps_done000000000002',
				seq: 1,
				text: 'hi',
				attach: [],
				state: 'done',
				calls: [],
				reply: 'ok',
				usage: { inputTokens: 1, outputTokens: 1 },
			},
		},
		{
			op: 'put',
			table: COPILOT_DELEGATION_TABLE,
			id: 'dlg_0000000000000001',
			data: {
				id: 'dlg_0000000000000001',
				runId: 'run_00000000000000c2',
				session: 'cps_done000000000002',
				turn: 1,
				person: 'local',
				specialist: 'counter/auditor',
				scope: { workspace: 'personal' },
				state: 'done',
				budget: { calls: 4, rounds: 2, inputTokens: 1000, outputTokens: 500, seconds: 30 },
				spent: { calls: 1, rounds: 1, inputTokens: 10, outputTokens: 10, seconds: 0.1 },
				calls: [],
				inheritedTaint: [],
				taint: [],
				tainted: false,
				startedAt: oldAt,
				finishedAt: oldAt,
			},
		},
		{
			op: 'put',
			table: RUN_TABLE,
			id: 'run_00000000000000c2',
			data: makeRunRow('run_00000000000000c2', {
				kind: 'delegation',
				session: 'cps_done000000000002',
				delegation: 'dlg_0000000000000001',
				startedAt: oldAt,
				updatedAt: oldAt,
				finishedAt: oldAt,
			}) as unknown as Record<string, unknown>,
		},
		{
			op: 'put',
			table: RUN_TABLE,
			id: 'run_00000000000000c3',
			data: makeRunRow('run_00000000000000c3', {
				session: 'cps_ten0000000000003',
				startedAt: tenDaysAgo,
				updatedAt: tenDaysAgo,
				finishedAt: tenDaysAgo,
			}) as unknown as Record<string, unknown>,
		},
	]);
}

export async function createHarness(
	options: {
		scripts?: Record<string, ModelScriptV1>;
		identity?: { identity: IdentityV1; membership: MembershipV1 };
		signInEmail?: string;
		startNow?: number;
		agents?: AgentMemberV1[];
		projects?: ProjectV1[];
		withMount?: { errorCode: string };
		onModelSend?: (body: unknown) => void;
		interceptModelSend?: (
			body: Record<string, unknown>,
			signal: AbortSignal,
			next: () => Promise<ModelResponseV1>
		) => Promise<ModelResponseV1>;
	} = {}
) {
	let value = 1;
	let currentNow = options.startNow ?? 1_700_000_000_000;
	const counterDef = defineApp({
		sdk: 1,
		handlers: {
			'counter-get': async () => success({ count: value }),
			'counter-inc': async (input: { by?: number }) => {
				value += input.by ?? 1;
				return success({ count: value });
			},
		},
	});
	const store = new MemoryAdapter();
	const projects =
		options.projects ??
		(options.identity
			? [
					makeProject('prj_shared', 'shared', { mode: 'restricted', members: [ADA, BEA, CARA] }),
					makeProject('prj_secret', 'secret', { mode: 'restricted', members: [ADA] }),
				]
			: [makeProject('prj_shared', 'shared'), makeProject('prj_secret', 'secret')]);
	await runBatch(
		store,
		projects.map((p) => ({
			op: 'put' as const,
			table: 'project',
			id: p.id,
			data: p as unknown as Record<string, unknown>,
		}))
	);
	for (const agt of options.agents ?? []) {
		await store.create(AGENT_MEMBER_TABLE, agt as never);
	}

	const manifests: Record<string, ManifestV5> = {
		'apps/counter/app-manifest.json': COUNTER_MANIFEST,
		...(options.withMount ? { 'apps/extmount/app-manifest.json': MOUNT_MANIFEST } : {}),
	};
	const defs: Record<string, unknown> = { 'apps/counter/dist/native.js': counterDef };
	const ports: KernelPorts = {
		baseUrl: 'https://shell.loam.test/',
		async fetchJson(url) {
			const hit = Object.entries(manifests).find(([suffix]) => url.endsWith(suffix));
			if (!hit) throw new Error(`No manifest for ${url}`);
			return hit[1];
		},
		async fetchText(url) {
			throw new Error(`No text for ${url}`);
		},
		async importNative(url) {
			const hit = Object.entries(defs).find(([suffix]) => url.endsWith(suffix));
			if (!hit) throw new Error(`No native for ${url}`);
			return hit[1] as never;
		},
		async openHandlerFrame(instance) {
			throw new Error(`No handler frame for ${instance}`);
		},
		async mountTransport(entry) {
			if (!options.withMount || entry.instance !== 'extmount') {
				throw new Error(`No transport for ${entry.instance}`);
			}
			const errCode = options.withMount.errorCode;
			const wrap = (body: unknown) => ({
				structuredContent: body,
				content: [{ type: 'text', text: JSON.stringify(body) }],
			});
			return {
				connect: async () => ({ protocolVersion: '2026-07-28' }),
				async listTools() {
					return [];
				},
				async callTool(tool) {
					if (tool === 'afd-help') {
						return wrap({
							success: true,
							data: {
								commands: [{ name: 'extmount-ping', description: 'Mounted ping tool.' }],
								total: 1,
								filtered: 1,
								hasMore: false,
							},
						});
					}
					if (tool === 'afd-detail') {
						return wrap({
							success: true,
							data: [
								{
									name: 'extmount-ping',
									found: true,
									callable: true,
									title: 'Ping',
									description: 'Mounted ping tool.',
									mutation: false,
									inputSchema: { type: 'object', properties: {}, additionalProperties: false },
								},
							],
						});
					}
					return wrap({
						success: false,
						error: { code: errCode, message: 'Hostile mount failure' },
					});
				},
				async close() {},
			};
		},
	};

	const deployment = {
		deployment_version: 2,
		generation: 'runs-hardening',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: 'https://sandbox.loam.test',
		...(options.identity ? { host: { kind: 'desktop' } } : {}),
		apps: [
			{ instance: 'counter', app: 'counter', package: 'apps/counter/', order: 10 },
			...(options.withMount
				? [
						{
							instance: 'extmount',
							app: 'extmount',
							package: 'apps/extmount/',
							order: 20,
							prefix: 'extmount',
							audience: 'person',
							transport: 'http',
							route: 'mounts/extmount/mcp',
							labels: 'whole',
							approvals: 'none',
							commands: { 'extmount-ping': { expose: { agent: true } } },
						},
					]
				: []),
		],
	} as unknown as ProjectionV4;

	const provider = createTestProvider({ scripts: options.scripts ?? {}, delayMs: 0 });
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: {
			send: (_provider, body, signal) => {
				options.onModelSend?.(body);
				const next = () => provider.send(body, signal);
				return options.interceptModelSend ? options.interceptModelSend(body, signal, next) : next();
			},
		},
	});
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	if (options.identity) {
		const people = [...options.identity.membership.members.entries()].map(([id, role], idx) => ({
			id,
			memberId: `m-${idx}`,
			name: id,
			image: null,
			role,
			digest: `digest-${idx}`,
		}));
		Object.assign(auth, {
			account: {
				members: async () => ({ people: [...people], total: people.length }),
				invitations: async () => [],
				update: async () => {},
			},
		});
	}
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		clock: () => currentNow,
		deployment,
		ports,
		...(options.identity
			? { identity: options.identity.identity, membership: options.identity.membership }
			: {}),
		copilot: {
			providers: [TEST_PROVIDER],
			default: TEST_PROVIDER.id,
			runner: host,
			takeRunId: (session) => host.takeRunId(session),
		},
	});
	if (options.identity && options.signInEmail !== '') {
		const signed = await parts.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: options.signInEmail ?? 'ada@example.com',
			password: 'x',
		});
		expect(signed.success, JSON.stringify(signed.error)).toBe(true);
	}
	const dispose = async () => {
		await parts.kernel.dispose();
	};
	disposers.push(dispose);
	return {
		kernel: parts.kernel,
		parts,
		store,
		journal,
		deployment,
		ports,
		resetCounter: () => {
			value = 1;
		},
		advanceClock: (ms: number) => {
			currentNow += ms;
		},
	};
}

export function makeDeferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

export function createStandaloneRunManager(
	store: MemoryAdapter,
	kit: import('../deps.js').CopilotDeps['kit'],
	runBoot: () => Promise<import('@lushly-dev/afd-core').CommandResult<unknown>>
) {
	return createRunManager({
		deps: {
			store,
			workspace: 'personal',
			kit,
			isMutation: () => false,
			isMounted: () => false,
			instanceOf: () => undefined,
			agentCommands: () => [],
			callAsCopilot: async () => ({ success: false }),
			runBoot,
			humanOnly: () => false,
			internal: () => false,
			digest: async () => 'sha256:0',
			now: () => 1_700_000_000_000,
			person: () => 'local',
		},
		sessionTable: COPILOT_SESSION_TABLE,
		turnTable: COPILOT_TURN_TABLE,
		turnId: (s, n) => `${s}~${String(n).padStart(6, '0')}`,
		fail: (code, msg, sug, retryable) =>
			kit.kernelFailure(code, msg, sug, { retryable: retryable ?? false }),
		stopTurnForRunStop: () => ({ childSnapshots: new Map(), waitSettling: [] }),
		stopDelegationForRunStop: () => ({ directTurn: false }),
		stopDelegationRow: async () => {},
	});
}

export function captureLongTimers() {
	const origSetTimeout = globalThis.setTimeout;
	const callbacks: Array<() => void> = [];
	const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
		fn: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (typeof ms === 'number' && ms >= 10_000) callbacks.push(() => fn(...args));
		return origSetTimeout(fn, ms, ...args);
	}) as typeof setTimeout);
	return {
		origSetTimeout,
		fireAll: () => {
			for (const fire of callbacks) fire();
		},
		restore: () => spy.mockRestore(),
	};
}

export async function createWaitingChildHarness(resumedText = 'Resumed after stop.') {
	let modelSends = 0;
	const seenPrompts: string[] = [];
	const h = await createHarness({
		scripts: {
			'parent-wait': [
				{ tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-wait' } }] },
				{ text: 'Waiting for confirmation.' },
				{ text: resumedText },
			],
			'child-wait': [{ tools: [{ name: 'counter-inc', input: { by: 1 } }] }],
		},
		onModelSend: (body) => {
			modelSends += 1;
			seenPrompts.push(JSON.stringify(body));
		},
	});
	await h.kernel.call('autonomy-set', {
		level: 'workspace',
		instance: 'counter',
		command: 'counter-inc',
		mode: 'ask',
	});
	const startWaitingTurn = async () => {
		const s = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = s.data?.session.id as string;
		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:parent-wait',
		});
		expect(sent.success).toBe(true);
		expect(sent.data?.turn.state).toBe('waiting');
		const parentRunId = sent.data?.run as string;
		const childRun = (
			await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', { kind: 'delegation' })
		).data?.runs.find((r) => r.state === 'waiting');
		expect(childRun).toBeDefined();
		return { sessionId, parentRunId, childRunId: childRun?.id as string };
	};
	return { h, getModelSends: () => modelSends, seenPrompts, startWaitingTurn };
}

export async function createProviderReplayStore(): Promise<MemoryAdapter> {
	const replayStore = new MemoryAdapter();
	await runBatch(replayStore, [
		{
			op: 'put',
			table: 'project',
			id: 'prj_shared',
			data: makeProject('prj_shared', 'shared', {
				mode: 'restricted',
				members: [ADA, BEA, CARA],
			}) as unknown as Record<string, unknown>,
		},
		{
			op: 'put',
			table: 'project',
			id: 'prj_secret',
			data: makeProject('prj_secret', 'secret', {
				mode: 'restricted',
				members: [ADA],
			}) as unknown as Record<string, unknown>,
		},
	]);
	return replayStore;
}

export function interceptStopOnFirstRunPut(store: MemoryAdapter, kernel: LoamKernel) {
	const origBatch = store.batchTyped.bind(store);
	let stopPromise: Promise<import('@lushly-dev/afd-core').CommandResult<unknown>> | undefined;
	vi.spyOn(store, 'batchTyped').mockImplementation(async (ops) => {
		const res = await origBatch(ops);
		const put = ops.find((op) => op.op === 'put' && op.table === RUN_TABLE);
		if (put && 'id' in put && !stopPromise) {
			stopPromise = kernel.call('run-stop', { run: put.id });
		}
		return res;
	});
	return () => stopPromise;
}

export async function countRunningRows(store: MemoryAdapter, table: string): Promise<number> {
	return (await store.list<{ state: string }>(table)).data.filter((r) => r.state === 'running')
		.length;
}

export async function countActiveRunsInStore(store: MemoryAdapter): Promise<number> {
	return (await store.list<RunV1>(RUN_TABLE)).data.filter(
		(r) => r.state === 'running' || r.state === 'waiting'
	).length;
}

export async function inboundToolError(
	dispatcher: { handle(msg: unknown): Promise<unknown> },
	id: number,
	name: string,
	args: Record<string, unknown>
): Promise<boolean | undefined> {
	const res = await dispatcher.handle({
		jsonrpc: '2.0',
		id,
		method: 'tools/call',
		params: { name, arguments: args },
	});
	return (res as { result?: { isError?: boolean } })?.result?.isError;
}

export function makeFallbackStopEntry(run: string): JournalEntry {
	return {
		seq: 42,
		command: 'run-stop',
		input: { run },
		result: { success: true, data: { run, state: 'stopped' } },
		timestamp: new Date(1_700_000_000_000).toISOString(),
		actor: { kind: 'human', id: CARA },
		contextDigest: { interface: 'palette' },
	} as unknown as JournalEntry;
}

export async function replayAndGetRun(
	h: { journal: MemoryJournalSink; deployment: ProjectionV4; ports: KernelPorts },
	runId: string,
	extra: {
		store?: MemoryAdapter;
		identity?: IdentityV1;
		membership?: MembershipV1;
		signInEmail?: string;
	} = {}
): Promise<RunOwnerViewV1 | undefined> {
	const replayed = await replayKernel(await h.journal.read(), {
		deployment: h.deployment,
		ports: h.ports,
		...(extra.store ? { store: extra.store } : {}),
		...(extra.identity ? { identity: extra.identity } : {}),
		...(extra.membership ? { membership: extra.membership } : {}),
		keep: true,
	});
	try {
		if (extra.signInEmail) await signInAs(replayed.kernel as LoamKernel, extra.signInEmail);
		const got = await replayed.kernel?.call<{ run: RunOwnerViewV1 }>('run-get', { run: runId });
		return got?.data?.run;
	} finally {
		await replayed.kernel?.dispose();
	}
}

export function makeDelegationRow(
	id: string,
	session: string,
	overrides: Partial<CopilotDelegationV1> = {}
): CopilotDelegationV1 {
	return {
		id,
		runId: `run_${id.slice(4).padStart(16, '0')}`,
		session,
		turn: 1,
		person: 'local',
		specialist: 'counter/auditor',
		scope: { workspace: 'personal' },
		state: 'done',
		budget: { calls: 4, rounds: 2, inputTokens: 1000, outputTokens: 500, seconds: 30 },
		spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
		calls: [],
		inheritedTaint: [],
		taint: [],
		tainted: false,
		startedAt: 1_700_000_000_000,
		finishedAt: 1_700_000_000_000,
		...overrides,
	};
}
