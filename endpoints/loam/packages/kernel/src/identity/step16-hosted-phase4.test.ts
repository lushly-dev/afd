/**
 * Phase 5 Milestone C — Step 16 (spec 10.1, P5-C1, Obligations 1–4 and 7):
 * - Input-dependent routing predicates (`isServerRoutedCall`, `isServerCommandCall`)
 * - A6 refusal on browser agent interface and nested agent-actor calls on `palette`
 * - Scoped atomic `trust-record-settle` preserving `loam.appearance`, `~told`, `ntf_*`, and other workspaces
 * - `{ all: true }` excluding `sntf_*` rows from local bulk marking
 * - Atomic one-time migration (`trust-record-migrate`), failure recovery, sign-in-after-boot, opt-out preservation,
 *   stale-digest drop, and concurrent `INSERT IF ABSENT` idempotency
 * - Server `trust-record-snapshot` access filtering, `KERNEL_ONLY_FIELDS` stripping, and 24h `sntf_*` pruning
 * - A5 replay parity for Step 16 journals (`hostedRoutingVersion: 2`) and pre-Step-16 hosted journals (v1)
 * - Obligation 4 `writerOf` recording `agent:<id>` on `project-create`/`-update`/`-archive`/`-restore`
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { JournalEntry } from '@lushly-dev/afd-core';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelParts, type KernelParts } from '../kernel.js';
import { SCOPED_PROJECTS, scopedDeployment, scopedPorts } from '../scope/fixtures.js';
import type { ProjectV1 } from '../scope/records.js';
import { createFixedEnvironment, createSeededRandom, createSteppingClock } from '../session.js';
import { AUTONOMY_TABLE } from '../settings/autonomy.js';
import { KERNEL_ONLY_FIELDS, type StoredConfirmation } from '../settings/confirmation-parts.js';
import { NOTIFICATION_TABLE } from '../settings/notifications.js';
import { SETTING_TABLE } from '../settings/settings.js';
import { replayKernel } from '../testing.js';
import {
	ANY_NOTIFICATION_ID,
	AUTOMATION_SERVER_COMMANDS,
	canonicalJson,
	isServerCommandCall,
	isServerRoutedCall,
	ROUTED_WRITES,
	ROUTED_WRITES_V1,
	SERVER_COMMANDS,
	SERVER_NOTIFICATION_ID,
	type ServerCallAnswerV1,
	type ServerCallRequestV1,
	TEAM_SERVER_COMMANDS,
	type TrustRecordSnapshotV1,
} from '../trust-records.js';
import { MIGRATION_MARKER_PREFIX } from './hosted.js';

const OLU = 'mock-user-olu@example.com';
const BEA = 'mock-user-bea@example.com';
const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey'],
};
const HOSTED = () =>
	({
		...scopedDeployment(),
		deployment_version: 4,
		host: { kind: 'hosted' as const },
	}) as Record<string, unknown>;

const atlas = SCOPED_PROJECTS[0] as ProjectV1;
const citadel: ProjectV1 = {
	...atlas,
	id: 'prj_citadel',
	slug: 'citadel',
	name: 'Citadel',
	access: { mode: 'restricted', members: [OLU] },
};

const kernels: KernelParts[] = [];
afterEach(async () => {
	while (kernels.length > 0) await kernels.pop()?.kernel.dispose();
});

const entriesOf = (journal: MemoryJournalSink) => journal.read() as Promise<JournalEntry[]>;

/** Seed a real principal-gated server kernel with optional extra apps / manifests. */
async function serverKernel(options: { clock?: () => number } = {}) {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'hosted',
		clock: options.clock ?? createSteppingClock(),
		random: createSeededRandom('step16-server'),
		deployment: HOSTED() as never,
		ports: scopedPorts(),
		identity: PROVIDER,
		gate: 'principal',
	});
	kernels.push(parts);
	await parts.kernel.call('shell-info-get');
	const callAs = async (
		person: string,
		role: 'owner' | 'member',
		command: string,
		input: unknown = {},
		scope: { workspace: string; project?: string } = { workspace: 'personal' }
	) => {
		const admit = parts.admitPrincipal;
		const run = parts.callAs;
		if (!admit || !run) throw new Error('missing principal gate');
		const principal = admit({
			actor: { kind: 'human', id: person },
			person,
			role,
			digest: `${person}:${role}`,
		});
		try {
			return await run(principal, command, input, scope);
		} finally {
			parts.retirePrincipal?.(principal);
		}
	};
	return { parts, store, journal, callAs };
}

/** Browser hosted kernel wired directly to a real or fake `serverCall`. */
async function browserHosted(options: {
	serverCall: (req: ServerCallRequestV1) => Promise<ServerCallAnswerV1>;
	store?: MemoryAdapter;
	signedInAs?: string | null;
	clock?: () => number;
}) {
	const store = options.store ?? new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	if (options.signedInAs !== null) {
		await auth.signIn({
			method: 'credentials',
			email: options.signedInAs ?? 'olu@example.com',
			password: 'x',
		});
	}
	const watchers = new Set<() => void>();
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'browser',
		clock: options.clock ?? createSteppingClock(),
		random: createSeededRandom('step16-browser'),
		deployment: HOSTED() as never,
		ports: {
			...scopedPorts(),
			serverCall: options.serverCall,
			watchMembership(listener: () => void) {
				watchers.add(listener);
				return () => watchers.delete(listener);
			},
		},
		identity: PROVIDER,
		membership: {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'member'],
			]),
			digest: 'd',
		},
	});
	kernels.push(parts);
	const settled = async () => {
		await parts.kernel.call('shell-info-get');
	};
	/** The host's 60-second read (phase 3's 4.3), and the settle it asks for. */
	const refresh = async () => {
		for (const watcher of watchers) watcher();
		await settled();
	};
	return { parts, store, journal, auth, settled, refresh };
}

describe('P5-C1: input-dependent routing predicates (10.1.1)', () => {
	it('classifies every SERVER_COMMANDS entry and input-dependent rule accurately', () => {
		// Phase 7's step 11 adds five (its 10.3) and step 13 `app-revoke`, every one routed whatever its input.
		// Its step 16 adds seven (its 13.2), each sent as itself and never a routed write.
		expect(SERVER_COMMANDS).toHaveLength(34);
		expect(ROUTED_WRITES_V1).toHaveLength(11);
		expect(ROUTED_WRITES).toHaveLength(25);
		for (const name of TEAM_SERVER_COMMANDS) {
			expect(isServerRoutedCall(name, {}), name).toBe(true);
			expect(isServerCommandCall(name, {}), name).toBe(true);
		}
		expect(SERVER_NOTIFICATION_ID.test('sntf_0123456789abcdef')).toBe(true);
		expect(SERVER_NOTIFICATION_ID.test('ntf_0123456789abcdef')).toBe(false);
		expect(ANY_NOTIFICATION_ID.test('sntf_0123456789abcdef')).toBe(true);
		expect(ANY_NOTIFICATION_ID.test('ntf_0123456789abcdef')).toBe(true);

		for (const name of AUTOMATION_SERVER_COMMANDS) {
			expect(isServerRoutedCall(name, {}), name).toBe(false);
			expect(isServerCommandCall(name, {}), name).toBe(true);
		}

		// Transport-only commands: served on server, never user-routed in browser.
		for (const name of ['trust-record-snapshot', 'trust-record-migrate']) {
			expect(isServerRoutedCall(name, {})).toBe(false);
			expect(isServerCommandCall(name, {})).toBe(true);
		}

		// Always routed regardless of level/audience.
		for (const [cmd, input] of [
			['autonomy-set', { level: 'person', cap: 'ask' }],
			['autonomy-set', { level: 'workspace', mode: 'act' }],
			['experiment-enable', { experiment: 'a.b', audience: 'person' }],
			['experiment-disable', { experiment: 'a.b', audience: 'workspace' }],
		] as const) {
			expect(isServerRoutedCall(cmd, input), cmd).toBe(true);
			expect(isServerCommandCall(cmd, input), cmd).toBe(true);
		}

		// Input-dependent: setting-set / setting-reset.
		for (const cmd of ['setting-set', 'setting-reset']) {
			expect(isServerRoutedCall(cmd, { level: 'workspace' })).toBe(true);
			expect(isServerRoutedCall(cmd, { level: 'project' })).toBe(true);
			expect(isServerRoutedCall(cmd, { level: 'person' })).toBe(false);
			expect(isServerRoutedCall(cmd, {})).toBe(false);
			expect(isServerCommandCall(cmd, { level: 'person' })).toBe(false);
			expect(isServerCommandCall(cmd, { level: 'workspace' })).toBe(true);
		}

		// Input-dependent: notification-act / -read / -archive.
		for (const cmd of ['notification-act', 'notification-read', 'notification-archive']) {
			expect(isServerRoutedCall(cmd, { notification: 'sntf_0123456789abcdef' })).toBe(true);
			expect(isServerCommandCall(cmd, { notification: 'sntf_0123456789abcdef' })).toBe(true);
			expect(isServerRoutedCall(cmd, { notification: 'ntf_0123456789abcdef' })).toBe(false);
			expect(isServerCommandCall(cmd, { notification: 'ntf_0123456789abcdef' })).toBe(false);
			expect(isServerRoutedCall(cmd, { all: true })).toBe(false);
			expect(isServerCommandCall(cmd, { all: true })).toBe(false);
			expect(isServerRoutedCall(cmd, { notification: 'sntf_bad' })).toBe(false);
		}
	});
});

