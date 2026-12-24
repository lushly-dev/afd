/**
 * Account deletion and data export in the kernel (phase 3 specification, 5.4, 11; D184, #2771):
 *
 * - `purgePersonStore`: removes every personal record table for the deleted person while preserving other people's
 *   records, shared runs, and opaque creator IDs on shared records; strips restricted `project.access.members` and
 *   bumps `memberEpoch` when `stripProjectAccess: true`.
 * - `collectPersonExport`: returns only the person's own personal records (with kernel-only notification fields
 *   stripped) and own redacted journal entries (never another person's, never passwords or human `actor.label`).
 * - `account-export` and `account-delete` commands: `HUMAN_REQUIRED` on the agent interface, `account-export`
 *   unjournaled, `REAUTH_REQUIRED` and `MEMBER_LAST_OWNER` mapped with suggestions, local-mode behavior, sponsored
 *   installed agent suspension as `sponsor-left`, append-only journal preservation, and clean replay.
 */

import { type AuthAdapter, MockAuthAdapter } from '@lushly-dev/afd-auth';
import { withMockCapabilities } from '@lushly-dev/afd-auth/mock-capabilities';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENGINE_ACCOUNT_TABLE } from '../apps/engine-account.js';
import { createPagehideSaves, type PagehideSyncStorageV1 } from '../late/pagehide-saves.js';
import type { MemberRoleV1, MembershipV1 } from '../scope/access.js';
import { createScopedWorkspace, scopedDeployment, scopedPorts } from '../scope/fixtures.js';
import type { ProjectV1 } from '../scope/records.js';
import { replayKernel } from '../testing.js';
import type { LoamKernel } from '../types.js';
import type { AccountExportProviderResponseV1, LoamAccountAccessV1 } from './member-commands.js';
import {
	type AccountExportV1,
	collectPersonExport,
	executeAccountDelete,
	executeAccountExport,
	purgePersonStore,
} from './person-lifecycle.js';

const BEA = 'mock-user-bea@example.com';
const OLU = 'mock-user-olu@example.com';
const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey', 'password'],
};

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
	vi.restoreAllMocks();
});

