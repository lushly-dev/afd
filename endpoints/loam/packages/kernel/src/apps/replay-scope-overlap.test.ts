/**
 * Regression and tamper tests for #6164: replay divergences when something changes while a call runs.
 *
 * Covers the five issue cases plus focused regressions from independent review:
 * - Case 1b: agent member access changes while exempt calls run, second withdrawal refusal ordering,
 *   and stalled provider read liveness.
 * - Case 1c: experiment-disable returns & emits immediately while human, agent, or queued document calls run;
 *   `app-open` and surface-only `layout-set` refusals stay ordered; tampered journals still diverge.
 * - Case 2a: `layout-*` runs across a project access change.
 * - Case 2b: hosted MCP & queued hosted doc writes replay cleanly across changes, and hanging mounted calls
 *   never delay `workspace-app-set`.
 * - Case 3: calls refused by uncommitted changes (`project-update`, `workspace-app-set` for both apps and
 *   experiments, `session-settle`) never get let through on replay.
 * - Case 4: human and `agt_*` document writes waiting behind another while a project closes answer
 *   `DOCUMENT_NOT_FOUND` live and in replay, while tampered journals (including forged `autonomy`,
 *   non-closing updates, and pre-chain holders) diverge.
 * - Case 5: `workspace-app-list` and `app-open` while an app is being switched on replay identically.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import { type CommandContext, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { createMcpHandlerFor } from '@lushly-dev/afd-server';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import {
	type AppCallContextV1,
	type DocumentRecordV1,
	defineApp,
	type ManifestV3,
	type ScopeV1,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernelParts } from '../kernel.js';
import type { MembershipV1 } from '../scope/access.js';
import { scopedDeployment, scopedPorts } from '../scope/fixtures.js';
import { type AgentMemberV1, PROJECT_TABLE, type ProjectV1 } from '../scope/records.js';
import { AGENT_MEMBER_TABLE } from '../scope/tables.js';
import {
	createFixedEnvironment,
	createFixturePorts,
	createSeededRandom,
	createSteppingClock,
	replayKernel,
} from '../testing.js';
import { PROBE_DOCUMENTS_DEFINITION, PROBE_DOCUMENTS_MANIFEST } from '../testing-documents.js';
import { shouldCheckDocumentRefusal } from '../testing-running.js';
import type { MountTransport } from '../types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey', 'password'],
};
const OLU = 'mock-user-olu@example.com';
const BEA = 'mock-user-bea@example.com';
const AGENT = 'agt_aaaaaaaaaaaaaaaaaaaa';
const EMPTY = { type: 'object', properties: {}, additionalProperties: false };

function must<T>(value: T | undefined | null, label = 'value'): T {
	if (value === undefined || value === null) throw new Error(`Expected ${label}`);
	return value;
}

function gate() {
	let release = (): void => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

/** Flush queued macro/microtasks so a non-I/O middleware gate reaches its wait point deterministically. */
async function settleTurn(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

/** Fail fast when a live call blocks unexpectedly (e.g. waiting on a stalled handler or provider). */
async function withinMs<T>(work: Promise<T>, label: string, ms = 500): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} blocked longer than ${ms}ms`)), ms);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function makeSlowApp(
	id: string,
	options: {
		requiresExperiment?: string;
		declaredExperiment?: string;
		inspectorExperiment?: string;
		onRun?: () => Promise<void>;
	} = {}
) {
	const experiments: Array<{
		id: string;
		title: string;
		changes: string;
		stage: 'visible';
		ends: string;
	}> = [];
	const expIds = new Set<string>();
	for (const full of [
		options.requiresExperiment,
		options.declaredExperiment,
		options.inspectorExperiment,
	]) {
		if (!full) continue;
		const short = full.split('.')[1] ?? full;
		if (expIds.has(short)) continue;
		expIds.add(short);
		experiments.push({
			id: short,
			title: `Experiment ${short}`,
			changes: `Controls ${full}.`,
			stage: 'visible',
			ends: '2027-01-01',
		});
	}
	const manifest = {
		manifest_version: 3,
		protocol: 1,
		plugin: {
			id,
			title: id,
			version: '1.0.0',
			description: 'Test app with a slow command.',
			kind: 'native',
			domains: [id],
		},
		native: { entry: 'dist/native.js' },
		app: {
			scope_levels: ['workspace', 'project'],
			...(options.requiresExperiment ? { requires_experiment: options.requiresExperiment } : {}),
		},
		grants: [{ name: 'store', reason: 'Stores test items.' }],
		commands: [
			{
				name: `${id}-write`,
				title: 'Write item',
				description: 'Writes one item.',
				effects: ['store-write'],
				input_schema: {
					type: 'object',
					properties: { key: { type: 'string', minLength: 1 } },
					required: ['key'],
					additionalProperties: false,
				},
			},
			{
				name: `${id}-read`,
				title: 'Read items',
				description: 'Reads items.',
				effects: ['inspect'],
				input_schema: EMPTY,
			},
		],
		ui: {
			surfaces: {
				main: { element: `${id}-main` },
				...(options.inspectorExperiment
					? {
							inspector: {
								element: `${id}-inspector`,
								requires_experiment: options.inspectorExperiment,
							},
						}
					: {}),
			},
			...(experiments.length > 0 ? { experiments } : {}),
		},
	} as unknown as ManifestV3;

	const definition = defineApp({
		sdk: 1,
		handlers: {
			[`${id}-write`]: (async (input: { key: string }, context: AppCallContextV1) => {
				if (options.onRun) await options.onRun();
				await context.store?.put(input.key, true);
				return success({ key: input.key });
			}) as never,
			[`${id}-read`]: (async (_input: unknown, context: AppCallContextV1) => {
				if (options.onRun) await options.onRun();
				return success({ keys: ((await context.store?.list()) ?? []).map(({ key }) => key) });
			}) as never,
		},
	});
	return { manifest, definition };
}

function vaultProject(members: string[] = [OLU, BEA]): ProjectV1 {
	return {
		id: 'prj_vault00001',
		workspace: 'personal',
		slug: 'vault',
		name: 'Vault',
		icon: 'system/folder',
		status: 'active',
		access: { mode: 'restricted', members },
		memberEpoch: 0,
		createdAt: 1,
		updatedAt: 1,
		createdBy: OLU,
		updatedBy: OLU,
	};
}

function agentMember(overrides: Partial<AgentMemberV1> = {}): AgentMemberV1 {
	return {
		id: AGENT,
		workspace: 'personal',
		kind: 'installed',
		name: 'Helper',
		sponsor: OLU,
		installedBy: OLU,
		access: { workspace: true, projects: ['prj_vault00001'] },
		status: 'active',
		createdAt: 1,
		updatedAt: 1,
		updatedBy: OLU,
		...overrides,
	};
}

function rosterAuth(options: { onMembers?: () => Promise<void> } = {}) {
	const auth = new MockAuthAdapter();
	Object.assign(auth, {
		account: {
			members: async () => {
				if (options.onMembers) await options.onMembers();
				return {
					people: [
						{ id: OLU, email: 'olu@example.com', name: 'Olu', role: 'owner', memberId: 'm1' },
						{ id: BEA, email: 'bea@example.com', name: 'Bea', role: 'owner', memberId: 'm2' },
					],
					total: 2,
				};
			},
		},
	});
	return auth;
}

function mountedManifestFor(id = 'mnt'): ManifestV3 {
	return {
		manifest_version: 1,
		protocol: 1,
		plugin: {
			id,
			title: 'Mounted',
			version: '1.0.0',
			description: 'Mounted test app.',
			kind: 'mounted',
			domains: [id],
		},
		mount: { prefix: id, transport: 'http' },
	} as unknown as ManifestV3;
}

/** Shared Case 4 fixture: returns live journal entries and a fresh-replay helper with handler-run count. */
async function runCase4Scenario(options: { includeAgt?: boolean } = {}) {
	const begun = gate();
	const go = gate();
	const { handlers } = PROBE_DOCUMENTS_DEFINITION;
	let pauseNext = true;
	let handlerRuns = 0;
	const slowProbe = {
		...PROBE_DOCUMENTS_DEFINITION,
		handlers: {
			...handlers,
			'probe-content-set': (async (
				...asked: Parameters<(typeof handlers)['probe-content-set']>
			) => {
				handlerRuns++;
				if (pauseNext) {
					pauseNext = false;
					begun.release();
					await go.promise;
				}
				return handlers['probe-content-set']?.(...asked);
			}) as never,
		},
	};
	const store = new MemoryAdapter();
	await store.create(PROJECT_TABLE, vaultProject());
	await store.create(AGENT_MEMBER_TABLE, agentMember());
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
	const membership: MembershipV1 = {
		mode: 'provider',
		members: new Map([
			[OLU, 'member'],
			[BEA, 'owner'],
		]),
		digest: 'd1',
	};
	const deployment = {
		deployment_version: 2 as const,
		generation: 'c4',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: null,
		apps: [{ instance: 'probe', app: 'probe', package: 'fixtures/probe/' }],
	};
	const ports = createFixturePorts({
		'fixtures/probe/': { manifest: PROBE_DOCUMENTS_MANIFEST, definition: slowProbe },
	});
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		clock: createSteppingClock(),
		random: createSeededRandom('c4'),
		deployment,
		ports,
		identity: PROVIDER,
		membership,
	});
	cleanups.push(() => parts.kernel.dispose());
	const page = ((await journal.read()) as JournalEntry[])[0]?.traceId?.replace(/\d+$/, '') ?? 'p-';

	const scope: ScopeV1 = { workspace: 'personal', project: 'prj_vault00001' };
	const created = await parts.kernel.call<DocumentRecordV1>(
		'document-create',
		{ type: 'probe', title: 'Draft' },
		{ scope }
	);
	const doc = must(created.data, 'doc').id;

	await parts.kernel.call('auth-sign-out');
	await parts.kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'bea@example.com',
		password: 'x',
	});
	await parts.kernel.call('autonomy-set', {
		level: 'workspace',
		instance: 'probe',
		mode: 'act',
	});
	await parts.kernel.call('auth-sign-out');
	await parts.kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'olu@example.com',
		password: 'x',
	});

	const priorEntries = (await journal.read()) as JournalEntry[];
	const maxTrace = Math.max(
		0,
		...priorEntries.map((e) => {
			if (!e.traceId?.startsWith(page)) return 0;
			const n = Number(e.traceId.slice(page.length));
			return Number.isFinite(n) ? n : 0;
		})
	);
	const w1 = parts.kernel.agent.call(
		'probe-content-set',
		{ document: doc, text: 'one' },
		{ scope }
	);
	await begun.promise;
	const w2 = parts.kernel.call('probe-content-set', { document: doc, text: 'two' }, { scope });
	const w3Agt = options.includeAgt
		? parts.registries.agent.execute('probe-content-set', { document: doc, text: 'three-agt' }, {
				traceId: `${page}${maxTrace + 10}`,
				actor: { kind: 'agent', id: AGENT },
				scope,
			} as CommandContext)
		: undefined;
	await settleTurn();
	const closed = await parts.registries.palette.execute(
		'project-update',
		{
			project: 'vault',
			access: { mode: 'restricted', members: [BEA] },
		},
		{
			traceId: `${page}${maxTrace + 11}`,
			scope: { workspace: 'personal' },
		} as CommandContext
	);
	expect(closed.success).toBe(true);
	go.release();
	expect((await w1).success).toBe(true);
	expect((await w2).error?.code).toBe('DOCUMENT_NOT_FOUND');
	if (w3Agt) expect((await w3Agt).error?.code).toBe('DOCUMENT_NOT_FOUND');

	const entries = (await journal.read()) as JournalEntry[];
	const freshReplay = async (targetEntries: JournalEntry[]) => {
		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
		return replayKernel(targetEntries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
	};
	return {
		doc,
		entries,
		freshReplay,
		resetRuns: () => {
			handlerRuns = 0;
		},
		runs: () => handlerRuns,
	};
}

describe('replay scope overlap (#6164)', () => {
	it('Case 1b: agent member access revoked while exempt layout-set runs in project or workspace scope', async () => {
		const slow = makeSlowApp('slow');
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		await store.create(AGENT_MEMBER_TABLE, agentMember());
		const journal = new MemoryJournalSink();
		const auth = rosterAuth();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1b',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'slow', app: 'slow', package: 'fixtures/slow/' }],
		};
		const ports = {
			...createFixturePorts({ 'fixtures/slow/': slow }),
			readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1b'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());
		const page =
			((await journal.read()) as JournalEntry[])[0]?.traceId?.replace(/\d+$/, '') ?? 'p-';

		await parts.kernel.call('scope-set', { project: 'vault' });
		await parts.kernel.call('app-open', { instance: 'slow' });
		const v2res = await parts.kernel.call<ProjectV1>('project-create', {
			name: 'Vault Agent',
			slug: 'vault-agt',
			access: { mode: 'restricted', members: [OLU, BEA] },
		});
		const v2 = must(v2res.data, 'v2').id;
		await parts.kernel.call('agent-member-update', {
			agent: AGENT,
			access: { workspace: true, projects: ['prj_vault00001', v2] },
		});

		const layoutBegun = gate();
		const layoutGo = gate();
		const origGet = store.get.bind(store);
		let armed = true;
		store.get = (async <T>(table: string, id: string) => {
			if (armed && id.includes(v2)) {
				armed = false;
				layoutBegun.release();
				await layoutGo.promise;
			}
			return origGet<T>(table, id);
		}) as typeof store.get;

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		let agentCommitted: ReturnType<typeof gate> | undefined;
		let wsBegun: ReturnType<typeof gate> | undefined;
		let wsGo: ReturnType<typeof gate> | undefined;
		store.batchTyped = (async (ops) => {
			if (wsBegun && wsGo && ops.some((op) => op.table.startsWith('notification'))) {
				const begun = wsBegun;
				const go = wsGo;
				wsBegun = undefined;
				wsGo = undefined;
				begun.release();
				await go.promise;
			}
			const res = await origBatchTyped(ops);
			if (agentCommitted && ops.some((op) => op.table === AGENT_MEMBER_TABLE)) {
				const done = agentCommitted;
				agentCommitted = undefined;
				done.release();
			}
			return res;
		}) as typeof store.batchTyped;

		const agtLayout = parts.registries.agent.execute('layout-set', { sidebar: { width: 320 } }, {
			traceId: `${page}901`,
			actor: { kind: 'agent', id: AGENT },
			scope: { workspace: 'personal', project: v2 },
		} as CommandContext);
		await layoutBegun.promise;
		agentCommitted = gate();
		const revoked = parts.kernel.call('agent-member-update', {
			agent: AGENT,
			access: { workspace: true, projects: [] },
		});
		await agentCommitted.promise;
		const refusedAfter = parts.registries.agent.execute('layout-get', {}, {
			traceId: `${page}902`,
			actor: { kind: 'agent', id: AGENT },
			scope: { workspace: 'personal', project: v2 },
		} as CommandContext);
		await settleTurn();
		layoutGo.release();
		expect((await revoked).success).toBe(true);
		expect((await agtLayout).success).toBe(true);
		expect((await refusedAfter).error?.code).toBe('PROJECT_NOT_FOUND');

		const wsBegunLocal = gate();
		const wsGoLocal = gate();
		wsBegun = wsBegunLocal;
		wsGo = wsGoLocal;
		const agtWsPush = parts.registries.agent.execute(
			'notification-push',
			{ title: 'Done', body: 'Finished work.' },
			{
				traceId: `${page}903`,
				actor: { kind: 'agent', id: AGENT },
				scope: { workspace: 'personal' },
			} as CommandContext
		);
		await wsBegunLocal.promise;
		agentCommitted = gate();
		const withdrawn = parts.kernel.call('agent-member-withdraw', { agent: AGENT });
		await agentCommitted.promise;
		const refusedWs = parts.registries.agent.execute('scope-get', {}, {
			traceId: `${page}904`,
			actor: { kind: 'agent', id: AGENT },
			scope: { workspace: 'personal' },
		} as CommandContext);
		await settleTurn();
		wsGoLocal.release();
		expect((await withdrawn).success).toBe(true);
		expect((await agtWsPush).success).toBe(true);
		expect((await refusedWs).error?.code).toBe('PROJECT_NOT_FOUND');

		const entries = (await journal.read()) as JournalEntry[];
		const seqOf = (pred: (e: JournalEntry) => boolean) => entries.find(pred)?.seq ?? -1;
		expect(seqOf((e) => e.traceId === `${page}901`)).toBeLessThan(
			seqOf(
				(e) =>
					e.command === 'agent-member-update' &&
					Array.isArray(
						(e.input as { access?: { projects?: unknown[] } } | undefined)?.access?.projects
					) &&
					((e.input as { access?: { projects?: unknown[] } }).access?.projects?.length ?? -1) === 0
			)
		);

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 1b regression: second agent-member-withdraw refused while first waits on WAR stays refused on replay', async () => {
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		await store.create(AGENT_MEMBER_TABLE, agentMember());
		const journal = new MemoryJournalSink();
		const auth = rosterAuth();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1b-w2',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [],
		};
		const ports = {
			...createFixturePorts({}),
			readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1b-w2'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());
		const page =
			((await journal.read()) as JournalEntry[])[0]?.traceId?.replace(/\d+$/, '') ?? 'p-';

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		const wsBegun = gate();
		const wsGo = gate();
		const agentCommitted = gate();
		let armWs = true;
		let armAgent = false;
		store.batchTyped = (async (ops) => {
			if (armWs && ops.some((op) => op.table.startsWith('notification'))) {
				armWs = false;
				wsBegun.release();
				await wsGo.promise;
			}
			const res = await origBatchTyped(ops);
			if (armAgent && ops.some((op) => op.table === AGENT_MEMBER_TABLE)) {
				armAgent = false;
				agentCommitted.release();
			}
			return res;
		}) as typeof store.batchTyped;

		const agtWsPush = parts.registries.agent.execute(
			'notification-push',
			{ title: 'Done', body: 'Finished work.' },
			{
				traceId: `${page}901`,
				actor: { kind: 'agent', id: AGENT },
				scope: { workspace: 'personal' },
			} as CommandContext
		);
		await wsBegun.promise;
		armAgent = true;
		const withdrawn = parts.kernel.call('agent-member-withdraw', { agent: AGENT });
		await agentCommitted.promise;
		const secondWithdraw = parts.kernel.call('agent-member-withdraw', { agent: AGENT });
		await settleTurn();
		wsGo.release();
		expect((await withdrawn).success).toBe(true);
		expect((await agtWsPush).success).toBe(true);
		expect((await secondWithdraw).error?.code).toBe('AGENT_MEMBER_NOT_ACTIVE');

		const entries = (await journal.read()) as JournalEntry[];
		const okSeq =
			entries.find((e) => e.command === 'agent-member-withdraw' && e.result.success === true)
				?.seq ?? -1;
		const refusedSeq =
			entries.find(
				(e) =>
					e.command === 'agent-member-withdraw' &&
					e.result.error?.code === 'AGENT_MEMBER_NOT_ACTIVE'
			)?.seq ?? -1;
		expect(okSeq).toBeLessThan(refusedSeq);

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 1b regression: stalled provider read in agent-member-list never delays live agent-member-withdraw', async () => {
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		await store.create(AGENT_MEMBER_TABLE, agentMember());
		const journal = new MemoryJournalSink();
		let holdMembers: ReturnType<typeof gate> | undefined;
		let membersStarted: ReturnType<typeof gate> | undefined;
		const auth = rosterAuth({
			onMembers: async () => {
				if (holdMembers) {
					membersStarted?.release();
					await holdMembers.promise;
				}
			},
		});
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1b-live',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [],
		};
		const ports = {
			...createFixturePorts({}),
			readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1b-live'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());

		holdMembers = gate();
		membersStarted = gate();
		const stalledList = parts.kernel.call('agent-member-list', {});
		await membersStarted.promise;
		try {
			const quickWithdraw = await withinMs(
				parts.kernel.call('agent-member-withdraw', { agent: AGENT }),
				'agent-member-withdraw'
			);
			expect(quickWithdraw.success).toBe(true);
		} finally {
			holdMembers.release();
			holdMembers = undefined;
		}
		expect((await stalledList).success).toBe(true);

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 1c: experiment gate disabled while human or agent gated-app call runs (and releases on throw)', async () => {
		let begun = gate();
		let go = gate();
		let shouldThrow = false;
		const lab = makeSlowApp('lab', {
			requiresExperiment: 'lab.beta',
			onRun: async () => {
				begun.release();
				await go.promise;
				if (shouldThrow) throw new Error('handler boom');
			},
		});
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'lab', app: 'lab', package: 'fixtures/lab/' }],
		};
		const ports = createFixturePorts({ 'fixtures/lab/': lab });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(await parts.kernel.call('experiment-enable', { experiment: 'lab.beta', audience: 'person' }))
				.success
		).toBe(true);
		expect(
			(
				await parts.kernel.call('autonomy-set', {
					level: 'workspace',
					instance: 'lab',
					mode: 'act',
				})
			).success
		).toBe(true);

		// 1. Human call across `experiment-disable`.
		const humanWrite = parts.kernel.call('lab-write', { key: 'h' });
		await begun.promise;
		const disabled1 = await withinMs(
			parts.kernel.call('experiment-disable', { experiment: 'lab.beta', audience: 'person' }),
			'experiment-disable'
		);
		expect(disabled1.success).toBe(true);
		expect((await parts.kernel.call('lab-read', {})).error?.code).toBe('COMMAND_NOT_FOUND');
		go.release();
		expect((await humanWrite).success).toBe(true);

		// 2. Agent call (`autonomy: act`) across `experiment-disable`.
		expect(
			(await parts.kernel.call('experiment-enable', { experiment: 'lab.beta', audience: 'person' }))
				.success
		).toBe(true);
		begun = gate();
		go = gate();
		const agentWrite = parts.kernel.agent.call('lab-write', { key: 'a' });
		await begun.promise;
		const disabled2 = await withinMs(
			parts.kernel.call('experiment-disable', { experiment: 'lab.beta', audience: 'person' }),
			'experiment-disable'
		);
		expect(disabled2.success).toBe(true);
		go.release();
		expect((await agentWrite).success).toBe(true);

		// 3. Liveness when the in-flight call throws.
		expect(
			(await parts.kernel.call('experiment-enable', { experiment: 'lab.beta', audience: 'person' }))
				.success
		).toBe(true);
		begun = gate();
		go = gate();
		shouldThrow = true;
		const throwingWrite = parts.kernel.call('lab-write', { key: 'boom' });
		await begun.promise;
		const disabled3 = await withinMs(
			parts.kernel.call('experiment-disable', { experiment: 'lab.beta', audience: 'person' }),
			'experiment-disable'
		);
		expect(disabled3.success).toBe(true);
		go.release();
		expect((await throwingWrite).success).toBe(false);
		shouldThrow = false;

		const entries = (await journal.read()) as JournalEntry[];
		const boomIdx = entries.findIndex(
			(entry) => (entry.input as { key?: unknown } | undefined)?.key === 'boom'
		);
		expect(boomIdx).toBeGreaterThan(0);
		const prefix = entries.slice(0, boomIdx);
		const { report } = await replayKernel(prefix, { deployment, ports });
		expect(report.diverged).toBe(false);

		// Tamper: a forged `lab-write` with `order(entry) > order(disable)` must diverge (`COMMAND_NOT_FOUND`).
		const forged = structuredClone(prefix);
		const writeIdx = forged.findIndex(
			(e) => e.command === 'lab-write' && (e.input as { key?: unknown } | undefined)?.key === 'h'
		);
		const disIdx = forged.findIndex(
			(e) =>
				e.command === 'experiment-disable' &&
				(e.input as { experiment?: unknown } | undefined)?.experiment === 'lab.beta'
		);
		const disTrace = must(must(forged[disIdx], 'disable').traceId, 'disTrace');
		must(forged[writeIdx], 'write').traceId = `${disTrace.replace(/\d+$/, '')}9999`;
		await expect(replayKernel(forged, { deployment, ports })).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
		});
	});

	it('Case 1c regression: experiment-disable returns and emits immediately while gated app handler is running', async () => {
		const begun = gate();
		const go = gate();
		const lab = makeSlowApp('lab', {
			requiresExperiment: 'lab.beta',
			onRun: async () => {
				begun.release();
				await go.promise;
			},
		});
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c-imm',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'lab', app: 'lab', package: 'fixtures/lab/' }],
		};
		const ports = createFixturePorts({ 'fixtures/lab/': lab });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-imm'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(await parts.kernel.call('experiment-enable', { experiment: 'lab.beta', audience: 'person' }))
				.success
		).toBe(true);
		let sawExperimentsEvent = false;
		const unsub = parts.kernel.subscribe((ev) => {
			if (ev.experiments) sawExperimentsEvent = true;
		});
		cleanups.push(async () => unsub());

		const running = parts.kernel.call('lab-write', { key: 'live' });
		await begun.promise;
		try {
			const disabled = await withinMs(
				parts.kernel.call('experiment-disable', { experiment: 'lab.beta', audience: 'person' }),
				'experiment-disable'
			);
			expect(disabled.success).toBe(true);
			expect(sawExperimentsEvent).toBe(true);
		} finally {
			go.release();
		}
		expect((await running).success).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 1c regression: app-open refused APP_NOT_READY during uncommitted experiment-disable stays refused on replay', async () => {
		const lab = makeSlowApp('lab', { requiresExperiment: 'lab.beta' });
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c-open',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'lab', app: 'lab', package: 'fixtures/lab/' }],
		};
		const ports = createFixturePorts({ 'fixtures/lab/': lab });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-open'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(await parts.kernel.call('experiment-enable', { experiment: 'lab.beta', audience: 'person' }))
				.success
		).toBe(true);

		const origAppend = journal.append.bind(journal);
		const listHeld = gate();
		const listRelease = gate();
		let arm = true;
		journal.append = async (record) => {
			if (arm && record.command === 'experiment-list') {
				arm = false;
				listHeld.release();
				await listRelease.promise;
			}
			return origAppend(record);
		};

		const origUpdate = store.update.bind(store);
		const gateCommitted = gate();
		let armCommit = false;
		store.update = (async (...args: Parameters<typeof store.update>) => {
			const res = await origUpdate(...args);
			if (armCommit) {
				armCommit = false;
				gateCommitted.release();
			}
			return res;
		}) as typeof store.update;

		const listCall = parts.kernel.call('experiment-list', {});
		await listHeld.promise;
		armCommit = true;
		const disabling = parts.kernel.call('experiment-disable', {
			experiment: 'lab.beta',
			audience: 'person',
		});
		await gateCommitted.promise;
		await settleTurn();
		const refusedOpen = parts.kernel.call('app-open', { instance: 'lab' });
		await settleTurn();
		listRelease.release();
		journal.append = origAppend;
		store.update = origUpdate;
		expect((await listCall).success).toBe(true);
		expect((await disabling).success).toBe(true);
		expect((await refusedOpen).error?.code).toBe('APP_NOT_READY');

		const entries = (await journal.read()) as JournalEntry[];
		const disSeq = entries.find((e) => e.command === 'experiment-disable')?.seq ?? -1;
		const openSeq = entries.find((e) => e.command === 'app-open')?.seq ?? -1;
		expect(disSeq).toBeLessThan(openSeq);
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 1c regression: surface-only experiment-disable orders LAYOUT_PART_UNDECLARED refusal on replay', async () => {
		const pane = makeSlowApp('pane', { inspectorExperiment: 'pane.inspect' });
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c-surf',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'pane', app: 'pane', package: 'fixtures/pane/' }],
		};
		const ports = createFixturePorts({ 'fixtures/pane/': pane });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-surf'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(
				await parts.kernel.call('experiment-enable', {
					experiment: 'pane.inspect',
					audience: 'person',
				})
			).success
		).toBe(true);
		expect((await parts.kernel.call('app-open', { instance: 'pane' })).success).toBe(true);

		const origAppend = journal.append.bind(journal);
		const listHeld = gate();
		const listRelease = gate();
		let arm = true;
		journal.append = async (record) => {
			if (arm && record.command === 'experiment-list') {
				arm = false;
				listHeld.release();
				await listRelease.promise;
			}
			return origAppend(record);
		};

		const origUpdate = store.update.bind(store);
		const gateCommitted = gate();
		let armCommit = false;
		store.update = (async (...args: Parameters<typeof store.update>) => {
			const res = await origUpdate(...args);
			if (armCommit) {
				armCommit = false;
				gateCommitted.release();
			}
			return res;
		}) as typeof store.update;

		const listCall = parts.kernel.call('experiment-list', {});
		await listHeld.promise;
		armCommit = true;
		const disabling = parts.kernel.call('experiment-disable', {
			experiment: 'pane.inspect',
			audience: 'person',
		});
		await gateCommitted.promise;
		await settleTurn();
		const refusedInspector = parts.kernel.call('layout-set', { inspector: { open: true } });
		await settleTurn();
		listRelease.release();
		journal.append = origAppend;
		store.update = origUpdate;
		expect((await listCall).success).toBe(true);
		expect((await disabling).success).toBe(true);
		expect((await refusedInspector).error?.code).toBe('LAYOUT_PART_UNDECLARED');

		const entries = (await journal.read()) as JournalEntry[];
		const disSeq = entries.find((e) => e.command === 'experiment-disable')?.seq ?? -1;
		const layoutSeq = entries.find((e) => e.command === 'layout-set')?.seq ?? -1;
		expect(disSeq).toBeLessThan(layoutSeq);
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Cases 1c & 2b regression: queued document writes across experiment-disable and hosted workspace-app-set replay cleanly', async () => {
		// Part A: queued human document write on an experiment-gated app across `experiment-disable`.
		let probeFirst = true;
		const probeBegun = gate();
		const probeGo = gate();
		const probeManifest = {
			...PROBE_DOCUMENTS_MANIFEST,
			manifest_version: 3,
			app: {
				...(PROBE_DOCUMENTS_MANIFEST as unknown as { app: Record<string, unknown> }).app,
				requires_experiment: 'probe.docgate',
			},
			ui: {
				...(PROBE_DOCUMENTS_MANIFEST as unknown as { ui: Record<string, unknown> }).ui,
				experiments: [
					{
						id: 'docgate',
						title: 'Probe doc gate',
						changes: 'Shows probe.',
						stage: 'visible',
						ends: '2027-01-01',
					},
				],
			},
		} as unknown as ManifestV3;
		const slowProbe = {
			...PROBE_DOCUMENTS_DEFINITION,
			handlers: {
				...PROBE_DOCUMENTS_DEFINITION.handlers,
				'probe-content-set': (async (
					...asked: Parameters<(typeof PROBE_DOCUMENTS_DEFINITION.handlers)['probe-content-set']>
				) => {
					if (probeFirst) {
						probeFirst = false;
						probeBegun.release();
						await probeGo.promise;
					}
					return PROBE_DOCUMENTS_DEFINITION.handlers['probe-content-set']?.(...asked);
				}) as never,
			},
		};
		const storeA = new MemoryAdapter();
		const journalA = new MemoryJournalSink();
		const deploymentA = {
			deployment_version: 2 as const,
			generation: 'c1c-q',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'probe', app: 'probe', package: 'fixtures/probe/' }],
		};
		const portsA = createFixturePorts({
			'fixtures/probe/': { manifest: probeManifest, definition: slowProbe },
		});
		const partsA = await createKernelParts({
			store: storeA,
			storeKind: 'memory',
			journal: journalA,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-q'),
			deployment: deploymentA,
			ports: portsA,
		});
		cleanups.push(() => partsA.kernel.dispose());

		expect(
			(
				await partsA.kernel.call('experiment-enable', {
					experiment: 'probe.docgate',
					audience: 'person',
				})
			).success
		).toBe(true);
		const docA = must(
			(
				await partsA.kernel.call<DocumentRecordV1>('document-create', {
					type: 'probe',
					title: 'Lab Doc',
				})
			).data,
			'docA'
		).id;
		const pw1 = partsA.kernel.call('probe-content-set', { document: docA, text: 'one' });
		await probeBegun.promise;
		const pw2 = partsA.kernel.call('probe-content-set', { document: docA, text: 'two' });
		await settleTurn();
		const disabledProbe = await withinMs(
			partsA.kernel.call('experiment-disable', {
				experiment: 'probe.docgate',
				audience: 'person',
			}),
			'experiment-disable'
		);
		expect(disabledProbe.success).toBe(true);
		probeGo.release();
		expect((await pw1).success).toBe(true);
		expect((await pw2).error?.code).toBe('STORE_WRITE_IN_QUERY');

		const entriesA = (await journalA.read()) as JournalEntry[];
		const { report: reportA } = await replayKernel(entriesA, {
			deployment: deploymentA,
			ports: portsA,
		});
		expect(reportA.diverged).toBe(false);

		// Tamper: forging success on queued `pw2` (which failed `STORE_WRITE_IN_QUERY` live) must diverge.
		const forgedQueued = structuredClone(entriesA);
		const pw2Idx = forgedQueued.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'two'
		);
		must(forgedQueued[pw2Idx], 'pw2').result = { success: true, data: { document: docA } };
		await expect(
			replayKernel(forgedQueued, { deployment: deploymentA, ports: portsA })
		).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });

		// Part B: queued hosted `callAs` document write across `workspace-app-set { enabled: false }`.
		let hostedFirst = true;
		const hostedBegun = gate();
		const hostedGo = gate();
		const slowHostedProbe = {
			...PROBE_DOCUMENTS_DEFINITION,
			handlers: {
				...PROBE_DOCUMENTS_DEFINITION.handlers,
				'probe-content-set': (async (
					...asked: Parameters<(typeof PROBE_DOCUMENTS_DEFINITION.handlers)['probe-content-set']>
				) => {
					if (hostedFirst) {
						hostedFirst = false;
						hostedBegun.release();
						await hostedGo.promise;
					}
					return PROBE_DOCUMENTS_DEFINITION.handlers['probe-content-set']?.(...asked);
				}) as never,
			},
		};
		const storeB = new MemoryAdapter();
		const journalB = new MemoryJournalSink();
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([[BEA, 'owner']]),
			digest: 'd1',
		};
		const deploymentB = {
			deployment_version: 2 as const,
			generation: 'c2b-q',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'probe', app: 'probe', package: 'fixtures/probe/' }],
		};
		const portsB = createFixturePorts({
			'fixtures/probe/': { manifest: PROBE_DOCUMENTS_MANIFEST, definition: slowHostedProbe },
		});
		const partsB = await createKernelParts({
			store: storeB,
			storeKind: 'memory',
			journal: journalB,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'hosted',
			clock: createSteppingClock(),
			random: createSeededRandom('c2b-q'),
			deployment: deploymentB,
			ports: portsB,
			identity: PROVIDER,
			gate: 'principal',
		});
		cleanups.push(() => partsB.kernel.dispose());
		const admit = must(partsB.admitPrincipal, 'admitPrincipal');
		const retire = must(partsB.retirePrincipal, 'retirePrincipal');
		const callAs = must(partsB.callAs, 'callAs');
		const beaPrincipal = admit({
			actor: { kind: 'human', id: BEA },
			person: BEA,
			role: 'owner',
			digest: 'd1',
		});
		cleanups.push(async () => retire(beaPrincipal));

		const docB = must(
			(
				await callAs(
					beaPrincipal,
					'document-create',
					{ type: 'probe', title: 'Hosted Doc' },
					{ workspace: 'personal' }
				)
			).data as DocumentRecordV1 | undefined,
			'docB'
		).id;
		const hw1 = callAs(
			beaPrincipal,
			'probe-content-set',
			{ document: docB, text: 'one' },
			{ workspace: 'personal' }
		);
		await hostedBegun.promise;
		const hw2 = callAs(
			beaPrincipal,
			'probe-content-set',
			{ document: docB, text: 'two' },
			{ workspace: 'personal' }
		);
		await settleTurn();
		const disabledApp = callAs(
			beaPrincipal,
			'workspace-app-set',
			{ instance: 'probe', enabled: false },
			{ workspace: 'personal' }
		);
		await settleTurn();
		hostedGo.release();
		expect((await hw1).success).toBe(true);
		expect((await hw2).success).toBe(true);
		expect((await disabledApp).success).toBe(true);

		const entriesB = (await journalB.read()) as JournalEntry[];
		const { report: reportB } = await replayKernel(entriesB, {
			deployment: deploymentB,
			ports: portsB,
			identity: PROVIDER,
			gate: 'principal',
			membership,
		});
		expect(reportB.diverged).toBe(false);
	});

	it('Case 2a: layout-* runs across a project access change', async () => {
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		const journal = new MemoryJournalSink();
		const auth = new MockAuthAdapter();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'member'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = scopedDeployment();
		const ports = scopedPorts();
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c2a'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());
		await parts.kernel.call('scope-set', { project: 'vault' });
		expect((await parts.kernel.call('app-open', { instance: 'tasks' })).success).toBe(true);

		const created = await parts.kernel.call<ProjectV1>('project-create', {
			name: 'Vault Two',
			slug: 'vault2',
			access: { mode: 'restricted', members: [OLU, BEA] },
		});
		const v2 = must(created.data, 'v2').id;

		const begun2 = gate();
		const go2 = gate();
		const origGet = store.get.bind(store);
		let armed2 = true;
		store.get = (async <T>(table: string, id: string) => {
			if (armed2 && id.includes(v2)) {
				armed2 = false;
				begun2.release();
				await go2.promise;
			}
			return origGet<T>(table, id);
		}) as typeof store.get;

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		let projectCommitted: ReturnType<typeof gate> | undefined;
		store.batchTyped = (async (ops) => {
			const res = await origBatchTyped(ops);
			if (projectCommitted && ops.some((op) => op.table === PROJECT_TABLE)) {
				const done = projectCommitted;
				projectCommitted = undefined;
				done.release();
			}
			return res;
		}) as typeof store.batchTyped;

		const layout2 = parts.kernel.call(
			'layout-set',
			{ sidebar: { width: 320 } },
			{ scope: { workspace: 'personal', project: v2 } }
		);
		await begun2.promise;
		projectCommitted = gate();
		const closed = parts.kernel.call('project-update', {
			project: v2,
			access: { mode: 'restricted', members: [BEA] },
		});
		await projectCommitted.promise;
		const refusedAfter = parts.kernel.call(
			'layout-get',
			{},
			{ scope: { workspace: 'personal', project: v2 } }
		);
		await settleTurn();
		go2.release();
		expect((await closed).success).toBe(true);
		expect((await layout2).success).toBe(true);
		expect((await refusedAfter).error?.code).toBe('PROJECT_NOT_FOUND');

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 2b: hosted server call over MCP runs across project-update and workspace-app-set', async () => {
		let begun = gate();
		let go = gate();
		const slow = makeSlowApp('slow', {
			onRun: async () => {
				begun.release();
				await go.promise;
			},
		});
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		const journal = new MemoryJournalSink();
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c2b',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'slow', app: 'slow', package: 'fixtures/slow/' }],
		};
		const ports = createFixturePorts({ 'fixtures/slow/': slow });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'hosted',
			clock: createSteppingClock(),
			random: createSeededRandom('c2b'),
			deployment,
			ports,
			identity: PROVIDER,
			gate: 'principal',
		});
		cleanups.push(() => parts.kernel.dispose());

		const options = must(parts.mcpOptions(), 'mcpOptions');
		const admitPrincipal = must(parts.admitPrincipal, 'admitPrincipal');
		const retirePrincipal = must(parts.retirePrincipal, 'retirePrincipal');
		const callAs = must(parts.callAs, 'callAs');
		const handler = createMcpHandlerFor({
			name: 'loam-hosted',
			version: '0.0.0',
			commands: options.commands.map((command) => ({
				...command,
				expose: { ...command.expose, mcp: true },
			})),
			middleware: [
				async (_name, _input, context, next) => {
					const principal = admitPrincipal({
						actor: { kind: 'human', id: OLU },
						person: OLU,
						role: 'owner',
						digest: 'd1',
					});
					(context as Record<string, unknown>).principal = principal;
					try {
						return await next();
					} finally {
						retirePrincipal(principal);
					}
				},
				...options.middleware,
			],
			contextFields: [...options.contextFields],
			host: '127.0.0.1',
			toolStrategy: 'individual',
			bootstrap: true,
		});
		const server = createServer(handler);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const transport = new StreamableHttpTransport(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
			{ clientName: 'test', clientVersion: '0', mode: 'auto' }
		);
		await transport.connect();
		cleanups.push(async () => {
			await transport.disconnect();
			handler.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});

		const beaPrincipal = admitPrincipal({
			actor: { kind: 'human', id: BEA },
			person: BEA,
			role: 'owner',
			digest: 'd1',
		});
		cleanups.push(async () => retirePrincipal(beaPrincipal));

		// 1. Hosted MCP call in `vault` while `project-update` closes `vault`.
		const mcpProject = transport.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: {
				name: 'slow-read',
				arguments: {},
				_meta: { 'dev.loam/scope': { workspace: 'personal', project: 'prj_vault00001' } },
			},
		} as never);
		await begun.promise;
		const closed = callAs(
			beaPrincipal,
			'project-update',
			{ project: 'vault', access: { mode: 'restricted', members: [BEA] } },
			{ workspace: 'personal' }
		);
		await settleTurn();
		go.release();
		expect((await closed).success).toBe(true);
		const mcpProjectRes = (await mcpProject) as { result?: { isError?: boolean } };
		expect(mcpProjectRes.result?.isError).not.toBe(true);

		// 2. Hosted MCP call at workspace scope while `workspace-app-set` switches `slow` off.
		begun = gate();
		go = gate();
		const mcpApp = transport.send({
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: {
				name: 'slow-read',
				arguments: {},
			},
		} as never);
		await begun.promise;
		const disabled = callAs(
			beaPrincipal,
			'workspace-app-set',
			{ instance: 'slow', enabled: false },
			{ workspace: 'personal' }
		);
		await settleTurn();
		go.release();
		expect((await disabled).success).toBe(true);
		const mcpAppRes = (await mcpApp) as { result?: { isError?: boolean } };
		expect(mcpAppRes.result?.isError).not.toBe(true);

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			gate: 'principal',
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 2b regression: hanging mounted app call never delays workspace-app-set', async () => {
		const mountedBegun = gate();
		const mountedGo = gate();
		const mountTransport: MountTransport = {
			connect: async () => ({ protocolVersion: '2025-11-25' }),
			listTools: async () => [{ name: 'ping', description: 'Ping', inputSchema: EMPTY }],
			callTool: async (tool, args) => {
				if (tool === 'afd-help') {
					return {
						structuredContent: {
							success: true,
							data: { toolStrategy: 'hybrid', firstClassTools: [], commands: [{ name: 'ping' }] },
						},
					};
				}
				if (tool === 'afd-detail') {
					const asked = ((args as { command?: string[] } | undefined)?.command ?? []) as string[];
					return {
						structuredContent: {
							success: true,
							data: asked.map((name) => ({
								name,
								found: true,
								callable: true,
								mutation: false,
								destructive: false,
							})),
						},
					};
				}
				mountedBegun.release();
				await mountedGo.promise;
				return { structuredContent: { success: true, data: { ok: true } } };
			},
			close: async () => {},
		};
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([[BEA, 'owner']]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c2b-mnt',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [
				{
					instance: 'mnt',
					app: 'mnt',
					package: 'fixtures/mnt/',
					prefix: 'mnt',
					audience: 'person' as const,
					transport: 'http' as const,
					route: 'mounts/mnt/mcp',
				},
			],
		};
		const ports = {
			...createFixturePorts({ 'fixtures/mnt/': { manifest: mountedManifestFor('mnt') } }),
			mountTransport: async () => mountTransport,
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'hosted',
			clock: createSteppingClock(),
			random: createSeededRandom('c2b-mnt'),
			deployment,
			ports,
			identity: PROVIDER,
			gate: 'principal',
		});
		cleanups.push(() => parts.kernel.dispose());
		const admit = must(parts.admitPrincipal, 'admitPrincipal');
		const retire = must(parts.retirePrincipal, 'retirePrincipal');
		const callAs = must(parts.callAs, 'callAs');
		const beaPrincipal = admit({
			actor: { kind: 'human', id: BEA },
			person: BEA,
			role: 'owner',
			digest: 'd1',
		});
		cleanups.push(async () => retire(beaPrincipal));

		expect(
			(
				await callAs(
					beaPrincipal,
					'app-instance-refresh',
					{ instance: 'mnt' },
					{ workspace: 'personal' }
				)
			).success
		).toBe(true);
		const mountedCall = callAs(beaPrincipal, 'mnt-ping', {}, { workspace: 'personal' });
		await mountedBegun.promise;
		try {
			const disabledMnt = await withinMs(
				callAs(
					beaPrincipal,
					'workspace-app-set',
					{ instance: 'mnt', enabled: false },
					{ workspace: 'personal' }
				),
				'workspace-app-set'
			);
			expect(disabledMnt.success).toBe(true);
		} finally {
			mountedGo.release();
		}
		expect((await mountedCall).success).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			gate: 'principal',
			membership,
		});
		expect(report.diverged).toBe(false);
	});

	it('Case 3: calls refused by uncommitted project-update, workspace-app-set, or session-settle stay refused in replay', async () => {
		const slow = makeSlowApp('slow');
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		const journal = new MemoryJournalSink();
		const auth = new MockAuthAdapter();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c3',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'slow', app: 'slow', package: 'fixtures/slow/' }],
		};
		const ports = {
			...createFixturePorts({ 'fixtures/slow/': slow }),
			readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c3'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());

		const origAppend = journal.append.bind(journal);
		let holdCommand: string | undefined;
		let appendHeld = gate();
		let releaseAppend = gate();
		journal.append = async (record) => {
			if (holdCommand !== undefined && record.command === holdCommand) {
				holdCommand = undefined;
				appendHeld.release();
				await releaseAppend.promise;
			}
			return origAppend(record);
		};

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		let waitTable: string | undefined;
		let tableCommitted = gate();
		store.batchTyped = (async (ops) => {
			const res = await origBatchTyped(ops);
			if (waitTable !== undefined && ops.some((op) => op.table === waitTable)) {
				waitTable = undefined;
				tableCommitted.release();
			}
			return res;
		}) as typeof store.batchTyped;

		// 3a. Refused by `project-update` held on WAR behind `project-list`.
		holdCommand = 'project-list';
		const listCall = parts.kernel.call('project-list', {});
		await appendHeld.promise;
		waitTable = PROJECT_TABLE;
		tableCommitted = gate();
		const closed = parts.kernel.call('project-update', {
			project: 'vault',
			access: { mode: 'restricted', members: [BEA] },
		});
		await tableCommitted.promise;
		const refusedProject = parts.kernel.call(
			'slow-write',
			{ key: 'never-project' },
			{ scope: { workspace: 'personal', project: 'prj_vault00001' } }
		);
		await settleTurn();
		releaseAppend.release();
		expect((await listCall).success).toBe(true);
		expect((await closed).success).toBe(true);
		expect((await refusedProject).error?.code).toBe('PROJECT_NOT_FOUND');

		// 3b. Refused by `workspace-app-set` held on WAR behind `workspace-app-list`.
		appendHeld = gate();
		releaseAppend = gate();
		holdCommand = 'workspace-app-list';
		const appListCall = parts.kernel.call('workspace-app-list', {});
		await appendHeld.promise;
		waitTable = 'workspace-app';
		tableCommitted = gate();
		const disabled = parts.kernel.call('workspace-app-set', { instance: 'slow', enabled: false });
		await tableCommitted.promise;
		const refusedApp = parts.kernel.call('slow-write', { key: 'never-app' });
		await settleTurn();
		releaseAppend.release();
		expect((await appListCall).success).toBe(true);
		expect((await disabled).success).toBe(true);
		expect((await refusedApp).error?.code).toBe('APP_DISABLED');

		// 3c. Re-enable `slow`, then refuse `slow-write` by an uncommitted `session-settle` held in `journal.append`.
		expect(
			(await parts.kernel.call('workspace-app-set', { instance: 'slow', enabled: true })).success
		).toBe(true);
		appendHeld = gate();
		releaseAppend = gate();
		holdCommand = 'session-settle';
		const settled = parts.runBoot('session-settle', {
			person: OLU,
			role: null,
			membershipDigest: null,
			reason: 'membership',
		});
		await appendHeld.promise;
		const refusedMember = parts.kernel.call('slow-write', { key: 'never-member' });
		await settleTurn();
		releaseAppend.release();
		expect((await settled).success).toBe(true);
		expect((await refusedMember).error?.code).toBe('WORKSPACE_NOT_MEMBER');

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
		expect((await store.list('app-slow')).data).toHaveLength(0);
		expect((await replayStore.list('app-slow')).data).toHaveLength(0);
	});

	it.each(['project-get', 'project-summary-get', 'project-review-get'])(
		'Case 3c regression: an agent member’s %s, refused after an uncommitted session-settle let its person in, follows it',
		async (name) => {
			const store = new MemoryAdapter();
			await store.create(PROJECT_TABLE, vaultProject([BEA]));
			await store.create(AGENT_MEMBER_TABLE, agentMember());
			const journal = new MemoryJournalSink();
			const auth = new MockAuthAdapter();
			await auth.signIn({ method: 'credentials', email: 'bea@example.com', password: 'x' });
			const membership: MembershipV1 = {
				mode: 'provider',
				members: new Map([[BEA, 'owner']]),
				digest: 'd1',
			};
			const deployment = {
				deployment_version: 2 as const,
				generation: 'c3c-agt',
				workspace: { id: 'personal', name: 'Personal' },
				sandbox_origin: null,
				apps: [],
			};
			const ports = {
				...createFixturePorts({}),
				readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
			};
			const parts = await createKernelParts({
				store,
				storeKind: 'memory',
				journal,
				auth,
				environment: createFixedEnvironment(),
				host: 'test',
				clock: createSteppingClock(),
				random: createSeededRandom('c3c-agt'),
				deployment,
				ports,
				identity: PROVIDER,
				membership,
			});
			cleanups.push(() => parts.kernel.dispose());
			const page =
				((await journal.read()) as JournalEntry[])[0]?.traceId?.replace(/\d+$/, '') ?? 'p-';

			// The settle has let Olu in, and reads what is theirs.
			const settling = gate();
			const settleGo = gate();
			const origGet = store.get.bind(store);
			store.get = (async <T>(table: string, id: string) => {
				settling.release();
				await settleGo.promise;
				return origGet<T>(table, id);
			}) as typeof store.get;
			const signedIn = auth.signIn({
				method: 'credentials',
				email: 'olu@example.com',
				password: 'x',
			});
			await settling.promise;
			const refused = parts.registries.agent.execute(name, { project: 'vault' }, {
				traceId: `${page}901`,
				actor: { kind: 'agent', id: AGENT },
				scope: { workspace: 'personal' },
			} as CommandContext);
			await settleTurn();
			settleGo.release();
			await signedIn;
			expect((await refused).error?.code).toBe('PROJECT_NOT_FOUND');

			const entries = (await journal.read()) as JournalEntry[];
			const replayStore = new MemoryAdapter();
			await replayStore.create(PROJECT_TABLE, vaultProject([BEA]));
			await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
			const { report } = await replayKernel(entries, {
				deployment,
				ports,
				identity: PROVIDER,
				membership,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			expect(entries.slice(-2).map(({ command }) => command)).toEqual(['session-settle', name]);
		}
	);

	it('Case 3b regression: experiment-enable refused on disabled app during uncommitted workspace-app-set stays refused on replay', async () => {
		const slow = makeSlowApp('slow', { declaredExperiment: 'slow.beta' });
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c3b-exp',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'slow', app: 'slow', package: 'fixtures/slow/' }],
		};
		const ports = createFixturePorts({ 'fixtures/slow/': slow });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c3b-exp'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		const origAppend = journal.append.bind(journal);
		const appendHeld = gate();
		const releaseAppend = gate();
		let armAppend = true;
		journal.append = async (record) => {
			if (armAppend && record.command === 'workspace-app-list') {
				armAppend = false;
				appendHeld.release();
				await releaseAppend.promise;
			}
			return origAppend(record);
		};

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		const appCommitted = gate();
		let armTable = false;
		store.batchTyped = (async (ops) => {
			const res = await origBatchTyped(ops);
			if (armTable && ops.some((op) => op.table === 'workspace-app')) {
				armTable = false;
				appCommitted.release();
			}
			return res;
		}) as typeof store.batchTyped;

		const listCall = parts.kernel.call('workspace-app-list', {});
		await appendHeld.promise;
		armTable = true;
		const disabled = parts.kernel.call('workspace-app-set', { instance: 'slow', enabled: false });
		await appCommitted.promise;
		const refusedExp = parts.kernel.call('experiment-enable', {
			experiment: 'slow.beta',
			audience: 'person',
		});
		await settleTurn();
		releaseAppend.release();
		expect((await listCall).success).toBe(true);
		expect((await disabled).success).toBe(true);
		expect((await refusedExp).error?.code).toBe('EXPERIMENT_NOT_FOUND');

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 4: document write waiting behind another while project closes replays DOCUMENT_NOT_FOUND and rejects tampered journals', async () => {
		const { doc, entries, freshReplay, resetRuns, runs } = await runCase4Scenario();

		resetRuns();
		const { report } = await freshReplay(entries);
		expect(report.diverged).toBe(false);
		expect(runs()).toBe(1);

		const w2Idx = entries.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'two'
		);
		const updateIdx = entries.findIndex((e) => e.command === 'project-update');
		const w1Idx = entries.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'one'
		);
		expect(w2Idx).toBeGreaterThan(updateIdx);

		// Tamper 1: non-overlapping call (w2 started after project-update) must diverge.
		const nonOverlapping = structuredClone(entries);
		const updateTrace = must(must(nonOverlapping[updateIdx], 'update').traceId, 'updateTrace');
		must(nonOverlapping[w2Idx], 'w2').traceId = `${updateTrace.replace(/\d+$/, '')}9999`;
		await expect(freshReplay(nonOverlapping)).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });

		// Tamper 2: forged success on w2 must diverge and never run the handler for w2.
		const forgedSuccess = structuredClone(entries);
		must(forgedSuccess[w2Idx], 'w2').result = { success: true, data: { document: doc } };
		resetRuns();
		await expect(freshReplay(forgedSuccess)).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
		expect(runs()).toBe(1);

		// Tamper 3: project-update's undoArgs claims Olu was already excluded -> must diverge.
		const forgedUndo = structuredClone(entries);
		(
			must(forgedUndo[updateIdx], 'update').result.undoArgs as {
				access: { mode: string; members: string[] };
			}
		).access = {
			mode: 'restricted',
			members: [BEA],
		};
		await expect(freshReplay(forgedUndo)).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });

		// Tamper 4: no earlier overlapping mutation on the document (w1 outside window) -> must diverge.
		const noHolder = structuredClone(entries);
		const holder = must(noHolder[w1Idx], 'w1');
		holder.timestamp = '2020-01-01T00:00:00.000Z';
		holder.durationMs = 0;
		if (holder.tape) holder.tape.clock = [Date.parse('2020-01-01T00:00:00.000Z')];
		await expect(freshReplay(noHolder)).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
	});

	it('Case 4 regression: forged context.autonomy on a human call cannot bypass replay refusal', async () => {
		const { doc, entries, freshReplay, resetRuns, runs } = await runCase4Scenario();
		const w2Idx = entries.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'two'
		);
		const forged = structuredClone(entries);
		const target = must(forged[w2Idx], 'w2');
		target.result = { success: true, data: { document: doc } };
		target.context = { ...target.context, autonomy: 'act' };
		resetRuns();
		await expect(freshReplay(forged)).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
		expect(runs()).toBe(1);
	});

	it('Case 4 regression: agt_* document write queued while project closes replays DOCUMENT_NOT_FOUND', async () => {
		const { entries, freshReplay, resetRuns, runs } = await runCase4Scenario({ includeAgt: true });
		resetRuns();
		const { report } = await freshReplay(entries);
		expect(report.diverged).toBe(false);
		expect(runs()).toBe(1);
	});

	it('Case 4 regression: non-closing project-update and pre-chain refused holder are rejected on replay', async () => {
		const { entries } = await runCase4Scenario();
		const w2Idx = entries.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'two'
		);
		const updateIdx = entries.findIndex((e) => e.command === 'project-update');
		const w1Idx = entries.findIndex(
			(e) =>
				e.command === 'probe-content-set' &&
				(e.input as { text?: unknown } | undefined)?.text === 'one'
		);
		const pageOf = (traceId: string | undefined) => traceId?.slice(0, traceId.lastIndexOf('-'));
		const orderOf = (entry: JournalEntry) => {
			const n = Number(entry.traceId?.slice(entry.traceId.lastIndexOf('-') + 1));
			return Number.isInteger(n) ? n : entry.seq;
		};
		const isMut = (cmd: string) => cmd === 'probe-content-set' || cmd === 'layout-set';

		// Baseline genuine Case 4 journal satisfies the predicate.
		expect(shouldCheckDocumentRefusal(entries[w2Idx], entries, pageOf, orderOf, isMut)).toBe(true);

		// Non-closing project-update input (Olu still in members) must not qualify as a closing transition.
		const nonClosing = structuredClone(entries);
		(
			must(nonClosing[updateIdx], 'update').input as {
				access: { mode: string; members: string[] };
			}
		).access = {
			mode: 'restricted',
			members: [OLU, BEA],
		};
		expect(shouldCheckDocumentRefusal(nonClosing[w2Idx], nonClosing, pageOf, orderOf, isMut)).toBe(
			false
		);

		// Earlier mutation refused pre-chain (`PROJECT_NOT_FOUND`) cannot count as a chain holder.
		const preChainHolder = structuredClone(entries);
		must(preChainHolder[w1Idx], 'w1').result = {
			success: false,
			error: {
				code: 'PROJECT_NOT_FOUND',
				message: 'No project with that name is available to you',
				suggestion: 'List the projects you can open with project-list',
			},
		};
		expect(
			shouldCheckDocumentRefusal(preChainHolder[w2Idx], preChainHolder, pageOf, orderOf, isMut)
		).toBe(false);

		// Earlier mutation on a non-document-chained shell command cannot count as a chain holder.
		const nonChainHolder = structuredClone(entries);
		const nonChain = must(nonChainHolder[w1Idx], 'w1');
		nonChain.command = 'layout-set';
		if (nonChain.context) delete (nonChain.context as Record<string, unknown>).instance;
		expect(
			shouldCheckDocumentRefusal(nonChainHolder[w2Idx], nonChainHolder, pageOf, orderOf, isMut)
		).toBe(false);
	});

	it('Case 5: workspace-app-list read while an app is being switched on replays identically on both sides', async () => {
		const refreshBegun = gate();
		const refreshGo = gate();
		const transport: MountTransport = {
			connect: async () => ({ protocolVersion: '2025-11-25' }),
			listTools: async () => [],
			callTool: async () => ({ structuredContent: { success: true, data: {} } }),
			close: async () => {},
		};
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c5',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [
				{
					instance: 'mnt',
					app: 'mnt',
					package: 'fixtures/mnt/',
					prefix: 'mnt',
					audience: 'person' as const,
					transport: 'http' as const,
					route: 'mounts/mnt/mcp',
				},
			],
		};
		let holdMount = false;
		const ports = {
			...createFixturePorts({ 'fixtures/mnt/': { manifest: mountedManifestFor('mnt') } }),
			mountTransport: async () => {
				if (holdMount) {
					refreshBegun.release();
					await refreshGo.promise;
				}
				return transport;
			},
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c5'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(await parts.kernel.call('workspace-app-set', { instance: 'mnt', enabled: false })).success
		).toBe(true);

		// 5a. Read BEFORE `workspace-app-set` publishes (while `store.batchTyped` is pending).
		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		const putBegun = gate();
		const putGo = gate();
		let armPut = true;
		store.batchTyped = (async (ops) => {
			if (armPut && ops.some((op) => op.table === 'workspace-app')) {
				armPut = false;
				putBegun.release();
				await putGo.promise;
			}
			return origBatchTyped(ops);
		}) as typeof store.batchTyped;

		holdMount = true;
		const enabling = parts.kernel.call('workspace-app-set', { instance: 'mnt', enabled: true });
		await putBegun.promise;
		const beforePublish = await parts.kernel.call<{
			apps: Array<{ id: string; overrides: { enabled?: boolean } }>;
		}>('workspace-app-list');
		expect(beforePublish.data?.apps.find((a) => a.id === 'mnt')?.overrides.enabled).toBe(false);
		putGo.release();

		// 5b. Read AFTER `workspace-app-set` publishes (during `refreshEnabled`).
		await refreshBegun.promise;
		const afterPublish = parts.kernel.call<{
			apps: Array<{ id: string; overrides: { enabled?: boolean } }>;
		}>('workspace-app-list');
		await settleTurn();
		refreshGo.release();
		expect((await enabling).success).toBe(true);
		const afterRes = await afterPublish;
		expect(afterRes.success).toBe(true);
		expect(afterRes.data?.apps.find((a) => a.id === 'mnt')?.overrides.enabled).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 5 regression: app-open during workspace-app-set enablement replays cleanly', async () => {
		const refreshBegun = gate();
		const refreshGo = gate();
		const transport: MountTransport = {
			connect: async () => ({ protocolVersion: '2025-11-25' }),
			listTools: async () => [],
			callTool: async () => ({ structuredContent: { success: true, data: {} } }),
			close: async () => {},
		};
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c5-open',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [
				{
					instance: 'mnt',
					app: 'mnt',
					package: 'fixtures/mnt/',
					prefix: 'mnt',
					audience: 'person' as const,
					transport: 'http' as const,
					route: 'mounts/mnt/mcp',
				},
			],
		};
		let holdMount = false;
		const ports = {
			...createFixturePorts({ 'fixtures/mnt/': { manifest: mountedManifestFor('mnt') } }),
			mountTransport: async () => {
				if (holdMount) {
					refreshBegun.release();
					await refreshGo.promise;
				}
				return transport;
			},
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c5-open'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(await parts.kernel.call('workspace-app-set', { instance: 'mnt', enabled: false })).success
		).toBe(true);

		holdMount = true;
		const enabling = parts.kernel.call('workspace-app-set', { instance: 'mnt', enabled: true });
		await refreshBegun.promise;
		const openedDuring = parts.kernel.call('app-open', { instance: 'mnt' });
		await settleTurn();
		refreshGo.release();
		expect((await enabling).success).toBe(true);
		expect((await openedDuring).success).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 1c regression: overlapping document read across experiment-disable does not flip running mutation read-only', async () => {
		const readBegun = gate();
		const readGo = gate();
		const writeBegun = gate();
		const writeGo = gate();
		let armRead = true;
		let armWrite = true;
		const probeManifest = {
			...PROBE_DOCUMENTS_MANIFEST,
			manifest_version: 3,
			app: {
				...(PROBE_DOCUMENTS_MANIFEST as unknown as { app: Record<string, unknown> }).app,
				requires_experiment: 'probe.docgate',
			},
			ui: {
				...(PROBE_DOCUMENTS_MANIFEST as unknown as { ui: Record<string, unknown> }).ui,
				experiments: [
					{
						id: 'docgate',
						title: 'Probe doc gate',
						changes: 'Shows probe.',
						stage: 'visible',
						ends: '2027-01-01',
					},
				],
			},
		} as unknown as ManifestV3;
		const slowProbe = {
			...PROBE_DOCUMENTS_DEFINITION,
			handlers: {
				...PROBE_DOCUMENTS_DEFINITION.handlers,
				'probe-content-get': (async (
					...asked: Parameters<(typeof PROBE_DOCUMENTS_DEFINITION.handlers)['probe-content-get']>
				) => {
					if (armRead) {
						armRead = false;
						readBegun.release();
						await readGo.promise;
					}
					return PROBE_DOCUMENTS_DEFINITION.handlers['probe-content-get']?.(...asked);
				}) as never,
				'probe-content-set': (async (
					...asked: Parameters<(typeof PROBE_DOCUMENTS_DEFINITION.handlers)['probe-content-set']>
				) => {
					if (armWrite) {
						armWrite = false;
						writeBegun.release();
						await writeGo.promise;
					}
					return PROBE_DOCUMENTS_DEFINITION.handlers['probe-content-set']?.(...asked);
				}) as never,
			},
		};
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c-rd',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'probe', app: 'probe', package: 'fixtures/probe/' }],
		};
		const ports = createFixturePorts({
			'fixtures/probe/': { manifest: probeManifest, definition: slowProbe },
		});
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-rd'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		expect(
			(
				await parts.kernel.call('experiment-enable', {
					experiment: 'probe.docgate',
					audience: 'person',
				})
			).success
		).toBe(true);
		const doc = must(
			(
				await parts.kernel.call<DocumentRecordV1>('document-create', {
					type: 'probe',
					title: 'Read Doc',
				})
			).data,
			'doc'
		).id;

		// Start a document read first (earlier order, never holds `documents.serial`), then a mutation.
		const reading = parts.kernel.call('probe-content-get', { document: doc });
		await readBegun.promise;
		const writing = parts.kernel.call('probe-content-set', { document: doc, text: 'hello' });
		await writeBegun.promise;
		const disabled = await withinMs(
			parts.kernel.call('experiment-disable', { experiment: 'probe.docgate', audience: 'person' }),
			'experiment-disable'
		);
		expect(disabled.success).toBe(true);
		readGo.release();
		writeGo.release();
		expect((await reading).success).toBe(true);
		expect((await writing).success).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 1c regression: app-open during uncommitted experiment-enable stays ordered after experiment-enable', async () => {
		const lab = makeSlowApp('lab', { requiresExperiment: 'lab.beta' });
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1c-en',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [{ instance: 'lab', app: 'lab', package: 'fixtures/lab/' }],
		};
		const ports = createFixturePorts({ 'fixtures/lab/': lab });
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1c-en'),
			deployment,
			ports,
		});
		cleanups.push(() => parts.kernel.dispose());

		const origAppend = journal.append.bind(journal);
		const listHeld = gate();
		const listRelease = gate();
		let armAppend = true;
		journal.append = async (record) => {
			if (armAppend && record.command === 'experiment-list') {
				armAppend = false;
				listHeld.release();
				await listRelease.promise;
			}
			return origAppend(record);
		};

		const origCreate = store.create.bind(store);
		const origUpdate = store.update.bind(store);
		const gateCommitted = gate();
		let armCommit = false;
		store.create = (async (...args: Parameters<typeof store.create>) => {
			const res = await origCreate(...args);
			if (armCommit) {
				armCommit = false;
				gateCommitted.release();
			}
			return res;
		}) as typeof store.create;
		store.update = (async (...args: Parameters<typeof store.update>) => {
			const res = await origUpdate(...args);
			if (armCommit) {
				armCommit = false;
				gateCommitted.release();
			}
			return res;
		}) as typeof store.update;

		const listCall = parts.kernel.call('experiment-list', {});
		await listHeld.promise;
		armCommit = true;
		const enabling = parts.kernel.call('experiment-enable', {
			experiment: 'lab.beta',
			audience: 'person',
		});
		await gateCommitted.promise;
		await settleTurn();
		const opened = parts.kernel.call('app-open', { instance: 'lab' });
		await settleTurn();
		listRelease.release();
		journal.append = origAppend;
		store.create = origCreate;
		store.update = origUpdate;
		expect((await listCall).success).toBe(true);
		expect((await enabling).success).toBe(true);
		expect((await opened).success).toBe(true);

		const entries = (await journal.read()) as JournalEntry[];
		const enableSeq = entries.find((e) => e.command === 'experiment-enable')?.seq ?? -1;
		const openSeq = entries.find((e) => e.command === 'app-open')?.seq ?? -1;
		expect(enableSeq).toBeLessThan(openSeq);
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
	});

	it('Case 1b regression: second agent-member-remove refused on fast path while first waits on WAR stays refused on replay', async () => {
		const store = new MemoryAdapter();
		await store.create(PROJECT_TABLE, vaultProject());
		await store.create(AGENT_MEMBER_TABLE, agentMember());
		const journal = new MemoryJournalSink();
		const auth = rosterAuth();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const membership: MembershipV1 = {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'owner'],
			]),
			digest: 'd1',
		};
		const deployment = {
			deployment_version: 2 as const,
			generation: 'c1b-rm2',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [],
		};
		const ports = {
			...createFixturePorts({}),
			readMembership: async () => ({ role: 'owner' as const, digest: 'd1' }),
		};
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('c1b-rm2'),
			deployment,
			ports,
			identity: PROVIDER,
			membership,
		});
		cleanups.push(() => parts.kernel.dispose());
		const page =
			((await journal.read()) as JournalEntry[])[0]?.traceId?.replace(/\d+$/, '') ?? 'p-';

		const origBatchTyped = must(store.batchTyped, 'batchTyped').bind(store);
		const wsBegun = gate();
		const wsGo = gate();
		let armWs = true;
		store.batchTyped = (async (ops) => {
			if (armWs && ops.some((op) => op.table.startsWith('notification'))) {
				armWs = false;
				wsBegun.release();
				await wsGo.promise;
			}
			return origBatchTyped(ops);
		}) as typeof store.batchTyped;

		const origRemove = store.remove.bind(store);
		const removedCommitted = gate();
		let armRemove = false;
		store.remove = (async (table, id) => {
			const res = await origRemove(table, id);
			if (armRemove && table === AGENT_MEMBER_TABLE) {
				armRemove = false;
				removedCommitted.release();
			}
			return res;
		}) as typeof store.remove;

		const agtWsPush = parts.registries.agent.execute(
			'notification-push',
			{ title: 'Done', body: 'Finished work.' },
			{
				traceId: `${page}901`,
				actor: { kind: 'agent', id: AGENT },
				scope: { workspace: 'personal' },
			} as CommandContext
		);
		await wsBegun.promise;
		armRemove = true;
		const firstRemove = parts.kernel.call('agent-member-remove', { agent: AGENT });
		await removedCommitted.promise;
		const secondRemove = parts.kernel.call('agent-member-remove', { agent: AGENT });
		await settleTurn();
		wsGo.release();
		expect((await firstRemove).success).toBe(true);
		expect((await agtWsPush).success).toBe(true);
		expect((await secondRemove).error?.code).toBe('AGENT_MEMBER_NOT_FOUND');

		const entries = (await journal.read()) as JournalEntry[];
		const okSeq =
			entries.find((e) => e.command === 'agent-member-remove' && e.result.success === true)?.seq ??
			-1;
		const refusedSeq =
			entries.find(
				(e) =>
					e.command === 'agent-member-remove' && e.result.error?.code === 'AGENT_MEMBER_NOT_FOUND'
			)?.seq ?? -1;
		expect(okSeq).toBeLessThan(refusedSeq);

		const replayStore = new MemoryAdapter();
		await replayStore.create(PROJECT_TABLE, vaultProject());
		await replayStore.create(AGENT_MEMBER_TABLE, agentMember());
		const { report } = await replayKernel(entries, {
			deployment,
			ports,
			identity: PROVIDER,
			membership,
			store: replayStore,
		});
		expect(report.diverged).toBe(false);
	});
});