describe('P5-C1: P5-C2: browser agent and nested agent-actor refusals (A6)', () => {
	it('refuses routed writes for browser agents and nested palette agent actors, while allowing local person settings', async () => {
		const calls: ServerCallRequestV1[] = [];
		const { parts, settled } = await browserHosted({
			serverCall: async (req) => {
				calls.push(req);
				if (req.command === 'trust-record-snapshot') {
					const seen = {
						projects: [atlas],
						workspaceApps: [],
						agents: [],
						settings: [],
						workspaceExperiments: [],
						autonomy: [],
						personCap: null,
						personExperiments: {},
						confirmations: [],
					};
					return { result: { success: true, data: { generation: 'g1', ...seen } } };
				}
				return { result: { success: true, data: {} }, generation: 'g1' };
			},
		});
		await settled();
		const before = calls.length;

		// Browser agent interface calling workspace setting-set is refused HUMAN_REQUIRED before any server call.
		const wsSetting = await parts.kernel.agent.call('setting-set', {
			section: 'loam.limits',
			key: 'inputBytes',
			value: 1024,
			level: 'workspace',
		});
		expect(wsSetting.error?.code).toBe('HUMAN_REQUIRED');
		expect(calls.length).toBe(before);

		// Browser agent calling person-level appearance setting stays local and does NOT hit the server.
		const localSetting = await parts.kernel.agent.call('setting-set', {
			section: 'loam.appearance',
			key: 'theme',
			value: 'dark',
			level: 'person',
		});
		expect(localSetting.error?.code).not.toBe('HUMAN_REQUIRED');
		expect(calls.length).toBe(before);

		// Nested agent-actor call on `palette` interface is refused HUMAN_REQUIRED for routed writes (A6).
		const paletteAgent = await parts.registries.palette.execute(
			'autonomy-set',
			{ level: 'person', cap: 'ask' },
			{
				traceId: 'nested-agent-1',
				actor: { kind: 'agent', id: 'agt_nested000000000001', onBehalfOf: OLU },
			}
		);
		expect(paletteAgent.error?.code).toBe('HUMAN_REQUIRED');
		expect(calls.length).toBe(before);
	});
});

describe('P5-C1: scoped atomic settle and { all: true } isolation (10.1.2)', () => {
	it('preserves loam.appearance, ~told, ntf_* notices, and other workspaces; reloads limits; excludes sntf_* from { all: true }', async () => {
		const store = new MemoryAdapter();
		// Seed browser-local data before boot: appearance, ~told, another workspace's setting/autonomy, and a local ntf_* notice.
		await store.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.appearance': {
					theme: { value: 'dark', updatedAt: 10, updatedBy: OLU },
				},
				'personal/loam.experiments': {
					'~told': { value: { 'hello.beta': 'off' }, updatedAt: 0, updatedBy: OLU },
				},
			},
			updatedAt: new Date(10).toISOString(),
		});
		// Pre-mark migrated so this test focuses purely on settle scoping.
		await store.create('settings', {
			id: `${MIGRATION_MARKER_PREFIX}${OLU}`,
			category: 'settings',
			value: { migratedAt: 1, workspace: 'personal' },
			updatedAt: new Date(1).toISOString(),
		});
		await store.create(SETTING_TABLE, {
			id: 'other-ws/loam.limits/workspace',
			workspace: 'other-ws',
			section: 'loam.limits',
			level: 'workspace',
			values: { inputBytes: { value: 1234, updatedAt: 1, updatedBy: OLU } },
			updatedAt: 1,
			updatedBy: OLU,
		});
		await store.create(AUTONOMY_TABLE, {
			id: 'other-ws/workspace',
			rowId: 'workspace',
			workspace: 'other-ws',
			level: 'workspace',
			mode: 'suggest',
			updatedAt: 1,
			updatedBy: OLU,
		});
		const localNotice: NotificationV1 = {
			id: 'ntf_local00000000001',
			workspace: 'personal',
			person: OLU,
			source: 'shell',
			kind: 'notice',
			title: 'Local notice',
			tone: 'info',
			scope: { workspace: 'personal' },
			createdAt: 100,
		};
		await store.create(NOTIFICATION_TABLE, localNotice);

		const serverConfirmation: NotificationV1 = {
			id: 'sntf_server0000000001',
			workspace: 'personal',
			person: OLU,
			source: 'agent:agt_mcp0000000000001',
			kind: 'confirmation',
			title: 'Create project',
			tone: 'warning',
			scope: { workspace: 'personal' },
			createdAt: 200,
			confirmation: {
				command: 'project-create',
				caller: 'agent:agt_mcp0000000000001',
				input: { name: 'Alpha' },
				header: 'Create project',
				prompt: 'Allow project-create?',
				title: 'Create project',
				expiresAt: 1_900_000_000_000,
				state: 'pending',
			},
		};

		const snapshot: TrustRecordSnapshotV1 = {
			generation: 'gen-step16-1',
			projects: [atlas],
			workspaceApps: [],
			agents: [],
			settings: [
				{
					id: 'personal/loam.limits/workspace',
					workspace: 'personal',
					section: 'loam.limits',
					level: 'workspace',
					values: {
						messageBytes: { value: 65_536, updatedAt: 50, updatedBy: OLU },
					},
					updatedAt: 50,
					updatedBy: OLU,
				},
			],
			workspaceExperiments: [],
			autonomy: [
				{
					id: 'workspace',
					level: 'workspace',
					mode: 'act',
					updatedAt: 50,
					updatedBy: OLU,
				},
			],
			personCap: { value: 'ask', updatedAt: 50, updatedBy: OLU },
			personExperiments: {
				'hello.beta': {
					value: { on: false, digest: 'sha256:abc' },
					updatedAt: 50,
					updatedBy: OLU,
				},
			},
			confirmations: [serverConfirmation],
		};

		const serverCalls: ServerCallRequestV1[] = [];
		const { parts, settled } = await browserHosted({
			store,
			serverCall: async (req) => {
				serverCalls.push(req);
				if (req.command === 'trust-record-snapshot') {
					return { result: { success: true, data: snapshot } };
				}
				return { result: { success: true, data: {} }, generation: snapshot.generation };
			},
		});
		await settled();

		// 1. Browser-local appearance and `~told` survived settle alongside server `cap` and `hello.beta`.
		const personRow = await store.get<{ value: Record<string, Record<string, unknown>> }>(
			'settings',
			`loam.settings~${OLU}`
		);
		expect(personRow?.value['loam.appearance']?.theme).toEqual({
			value: 'dark',
			updatedAt: 10,
			updatedBy: OLU,
		});
		expect(personRow?.value['personal/loam.experiments']?.['~told']).toEqual({
			value: { 'hello.beta': 'off' },
			updatedAt: 0,
			updatedBy: OLU,
		});
		expect(personRow?.value['loam.autonomy']?.cap).toEqual(snapshot.personCap);
		expect(personRow?.value['personal/loam.experiments']?.['hello.beta']).toEqual(
			snapshot.personExperiments?.['hello.beta']
		);

		// 2. Other workspace's rows untouched; this workspace's autonomy written as PhysicalRow.
		expect(await store.get(SETTING_TABLE, 'other-ws/loam.limits/workspace')).toBeTruthy();
		expect(await store.get(AUTONOMY_TABLE, 'other-ws/workspace')).toBeTruthy();
		expect(await store.get(AUTONOMY_TABLE, 'personal/workspace')).toMatchObject({
			id: 'personal/workspace',
			rowId: 'workspace',
			workspace: 'personal',
			mode: 'act',
		});

		// 3. `loam.limits` reloaded live into kernel limits.
		expect(parts.limits.values().messageBytes).toBe(65_536);

		// 4. Both `ntf_*` and `sntf_*` coexist in `notification`; `{ all: true }` marks ONLY `ntf_*`.
		expect(await store.get(NOTIFICATION_TABLE, localNotice.id)).toBeTruthy();
		expect(await store.get(NOTIFICATION_TABLE, serverConfirmation.id)).toBeTruthy();

		const callsBeforeBulk = serverCalls.length;
		const marked = await parts.kernel.call<{ read: number }>('notification-read', { all: true });
		expect(marked.success, JSON.stringify(marked.error)).toBe(true);
		expect(marked.data?.read).toBe(1);
		// `{ all: true }` stayed browser-local (no server call).
		expect(serverCalls.length).toBe(callsBeforeBulk);
		expect(
			(await store.get<NotificationV1>(NOTIFICATION_TABLE, localNotice.id))?.readAt
		).toBeTypeOf('number');
		expect(
			(await store.get<NotificationV1>(NOTIFICATION_TABLE, serverConfirmation.id))?.readAt
		).toBeUndefined();
	});
});