describe('D184: purgePersonStore and collectPersonExport', () => {
	it('purges all personal records for the target person, preserves others and shared records, and strips restricted project membership', async () => {
		const store = new MemoryAdapter();
		await store.create('persona', {
			id: 'per_bea',
			workspace: 'acme',
			person: BEA,
			title: 'Bea Focus',
		});
		await store.create('persona', {
			id: 'per_olu',
			workspace: 'acme',
			person: OLU,
			title: 'Olu Focus',
		});
		await store.create('settings', {
			id: `loam.layout~${BEA}`,
			value: { sidebar: { open: false } },
		});
		await store.create('settings', {
			id: `loam.layout~${OLU}`,
			value: { sidebar: { open: true } },
		});
		await store.create('notification', {
			id: 'ntf_bea',
			person: BEA,
			title: 'Bea notice',
			ckey: 'internal-key',
		});
		await store.create('notification', { id: 'ntf_olu', person: OLU, title: 'Olu notice' });
		await store.create('copilot-session', { id: 'cps_bea', person: BEA, title: 'Bea chat' });
		await store.create('copilot-session', { id: 'cps_olu', person: OLU, title: 'Olu chat' });
		await store.create('copilot-turn', { id: 'cpt_bea', session: 'cps_bea', text: 'hi' });
		await store.create('copilot-turn', { id: 'cpt_olu', session: 'cps_olu', text: 'hello' });
		await store.create('copilot-delegation', { id: 'cpd_bea', person: BEA });
		await store.create('copilot-suggestion', { id: 'cpg_bea', person: BEA });
		await store.create('copilot-outcome-labels', { id: 'col_bea', person: BEA });
		await store.create('approval-health', { id: 'ah_bea', person: BEA });
		await store.create('editor-pagehide-save', { id: 'ep_bea', person: BEA });
		await store.create('run', { id: 'run_personal', person: BEA, sharedProjects: [] });
		await store.create('run', { id: 'run_shared', person: BEA, sharedProjects: ['prj_secret'] });
		await store.create('project', {
			id: 'prj_secret',
			workspace: 'acme',
			slug: 'secret',
			name: 'Secret',
			icon: 'system/folder',
			status: 'active',
			createdAt: 1,
			updatedAt: 1,
			createdBy: BEA,
			updatedBy: BEA,
			access: { mode: 'restricted', members: [OLU, BEA] },
			memberEpoch: 2,
		} satisfies ProjectV1);

		const result = await purgePersonStore(store, BEA, {
			workspace: 'acme',
			stripProjectAccess: true,
		});
		expect(result.deletedRecords).toBe(11);
		expect(result.updatedProjects).toBe(1);

		// Bea's personal records are gone.
		expect((await store.list<{ id: string }>('persona')).data.map((r) => r.id)).toEqual([
			'per_olu',
		]);
		expect((await store.list<{ id: string }>('settings')).data.map((r) => r.id)).toEqual([
			`loam.layout~${OLU}`,
		]);
		expect((await store.list<{ id: string }>('notification')).data.map((r) => r.id)).toEqual([
			'ntf_olu',
		]);
		expect((await store.list<{ id: string }>('copilot-session')).data.map((r) => r.id)).toEqual([
			'cps_olu',
		]);
		expect((await store.list<{ id: string }>('copilot-turn')).data.map((r) => r.id)).toEqual([
			'cpt_olu',
		]);
		expect((await store.list('copilot-delegation')).data).toEqual([]);
		expect((await store.list('copilot-suggestion')).data).toEqual([]);
		expect((await store.list('copilot-outcome-labels')).data).toEqual([]);
		expect((await store.list('approval-health')).data).toEqual([]);
		expect((await store.list('editor-pagehide-save')).data).toEqual([]);
		// Personal unshared run deleted; shared run retained with opaque person id.
		expect((await store.list<{ id: string }>('run')).data.map((r) => r.id)).toEqual(['run_shared']);

		// Restricted project stripped Bea from access.members and bumped memberEpoch, keeping createdBy/updatedBy opaque.
		const project = await store.get<ProjectV1>('project', 'prj_secret');
		expect(project?.access).toEqual({ mode: 'restricted', members: [OLU] });
		expect(project?.memberEpoch).toBe(3);
		expect(project?.createdBy).toBe(BEA);
		expect(project?.updatedBy).toBe(BEA);
	});

	it("purges the private IDs engines knew the person by, and keeps another person's (#5639)", async () => {
		const store = new MemoryAdapter();
		for (const person of [BEA, OLU])
			await store.create(ENGINE_ACCOUNT_TABLE, {
				id: `acme~~jobs~jobs~${person}`,
				account: 'acct_1',
			});
		await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: false });
		expect((await store.list<{ id: string }>(ENGINE_ACCOUNT_TABLE)).data.map((r) => r.id)).toEqual([
			`acme~~jobs~jobs~${OLU}`,
		]);
	});

	it("purges every hosted task row of the person, and keeps another person's (#5678)", async () => {
		const store = new MemoryAdapter();
		for (const person of [BEA, OLU])
			for (const instance of ['jobs', 'work'])
				await store.create('relay-task', { id: `${instance}:${person}`, instance, person });
		const result = await purgePersonStore(store, BEA, {
			workspace: 'acme',
			stripProjectAccess: false,
		});
		expect(result.deletedRecords).toBe(2);
		expect((await store.list<{ id: string }>('relay-task')).data.map((r) => r.id).sort()).toEqual([
			`jobs:${OLU}`,
			`work:${OLU}`,
		]);
	});

	it('D220: purges personal app artifacts, self versions and artifact store namespaces while retaining team versions and others data', async () => {
		const store = new MemoryAdapter();
		await store.create('app_artifact', {
			id: 'art_beaaaaaaaaaaaaaaaaaa',
			workspace: 'acme',
			instance: 'beadraft',
			title: 'Bea Draft',
			owner: BEA,
		});
		await store.create('app_artifact', {
			id: 'art_oluaaaaaaaaaaaaaaaaa',
			workspace: 'acme',
			instance: 'oludraft',
			title: 'Olu Draft',
			owner: OLU,
		});
		await store.create('app_artifact_version', {
			id: 'art_beaaaaaaaaaaaaaaaaaa/v1',
			workspace: 'acme',
			artifact: 'art_beaaaaaaaaaaaaaaaaaa',
			version: 1,
			publishedBy: BEA,
			audience: 'self',
		});
		await store.create('app_artifact_version', {
			id: 'art_beaaaaaaaaaaaaaaaaaa/v2',
			workspace: 'acme',
			artifact: 'art_beaaaaaaaaaaaaaaaaaa',
			version: 2,
			publishedBy: BEA,
			audience: 'team',
		});
		await store.create('app_artifact_store', {
			id: 'acme/art_beaaaaaaaaaaaaaaaaaa/bea/installed/w/k',
			workspace: 'acme',
			artifact: 'art_beaaaaaaaaaaaaaaaaaa',
			person: BEA,
			copy: 'installed',
			key: 'k',
			value: 1,
		});
		await store.create('app_artifact_store', {
			id: 'acme/art_beaaaaaaaaaaaaaaaaaa/bea/preview/w/k',
			workspace: 'acme',
			artifact: 'art_beaaaaaaaaaaaaaaaaaa',
			person: BEA,
			copy: 'preview',
			key: 'k',
			value: 2,
		});
		await store.create('app_artifact_store', {
			id: 'acme/art_beaaaaaaaaaaaaaaaaaa/olu/installed/w/k',
			workspace: 'acme',
			artifact: 'art_beaaaaaaaaaaaaaaaaaa',
			person: OLU,
			copy: 'installed',
			key: 'k',
			value: 3,
		});

		const result = await purgePersonStore(store, BEA, {
			workspace: 'acme',
			stripProjectAccess: false,
		});
		expect(result.deletedRecords).toBe(4);
		expect((await store.list<{ id: string }>('app_artifact')).data.map((r) => r.id)).toEqual([
			'art_oluaaaaaaaaaaaaaaaaa',
		]);
		const remainingVersions = (
			await store.list<{ id: string; publishedBy: string }>('app_artifact_version')
		).data;
		expect(remainingVersions).toHaveLength(1);
		expect(remainingVersions[0]).toMatchObject({
			id: 'art_beaaaaaaaaaaaaaaaaaa/v2',
			publishedBy: BEA,
		});
		expect((await store.list<{ id: string }>('app_artifact_store')).data.map((r) => r.id)).toEqual([
			'acme/art_beaaaaaaaaaaaaaaaaaa/olu/installed/w/k',
		]);
	});

	it("P7-A4: purges the person's preview baselines (app_artifact_baseline), and keeps another person's", async () => {
		const store = new MemoryAdapter();
		for (const person of [BEA, OLU])
			await store.create('app_artifact_baseline', {
				id: `acme/art_beaaaaaaaaaaaaaaaaaa/${person}`,
				workspace: 'acme',
				artifact: 'art_beaaaaaaaaaaaaaaaaaa',
				person,
				grants: ['store'],
				commands: [],
				digest: 'd',
				at: 0,
			});
		await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: false });
		expect(
			(await store.list<{ person: string }>('app_artifact_baseline')).data.map((r) => r.person)
		).toEqual([OLU]);
	});

	it("P7-A7: purges the person's installs (app_artifact_install), and keeps another person's", async () => {
		const store = new MemoryAdapter();
		for (const person of [BEA, OLU])
			await store.create('app_artifact_install', {
				id: `acme/art_beaaaaaaaaaaaaaaaaaa/${person}`,
				workspace: 'acme',
				artifact: 'art_beaaaaaaaaaaaaaaaaaa',
				person,
				version: 1,
				at: '1970-01-01T00:00:00.000Z',
			});
		await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: false });
		expect(
			(await store.list<{ person: string }>('app_artifact_install')).data.map((r) => r.person)
		).toEqual([OLU]);
	});

	it("P7-C2: purges the person's app event stream, its keys and head, and their apps' cursors, and keeps another person's", async () => {
		const store = new MemoryAdapter();
		for (const person of [BEA, OLU])
			for (const table of ['app_event', 'app_event_key', 'app_event_head', 'event_cursor'])
				await store.create(table, { id: `${table}:${person}`, workspace: 'acme', person });
		await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: false });
		for (const table of ['app_event', 'app_event_key', 'app_event_head', 'event_cursor'])
			expect((await store.list<{ person: string }>(table)).data.map((r) => r.person)).toEqual([
				OLU,
			]);
	});

	it('collectPersonExport returns only own personal records (without kernel-only fields) and own redacted journal entries', async () => {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		await store.create('persona', { id: 'per_bea', workspace: 'acme', person: BEA, title: 'Bea' });
		await store.create('persona', { id: 'per_olu', workspace: 'acme', person: OLU, title: 'Olu' });
		await store.create('settings', { id: `loam.appearance~${BEA}`, value: { theme: 'dark' } });
		await store.create('settings', { id: `loam.appearance~${OLU}`, value: { theme: 'light' } });
		await store.create('notification', {
			id: 'ntf_bea',
			person: BEA,
			title: 'Mine',
			ckey: 'secret-kernel-field',
			claim: 'internal-claim',
		});
		await store.create('notification', { id: 'ntf_olu', person: OLU, title: 'Theirs' });

		await journal.append({
			timestamp: '2026-12-01T00:00:01.000Z',
			command: 'auth-sign-in',
			input: { method: 'credentials', email: 'bea@example.com', password: 'leaked-password' },
			result: { success: true },
			durationMs: 1,
			contextDigest: { hash: 'sha256:1' },
			actor: { kind: 'human', id: BEA, label: 'Bea Display Name' },
		});
		await journal.append({
			timestamp: '2026-12-01T00:00:02.000Z',
			command: 'document-list',
			input: {},
			result: { success: true },
			durationMs: 1,
			contextDigest: { hash: 'sha256:2' },
			actor: { kind: 'agent', id: 'agt_1', label: 'Helper', onBehalfOf: BEA },
		});
		await journal.append({
			timestamp: '2026-12-01T00:00:03.000Z',
			command: 'layout-get',
			input: {},
			result: { success: true },
			durationMs: 1,
			contextDigest: { hash: 'sha256:3' },
			actor: { kind: 'human', id: OLU, label: 'Olu Secret Name' },
		});

		const slice = await collectPersonExport(store, journal, BEA, { workspace: 'acme' });
		expect(slice.personal.personas.map((p) => p.id)).toEqual(['per_bea']);
		expect(slice.personal.settings.map((s) => s.id)).toEqual([`loam.appearance~${BEA}`]);
		expect(slice.personal.notifications).toHaveLength(1);
		expect('ckey' in (slice.personal.notifications[0] as unknown as Record<string, unknown>)).toBe(
			false
		);
		expect('claim' in (slice.personal.notifications[0] as unknown as Record<string, unknown>)).toBe(
			false
		);

		expect(slice.journal).toHaveLength(2);
		const serialized = JSON.stringify(slice);
		expect(serialized).not.toContain('leaked-password');
		expect(serialized).not.toContain('Bea Display Name');
		expect(serialized).not.toContain('Olu Secret Name');
		expect(serialized).not.toContain(OLU);
		// Agent label on own delegated entry is preserved.
		expect(slice.journal[1]?.actor).toEqual({
			kind: 'agent',
			id: 'agt_1',
			label: 'Helper',
			onBehalfOf: BEA,
		});
	});
});