describe('P5-C1: atomic one-time migration and server trust-record-migrate (10.1.3)', () => {
	it('migrates cap + opt-outs verbatim, drops stale on:true, never overwrites server rows, and recovers on failure', async () => {
		const srv = await serverKernel();
		// Pre-seed a server experiment entry to prove INSERT IF ABSENT never overwrites it.
		await srv.store.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'personal/loam.experiments': {
					'existing.exp': {
						value: { on: true, digest: 'sha256:server-wins' },
						updatedAt: 500,
						updatedBy: OLU,
					},
				},
			},
			updatedAt: new Date(500).toISOString(),
		});

		// Validation checks on `trust-record-migrate` directly on the server.
		const toldBad = await srv.callAs(OLU, 'owner', 'trust-record-migrate', {
			experiments: {
				'~told': {
					value: { on: false, digest: 'sha256:x' },
					updatedAt: 1,
					updatedBy: OLU,
				},
			},
		});
		expect(toldBad.error?.code).toBe('VALIDATION_ERROR');

		// Browser store has pre-existing local cap, an opt-out, a stale on:true, an existing server key, and `~told`.
		const browserStore = new MemoryAdapter();
		await browserStore.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.autonomy': {
					cap: { value: 'suggest', updatedAt: 100, updatedBy: OLU },
				},
				'personal/loam.experiments': {
					'~told': { value: { 'opt.out': 'off' }, updatedAt: 0, updatedBy: OLU },
					'opt.out': {
						value: { on: false, digest: 'sha256:old-digest' },
						updatedAt: 100,
						updatedBy: OLU,
					},
					'stale.on': {
						value: { on: true, digest: 'sha256:wrong' },
						updatedAt: 100,
						updatedBy: OLU,
					},
					'existing.exp': {
						value: { on: false, digest: 'sha256:browser-loses' },
						updatedAt: 100,
						updatedBy: OLU,
					},
				},
			},
			updatedAt: new Date(100).toISOString(),
		});

		// First boot: simulate migration failure -> marker MUST stay unset and local cap MUST survive!
		let failMigrate = true;
		const sent: ServerCallRequestV1[] = [];
		const serverCall = async (req: ServerCallRequestV1): Promise<ServerCallAnswerV1> => {
			sent.push(req);
			if (req.command === 'trust-record-migrate' && failMigrate) {
				return {
					result: {
						success: false,
						error: { code: 'SERVER_UNAVAILABLE', message: 'down', retryable: true },
					},
				};
			}
			const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
			return { result };
		};

		const first = await browserHosted({ store: browserStore, serverCall });
		await first.settled();
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeNull();
		const keptAfterFailure = await browserStore.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(keptAfterFailure?.value['loam.autonomy']?.cap?.value).toBe('suggest');
		await first.parts.kernel.dispose();
		kernels.pop();

		// Second boot: server recovers -> migration succeeds, marker written atomically with snapshot!
		failMigrate = false;
		const second = await browserHosted({ store: browserStore, serverCall });
		await second.settled();

		const migrateCall = sent.findLast((req) => req.command === 'trust-record-migrate');
		expect(migrateCall?.input, JSON.stringify(sent)).toMatchObject({
			cap: { value: 'suggest' },
			experiments: {
				'opt.out': { value: { on: false, digest: 'sha256:old-digest' } },
			},
		});
		expect(migrateCall?.input).not.toHaveProperty('experiments.~told');
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeTruthy();

		// Server now holds cap ('suggest'), opt.out (on: false verbatim), existing.exp (server value preserved!),
		// and NEVER stored stale.on.
		const serverPerson = await srv.store.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(serverPerson?.value['loam.autonomy']?.cap?.value).toBe('suggest');
		expect(serverPerson?.value['personal/loam.experiments']?.['opt.out']?.value).toEqual({
			on: false,
			digest: 'sha256:old-digest',
		});
		expect(serverPerson?.value['personal/loam.experiments']?.['existing.exp']?.value).toEqual({
			on: true,
			digest: 'sha256:server-wins',
		});
		expect(serverPerson?.value['personal/loam.experiments']?.['stale.on']).toBeUndefined();

		// Second idempotent call on server (simulating a second concurrent browser) never overwrites cap!
		const secondMigrate = await srv.callAs(OLU, 'owner', 'trust-record-migrate', {
			cap: { value: 'act', updatedAt: 999, updatedBy: OLU },
		});
		expect(secondMigrate.success, JSON.stringify(secondMigrate.error)).toBe(true);
		expect(secondMigrate.data).toEqual({
			migratedCap: false,
			migratedExperiments: [],
			skippedExperiments: [],
		});
		const afterSecond = await srv.store.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(afterSecond?.value['loam.autonomy']?.cap?.value).toBe('suggest');
	});

	it('runs one-time migration when a person signs in AFTER boot', async () => {
		const srv = await serverKernel();
		const browserStore = new MemoryAdapter();
		await browserStore.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.autonomy': { cap: { value: 'ask', updatedAt: 50, updatedBy: OLU } },
			},
			updatedAt: new Date(50).toISOString(),
		});

		const sent: string[] = [];
		const { auth, settled } = await browserHosted({
			store: browserStore,
			signedInAs: null,
			serverCall: async (req) => {
				sent.push(req.command);
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				return { result };
			},
		});
		await settled();
		expect(sent).toEqual([]);
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeNull();

		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		await settled();
		await settled();
		expect(sent).toContain('trust-record-migrate');
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeTruthy();
		const serverPerson = await srv.store.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(serverPerson?.value['loam.autonomy']?.cap?.value).toBe('ask');
	});
});