describe('D184: account-export and account-delete kernel commands', () => {
	it('refuses agent interface with HUMAN_REQUIRED; in local mode exports unjournaled and refuses delete', async () => {
		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
		});
		kernels.push(workspace.kernel);

		expect(await workspace.kernel.agent.call('account-export', {})).toMatchObject({
			success: false,
			error: { code: 'HUMAN_REQUIRED' },
		});
		expect(await workspace.kernel.agent.call('account-delete', {})).toMatchObject({
			success: false,
			error: { code: 'HUMAN_REQUIRED' },
		});

		await workspace.kernel.call('layout-set', { sidebar: { open: false } });
		const beforeCount = (await workspace.journal.read()).length;
		const exported = await workspace.kernel.call<AccountExportV1>('account-export', {});
		expect(exported.success, JSON.stringify(exported.error)).toBe(true);
		expect(exported.data?.format).toBe('loam-account-export');
		expect(exported.data?.version).toBe(1);
		expect(exported.data?.workspace).toBe('personal');
		// account-export is never written to the append-only journal.
		expect((await workspace.journal.read()).length).toBe(beforeCount);

		const deleted = await workspace.kernel.call('account-delete', {});
		expect(deleted.success).toBe(false);
		expect(deleted.error?.code).toBe('IDENTITY_PROVIDER_UNAVAILABLE');
	});

	it('maps REAUTH_REQUIRED and MEMBER_LAST_OWNER cleanly, and on success purges local data, suspends sponsored agents, and keeps prior journal entries byte-for-byte unchanged', async () => {
		const auth = new MockAuthAdapter();
		withMockCapabilities(auth);
		const membersMap = new Map<string, MemberRoleV1>([
			[OLU, 'owner'],
			[BEA, 'member'],
		]);
		const membership = (): MembershipV1 => ({
			mode: 'provider',
			members: new Map(membersMap),
			digest: 'd1',
		});

		let exportBehavior: 'ok' | 'reauth' = 'reauth';
		let deleteBehavior: 'ok' | 'reauth' | 'last-owner' = 'reauth';
		const deleteAccountSpy = vi.fn(async () => {
			if (deleteBehavior === 'reauth') {
				throw Object.assign(new Error('Fresh passkey required'), { code: 'REAUTH_REQUIRED' });
			}
			if (deleteBehavior === 'last-owner') {
				throw Object.assign(new Error('Sole owner'), { code: 'MEMBER_LAST_OWNER' });
			}
			membersMap.delete(BEA);
			await auth.signOut();
			return { deleted: true as const, userId: BEA };
		});
		const exportAccountSpy = vi.fn(async (): Promise<AccountExportProviderResponseV1> => {
			if (exportBehavior === 'reauth') {
				throw Object.assign(new Error('Fresh passkey required'), { code: 'REAUTH_REQUIRED' });
			}
			return {
				provider: {
					account: {
						id: BEA,
						email: 'bea@example.com',
						name: 'Bea',
						image: null,
						emailVerified: true,
						createdAt: '2026-01-01T00:00:00.000Z',
						updatedAt: '2026-01-01T00:00:00.000Z',
						recoveredAt: null,
						methods: ['passkey'],
						recovery: 'none',
						organizations: [
							{ id: 'org_1', slug: 'acme', name: 'Acme', role: 'member', bound: true },
						],
					},
					passkeys: [],
					sessions: [],
					connectedAgents: [],
				},
			};
		});

		const accountCapability: LoamAccountAccessV1 = {
			get: async () => {
				const state = auth.getSession();
				const uid = state.status === 'authenticated' ? state.user.id : BEA;
				const role = membersMap.get(uid) ?? null;
				return {
					id: uid,
					email: uid === OLU ? 'olu@example.com' : 'bea@example.com',
					name: uid === OLU ? 'Olu' : 'Bea',
					image: null,
					organizations: [
						{ id: 'org_1', slug: 'acme', name: 'Acme', role: role ?? 'member', bound: true },
					],
					workspace: { member: role !== null, role, owner: role === 'owner' },
					methods: ['passkey'],
					recovery: 'none',
					recoveredAt: null,
				};
			},
			update: async () => {},
			members: async () => ({
				people: [...membersMap.entries()].map(([id, role]) => ({
					id,
					memberId: `m-${id}`,
					name: id === OLU ? 'Olu' : 'Bea',
					image: null,
					role,
				})),
				total: membersMap.size,
			}),
			invitations: async () => [],
			deleteAccount: deleteAccountSpy,
			exportAccount: exportAccountSpy,
		};
		Object.assign(auth, { account: accountCapability });

		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			auth,
			identity: PROVIDER,
			membership: membership(),
			empty: true,
		});
		kernels.push(workspace.kernel);

		// Sign in as Olu (owner) to create an installed agent sponsored by Bea, then sign in as Bea.
		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'olu@example.com',
			password: 'x',
		});
		const addedAgent = await workspace.kernel.call<{ id: string }>('agent-member-add', {
			name: 'Bea Bot',
			sponsor: BEA,
			access: { workspace: true, projects: 'sponsor' },
		});
		expect(addedAgent.success, JSON.stringify(addedAgent.error)).toBe(true);
		const agentId = addedAgent.data?.id as string;

		// Sign in as Bea, confirm the agent, write personal data, and record prior journal entries.
		await workspace.kernel.call('auth-sign-out');
		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: 'x',
		});
		expect((await workspace.kernel.call('agent-member-confirm', { agent: agentId })).success).toBe(
			true
		);
		await workspace.store.create('persona', {
			id: 'per_bea_1',
			workspace: 'personal',
			person: BEA,
			title: 'Writer',
		});

		// REAUTH_REQUIRED on export and delete leaves everything untouched.
		expect(await workspace.kernel.call('account-export', {})).toMatchObject({
			success: false,
			error: { code: 'REAUTH_REQUIRED', suggestion: expect.stringContaining('passkey') },
		});
		expect(await workspace.kernel.call('account-delete', {})).toMatchObject({
			success: false,
			error: { code: 'REAUTH_REQUIRED', suggestion: expect.stringContaining('passkey') },
		});

		// MEMBER_LAST_OWNER on delete leaves everything untouched.
		deleteBehavior = 'last-owner';
		expect(await workspace.kernel.call('account-delete', {})).toMatchObject({
			success: false,
			error: { code: 'MEMBER_LAST_OWNER', suggestion: expect.stringContaining('owner') },
		});
		expect(await workspace.store.get('persona', 'per_bea_1')).not.toBeNull();

		// Export succeeds and is unjournaled.
		exportBehavior = 'ok';
		const beforeExportEntries = (await workspace.journal.read()).map((e) => JSON.stringify(e));
		const exported = await workspace.kernel.call<AccountExportV1>('account-export', {});
		expect(exported.success, JSON.stringify(exported.error)).toBe(true);
		expect(exported.data?.personal.personas.map((p) => p.id)).toEqual(['per_bea_1']);
		expect(exported.data?.provider.account.id).toBe(BEA);
		expect((await workspace.journal.read()).map((e) => JSON.stringify(e))).toEqual(
			beforeExportEntries
		);

		// Snapshot prior journal lines before deletion to verify strict append-only retention (D184).
		const priorLines = (await workspace.journal.read()).map((e) => JSON.stringify(e));

		// Delete succeeds: purges Bea's personal store, suspends Bea Bot as sponsor-left, preserves prior journal lines.
		deleteBehavior = 'ok';
		const deleted = await workspace.kernel.call('account-delete', {});
		expect(deleted.success, JSON.stringify(deleted.error)).toBe(true);
		expect(deleted.data).toEqual({ deleted: true });
		expect(await workspace.store.get('persona', 'per_bea_1')).toBeNull();

		// Trigger next call so `sessions.follow(() => agentMembers.flush())` settles `agent-member-settle`.
		await workspace.kernel.call('auth-session-get');
		const agentRecord = await workspace.store.get<{ status: string; suspended?: string }>(
			'agent-member',
			agentId
		);
		expect(agentRecord?.status).toBe('suspended');
		expect(agentRecord?.suspended).toBe('sponsor-left');

		// Prior journal lines remain byte-for-byte unchanged (never rewritten in place).
		const afterLines = (await workspace.journal.read()).map((e) => JSON.stringify(e));
		expect(afterLines.slice(0, priorLines.length)).toEqual(priorLines);
	});

	it('allows signed-in non-members to run account-export and account-delete through the kernel (#2)', async () => {
		const auth = withMockCapabilities(new MockAuthAdapter());
		const nonMember = 'mock-user-outsider@example.com';
		const membersMap = new Map<string, MemberRoleV1>([[OLU, 'owner']]);
		let deleted = false;
		const accountCapability: LoamAccountAccessV1 = {
			get: async () => ({
				id: nonMember,
				email: 'outsider@example.com',
				name: 'Outsider',
				image: null,
				organizations: [],
				workspace: { member: false, role: null, owner: false },
				methods: ['passkey'],
				recovery: 'none',
				recoveredAt: null,
			}),
			update: async () => {},
			members: async () => ({ people: [], total: 0 }),
			invitations: async () => [],
			exportAccount: async (expectedPerson) => {
				expect(expectedPerson).toBe(nonMember);
				return {
					provider: {
						account: {
							id: nonMember,
							email: 'outsider@example.com',
							name: 'Outsider',
							image: null,
							emailVerified: true,
							createdAt: null,
							updatedAt: null,
							recoveredAt: null,
							methods: ['passkey'],
							recovery: 'none',
							organizations: [],
						},
						passkeys: [],
						sessions: [],
						connectedAgents: [],
					},
				};
			},
			deleteAccount: async (expectedPerson) => {
				expect(expectedPerson).toBe(nonMember);
				deleted = true;
				await auth.signOut();
				return { deleted: true as const, userId: nonMember };
			},
		};
		Object.assign(auth, { account: accountCapability });
		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			auth,
			identity: PROVIDER,
			membership: { mode: 'provider', members: new Map(membersMap), digest: 'd1' },
			empty: true,
		});
		kernels.push(workspace.kernel);

		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'outsider@example.com',
			password: 'x',
		});
		const exp = await workspace.kernel.call<AccountExportV1>('account-export', {});
		expect(exp.success, JSON.stringify(exp.error)).toBe(true);
		expect(exp.data?.provider.account.id).toBe(nonMember);

		const del = await workspace.kernel.call('account-delete', {});
		expect(del.success, JSON.stringify(del.error)).toBe(true);
		expect(deleted).toBe(true);
	});

	it('filters restricted-project notifications and copilot records on export (#4)', async () => {
		const store = new MemoryAdapter();
		await store.create('notification', {
			id: 'ntf_open',
			person: BEA,
			scope: { workspace: 'acme', project: 'prj_open' },
			title: 'Open notice',
		});
		await store.create('notification', {
			id: 'ntf_secret',
			person: BEA,
			scope: { workspace: 'acme', project: 'prj_secret' },
			title: 'Secret notice',
		});
		await store.create('copilot-session', {
			id: 'cps_open',
			person: BEA,
			scope: { workspace: 'acme', project: 'prj_open' },
		});
		await store.create('copilot-session', {
			id: 'cps_secret',
			person: BEA,
			scope: { workspace: 'acme', project: 'prj_secret' },
		});
		await store.create('copilot-turn', { id: 'cpt_open', session: 'cps_open', text: 'ok' });
		await store.create('copilot-turn', { id: 'cpt_secret', session: 'cps_secret', text: 'secret' });
		await store.create('copilot-delegation', {
			id: 'cpd_open',
			person: BEA,
			session: 'cps_open',
			scope: { workspace: 'acme', project: 'prj_open' },
		});
		await store.create('copilot-delegation', {
			id: 'cpd_secret',
			person: BEA,
			session: 'cps_secret',
			scope: { workspace: 'acme', project: 'prj_secret' },
		});
		await store.create('copilot-suggestion', {
			id: 'cpg_open',
			person: BEA,
			session: 'cps_open',
			scope: { workspace: 'acme', project: 'prj_open' },
		});
		await store.create('copilot-suggestion', {
			id: 'cpg_secret',
			person: BEA,
			session: 'cps_secret',
			scope: { workspace: 'acme', project: 'prj_secret' },
		});

		const canEnterProject = (id: string) => id === 'prj_open';
		const slice = await collectPersonExport(store, undefined, BEA, {
			workspace: 'acme',
			localMode: false,
			canEnterProject,
		});
		expect(slice.personal.notifications.map((n) => n.id)).toEqual(['ntf_open']);
		expect(slice.personal.copilot.sessions.map((s) => s.id)).toEqual(['cps_open']);
		expect(slice.personal.copilot.turns.map((t) => t.id)).toEqual(['cpt_open']);
		expect(slice.personal.copilot.delegations.map((d) => d.id)).toEqual(['cpd_open']);
		expect(slice.personal.copilot.suggestions.map((s) => s.id)).toEqual(['cpg_open']);
	});

	it('exports and purges URI-encoded person suffix settings like loam.new.recent (#6)', async () => {
		const store = new MemoryAdapter();
		const encodedBea = encodeURIComponent(BEA);
		await store.create('settings', {
			id: `loam.new.recent~${encodedBea}`,
			value: ['doc_1'],
		});
		const slice = await collectPersonExport(store, undefined, BEA, {
			workspace: 'acme',
			localMode: false,
		});
		expect(slice.personal.settings.map((s) => s.id)).toContain(`loam.new.recent~${encodedBea}`);
		await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: false });
		expect(await store.get('settings', `loam.new.recent~${encodedBea}`)).toBeNull();
	});

	it('strips raiser-only confirmation.result from exported notifications (#14)', async () => {
		const store = new MemoryAdapter();
		await store.create('notification', {
			id: 'ntf_conf',
			person: BEA,
			title: 'Confirmation',
			confirmation: { state: 'approved', result: { secretPayload: 'must-not-leak' } },
		});
		const slice = await collectPersonExport(store, undefined, BEA, {
			workspace: 'acme',
			localMode: false,
		});
		expect(slice.personal.notifications).toHaveLength(1);
		expect(
			(slice.personal.notifications[0] as { confirmation?: { result?: unknown } }).confirmation
				?.result
		).toBeUndefined();
	});

	it('merges hosted loam.settings by section and key preserving browser-only sections and ~told (#21)', async () => {
		const store = new MemoryAdapter();
		await store.create('settings', {
			id: `loam.settings~${BEA}`,
			value: {
				'loam.appearance': { theme: { value: 'dark', updatedAt: 1, updatedBy: BEA } },
				'acme/loam.experiments': { '~told': { value: ['exp.a'], updatedAt: 1, updatedBy: BEA } },
			},
		});
		const held: LoamAccountAccessV1 = {
			get: async () => {
				throw new Error('unused');
			},
			update: async () => {},
			members: async () => ({ people: [], total: 0 }),
			invitations: async () => [],
			exportAccount: async () => ({
				provider: {
					account: {
						id: BEA,
						email: 'bea@example.com',
						name: 'Bea',
						image: null,
						emailVerified: true,
						createdAt: null,
						updatedAt: null,
						recoveredAt: null,
						methods: ['passkey'],
						recovery: 'none',
						organizations: [],
					},
					passkeys: [],
					sessions: [],
					connectedAgents: [],
				},
				server: {
					personal: {
						personas: [],
						settings: [
							{
								id: `loam.settings~${BEA}`,
								value: {
									'loam.autonomy': { cap: { value: 'ask', updatedAt: 2, updatedBy: BEA } },
									'acme/loam.experiments': {
										'exp.a': { value: true, updatedAt: 2, updatedBy: BEA },
									},
								},
							},
							{ id: `loam.editor@prj_secret~${BEA}`, value: { open: ['doc_secret'] } },
						],
						notifications: [
							{
								id: 'sntf_secret',
								person: BEA,
								scope: { workspace: 'acme', project: 'prj_secret' },
							} as never,
						],
						copilot: { sessions: [], turns: [], delegations: [], suggestions: [] },
					},
					journal: [],
				},
			}),
		};
		const exported = await executeAccountExport({
			held,
			providerMode: true,
			person: BEA,
			workspace: 'acme',
			now: 1_700_000_000_000,
			store,
			journal: undefined,
			localAccount: () => {
				throw new Error('unused');
			},
			canEnterProject: (id) => id === 'prj_open',
		});
		expect(exported.personal.settings.map((s) => s.id)).not.toContain(
			`loam.editor@prj_secret~${BEA}`
		);
		expect(exported.personal.notifications).toEqual([]);
		const mergedSettings = exported.personal.settings.find((s) => s.id === `loam.settings~${BEA}`)
			?.value as Record<string, Record<string, unknown>>;
		expect(mergedSettings['loam.appearance']).toMatchObject({ theme: { value: 'dark' } });
		expect(mergedSettings['loam.autonomy']).toMatchObject({ cap: { value: 'ask' } });
		expect(mergedSettings['acme/loam.experiments']).toMatchObject({
			'~told': { value: ['exp.a'] },
			'exp.a': { value: true },
		});
	});

	it('withholds account-export archive from the journal when called through palette-run (#15)', async () => {
		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			empty: true,
		});
		kernels.push(workspace.kernel);
		await workspace.store.create('persona', {
			id: 'per_sensitive',
			workspace: 'personal',
			person: 'local',
			title: 'Private Persona Secret',
		});

		const opened = await workspace.kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command: 'account-export',
		});
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		const ran = await workspace.kernel.call<AccountExportV1>('palette-run', {
			command: 'account-export',
			prompt: opened.data?.prompt.overlayId,
			input: {},
		});
		expect(ran.success, JSON.stringify(ran.error)).toBe(true);
		expect(ran.data?.format).toBe('loam-account-export');
		expect(ran.data?.personal.personas.map((p) => p.id)).toContain('per_sensitive');

		const rawJournal = JSON.stringify(await workspace.journal.read());
		expect(rawJournal).not.toContain('Private Persona Secret');
		expect(rawJournal).not.toContain('loam-account-export');
	});

	it('purges synchronous localStorage pagehide draft mirror on account deletion (#8)', async () => {
		const store = new MemoryAdapter();
		const backing = new Map<string, string>();
		const syncStorage: PagehideSyncStorageV1 = {
			get length() {
				return backing.size;
			},
			key: (i) => [...backing.keys()][i] ?? null,
			getItem: (k) => backing.get(k) ?? null,
			setItem: (k, v) => {
				backing.set(k, v);
			},
			removeItem: (k) => {
				backing.delete(k);
			},
		};
		const saves = createPagehideSaves({
			store,
			syncStorage,
			syncPrefix: 'loam.editor-pagehide-save:test:',
			workspace: () => 'acme',
			provider: true,
			person: () => BEA,
			disabled: false,
			documents: {
				instance: async () => undefined,
				chained: () => undefined,
				after: async () => {},
				serial: async (_doc: string, run: () => Promise<unknown>) => run(),
			} as never,
			apps: () => ({ summaries: () => [], owners: new Map() }) as never,
			runNow: async () => ({ success: true, data: {} }),
			now: () => 1000,
			reportError: () => {},
		});
		// Seed a draft ONLY in the synchronous localStorage mirror (simulating Chromium cutting off IndexedDB on pagehide).
		syncStorage.setItem(
			'loam.editor-pagehide-save:test:acme~bea~doc1',
			JSON.stringify({
				id: 'acme~bea~doc1',
				workspace: 'acme',
				scope: { workspace: 'acme' },
				person: BEA,
				document: 'doc1',
				instance: 'memo',
				command: 'memo-save',
				input: { text: 'unsaved private draft' },
				stagedAt: 1000,
			})
		);
		syncStorage.setItem(
			'loam.editor-pagehide-save:test:acme~olu~doc2',
			JSON.stringify({
				id: 'acme~olu~doc2',
				workspace: 'acme',
				scope: { workspace: 'acme' },
				person: OLU,
				document: 'doc2',
				instance: 'memo',
				command: 'memo-save',
				input: { text: 'Olu draft stays' },
				stagedAt: 1000,
			})
		);

		const auth = new MockAuthAdapter();
		await executeAccountDelete({
			held: {
				get: async () => {
					throw new Error('unused');
				},
				update: async () => {},
				members: async () => ({ people: [], total: 0 }),
				invitations: async () => [],
				deleteAccount: async () => ({ deleted: true, userId: BEA }),
			},
			auth,
			person: BEA,
			workspace: 'acme',
			hosted: true,
			store,
			clearStagedSaves: (p) => saves.purge?.(p) ?? Promise.resolve(),
		});
		expect(backing.has('loam.editor-pagehide-save:test:acme~bea~doc1')).toBe(false);
		expect(backing.has('loam.editor-pagehide-save:test:acme~olu~doc2')).toBe(true);
	});

	it('rejects mismatched provider account/userId with SESSION_CHANGED without purging local records (#11)', async () => {
		const store = new MemoryAdapter();
		await store.create('persona', { id: 'per_bea', workspace: 'acme', person: BEA, title: 'Bea' });
		const auth = new MockAuthAdapter();
		const mismatchedHeld: LoamAccountAccessV1 = {
			get: async () => {
				throw new Error('unused');
			},
			update: async () => {},
			members: async () => ({ people: [], total: 0 }),
			invitations: async () => [],
			deleteAccount: async () => ({ deleted: true, userId: OLU }),
			exportAccount: async () => ({
				provider: {
					account: {
						id: OLU,
						email: 'olu@example.com',
						name: 'Olu',
						image: null,
						emailVerified: true,
						createdAt: null,
						updatedAt: null,
						recoveredAt: null,
						methods: ['passkey'],
						recovery: 'none',
						organizations: [],
					},
					passkeys: [],
					sessions: [],
					connectedAgents: [],
				},
			}),
		};
		await expect(
			executeAccountExport({
				held: mismatchedHeld,
				providerMode: true,
				person: BEA,
				workspace: 'acme',
				now: 1000,
				store,
				journal: undefined,
				localAccount: () => {
					throw new Error('unused');
				},
			})
		).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
		await expect(
			executeAccountDelete({
				held: mismatchedHeld,
				auth,
				person: BEA,
				workspace: 'acme',
				hosted: true,
				store,
			})
		).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
		expect(await store.get('persona', 'per_bea')).not.toBeNull();
	});

	it('serializes concurrent purgePersonStore project updates so no removal or memberEpoch bump is lost (#19)', async () => {
		const raw = new MemoryAdapter();
		const CY = 'mock-user-cy@example.com';
		await raw.create('project', {
			id: 'prj_shared',
			workspace: 'acme',
			slug: 'shared',
			name: 'Shared',
			icon: 'system/folder',
			status: 'active',
			createdAt: 1,
			updatedAt: 1,
			createdBy: OLU,
			updatedBy: OLU,
			access: { mode: 'restricted', members: [OLU, BEA, CY] },
			memberEpoch: 0,
		});
		// Introduce an async delay during `list('project')` so two concurrent purges would read the same
		// stale snapshot and clobber each other without per-store serialization.
		const slowStore: DataAdapter = new Proxy(raw, {
			get(target, prop, receiver) {
				const value = Reflect.get(target, prop, receiver);
				if (prop === 'list' && typeof value === 'function') {
					return async (table: string, params?: unknown) => {
						const res = await value.call(target, table, params);
						if (table === 'project') await new Promise((resolve) => setTimeout(resolve, 25));
						return res;
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});

		await Promise.all([
			purgePersonStore(slowStore, BEA, { workspace: 'acme', stripProjectAccess: true }),
			purgePersonStore(slowStore, CY, { workspace: 'acme', stripProjectAccess: true }),
		]);
		const finalProject = await raw.get<ProjectV1>('project', 'prj_shared');
		expect(finalProject?.access).toEqual({ mode: 'restricted', members: [OLU] });
		expect(finalProject?.memberEpoch).toBe(2);
	});

	it('replays a successful account-delete locally without contacting the provider so personal records stay purged (#22)', async () => {
		const auth = withMockCapabilities(new MockAuthAdapter());
		const membersMap = new Map<string, MemberRoleV1>([
			[OLU, 'owner'],
			[BEA, 'member'],
		]);
		const deleteSpy = vi.fn(async () => {
			membersMap.delete(BEA);
			await auth.signOut();
			return { deleted: true as const, userId: BEA };
		});
		const accountCapability: LoamAccountAccessV1 = {
			get: async () => ({
				id: BEA,
				email: 'bea@example.com',
				name: 'Bea',
				image: null,
				organizations: [
					{ id: 'org_acme', slug: 'acme', name: 'Acme', role: 'member', bound: true },
				],
				workspace: { member: true, role: 'member', owner: false },
				methods: ['passkey'],
				recovery: 'none',
				recoveredAt: null,
			}),
			update: async () => {},
			members: async () => ({ people: [], total: 0 }),
			invitations: async () => [],
			deleteAccount: deleteSpy,
		};
		Object.assign(auth, { account: accountCapability });
		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			auth,
			identity: PROVIDER,
			membership: { mode: 'provider', members: membersMap, digest: 'd-2' },
			empty: true,
		});
		kernels.push(workspace.kernel);

		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: 'x',
		});
		const createdPersona = await workspace.kernel.call<{ id: string }>('persona-create', {
			title: 'Ephemeral Persona',
		});
		expect(createdPersona.success, JSON.stringify(createdPersona.error)).toBe(true);
		const personaId = createdPersona.data?.id as string;

		const del = await workspace.kernel.call('account-delete', {});
		expect(del.success, JSON.stringify(del.error)).toBe(true);
		expect(await workspace.store.get('persona', personaId)).toBeNull();
		expect(deleteSpy).toHaveBeenCalledTimes(1);

		// Replay the recorded journal into a fresh store: must not diverge, must not call the provider,
		// and must leave Bea's persona purged just like the live store.
		const entries = await workspace.journal.read();
		const replayedStore = new MemoryAdapter();
		const { report } = await replayKernel(entries, {
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			identity: PROVIDER,
			membership: {
				mode: 'provider',
				members: new Map<string, MemberRoleV1>([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd-2',
			},
			store: replayedStore,
		});
		expect(report.diverged, JSON.stringify(report.entries)).toBe(false);
		expect(deleteSpy).toHaveBeenCalledTimes(1);
		expect(await replayedStore.get('persona', personaId)).toBeNull();
	});

	it('purges local data and replays cleanly on ACCOUNT_CLEANUP_PENDING (#26)', async () => {
		const auth = withMockCapabilities(new MockAuthAdapter());
		const membersMap = new Map<string, MemberRoleV1>([
			[OLU, 'owner'],
			[BEA, 'member'],
		]);
		const refreshSpy = vi.spyOn(auth, 'refresh');
		const deleteSpy = vi.fn(async () => {
			membersMap.delete(BEA);
			await auth.signOut();
			throw Object.assign(
				new Error('Account deleted at provider; workspace cleanup pending retry'),
				{ code: 'ACCOUNT_CLEANUP_PENDING', status: 503 }
			);
		});
		const accountCapability: LoamAccountAccessV1 = {
			get: async () => ({
				id: BEA,
				email: 'bea@example.com',
				name: 'Bea',
				image: null,
				organizations: [
					{ id: 'org_acme', slug: 'acme', name: 'Acme', role: 'member', bound: true },
				],
				workspace: { member: true, role: 'member', owner: false },
				methods: ['passkey'],
				recovery: 'none',
				recoveredAt: null,
			}),
			update: async () => {},
			members: async () => ({ people: [], total: 0 }),
			invitations: async () => [],
			deleteAccount: deleteSpy,
		};
		Object.assign(auth, { account: accountCapability });
		const backing = new Map<string, string>();
		const syncStorage: PagehideSyncStorageV1 = {
			get length() {
				return backing.size;
			},
			key: (i) => [...backing.keys()][i] ?? null,
			getItem: (k) => backing.get(k) ?? null,
			setItem: (k, v) => {
				backing.set(k, v);
			},
			removeItem: (k) => {
				backing.delete(k);
			},
		};
		const workspace = await createScopedWorkspace({
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			auth,
			identity: PROVIDER,
			membership: { mode: 'provider', members: membersMap, digest: 'd-26' },
			empty: true,
		});
		kernels.push(workspace.kernel);

		// Also verify direct executeAccountDelete clears staged saves and refreshes auth on 503 ACCOUNT_CLEANUP_PENDING.
		const directStore = new MemoryAdapter();
		await directStore.create('persona', {
			id: 'per_direct',
			workspace: 'acme',
			person: BEA,
			title: 'Direct Persona',
		});
		const saves = createPagehideSaves({
			store: directStore,
			syncStorage,
			syncPrefix: 'loam.editor-pagehide-save:test26:',
			workspace: () => 'acme',
			provider: true,
			person: () => BEA,
			disabled: false,
			documents: {
				instance: async () => undefined,
				chained: () => undefined,
				after: async () => {},
				serial: async (_doc: string, run: () => Promise<unknown>) => run(),
			} as never,
			apps: () => ({ summaries: () => [], owners: new Map() }) as never,
			runNow: async () => ({ success: true, data: {} }),
			now: () => 1000,
			reportError: () => {},
		});
		syncStorage.setItem(
			'loam.editor-pagehide-save:test26:acme~bea~doc1',
			JSON.stringify({
				id: 'acme~bea~doc1',
				workspace: 'acme',
				scope: { workspace: 'acme' },
				person: BEA,
				document: 'doc1',
				instance: 'memo',
				command: 'memo-save',
				input: { text: 'secret draft' },
				stagedAt: 1000,
			})
		);
		expect(backing.size).toBe(1);
		const directRefresh = vi.fn(async () => undefined);
		const directRes = await executeAccountDelete({
			held: {
				...accountCapability,
				deleteAccount: async () => {
					throw Object.assign(new Error('cleanup pending'), {
						code: 'ACCOUNT_CLEANUP_PENDING',
						status: 503,
					});
				},
			},
			auth: { ...auth, refresh: directRefresh } as unknown as AuthAdapter,
			person: BEA,
			workspace: 'acme',
			hosted: true,
			store: directStore,
			clearStagedSaves: (who) => saves.purge?.(who) ?? Promise.resolve(),
		});
		expect(directRes).toEqual({ deleted: true, cleanupPending: true });
		expect(await directStore.get('persona', 'per_direct')).toBeNull();
		expect(backing.size).toBe(0);
		expect(directRefresh).toHaveBeenCalledTimes(1);

		// End-to-end command + replay verification.
		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: 'x',
		});
		const createdPersona = await workspace.kernel.call<{ id: string }>('persona-create', {
			title: 'Pending Cleanup Persona',
		});
		expect(createdPersona.success, JSON.stringify(createdPersona.error)).toBe(true);
		const personaId = createdPersona.data?.id as string;

		const del = await workspace.kernel.call<{ deleted: true; cleanupPending?: true }>(
			'account-delete',
			{}
		);
		expect(del.success, JSON.stringify(del.error)).toBe(true);
		expect(del.data).toEqual({ deleted: true, cleanupPending: true });
		expect(del.warnings?.some((w) => w.code === 'ACCOUNT_CLEANUP_PENDING')).toBe(true);
		expect(await workspace.store.get('persona', personaId)).toBeNull();
		expect(refreshSpy).toHaveBeenCalled();

		const entries = await workspace.journal.read();
		const replayedStore = new MemoryAdapter();
		const { report } = await replayKernel(entries, {
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			identity: PROVIDER,
			membership: {
				mode: 'provider',
				members: new Map<string, MemberRoleV1>([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd-26',
			},
			store: replayedStore,
		});
		expect(report.diverged, JSON.stringify(report.entries)).toBe(false);
		expect(deleteSpy).toHaveBeenCalledTimes(1);
		expect(await replayedStore.get('persona', personaId)).toBeNull();
	});
});