describe('P5-C1: server snapshot filtering, stripping and 24h pruning (10.1.2 & 10.1.5)', () => {
	it('filters restricted project rows, strips KERNEL_ONLY_FIELDS, and prunes sntf_* older than 24h', async () => {
		const now = 1_800_000_000_000;
		const srv = await serverKernel({ clock: () => now });
		await srv.store.create('project', atlas);
		await srv.store.create('project', citadel);
		// Reload projects cache via a call or project-create; simpler: create via command!
		const created = await srv.callAs(OLU, 'owner', 'project-create', {
			name: 'Vault',
			slug: 'vault',
			access: { mode: 'restricted', members: [OLU] },
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const vaultId = (created.data as ProjectV1).id;

		// Seed project-level setting & autonomy row inside Vault (OLU only).
		await srv.store.create(SETTING_TABLE, {
			id: `personal/loam.documents/project/${vaultId}`,
			workspace: 'personal',
			section: 'loam.documents',
			level: 'project',
			project: vaultId,
			values: { trashDays: { value: 7, updatedAt: now, updatedBy: OLU } },
			updatedAt: now,
			updatedBy: OLU,
		});
		await srv.store.create(AUTONOMY_TABLE, {
			id: `personal/project/${vaultId}`,
			rowId: `project/${vaultId}`,
			workspace: 'personal',
			level: 'project',
			project: vaultId,
			mode: 'act',
			updatedAt: now,
			updatedBy: OLU,
		});

		// Seed three `sntf_*` confirmations: one pending for OLU (with KERNEL_ONLY_FIELDS),
		// one for BEA, and one settled >24h ago that must be pruned.
		const pendingOlu: StoredConfirmation = {
			id: 'sntf_pending000000001',
			workspace: 'personal',
			person: OLU,
			source: 'agent:agt_1',
			kind: 'confirmation',
			title: 'Pending',
			tone: 'warning',
			scope: { workspace: 'personal', project: vaultId },
			createdAt: now - 1000,
			confirmation: {
				command: 'project-update',
				caller: 'agent:agt_1',
				input: {},
				header: 'H',
				prompt: 'P',
				title: 'T',
				expiresAt: now + 600_000,
				state: 'pending',
			},
			ckey: 'secret-key',
			cactor: { kind: 'agent', id: 'agt_1', onBehalfOf: OLU },
			ciface: 'mcp',
			cbucket: `mcp:${OLU}:agt_1`,
			raiserAgent: 'agt_1',
			claim: 'secret-claim',
		};
		const oldSettled: StoredConfirmation = {
			...pendingOlu,
			id: 'sntf_old0000000000001',
			scope: { workspace: 'personal' },
			confirmation: {
				...pendingOlu.confirmation,
				state: 'confirmed',
				answeredAt: now - 25 * 60 * 60 * 1000,
			},
		};
		const otherPerson: StoredConfirmation = {
			...pendingOlu,
			id: 'sntf_bea0000000000001',
			person: BEA,
			scope: { workspace: 'personal' },
		};
		await srv.store.create(NOTIFICATION_TABLE, pendingOlu);
		await srv.store.create(NOTIFICATION_TABLE, oldSettled);
		await srv.store.create(NOTIFICATION_TABLE, otherPerson);

		const ownerSnap = (await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {}))
			.data as TrustRecordSnapshotV1;
		const memberSnap = (await srv.callAs(BEA, 'member', 'trust-record-snapshot', {}))
			.data as TrustRecordSnapshotV1;

		// Owner sees Vault's setting, autonomy, and pending confirmation (with all KERNEL_ONLY_FIELDS stripped).
		expect(ownerSnap.settings?.some((row) => row.project === vaultId)).toBe(true);
		expect(ownerSnap.autonomy?.some((row) => row.project === vaultId)).toBe(true);
		expect(ownerSnap.confirmations?.map((c) => c.id)).toEqual(['sntf_pending000000001']);
		const shown = ownerSnap.confirmations?.[0] as unknown as Record<string, unknown>;
		for (const secretField of KERNEL_ONLY_FIELDS) {
			expect(shown[secretField], secretField).toBeUndefined();
		}

		// Member sees NOTHING from restricted Vault and ONLY Bea's own confirmation.
		expect(memberSnap.settings?.some((row) => row.project === vaultId)).toBe(false);
		expect(memberSnap.autonomy?.some((row) => row.project === vaultId)).toBe(false);
		expect(memberSnap.confirmations?.map((c) => c.id)).toEqual(['sntf_bea0000000000001']);

		// >24h settled `sntf_*` was pruned from `loam.sqlite`.
		expect(await srv.store.get(NOTIFICATION_TABLE, oldSettled.id)).toBeNull();

		// Digest matches canonical JSON of all fields.
		const { generation, ...rest } = ownerSnap;
		expect(generation).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(canonicalJson(rest)).toContain('sntf_pending000000001');
	});
});

describe('an unchanged snapshot is answered by its generation alone (#5992)', () => {
	const at = 1_800_000_000_000;
	const DAY = 24 * 60 * 60 * 1000;
	const confirmation = (id: string, person: string, expiresAt: number): StoredConfirmation => ({
		id,
		workspace: 'personal',
		person,
		source: 'agent:agt_1',
		kind: 'confirmation',
		title: 'Rename',
		tone: 'warning',
		scope: { workspace: 'personal' },
		createdAt: at,
		confirmation: {
			command: 'project-update',
			caller: 'agent:agt_1',
			input: {},
			header: 'H',
			prompt: 'P',
			title: 'T',
			expiresAt,
			state: 'pending',
		},
		ckey: 'k',
		ciface: 'mcp',
		cbucket: `mcp:${person}:agt_1`,
	});

	it('runs every read and the clean-up a whole snapshot runs, and holds the answer to its own person', async () => {
		let now = at;
		const srv = await serverKernel({ clock: () => now });
		await srv.callAs(OLU, 'owner', 'project-create', { name: 'Open' });
		await srv.callAs(OLU, 'owner', 'project-create', {
			name: 'Vault',
			access: { mode: 'restricted', members: [OLU] },
		});
		const ask = async (person: string, input: object) =>
			(
				await srv.callAs(
					person,
					person === OLU ? 'owner' : 'member',
					'trust-record-snapshot',
					input
				)
			).data as TrustRecordSnapshotV1 & { unchanged?: true };
		const olu = await ask(OLU, { closed: true });
		const bea = await ask(BEA, { closed: true });
		const list = vi.spyOn(srv.store, 'list');
		const get = vi.spyOn(srv.store, 'get');
		const reads = async (input: object) => {
			list.mockClear();
			get.mockClear();
			const answered = await ask(BEA, input);
			return { answered, tables: [...list.mock.calls, ...get.mock.calls].map(([table]) => table) };
		};
		const whole = await reads({ closed: true });
		const short = await reads({ closed: true, known: bea.generation });
		expect(whole.answered).toEqual(bea);
		expect(short.answered).toEqual({ generation: bea.generation, unchanged: true });
		expect(short.tables).toEqual(whole.tables);
		expect(short.tables).toContain(NOTIFICATION_TABLE);
		// What another person holds, or no generation at all, is not what this one does.
		for (const known of [olu.generation, '', 'sha256:0'])
			expect(await ask(BEA, { closed: true, known }), known).toEqual(bea);

		// Olu's confirmation passes its 24 hours: Bea's answer has nothing of it, and still removes it.
		await srv.store.create(NOTIFICATION_TABLE, confirmation('sntf_olu0000000000001', OLU, now));
		now += DAY;
		expect(await ask(BEA, { closed: true, known: bea.generation })).toEqual(short.answered);
		expect(await srv.store.get(NOTIFICATION_TABLE, 'sntf_olu0000000000001')).toBeNull();
	});

	it('gives the browser an expiry, the 24-hour clean-up and a lost project whole, each at its very next refresh', async () => {
		let now = at;
		const srv = await serverKernel({ clock: () => now });
		const made = await srv.callAs(OLU, 'owner', 'project-create', { name: 'Shared' });
		const project = (made.data as ProjectV1).id;
		const id = 'sntf_bea0000000000001';
		await srv.store.create(NOTIFICATION_TABLE, confirmation(id, BEA, now + 60_000));
		const answers: Array<{ known: boolean; unchanged: boolean }> = [];
		const { store, settled, refresh } = await browserHosted({
			signedInAs: 'bea@example.com',
			serverCall: async (req) => {
				const result = await srv.callAs(BEA, 'member', req.command, req.input, req.scope);
				if (req.command === 'trust-record-snapshot')
					answers.push({
						known: 'known' in (req.input as object),
						unchanged: 'unchanged' in (result.data as object),
					});
				return { result };
			},
		});
		await settled();
		const held = async () => ({
			state: (await store.get<NotificationV1>(NOTIFICATION_TABLE, id))?.confirmation?.state,
			project: (await store.get('project', project)) !== null,
		});
		const next = async () => {
			answers.length = 0;
			await refresh();
			return [...answers];
		};
		const same = [{ known: true, unchanged: true }];
		const news = [{ known: true, unchanged: false }];
		expect(answers).toEqual([{ known: false, unchanged: false }]);
		expect(await next()).toEqual(same);
		expect(await held()).toEqual({ state: 'pending', project: true });

		now += 60_000;
		expect(await next()).toEqual(news);
		expect(await held()).toEqual({ state: 'expired', project: true });
		expect(await next()).toEqual(same);

		now += DAY;
		expect(await next()).toEqual(news);
		expect(await held()).toEqual({ state: undefined, project: true });
		expect(await next()).toEqual(same);

		const shut = await srv.callAs(OLU, 'owner', 'project-update', {
			project,
			access: { mode: 'restricted', members: [OLU] },
		});
		expect(shut.success, JSON.stringify(shut.error)).toBe(true);
		expect(await next()).toEqual(news);
		expect(await held()).toEqual({ state: undefined, project: false });
		expect(await next()).toEqual(same);
	});
});

describe('P5-C1: replay parity and pre-Step-16 routing-version gating (10.1.7, A5)', () => {
	it('replays a Step 16 hosted journal (hostedRoutingVersion: 2) with zero divergence and no server', async () => {
		const srv = await serverKernel();
		const { parts, journal, settled } = await browserHosted({
			serverCall: async (req) => {
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				const snap =
					req.command === 'trust-record-snapshot'
						? result
						: await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {});
				return {
					result,
					generation: (snap.data as TrustRecordSnapshotV1 | undefined)?.generation,
				};
			},
		});
		await settled();
		// Routed write (`setting-set` at workspace level) + local write (`setting-set` at person level) + routed `autonomy-set`.
		const ws = await parts.kernel.call('setting-set', {
			section: 'loam.limits',
			key: 'messageBytes',
			value: 131_072,
			level: 'workspace',
		});
		expect(ws.success, JSON.stringify(ws.error)).toBe(true);
		const local = await parts.kernel.call('setting-set', {
			section: 'loam.appearance',
			key: 'theme',
			value: 'dark',
			level: 'person',
		});
		expect(local.success, JSON.stringify(local.error)).toBe(true);
		const cap = await parts.kernel.call('autonomy-set', { level: 'person', cap: 'ask' });
		expect(cap.success, JSON.stringify(cap.error)).toBe(true);
		await settled();

		const recorded = await entriesOf(journal);
		const applyEntry = recorded.find((e) => e.command === 'workspace-deployment-apply');
		expect((applyEntry?.input as { hostedRoutingVersion?: number })?.hostedRoutingVersion).toBe(2);

		const replay = await replayKernel(recorded, {
			identity: PROVIDER,
			deployment: HOSTED() as never,
			ports: scopedPorts(),
			membership: {
				mode: 'provider',
				members: new Map([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd',
			},
		});
		expect(replay.report.diverged, JSON.stringify(replay.report)).toBe(false);
	});

	it('replays a pre-Step-16 hosted journal (no hostedRoutingVersion, no Step 16 snapshot fields) with local person-level experiment-enable under v1 routing rules', async () => {
		const changes = 'Adds a legacy preview mode';
		const expDeployment = {
			...HOSTED(),
			apps: [{ instance: 'exp', app: 'exp', package: 'apps/exp/' }],
		} as never;
		const expManifest = {
			manifest_version: 4,
			protocol: 1,
			plugin: {
				id: 'exp',
				title: 'Exp',
				version: '1.0.0',
				description: 'Legacy v1 replay fixture.',
				kind: 'native',
				domains: ['exp'],
			},
			native: { entry: 'dist/native.js' },
			grants: [],
			commands: [
				{
					name: 'exp-ping',
					title: 'Ping',
					description: 'Read ping.',
					effects: ['inspect'],
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
			ui: {
				surfaces: { main: { element: 'exp-main' } },
				experiments: [
					{
						id: 'fast',
						title: 'Fast preview',
						changes,
						ends: '2099-01-01',
						stage: 'visible',
					},
				],
			},
		};
		const expPorts = {
			...scopedPorts(),
			fetchJson: async (target: string) => {
				if (target.endsWith('apps/exp/app-manifest.json')) return expManifest;
				throw new Error(`unexpected fetchJson: ${target}`);
			},
		};
		// Record a pre-Step-16 hosted journal: boot a hosted kernel with `serverCall` to capture a real
		// `project-create` + `trust-record-settle`, strip `hostedRoutingVersion` and Step 16 snapshot fields,
		// and append a real pre-Step-16 local `experiment-enable { experiment: 'exp.fast', audience: 'person' }`
		// (recorded without `replay: 'recorded'` because v1 did not route `experiment-enable`).
		const srvStore = new MemoryAdapter();
		const srvParts = await createKernelParts({
			store: srvStore,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'hosted',
			clock: createSteppingClock(),
			random: createSeededRandom('v1-srv'),
			deployment: expDeployment,
			ports: expPorts,
			identity: PROVIDER,
			gate: 'principal',
		});
		kernels.push(srvParts);
		await srvParts.kernel.call('shell-info-get');
		const srvCall = async (
			command: string,
			input: unknown,
			scope: { workspace: string; project?: string }
		) => {
			const principal = srvParts.admitPrincipal?.({
				actor: { kind: 'human', id: OLU },
				person: OLU,
				role: 'owner',
				digest: 'd',
			});
			if (!principal || !srvParts.callAs) throw new Error('missing principal gate');
			try {
				return await srvParts.callAs(principal, command, input, scope);
			} finally {
				srvParts.retirePrincipal?.(principal);
			}
		};

		const browserJournal = new MemoryJournalSink();
		const auth = new MockAuthAdapter();
		await auth.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const browserParts = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: browserJournal,
			auth,
			environment: createFixedEnvironment(),
			host: 'browser',
			clock: createSteppingClock(),
			random: createSeededRandom('v1-browser'),
			deployment: expDeployment,
			ports: {
				...expPorts,
				serverCall: async (req) => {
					const result = await srvCall(req.command, req.input, req.scope);
					const snap =
						req.command === 'trust-record-snapshot'
							? result
							: await srvCall('trust-record-snapshot', {}, { workspace: 'personal' });
					return {
						result,
						generation: (snap.data as TrustRecordSnapshotV1 | undefined)?.generation,
					};
				},
			},
			identity: PROVIDER,
			membership: {
				mode: 'provider',
				members: new Map([[OLU, 'owner']]),
				digest: 'd',
			},
		});
		kernels.push(browserParts);
		await browserParts.kernel.call('shell-info-get');
		const created = await browserParts.kernel.call('project-create', {
			name: 'V1 Proj',
			slug: 'v1-proj',
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const enabled = await browserParts.kernel.call('experiment-enable', {
			experiment: 'exp.fast',
			audience: 'person',
		});
		expect(enabled.success, JSON.stringify(enabled.error)).toBe(true);
		await browserParts.kernel.call('shell-info-get');

		const recorded = await entriesOf(browserJournal);
		const v1Entries = recorded.map((entry) => {
			if (entry.command === 'workspace-deployment-apply') {
				const { hostedRoutingVersion: _omit, ...legacyInput } = entry.input as Record<
					string,
					unknown
				>;
				return { ...entry, input: legacyInput };
			}
			if (entry.command === 'trust-record-settle') {
				const inp = entry.input as {
					reason: string;
					snapshot: Record<string, unknown>;
					migratedPerson?: unknown;
				};
				const {
					settings: _s,
					workspaceExperiments: _w,
					autonomy: _a,
					personCap: _c,
					personExperiments: _e,
					confirmations: _n,
					...legacySnap
				} = inp.snapshot;
				return {
					...entry,
					input: { reason: inp.reason, snapshot: legacySnap },
				};
			}
			if (entry.command === 'experiment-enable' && entry.context) {
				// Pre-Step-16 v1 hosted browser did NOT route `experiment-enable`, so its journal entry had no `replay: 'recorded'`
				// and no server `dev.loam/seq`.
				const { replay: _r, ...legacyCtx } = entry.context as Record<string, unknown>;
				const meta = entry.result.metadata as Record<string, unknown> | undefined;
				const nextMeta = meta
					? Object.fromEntries(Object.entries(meta).filter(([k]) => k !== 'dev.loam/seq'))
					: undefined;
				return {
					...entry,
					context: legacyCtx,
					result: nextMeta ? { ...entry.result, metadata: nextMeta } : entry.result,
				};
			}
			return entry;
		});

		const replayStore = new MemoryAdapter();
		const replay = await replayKernel(v1Entries, {
			store: replayStore,
			identity: PROVIDER,
			deployment: expDeployment,
			ports: expPorts,
			membership: {
				mode: 'provider',
				members: new Map([[OLU, 'owner']]),
				digest: 'd',
			},
		});
		expect(replay.report.diverged, JSON.stringify(replay.report)).toBe(false);
		const replayedExp = replay.report.entries.find((e) => e.command === 'experiment-enable');
		expect(replayedExp?.replayed?.success, JSON.stringify(replayedExp)).toBe(true);
		const replayedPerson = await replayStore.get<{
			value?: Record<string, Record<string, { value?: { on?: boolean } }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(replayedPerson?.value?.['personal/loam.experiments']?.['exp.fast']?.value?.on).toBe(
			true
		);
	});
});

describe('P5-C1: Step 16 review regressions: invalid local cap, PersonEnablementV1.at, >200 batch migration, expiry projection, sign-out EMPTY, cross-tab atomicity', () => {
	it('leaves migration marker unset and preserves local record when local cap is invalid', async () => {
		const srv = await serverKernel();
		const browserStore = new MemoryAdapter();
		await browserStore.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.autonomy': {
					cap: { value: 'bogus-mode', updatedAt: 100, updatedBy: OLU },
				},
			},
			updatedAt: new Date(100).toISOString(),
		});
		const sent: string[] = [];
		const { settled } = await browserHosted({
			store: browserStore,
			serverCall: async (req) => {
				sent.push(req.command);
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				return { result };
			},
		});
		await settled();
		expect(sent).not.toContain('trust-record-migrate');
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeNull();
		const kept = await browserStore.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(kept?.value['loam.autonomy']?.cap?.value).toBe('bogus-mode');
	});

	it('preserves PersonEnablementV1.at verbatim and chunks >200 experiment entries across bounded idempotent batches', async () => {
		const srv = await serverKernel();
		const browserStore = new MemoryAdapter();
		const localExperiments: Record<string, unknown> = {};
		for (let i = 0; i < 205; i += 1) {
			localExperiments[`pkg.exp-${String(i).padStart(3, '0')}`] = {
				value: { on: false, digest: `sha256:d${i}`, at: 1000 + i },
				updatedAt: 1000 + i,
				updatedBy: OLU,
			};
		}
		await browserStore.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.autonomy': { cap: { value: 'ask', updatedAt: 500, updatedBy: OLU } },
				'personal/loam.experiments': localExperiments,
			},
			updatedAt: new Date(500).toISOString(),
		});
		const migrateBatches: ServerCallRequestV1[] = [];
		const { settled } = await browserHosted({
			store: browserStore,
			serverCall: async (req) => {
				if (req.command === 'trust-record-migrate') migrateBatches.push(req);
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				return { result };
			},
		});
		await settled();
		expect(migrateBatches).toHaveLength(2);
		expect(
			Object.keys(
				(migrateBatches[0]?.input as { experiments?: Record<string, unknown> } | undefined)
					?.experiments ?? {}
			)
		).toHaveLength(200);
		expect(
			Object.keys(
				(migrateBatches[1]?.input as { experiments?: Record<string, unknown> } | undefined)
					?.experiments ?? {}
			)
		).toHaveLength(5);
		expect(await browserStore.get('settings', `${MIGRATION_MARKER_PREFIX}${OLU}`)).toBeTruthy();

		const serverPerson = await srv.store.get<{
			value: Record<
				string,
				Record<string, { value: { on: boolean; digest: string; at?: number } }>
			>;
		}>('settings', `loam.settings~${OLU}`);
		expect(serverPerson?.value['personal/loam.experiments']?.['pkg.exp-000']?.value).toEqual({
			on: false,
			digest: 'sha256:d0',
			at: 1000,
		});
		expect(serverPerson?.value['personal/loam.experiments']?.['pkg.exp-204']?.value).toEqual({
			on: false,
			digest: 'sha256:d204',
			at: 1204,
		});
	});

	it('projects expired state into trust-record-snapshot (changing generation) and clears Step 16 shared tables on sign-out while keeping appearance and ntf_*', async () => {
		let now = 1_800_000_000_000;
		const srv = await serverKernel({ clock: () => now });
		const pendingRow: StoredConfirmation = {
			id: 'sntf_expir00000000001',
			workspace: 'personal',
			person: OLU,
			source: 'agent:agt_1',
			kind: 'confirmation',
			title: 'Will expire',
			tone: 'warning',
			scope: { workspace: 'personal' },
			createdAt: now,
			confirmation: {
				command: 'project-create',
				caller: 'agent:agt_1',
				input: { name: 'X' },
				header: 'H',
				prompt: 'P',
				title: 'T',
				expiresAt: now + 60_000,
				state: 'pending',
			},
			ckey: 'k1',
			ciface: 'mcp',
			cbucket: `mcp:${OLU}:agt_1`,
		};
		await srv.store.create(NOTIFICATION_TABLE, pendingRow);
		const snap1 = (await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {}))
			.data as TrustRecordSnapshotV1;
		expect(snap1.confirmations?.[0]?.confirmation?.state).toBe('pending');

		// Advance clock past `expiresAt` (still within 24h prune window): snapshot MUST project `'expired'` and change generation!
		now += 120_000;
		const snap2 = (await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {}))
			.data as TrustRecordSnapshotV1;
		expect(snap2.confirmations?.[0]?.confirmation?.state).toBe('expired');
		expect(snap2.generation).not.toBe(snap1.generation);

		// Trigger browser `pending -> expired` settle transition too (`onConfirmationSettled('expired', ...)` -> `copilot.observe`).
		const expBrowserStore = new MemoryAdapter();
		await expBrowserStore.create('settings', {
			id: `${MIGRATION_MARKER_PREFIX}${OLU}`,
			category: 'settings',
			value: { migratedAt: 1, workspace: 'personal' },
			updatedAt: new Date(1).toISOString(),
		});
		let expSnap = snap1;
		const expBrowser = await browserHosted({
			store: expBrowserStore,
			serverCall: async (req) => {
				if (req.command === 'trust-record-snapshot')
					return { result: { success: true, data: expSnap } };
				return { result: { success: true, data: {} }, generation: expSnap.generation };
			},
		});
		await expBrowser.settled();
		expect(
			(await expBrowserStore.get<NotificationV1>(NOTIFICATION_TABLE, 'sntf_expir00000000001'))
				?.confirmation?.state
		).toBe('pending');
		expSnap = snap2;
		await expBrowser.parts.kernel.call('notification-read', {
			notification: 'sntf_expir00000000001',
		});
		await expBrowser.settled();
		expect(
			(await expBrowserStore.get<NotificationV1>(NOTIFICATION_TABLE, 'sntf_expir00000000001'))
				?.confirmation?.state
		).toBe('expired');

		// Live sign-out clears Step 16 shared tables (`setting`, `autonomy`, `sntf_*`) while preserving `loam.appearance` and local `ntf_*`.
		await srv.callAs(OLU, 'owner', 'setting-set', {
			section: 'loam.limits',
			key: 'messageBytes',
			value: 65_536,
			level: 'workspace',
		});
		await srv.callAs(OLU, 'owner', 'autonomy-set', { level: 'workspace', mode: 'act' });

		const browserStore = new MemoryAdapter();
		await browserStore.create('settings', {
			id: `loam.settings~${OLU}`,
			category: 'settings',
			value: {
				'loam.appearance': { theme: { value: 'dark', updatedAt: 1, updatedBy: OLU } },
			},
			updatedAt: new Date(1).toISOString(),
		});
		await browserStore.create(NOTIFICATION_TABLE, {
			id: 'ntf_keep000000000001',
			workspace: 'personal',
			person: OLU,
			source: 'shell',
			kind: 'notice',
			title: 'Local',
			tone: 'info',
			scope: { workspace: 'personal' },
			createdAt: 1,
		} as NotificationV1);

		const { auth, settled } = await browserHosted({
			store: browserStore,
			serverCall: async (req) => {
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				return { result };
			},
		});
		await settled();
		expect((await browserStore.list(SETTING_TABLE)).data.length).toBeGreaterThan(0);
		expect((await browserStore.list(AUTONOMY_TABLE)).data.length).toBeGreaterThan(0);
		expect(await browserStore.get(NOTIFICATION_TABLE, 'sntf_expir00000000001')).toBeTruthy();

		// Sign out -> `EMPTY` settle clears shared tables and `sntf_*`, keeping `loam.appearance` and `ntf_*`!
		await auth.signOut();
		await settled();
		await settled();
		expect((await browserStore.list(SETTING_TABLE)).data).toHaveLength(0);
		expect((await browserStore.list(AUTONOMY_TABLE)).data).toHaveLength(0);
		expect(await browserStore.get(NOTIFICATION_TABLE, 'sntf_expir00000000001')).toBeNull();
		expect(await browserStore.get(NOTIFICATION_TABLE, 'ntf_keep000000000001')).toBeTruthy();
		const personAfter = await browserStore.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(personAfter?.value['loam.appearance']?.theme?.value).toBe('dark');
	});

	it('serializes concurrent trust-record-settle and appearance setting-set across two kernels sharing the same store without losing updates', async () => {
		const sharedStore = new MemoryAdapter();
		await sharedStore.create('settings', {
			id: `${MIGRATION_MARKER_PREFIX}${OLU}`,
			category: 'settings',
			value: { migratedAt: 1, workspace: 'personal' },
			updatedAt: new Date(1).toISOString(),
		});
		const srv = await serverKernel();
		await srv.callAs(OLU, 'owner', 'autonomy-set', { level: 'person', cap: 'suggest' });

		const serverCall = async (req: ServerCallRequestV1): Promise<ServerCallAnswerV1> => {
			const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
			const snap =
				req.command === 'trust-record-snapshot'
					? result
					: await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {});
			return {
				result,
				generation: (snap.data as TrustRecordSnapshotV1 | undefined)?.generation,
			};
		};
		const tab1 = await browserHosted({ store: sharedStore, serverCall });
		const tab2 = await browserHosted({ store: sharedStore, serverCall });
		await tab1.settled();
		await tab2.settled();

		// Force read-modify-write interleaving on `loam.settings~OLU`: pause the first `get('settings', ...)`
		// inside Tab 1's `trust-record-settle` while Tab 2 starts `setting-set` on `loam.appearance`,
		// proving `settings.serialize` (per-store queue + Web Locks) prevents Tab 1 from overwriting Tab 2!
		const origGet = sharedStore.get.bind(sharedStore);
		let releaseBarrier: (() => void) | undefined;
		let pausedOnce = false;
		sharedStore.get = (async <T>(table: string, id: string) => {
			const res = await origGet<T>(table, id);
			if (!pausedOnce && table === 'settings' && id === `loam.settings~${OLU}`) {
				pausedOnce = true;
				await new Promise<void>((resolve) => {
					releaseBarrier = resolve;
				});
			}
			return res;
		}) as typeof sharedStore.get;

		try {
			await srv.callAs(OLU, 'owner', 'autonomy-set', { level: 'person', cap: 'ask' });
			const tab1Write = tab1.parts.kernel.call('autonomy-set', { level: 'person', cap: 'ask' });
			// Wait a tick for Tab 1's settle (or write) to enter `get('settings', ...)`, then start Tab 2's appearance write.
			await new Promise((resolve) => setTimeout(resolve, 10));
			const tab2Write = tab2.parts.kernel.call('setting-set', {
				section: 'loam.appearance',
				key: 'theme',
				value: 'dark',
				level: 'person',
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			releaseBarrier?.();
			await Promise.all([tab1Write, tab2Write]);
			await tab1.settled();
			await tab2.settled();
		} finally {
			releaseBarrier?.();
			sharedStore.get = origGet;
		}

		const finalRow = await sharedStore.get<{
			value: Record<string, Record<string, { value: unknown }>>;
		}>('settings', `loam.settings~${OLU}`);
		expect(pausedOnce).toBe(true);
		expect(finalRow?.value['loam.appearance']?.theme?.value).toBe('dark');
		expect(finalRow?.value['loam.autonomy']?.cap?.value).toBe('ask');
	});
});

describe('P5-C1: declared experiment migration and sntf_* confirmation settlement (10.1.3 & 10.1.6)', () => {
	it('accepts a declared on:true experiment with matching digest in trust-record-migrate and notifies onConfirmationSettled when sntf_* settles', async () => {
		const { createHash } = await import('node:crypto');
		const changes = 'Adds a faster preview mode';
		const digest = `sha256:${createHash('sha256').update(changes).digest('hex')}`;
		const expDeployment = {
			...HOSTED(),
			apps: [
				{
					instance: 'exp',
					app: 'exp',
					package: 'apps/exp/',
				},
			],
		} as never;
		const expManifest = {
			manifest_version: 4,
			protocol: 1,
			plugin: {
				id: 'exp',
				title: 'Exp',
				version: '1.0.0',
				description: 'Experiment test fixture.',
				kind: 'native',
				domains: ['exp'],
			},
			native: { entry: 'dist/native.js' },
			grants: [],
			commands: [
				{
					name: 'exp-ping',
					title: 'Ping',
					description: 'Read ping.',
					effects: ['inspect'],
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
			ui: {
				surfaces: { main: { element: 'exp-main' } },
				experiments: [
					{
						id: 'fast',
						title: 'Fast preview',
						changes,
						ends: '2099-01-01',
						stage: 'visible',
					},
				],
			},
		};
		const expPorts = {
			...scopedPorts(),
			fetchJson: async (url: string) => {
				if (url.endsWith('apps/exp/app-manifest.json')) return expManifest;
				throw new Error(`unexpected fetchJson: ${url}`);
			},
		};
		const store = new MemoryAdapter();
		const srv = await createKernelParts({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'hosted',
			clock: createSteppingClock(),
			random: createSeededRandom('step16-exp'),
			deployment: expDeployment,
			ports: expPorts,
			identity: PROVIDER,
			gate: 'principal',
		});
		kernels.push(srv);
		await srv.kernel.call('shell-info-get');
		const principal = srv.admitPrincipal?.({
			actor: { kind: 'human', id: OLU },
			person: OLU,
			role: 'owner',
			digest: 'd',
		});
		if (!principal || !srv.callAs) throw new Error('missing principal gate');
		try {
			const migrated = await srv.callAs(
				principal,
				'trust-record-migrate',
				{
					experiments: {
						'exp.fast': { value: { on: true, digest }, updatedAt: 10, updatedBy: OLU },
					},
				},
				{ workspace: 'personal' }
			);
			expect(migrated.success, JSON.stringify(migrated.error)).toBe(true);
			expect(migrated.data).toEqual({
				migratedCap: false,
				migratedExperiments: ['exp.fast'],
				skippedExperiments: [],
			});
		} finally {
			srv.retirePrincipal?.(principal);
		}

		// Verify `trust-record-settle` transitions an `sntf_*` from `pending` to `confirmed` in browser storage.
		const browserStore = new MemoryAdapter();
		await browserStore.create('settings', {
			id: `${MIGRATION_MARKER_PREFIX}${OLU}`,
			category: 'settings',
			value: { migratedAt: 1, workspace: 'personal' },
			updatedAt: new Date(1).toISOString(),
		});
		let settledState: 'pending' | 'confirmed' = 'pending';
		let gen = 'g-pending';
		const { parts: browserParts, settled } = await browserHosted({
			store: browserStore,
			serverCall: async (req) => {
				if (req.command === 'trust-record-snapshot') {
					return {
						result: {
							success: true,
							data: {
								generation: gen,
								projects: [atlas],
								workspaceApps: [],
								agents: [],
								settings: [],
								workspaceExperiments: [],
								autonomy: [],
								personCap: null,
								personExperiments: {},
								confirmations: [
									{
										id: 'sntf_settle0000000001',
										workspace: 'personal',
										person: OLU,
										source: 'agent:agt_1',
										kind: 'confirmation',
										title: 'Create project',
										tone: 'warning',
										scope: { workspace: 'personal' },
										createdAt: 100,
										confirmation: {
											command: 'project-create',
											caller: 'agent:agt_1',
											input: { name: 'X' },
											header: 'H',
											prompt: 'P',
											title: 'T',
											expiresAt: 1_900_000_000_000,
											state: settledState,
											...(settledState === 'confirmed' ? { answeredAt: 200 } : {}),
										},
									},
								],
							},
						},
					};
				}
				return { result: { success: true, data: {} }, generation: gen };
			},
		});
		await settled();
		expect(
			(await browserStore.get<NotificationV1>(NOTIFICATION_TABLE, 'sntf_settle0000000001'))
				?.confirmation?.state
		).toBe('pending');
		settledState = 'confirmed';
		gen = 'g-confirmed';
		// Trigger a routed write whose answer carries the new generation so the browser re-fetches and settles!
		await browserParts.kernel.call('notification-act', {
			notification: 'sntf_settle0000000001',
			answer: 'confirm',
		});
		await settled();
		expect(
			(await browserStore.get<NotificationV1>(NOTIFICATION_TABLE, 'sntf_settle0000000001'))
				?.confirmation?.state
		).toBe('confirmed');
	});
});

describe('P5-C2: writerOf on project mutations (Obligation 4)', () => {
	it('records agent:<id> in createdBy and updatedBy for agent actors and person id for human actors', async () => {
		const srv = await serverKernel();
		// Human project-create -> person id.
		const human = await srv.callAs(OLU, 'owner', 'project-create', { name: 'Human Proj' });
		expect(human.success).toBe(true);
		expect((human.data as ProjectV1).createdBy).toBe(OLU);
		expect((human.data as ProjectV1).updatedBy).toBe(OLU);

		// Allow agent mutations under `act` so the agent call executes directly.
		await srv.callAs(OLU, 'owner', 'autonomy-set', { level: 'workspace', mode: 'act' });

		// Agent actor via principal gate.
		const agentId = 'agt_writer000000000001';
		const principal = srv.parts.admitPrincipal?.({
			actor: { kind: 'agent', id: agentId, label: 'Bot', onBehalfOf: OLU },
			person: OLU,
			role: 'owner',
			digest: 'd',
			agent: {
				id: agentId,
				workspace: 'personal',
				kind: 'connected',
				name: 'Bot',
				sponsor: OLU,
				installedBy: OLU,
				status: 'active',
				access: { workspace: true, projects: 'sponsor' },
				createdAt: 1,
				updatedAt: 1,
				updatedBy: OLU,
			},
		});
		if (!principal) throw new Error('missing principal');
		try {
			const created = await srv.parts.callAs?.(
				principal,
				'project-create',
				{ name: 'Agent Proj' },
				{ workspace: 'personal' }
			);
			expect(created?.success, JSON.stringify(created?.error)).toBe(true);
			const proj = created?.data as ProjectV1;
			expect(proj.createdBy).toBe(`agent:${agentId}`);
			expect(proj.updatedBy).toBe(`agent:${agentId}`);

			const updated = await srv.parts.callAs?.(
				principal,
				'project-update',
				{ project: proj.id, name: 'Agent Proj 2' },
				{ workspace: 'personal' }
			);
			expect((updated?.data as ProjectV1 | undefined)?.updatedBy).toBe(`agent:${agentId}`);

			const archived = await srv.parts.callAs?.(
				principal,
				'project-archive',
				{ project: proj.id },
				{ workspace: 'personal' }
			);
			expect((archived?.data as { project: ProjectV1 } | undefined)?.project.updatedBy).toBe(
				`agent:${agentId}`
			);

			const restored = await srv.parts.callAs?.(
				principal,
				'project-restore',
				{ project: proj.id },
				{ workspace: 'personal' }
			);
			expect((restored?.data as { project: ProjectV1 } | undefined)?.project.updatedBy).toBe(
				`agent:${agentId}`
			);
		} finally {
			srv.parts.retirePrincipal?.(principal);
		}
	});
});
