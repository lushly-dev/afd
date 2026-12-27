/**
 * #3577: shell resource validation runs before autonomy enforcement (phase 5 specification, 6.1's order),
 * matching how `scopeMiddleware` checks app commands: invalid, missing, restricted, out-of-scope, trashed,
 * archived, disabled or unlisted targets refuse directly without raising confirmations, storing suggestions
 * or counting `acted`/`suggested` in approval health, while preserving missing-vs-restricted indistinguishability.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { DocumentRecordV1, NotificationV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { p5Base, type SeededKernel } from '../../scenarios/seeds.js';
import { createEnforcement, SUGGESTION_TABLE } from '../copilot/enforce.js';
import { createKernel, createKernelParts } from '../kernel.js';
import { canOpen, disabledRefusal } from '../scope/main-state.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import type { LoamKernel } from '../types.js';
import { DOCUMENT_KIT } from './command-kit.js';
import { runShellPreflight } from './shell-preflight.js';

const disposers: Array<() => Promise<void>> = [];
const seeded: SeededKernel[] = [];

afterEach(async () => {
	for (const each of seeded.splice(0)) await each.dispose();
	for (const dispose of disposers.splice(0)) await dispose();
});

const data = <T>(result: CommandResult<unknown>): T => {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result.data as T;
};

const confirmationsOf = async (kernel: LoamKernel) =>
	data<{ notifications: NotificationV1[] }>(
		await kernel.call('notification-list', { kind: 'confirmation', body: true })
	).notifications;

const healthTotals = async (kernel: LoamKernel) =>
	data<{ totals: Record<string, number> }>(await kernel.call('approval-health-get', {})).totals;

async function setupLocal(
	extra: {
		deployment?: ReturnType<typeof documentsDeployment>;
		ports?: ReturnType<typeof documentsPorts>;
	} = {}
) {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	const deployment = extra.deployment ?? documentsDeployment();
	const ports = extra.ports ?? documentsPorts();
	const kernel = await createKernel({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		deployment,
		ports,
	});
	disposers.push(() => kernel.dispose());
	return { kernel, store, journal, deployment, ports };
}

const OWNER_ID = 'mock-user-owner@acme.example';
const MEMBER_ID = 'mock-user-member@acme.example';

async function setupProvider() {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	const membership = {
		mode: 'provider' as const,
		members: new Map<string, 'owner' | 'admin' | 'member'>([
			[OWNER_ID, 'owner'],
			[MEMBER_ID, 'member'],
		]),
		digest: 'd1',
	};
	const deployment = documentsDeployment();
	const ports = documentsPorts();
	const kernel = await createKernel({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] },
		membership,
		deployment,
		ports,
	});
	disposers.push(() => kernel.dispose());
	return { kernel, store, auth, journal };
}

const signIn = async (kernel: LoamKernel, email: string) =>
	data(await kernel.call('auth-sign-in', { method: 'credentials', email, password: 'pw' }));

describe('#3577: shell resource checks run before autonomy enforcement', () => {
	it('refuses document-rename, document-update and document-export on a document of another scope without asking or suggesting', async () => {
		const { kernel, store } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		const doc = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe',
				title: 'Atlas Note',
				project: atlas.id,
			})
		);

		// Workspace scope cannot rename/update a project document (`SCOPE_MISMATCH`): must refuse before `ask`.
		for (const [cmd, input] of [
			['document-rename', { document: doc.id, title: 'Renamed' }],
			['document-update', { document: doc.id, tags: ['x'] }],
		] as const) {
			const res = await kernel.agent.call(cmd, input);
			expect(res.success, cmd).toBe(false);
			expect(res.error?.code, cmd).toBe('SCOPE_MISMATCH');
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
		expect(await healthTotals(kernel)).toMatchObject({ asked: 0, acted: 0, suggested: 0 });

		// Under `suggest` mode, `document-export` and `document-rename` out of scope refuse without storing a suggestion.
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'suggest' });
		expect(
			(await kernel.agent.call('document-rename', { document: doc.id, title: 'X' })).error?.code
		).toBe('SCOPE_MISMATCH');
		expect((await kernel.agent.call('document-export', { document: doc.id })).error?.code).toBe(
			'SCOPE_MISMATCH'
		);
		expect((await store.list(SUGGESTION_TABLE)).data).toEqual([]);
		expect(await healthTotals(kernel)).toMatchObject({ asked: 0, acted: 0, suggested: 0 });

		// Under `act` mode, out-of-scope refusal must not count as `acted` in approval health.
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
		expect(
			(await kernel.agent.call('document-rename', { document: doc.id, title: 'X' })).error?.code
		).toBe('SCOPE_MISMATCH');
		expect(await healthTotals(kernel)).toMatchObject({ asked: 0, acted: 0, suggested: 0 });

		// Positive control: in the document's own scope under `ask`, `document-rename` still asks normally.
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' });
		const asked = await kernel.agent.call(
			'document-rename',
			{ document: doc.id, title: 'Valid Rename' },
			{ scope: { workspace: 'personal', project: atlas.id } }
		);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		expect(await confirmationsOf(kernel)).toHaveLength(1);
	});

	it('refuses missing and restricted projects identically with PROJECT_NOT_FOUND before autonomy enforcement', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		const secret = data<{ id: string }>(
			await kernel.call('project-create', {
				name: 'Secret',
				access: { mode: 'restricted', members: [OWNER_ID] },
			})
		);
		const secretDoc = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe',
				title: 'Classified',
				project: secret.id,
			})
		);
		const open = data<{ id: string }>(await kernel.call('project-create', { name: 'Open' }));
		const openDoc = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe',
				title: 'Public',
				project: open.id,
			})
		);

		// Sign in as non-member who cannot enter `secret`.
		await signIn(kernel, 'member@acme.example');

		// Project mutations: restricted vs missing produce byte-identical PROJECT_NOT_FOUND, zero confirmations.
		for (const [cmd, restrictedInput, missingInput] of [
			[
				'project-update',
				{ project: secret.id, name: 'Hacked' },
				{ project: 'prj_missing', name: 'Hacked' },
			],
			['project-archive', { project: secret.id }, { project: 'prj_missing' }],
			['project-restore', { project: secret.id }, { project: 'prj_missing' }],
		] as const) {
			const restrictedRes = await kernel.agent.call(cmd, restrictedInput);
			const missingRes = await kernel.agent.call(cmd, missingInput);
			expect(restrictedRes.error?.code, cmd).toBe('PROJECT_NOT_FOUND');
			expect(restrictedRes.error, cmd).toEqual(missingRes.error);
		}

		// Document commands targeting a restricted document or restricted project: identical refusal, zero confirmations.
		for (const [cmd, restrictedInput, missingInput, expectedCode] of [
			[
				'document-rename',
				{ document: secretDoc.id, title: 'X' },
				{ document: 'doc_missing00000', title: 'X' },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-update',
				{ document: secretDoc.id, tags: ['a'] },
				{ document: 'doc_missing00000', tags: ['a'] },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-trash',
				{ document: secretDoc.id },
				{ document: 'doc_missing00000' },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-restore',
				{ document: secretDoc.id },
				{ document: 'doc_missing00000' },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-move',
				{ document: secretDoc.id, project: open.id },
				{ document: 'doc_missing00000', project: open.id },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-move',
				{ document: openDoc.id, project: secret.id },
				{ document: openDoc.id, project: 'prj_missing' },
				'PROJECT_NOT_FOUND',
			],
			[
				'document-create',
				{ type: 'probe', project: secret.id },
				{ type: 'probe', project: 'prj_missing' },
				'PROJECT_NOT_FOUND',
			],
			[
				'document-link-add',
				{ from: openDoc.id, to: secretDoc.id },
				{ from: openDoc.id, to: 'doc_missing00000' },
				'DOCUMENT_NOT_FOUND',
			],
			[
				'document-link-add',
				{ from: secretDoc.id, to: openDoc.id },
				{ from: 'doc_missing00000', to: openDoc.id },
				'DOCUMENT_NOT_FOUND',
			],
		] as const) {
			const restrictedRes = await kernel.agent.call(cmd, restrictedInput);
			const missingRes = await kernel.agent.call(cmd, missingInput);
			expect(restrictedRes.error?.code, cmd).toBe(expectedCode);
			expect(restrictedRes.error, cmd).toEqual(missingRes.error);
		}

		// Reads under `suggest` cap also refuse missing/restricted without suggesting.
		data(await kernel.call('autonomy-set', { level: 'person', cap: 'suggest' }));
		// Positive control: a valid read on a visible project is caught by the `suggest` cap.
		expect((await kernel.agent.call('project-get', { project: open.id })).error?.code).toBe(
			'AUTONOMY_SUGGEST_ONLY'
		);
		for (const [cmd, restrictedInput, missingInput, expectedCode] of [
			['project-get', { project: secret.id }, { project: 'prj_missing' }, 'PROJECT_NOT_FOUND'],
			[
				'project-summary-get',
				{ project: secret.id },
				{ project: 'prj_missing' },
				'PROJECT_NOT_FOUND',
			],
			[
				'document-get',
				{ document: secretDoc.id },
				{ document: 'doc_missing00000' },
				'DOCUMENT_NOT_FOUND',
			],
			['document-list', { project: secret.id }, { project: 'prj_missing' }, 'PROJECT_NOT_FOUND'],
			[
				'document-link-list',
				{ document: secretDoc.id },
				{ document: 'doc_missing00000' },
				'DOCUMENT_NOT_FOUND',
			],
		] as const) {
			const restrictedRes = await kernel.agent.call(cmd, restrictedInput);
			const missingRes = await kernel.agent.call(cmd, missingInput);
			expect(restrictedRes.error?.code, cmd).toBe(expectedCode);
			expect(restrictedRes.error, cmd).toEqual(missingRes.error);
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('names an archived project as the agent did when it targets one', async () => {
		const { kernel } = await setupLocal();
		const beacon = data<{ id: string }>(await kernel.call('project-create', { name: 'Beacon' }));
		const create = { type: 'probe', title: 'Mine' };
		const doc = data<DocumentRecordV1>(await kernel.call('document-create', create));
		const envelope = { loam_document: 1, type: 'probe', content_version: 1, content: {} };
		await kernel.call('project-archive', { project: beacon.id });
		for (const [cmd, input] of [
			['document-create', create],
			['document-import', { type: 'probe', envelope }],
			['document-move', { document: doc.id }],
		] as const) {
			const refused = await kernel.agent.call(cmd, { ...input, project: beacon.id });
			expect(refused.error?.code, cmd).toBe('PROJECT_ARCHIVED');
			expect(refused.error?.suggestion, cmd).toContain(`{ project: "${beacon.id}" }`);
			expect(JSON.stringify(refused.error), cmd).not.toMatch(/beacon/i);
		}
	});

	it('refuses document-link-remove on missing or restricted-endpoint links without leaking trashed source', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		const secret = data<{ id: string }>(
			await kernel.call('project-create', {
				name: 'Vault',
				access: { mode: 'restricted', members: [OWNER_ID] },
			})
		);
		const secretDoc = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe',
				title: 'Vault Doc',
				project: secret.id,
			})
		);
		const openDoc = data<DocumentRecordV1>(
			await kernel.call('document-create', { type: 'probe', title: 'Open Doc' })
		);
		const link = data<{ id: string }>(
			await kernel.call('document-link-add', { from: openDoc.id, to: secretDoc.id })
		);
		// Trash `openDoc` while `secretDoc` stays restricted to `usr_owner`.
		await kernel.call('document-trash', { document: openDoc.id });

		await signIn(kernel, 'member@acme.example');
		const restrictedRes = await kernel.agent.call('document-link-remove', { link: link.id });
		const missingRes = await kernel.agent.call('document-link-remove', {
			link: 'lnk_missing00000',
		});
		// Must refuse DOCUMENT_NOT_FOUND (never DOCUMENT_TRASHED or CONFIRMATION_PENDING).
		expect(restrictedRes.error?.code).toBe('DOCUMENT_NOT_FOUND');
		expect(restrictedRes.error).toEqual(missingRes.error);
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('names no project of a linked document the person may not read, which the list leaves out', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		const vault = data<{ id: string }>(
			await kernel.call('project-create', {
				name: 'Vault',
				access: { mode: 'restricted', members: [OWNER_ID] },
			})
		).id;
		const make = async (title: string, project: string | null) =>
			data<DocumentRecordV1>(
				await kernel.call('document-create', { type: 'probe', title, project })
			).id;
		const from = await make('Open Doc', null);
		const to = await make('Vault Doc', vault);
		data(await kernel.call('document-link-add', { from, to }));
		data(await kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' }));
		await signIn(kernel, 'member@acme.example');
		const asked = await kernel.agent.call('document-link-list', { document: from });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const [card] = await confirmationsOf(kernel);
		expect(card?.confirmation?.asked?.targets).toEqual([null]);
		expect(JSON.stringify(card)).not.toMatch(new RegExp(`Vault|${vault}|${to}`));
	});

	it('refuses trashed documents, archived projects, unavailable types, unknown templates and disabled/unlisted apps without asking', async () => {
		const { kernel } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		const doc = data<DocumentRecordV1>(
			await kernel.call('document-create', { type: 'probe', title: 'Draft', project: atlas.id })
		);

		// Trash the document: mutations on it refuse DOCUMENT_TRASHED before asking.
		await kernel.call('document-trash', { document: doc.id });
		expect(
			(
				await kernel.agent.call(
					'document-rename',
					{ document: doc.id, title: 'Nope' },
					{ scope: { workspace: 'personal', project: atlas.id } }
				)
			).error?.code
		).toBe('DOCUMENT_TRASHED');
		expect(
			(await kernel.agent.call('document-move', { document: doc.id, project: null })).error?.code
		).toBe('DOCUMENT_TRASHED');
		await kernel.call('document-restore', { document: doc.id });

		// Archive the project: document mutations targeting it refuse PROJECT_ARCHIVED before asking.
		await kernel.call('project-archive', { project: atlas.id });
		expect(
			(await kernel.agent.call('document-create', { type: 'probe', project: atlas.id })).error?.code
		).toBe('PROJECT_ARCHIVED');
		expect((await kernel.agent.call('document-trash', { document: doc.id })).error?.code).toBe(
			'PROJECT_ARCHIVED'
		);
		expect(
			(
				await kernel.agent.call(
					'document-create',
					{ type: 'probe' },
					{ scope: { workspace: 'personal', project: atlas.id } }
				)
			).error?.code
		).toBe('PROJECT_ARCHIVED');
		await kernel.call('project-restore', { project: atlas.id });

		// Unknown type and unknown template refuse before asking.
		expect((await kernel.agent.call('document-create', { type: 'no-such-type' })).error?.code).toBe(
			'DOCUMENT_TYPE_UNAVAILABLE'
		);
		expect(
			(await kernel.agent.call('document-create', { type: 'probe', template: 'no-such-tpl' })).error
				?.code
		).toBe('DOCUMENT_TEMPLATE_UNKNOWN');

		// Disabled app refuses APP_DISABLED before asking.
		await kernel.call('workspace-app-set', { instance: 'probe', enabled: false });
		expect((await kernel.agent.call('document-create', { type: 'probe' })).error?.code).toBe(
			'DOCUMENT_TYPE_UNAVAILABLE'
		);
		await kernel.call('workspace-app-set', { instance: 'probe', enabled: true });

		// Unknown mounted instance refuses APP_NOT_FOUND before asking.
		expect(
			(await kernel.agent.call('app-instance-refresh', { instance: 'no-such-mount' })).error?.code
		).toBe('APP_NOT_FOUND');

		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('refuses document-create, document-move and document-export on unsupported scope level or missing export_command without asking', async () => {
		const { kernel } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		const memo = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe-memo',
				title: 'Project Memo',
				project: atlas.id,
			})
		);

		// `probe-memo` is project-only (`scope_levels: ['project']`), so workspace create and move-to-workspace refuse before asking.
		expect((await kernel.agent.call('document-create', { type: 'probe-memo' })).error?.code).toBe(
			'DOCUMENT_SCOPE_UNSUPPORTED'
		);
		expect(
			(await kernel.agent.call('document-move', { document: memo.id, project: null })).error?.code
		).toBe('DOCUMENT_SCOPE_UNSUPPORTED');

		// `probe-memo` declares no `export_command`: under `ask`, `document-export` refuses before asking.
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' });
		expect(
			(
				await kernel.agent.call(
					'document-export',
					{ document: memo.id },
					{ scope: { workspace: 'personal', project: atlas.id } }
				)
			).error?.code
		).toBe('DOCUMENT_EXPORT_UNAVAILABLE');
		expect(await confirmationsOf(kernel)).toEqual([]);

		// Positive control: creating `probe-memo` in `atlas` raises CONFIRMATION_PENDING.
		const asked = await kernel.agent.call('document-create', {
			type: 'probe-memo',
			title: 'Allowed Memo',
			project: atlas.id,
		});
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
	});

	it('refuses shell-open and notification-read/-archive invalid targets before autonomy enforcement', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel } = made;
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'shell-open',
			mode: 'ask',
		});

		// Wrong workspace, missing project, missing document, non-mounted mounted-ui, missing confirmation.
		for (const [target, code] of [
			[
				{ kind: 'section', section: 'projects', scope: { workspace: 'other-ws' } },
				'SCOPE_MISMATCH',
			],
			[
				{ kind: 'project', project: 'prj_missing', scope: { workspace: 'personal' } },
				'PROJECT_NOT_FOUND',
			],
			[
				{
					kind: 'document',
					document: 'doc_missing00000',
					scope: { workspace: 'personal' },
				},
				'DOCUMENT_NOT_FOUND',
			],
			[
				{
					kind: 'mounted-ui',
					instance: 'not-a-mount',
					uri: 'ui://view/main',
					scope: { workspace: 'personal' },
				},
				'APP_NOT_FOUND',
			],
			[
				{
					kind: 'confirmation',
					notification: 'ntf_0000000000000000',
					scope: { workspace: 'personal' },
				},
				'NOTIFICATION_NOT_FOUND',
			],
		] as const) {
			const res = await kernel.agent.call('shell-open', { target });
			expect(res.error?.code, JSON.stringify(target)).toBe(code);
		}

		// Disabled mounted instance refuses APP_DISABLED on both `app-instance-refresh` and `shell-open` mounted-ui.
		await kernel.call('workspace-app-set', { instance: 'mailfix', enabled: false });
		expect(
			(await kernel.agent.call('app-instance-refresh', { instance: 'mailfix' })).error?.code
		).toBe('APP_DISABLED');
		expect(
			(
				await kernel.agent.call('shell-open', {
					target: {
						kind: 'mounted-ui',
						instance: 'mailfix',
						uri: 'ui://mailfix/inbox',
						scope: { workspace: 'personal' },
					},
				})
			).error?.code
		).toBe('APP_DISABLED');
		await kernel.call('workspace-app-set', { instance: 'mailfix', enabled: true });

		// `notification-read` / `notification-archive` refuse missing notice and `{ all: false }` without asking.
		for (const cmd of ['notification-read', 'notification-archive'] as const) {
			expect(
				(await kernel.agent.call(cmd, { notification: 'ntf_0000000000000000' })).error?.code
			).toBe('NOTIFICATION_NOT_FOUND');
			expect((await kernel.agent.call(cmd, { all: false })).error?.code).toBe('VALIDATION_ERROR');
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('runs preflight inside nestedGate so a tainted nested call to an invalid target refuses without asking', async () => {
		let nextCalls = 0;
		const enforcement = createEnforcement({
			store: new MemoryAdapter(),
			workspace: 'ws',
			health: { bump: async () => undefined, read: async () => ({}) as never },
			resolve: async () => undefined,
			isMutation: () => true,
			isMounted: () => true,
			heldBy: () => undefined,
			preflight: () => ({
				success: false,
				error: {
					code: 'MOUNT_PROJECT_NOT_LISTED',
					message: 'This instance does not serve the project `other`',
					suggestion: 'Switch to a project this instance serves',
					retryable: false,
				},
			}),
			journaled: () => true,
			declares: () => false,
			exempt: () => false,
			handOff: async () => undefined,
			instanceOf: () => 'mount',
			taintOf: async () => ['mailfix'],
			labelsOf: () => 'whole',
			holdsHttp: () => false,
			personOf: () => 'usr_1',
			now: () => 0,
			decided: () => undefined,
			nestedRaised: () => undefined,
			enterable: () => true,
			letGo: () => {},
			projectNotFound: () => ({
				success: false,
				error: {
					code: 'PROJECT_NOT_FOUND',
					message: 'missing',
					suggestion: 'list',
					retryable: false,
				},
			}),
			kernelFailure: (code, message, suggestion) => ({
				success: false,
				error: { code, message, suggestion, retryable: false },
			}),
		});
		const call = {
			interface: 'apps',
			caller: 'probe',
			trace: { session: 'cps_0000000000000000', turn: 1, call: 'cpc_0001' },
		};
		const res = await enforcement.gate('mount-send', {}, call as never, async () => {
			nextCalls += 1;
			return { success: true };
		});
		expect(res.error?.code).toBe('MOUNT_PROJECT_NOT_LISTED');
		expect(nextCalls).toBe(0);
		expect((call as Record<symbol, unknown>)[Symbol.for('dev.loam/enforced')]).toBeUndefined();
	});

	it('refuses invalid project targets on a principal-gated server (hosted copilot and MCP) without creating sntf_* confirmations', async () => {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['password'],
			},
			gate: 'principal',
		});
		disposers.push(() => parts.kernel.dispose());

		const owner = parts.admitPrincipal?.({
			actor: { kind: 'human', id: 'usr_owner', label: 'Owner' },
			person: 'usr_owner',
			role: 'owner',
			digest: 'd1',
		});
		const memberCopilot = parts.admitPrincipal?.({
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: 'usr_member' },
			person: 'usr_member',
			role: 'member',
			copilot: true,
			digest: 'd1',
		});
		const agentId = 'agt_0123456789abcdefghij';
		const memberMcp = parts.admitPrincipal?.({
			actor: { kind: 'agent', id: agentId, onBehalfOf: 'usr_member' },
			person: 'usr_member',
			role: 'member',
			agent: {
				id: agentId,
				workspace: 'personal',
				kind: 'connected',
				name: 'MCP Client',
				sponsor: 'usr_member',
				installedBy: 'usr_member',
				access: { workspace: true, projects: 'sponsor' },
				status: 'active',
				createdAt: 0,
				updatedAt: 0,
				updatedBy: 'usr_member',
			},
			digest: 'd1',
		});
		if (!owner || !memberCopilot || !memberMcp || !parts.callAs || !parts.registries.mcp)
			throw new Error('missing server principal API');

		const secret = data<{ id: string }>(
			await parts.callAs(
				owner,
				'project-create',
				{ name: 'Board', access: { mode: 'restricted', members: ['usr_owner'] } },
				{ workspace: 'personal' }
			)
		);
		const shared = data<{ id: string }>(
			await parts.callAs(owner, 'project-create', { name: 'Shared' }, { workspace: 'personal' })
		);

		// 1. Hosted copilot (`interface: 'agent'`): restricted vs missing project refuses identically.
		const refused = await parts.callAs(
			memberCopilot,
			'project-archive',
			{ project: secret.id },
			{ workspace: 'personal' },
			{ copilotSession: 'cps_0000000000000001' }
		);
		expect(refused.error?.code).toBe('PROJECT_NOT_FOUND');

		const missing = await parts.callAs(
			memberCopilot,
			'project-archive',
			{ project: 'prj_missing' },
			{ workspace: 'personal' },
			{ copilotSession: 'cps_0000000000000001' }
		);
		expect(missing.error).toEqual(refused.error);

		// 2. Hosted MCP (`interface: 'mcp'`): connected agent targeting restricted vs missing project
		// refuses identically without raising a server confirmation (`sntf_*`).
		const mcpRefused = await parts.registries.mcp.execute(
			'project-archive',
			{ project: secret.id },
			{
				traceId: 'mcp-preflight-1',
				scope: { workspace: 'personal' },
				principal: memberMcp,
			} as never
		);
		expect(mcpRefused.error?.code).toBe('PROJECT_NOT_FOUND');
		const mcpMissing = await parts.registries.mcp.execute(
			'project-archive',
			{ project: 'prj_missing' },
			{
				traceId: 'mcp-preflight-2',
				scope: { workspace: 'personal' },
				principal: memberMcp,
			} as never
		);
		expect(mcpMissing.error).toEqual(mcpRefused.error);

		// Zero server confirmations (`sntf_*`) stored from invalid copilot or MCP calls.
		const rowsBefore = (await store.list<NotificationV1>('notification')).data;
		expect(rowsBefore).toEqual([]);

		// Positive control: valid MCP call to a visible project raises a confirmation normally.
		const mcpValid = await parts.registries.mcp.execute('project-archive', { project: shared.id }, {
			traceId: 'mcp-preflight-3',
			scope: { workspace: 'personal' },
			principal: memberMcp,
		} as never);
		expect(mcpValid.error?.code).toBe('CONFIRMATION_PENDING');
	});

	it('hosted browser deferredToServer skips local preflight on ask/act and runs local preflight on suggest before storing a suggestion', async () => {
		const store = new MemoryAdapter();
		let preflightCalls = 0;
		let nextCalls = 0;
		let resolvedMode: 'ask' | 'suggest' = 'suggest';
		const enforcement = createEnforcement({
			store,
			health: { bump: async () => undefined } as never,
			workspace: 'personal',
			instanceOf: () => undefined,
			holdsHttp: () => false,
			resolve: async () => ({
				mode: resolvedMode,
				chain: [{ id: 'default', mode: resolvedMode, as: 'mode' }],
			}),
			exempt: () => false,
			journaled: () => true,
			handOff: async () => undefined,
			preflight: async () => {
				preflightCalls += 1;
				return {
					success: false,
					error: {
						code: 'PROJECT_NOT_FOUND',
						message: 'missing',
						suggestion: 'list',
						retryable: false,
					},
				};
			},
			deferredToServer: () => true,
			isMutation: () => true,
			isMounted: () => false,
			labelsOf: () => 'whole',
			heldBy: () => undefined,
			declares: () => false,
			taintOf: async () => [],
			personOf: () => 'usr_member',
			now: () => 1_000,
			decided: () => undefined,
			nestedRaised: () => undefined,
			enterable: () => true,
			letGo: () => {},
			projectNotFound: () => ({
				success: false,
				error: {
					code: 'PROJECT_NOT_FOUND',
					message: 'missing',
					suggestion: 'list',
					retryable: false,
				},
			}),
			kernelFailure: (code, message, suggestion) => ({
				success: false,
				error: { code, message, suggestion, retryable: false },
			}),
		});

		// 1. In `suggest` mode on a deferred browser call, local preflight runs and blocks suggestion storage.
		const suggestRes = await enforcement.gate(
			'project-archive',
			{ project: 'prj_missing' },
			{
				interface: 'agent',
				actor: { kind: 'agent', id: 'copilot' },
				trace: { session: 'cps_0000000000000002', turn: 1, call: 'cpc_0001' },
			} as never,
			async () => {
				nextCalls += 1;
				return { success: true };
			}
		);
		expect(suggestRes.error?.code).toBe('PROJECT_NOT_FOUND');
		expect(preflightCalls).toBe(1);
		expect(nextCalls).toBe(0);
		expect((await store.list(SUGGESTION_TABLE)).data).toEqual([]);

		// 2. In `ask` mode on a deferred browser call, local preflight is skipped so the server decides.
		resolvedMode = 'ask';
		const askRes = await enforcement.gate(
			'project-archive',
			{ project: 'prj_missing' },
			{
				interface: 'agent',
				actor: { kind: 'agent', id: 'copilot' },
				trace: { session: 'cps_0000000000000002', turn: 1, call: 'cpc_0002' },
			} as never,
			async () => {
				nextCalls += 1;
				return { success: true };
			}
		);
		expect(askRes.success).toBe(true);
		expect(preflightCalls).toBe(1);
		expect(nextCalls).toBe(1);
	});

	it('replays journals containing shell preflight refusals and valid confirmed calls without divergence', async () => {
		const { kernel, journal, deployment, ports } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		const doc = data<DocumentRecordV1>(
			await kernel.call('document-create', { type: 'probe', title: 'Original', project: atlas.id })
		);

		// 1. Preflight refusal (document in project scope called from workspace scope).
		const refused = await kernel.agent.call('document-rename', {
			document: doc.id,
			title: 'Out Of Scope',
		});
		expect(refused.error?.code).toBe('SCOPE_MISMATCH');

		// 2. Valid call in the document's scope raises confirmation and succeeds when confirmed.
		const asked = await kernel.agent.call(
			'document-rename',
			{ document: doc.id, title: 'Renamed' },
			{ scope: { workspace: 'personal', project: atlas.id } }
		);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const id = (asked.error?.details as { notification?: string } | undefined)?.notification;
		expect(id).toBeTruthy();
		const confirmed = await kernel.call('notification-act', {
			notification: id,
			answer: 'confirm',
		});
		expect(data<{ state: string }>(confirmed).state).toBe('confirmed');

		const entries = await journal.read();
		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it('refuses document-import invalid envelope, type mismatch, version, archived/missing project and unsupported scope without asking', async () => {
		const { kernel } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		await kernel.call('project-archive', { project: atlas.id });

		// Invalid envelope shape refuses VALIDATION_ERROR without asking.
		expect(
			(await kernel.agent.call('document-import', { type: 'probe', envelope: { bad: true } })).error
				?.code
		).toBe('VALIDATION_ERROR');
		// Valid envelope naming a missing project refuses PROJECT_NOT_FOUND without asking.
		const validEnvelope = {
			loam_document: 1,
			type: 'probe',
			content_version: 1,
			title: 'Imported',
			tags: [],
			content: { text: 'hello' },
		};
		expect(
			(
				await kernel.agent.call('document-import', {
					type: 'probe',
					envelope: validEnvelope,
					project: 'prj_missing',
				})
			).error?.code
		).toBe('PROJECT_NOT_FOUND');
		// Mismatched envelope type refuses DOCUMENT_TYPE_MISMATCH without asking.
		expect(
			(
				await kernel.agent.call('document-import', {
					type: 'probe',
					envelope: { ...validEnvelope, type: 'other' },
				})
			).error?.code
		).toBe('DOCUMENT_TYPE_MISMATCH');
		// Newer content_version refuses DOCUMENT_IMPORT_VERSION_NEWER without asking.
		expect(
			(
				await kernel.agent.call('document-import', {
					type: 'probe',
					envelope: { ...validEnvelope, content_version: 99 },
				})
			).error?.code
		).toBe('DOCUMENT_IMPORT_VERSION_NEWER');
		// Archived target project refuses PROJECT_ARCHIVED without asking.
		expect(
			(
				await kernel.agent.call('document-import', {
					type: 'probe',
					envelope: validEnvelope,
					project: atlas.id,
				})
			).error?.code
		).toBe('PROJECT_ARCHIVED');
		// Type without import_command refuses DOCUMENT_IMPORT_UNAVAILABLE without asking.
		expect(
			(
				await kernel.agent.call('document-import', {
					type: 'probe-memo',
					envelope: { ...validEnvelope, type: 'probe-memo' },
				})
			).error?.code
		).toBe('DOCUMENT_IMPORT_UNAVAILABLE');
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('refuses shell-open on a mounted project the instance does not serve without asking', async () => {
		const made = await p5Base({ provider: true, mailfixEntry: { projects: ['atlas'] } });
		seeded.push(made);
		const { kernel } = made;
		const atlas = data<{ id: string }>(await kernel.call('project-get', { project: 'atlas' }));
		const other = data<{ id: string }>(await kernel.call('project-create', { name: 'Other' }));
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'shell-open',
			mode: 'ask',
		});

		// `mailfix` lists `projects: ['atlas']`: targeting `other` refuses SCOPE_PROJECT_REQUIRED without asking.
		const appRes = await kernel.agent.call('shell-open', {
			target: {
				kind: 'app',
				instance: 'mailfix',
				scope: { workspace: 'personal', project: other.id },
			},
		});
		expect(appRes.error?.code).toBe('SCOPE_PROJECT_REQUIRED');

		const uiRes = await kernel.agent.call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'mailfix',
				uri: 'ui://mailfix/inbox',
				scope: { workspace: 'personal', project: other.id },
			},
		});
		expect(uiRes.error?.code).toBe('SCOPE_PROJECT_REQUIRED');
		expect(await confirmationsOf(kernel)).toEqual([]);

		// Positive control: targeting `atlas` (which `mailfix` serves) asks normally.
		const allowedRes = await kernel.agent.call('shell-open', {
			target: {
				kind: 'app',
				instance: 'mailfix',
				scope: { workspace: 'personal', project: atlas.id },
			},
		});
		expect(allowedRes.error?.code).toBe('CONFIRMATION_PENDING');
	});

	it('refuses notification-read/-archive on a notice owned by the member whose project later became restricted identically to a missing notice', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		const secret = data<{ id: string }>(
			await kernel.call('project-create', {
				name: 'Restricted',
				access: { mode: 'restricted', members: [OWNER_ID, MEMBER_ID] },
			})
		);
		// Member pushes a notice they own inside `secret` while still a member.
		await signIn(kernel, 'member@acme.example');
		const pushed = data<{ notification: { id: string } }>(
			await kernel.call(
				'notification-push',
				{ title: 'Member secret notice', body: 'Private' },
				{ scope: { workspace: 'personal', project: secret.id } }
			)
		);
		// Owner removes member from `secret`, so the notice is still owned by `member` but unreadable.
		await signIn(kernel, 'owner@acme.example');
		data(
			await kernel.call('project-update', {
				project: secret.id,
				access: { mode: 'restricted', members: [OWNER_ID] },
			})
		);

		await signIn(kernel, 'member@acme.example');
		for (const cmd of ['notification-read', 'notification-archive'] as const) {
			const restrictedRes = await kernel.agent.call(cmd, { notification: pushed.notification.id });
			const missingRes = await kernel.agent.call(cmd, { notification: 'ntf_0000000000000000' });
			expect(restrictedRes.error?.code, cmd).toBe('NOTIFICATION_NOT_FOUND');
			expect(
				{
					...missingRes.error,
					message: missingRes.error?.message.replace(
						'ntf_0000000000000000',
						pushed.notification.id
					),
				},
				cmd
			).toEqual(restrictedRes.error);
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('mirrors shell-open mounted-ui missing mountedView and refused state', async () => {
		const makeEnv = (opts: {
			hasMountedView: boolean;
			state: 'ready' | 'refused' | 'gated';
			opensIn?: boolean;
		}) => ({
			deps: {
				store: new MemoryAdapter(),
				scope: {
					workspace: { id: 'personal' },
					workspaceApps: { get: () => undefined },
					opensIn: () => opts.opensIn ?? true,
					project: () => ({ id: 'prj_atlas' }),
					allows: () => true,
				} as never,
				apps: () =>
					({
						mountedView: opts.hasMountedView ? async () => ({ success: true }) : undefined,
						summaries: () => [
							{
								instance: 'mailfix',
								kind: 'mounted',
								state: opts.state,
								scopeLevels: ['project'],
							},
						],
					}) as never,
			},
			documents: {} as never,
			kit: {
				docKit: DOCUMENT_KIT,
				canOpen,
				disabledRefusal,
				documentNotFound: () => ({
					success: false as const,
					error: {
						code: 'DOCUMENT_NOT_FOUND',
						message: 'missing',
						suggestion: 'list',
						retryable: false,
					},
				}),
				canOpenInboxTarget: async () => undefined,
			},
		});
		const input = {
			target: {
				kind: 'mounted-ui',
				instance: 'mailfix',
				uri: 'ui://mailfix/inbox',
				scope: { workspace: 'personal', project: 'prj_atlas' },
			},
		};
		const ctx = { actor: { kind: 'agent', id: 'copilot' } } as never;

		// 1. No mountedView configured -> VIEW_RESOURCE_UNAVAILABLE (matching shell-open.ts:386-390).
		const noHost = await runShellPreflight(
			'shell-open',
			input,
			ctx,
			makeEnv({ hasMountedView: false, state: 'ready' })
		);
		expect(noHost?.error?.code).toBe('VIEW_RESOURCE_UNAVAILABLE');

		// 2. Deployed mounted instance in `refused` state -> APP_NOT_FOUND (matching apps/index.ts:540).
		const refused = await runShellPreflight(
			'shell-open',
			input,
			ctx,
			makeEnv({ hasMountedView: true, state: 'refused' })
		);
		expect(refused?.error?.code).toBe('APP_NOT_FOUND');
	});

	it('takes the time once the notice is read, so a confirmation that ends meanwhile holds nothing back', async () => {
		const id = 'ntf_0000000000000001';
		for (const [end, code] of [
			[10, undefined],
			[11, 'HUMAN_REQUIRED'],
		] as const) {
			let now = 0;
			const store = {
				get: async () => {
					now = 10;
					return {
						id,
						person: 'local',
						workspace: 'personal',
						scope: { workspace: 'personal' },
						kind: 'confirmation',
						confirmation: { state: 'pending', expiresAt: end },
					};
				},
			};
			const answer = await runShellPreflight(
				'notification-read',
				{ notification: id },
				{
					actor: { kind: 'agent', id: 'copilot', onBehalfOf: 'local' },
					clock: { now: () => now },
				} as never,
				{
					deps: {
						store: store as never,
						scope: { workspace: { id: 'personal' }, allows: () => true } as never,
						apps: () => ({}) as never,
					},
					documents: { order: () => undefined } as never,
					kit: { docKit: DOCUMENT_KIT } as never,
				}
			);
			expect(answer?.error?.code, `ends at ${end}`).toBe(code);
		}
	});

	it('allows shell-open mounted-ui in gated state to match mountedView', async () => {
		const env = {
			deps: {
				store: new MemoryAdapter(),
				scope: {
					workspace: { id: 'personal' },
					workspaceApps: { get: () => undefined },
					opensIn: () => true,
					project: () => ({ id: 'prj_atlas' }),
					allows: () => true,
				} as never,
				apps: () =>
					({
						mountedView: async () => ({ success: true }),
						summaries: () => [
							{
								instance: 'mailfix',
								kind: 'mounted',
								state: 'gated',
								scopeLevels: ['project'],
							},
						],
					}) as never,
			},
			documents: {} as never,
			kit: {
				docKit: DOCUMENT_KIT,
				canOpen,
				disabledRefusal,
				documentNotFound: () => ({
					success: false as const,
					error: {
						code: 'DOCUMENT_NOT_FOUND',
						message: 'missing',
						suggestion: 'list',
						retryable: false,
					},
				}),
				canOpenInboxTarget: async () => undefined,
			},
		};
		const gated = await runShellPreflight(
			'shell-open',
			{
				target: {
					kind: 'mounted-ui',
					instance: 'mailfix',
					uri: 'ui://mailfix/inbox',
					scope: { workspace: 'personal', project: 'prj_atlas' },
				},
			},
			{ actor: { kind: 'agent', id: 'copilot' } } as never,
			env
		);
		expect(gated).toBeUndefined();
	});

	it('enforces shell-open caller checks for non-active app, active editorOwner and workspace-only app', async () => {
		const makeCallerEnv = (opts: {
			activeApp: string | null;
			editorOwner: string | null;
			scopeLevels: string[];
		}) => ({
			deps: {
				store: new MemoryAdapter(),
				scope: {
					workspace: { id: 'personal' },
					workspaceApps: { get: () => undefined },
					opensIn: () => true,
					project: () => ({ id: 'prj_atlas' }),
					allows: () => true,
				} as never,
				apps: () =>
					({
						port: () => ({ manifest: { app: { scope_levels: opts.scopeLevels } } }),
						summaries: () => [
							{
								instance: 'probe',
								kind: 'native',
								state: 'ready',
								scopeLevels: opts.scopeLevels,
							},
						],
					}) as never,
				state: { activeApp: () => opts.activeApp },
			},
			documents: {} as never,
			refs: { editorOwner: async () => opts.editorOwner },
			kit: {
				docKit: DOCUMENT_KIT,
				canOpen,
				disabledRefusal,
				documentNotFound: () => ({
					success: false as const,
					error: {
						code: 'DOCUMENT_NOT_FOUND',
						message: 'missing',
						suggestion: 'list',
						retryable: false,
					},
				}),
				canOpenInboxTarget: async () => undefined,
			},
		});
		const projectTarget = {
			target: {
				kind: 'project',
				project: 'prj_atlas',
				scope: { workspace: 'personal', project: 'prj_atlas' },
			},
		};
		const callerCtx = { caller: 'probe', actor: { kind: 'agent', id: 'copilot' } } as never;

		// 1. Neither active app nor active editor owner -> SHELL_OPEN_NOT_ACTIVE.
		const inactive = await runShellPreflight(
			'shell-open',
			projectTarget,
			callerCtx,
			makeCallerEnv({ activeApp: 'other', editorOwner: 'other', scopeLevels: ['project'] })
		);
		expect(inactive?.error?.code).toBe('SHELL_OPEN_NOT_ACTIVE');

		// 2. Active document editor owner passes T31 check even when another app is activeApp.
		const editorOk = await runShellPreflight(
			'shell-open',
			projectTarget,
			callerCtx,
			makeCallerEnv({ activeApp: 'other', editorOwner: 'probe', scopeLevels: ['project'] })
		);
		expect(editorOk).toBeUndefined();

		// 3. Workspace-only app caller opening a project target -> SCOPE_NOT_GRANTED.
		const wsOnly = await runShellPreflight(
			'shell-open',
			projectTarget,
			callerCtx,
			makeCallerEnv({ activeApp: 'probe', editorOwner: null, scopeLevels: ['workspace'] })
		);
		expect(wsOnly?.error?.code).toBe('SCOPE_NOT_GRANTED');
	});

	it('refuses project-create invalid/duplicate/restricted slugs and person setting-set/-reset unknown targets without asking', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		await kernel.call('project-create', { name: 'Public', slug: 'public-slug' });
		await kernel.call('project-create', {
			name: 'Hidden',
			slug: 'hidden-slug',
			access: { mode: 'restricted', members: [OWNER_ID] },
		});

		await signIn(kernel, 'member@acme.example');
		// project-create: empty name, invalid slug, and visible/restricted/reserved slug all refuse without asking.
		expect((await kernel.agent.call('project-create', { name: '   ' })).error?.code).toBe(
			'PROJECT_NAME_INVALID'
		);
		expect(
			(await kernel.agent.call('project-create', { name: 'Bad', slug: 'BAD SLUG!' })).error?.code
		).toBe('PROJECT_SLUG_INVALID');
		expect(
			(await kernel.agent.call('project-create', { name: 'Bad', customer: ' ' })).error?.code
		).toBe('PROJECT_CUSTOMER_INVALID');
		expect(
			(
				await kernel.agent.call('project-update', {
					project: 'public-slug',
					purpose: 'x'.repeat(281),
				})
			).error?.code
		).toBe('PROJECT_PURPOSE_INVALID');
		const visibleDup = await kernel.agent.call('project-create', {
			name: 'Again',
			slug: 'public-slug',
		});
		const hiddenDup = await kernel.agent.call('project-create', {
			name: 'Again',
			slug: 'hidden-slug',
		});
		const reservedDup = await kernel.agent.call('project-create', {
			name: 'All',
			slug: 'all',
		});
		expect(visibleDup.error?.code).toBe('PROJECT_SLUG_UNAVAILABLE');
		expect(hiddenDup.error).toEqual(visibleDup.error);
		expect(reservedDup.error).toEqual(visibleDup.error);

		// person-level setting-set/-reset: unknown section, unknown key, and own-command sections refuse without asking.
		expect(
			(
				await kernel.agent.call('setting-set', {
					section: 'no.such.section',
					key: 'x',
					value: 1,
					level: 'person',
				})
			).error?.code
		).toBe('SETTING_NOT_FOUND');
		expect(
			(
				await kernel.agent.call('setting-reset', {
					section: 'loam.appearance',
					key: 'noSuchKey',
					level: 'person',
				})
			).error?.code
		).toBe('SETTING_NOT_FOUND');
		expect(
			(
				await kernel.agent.call('setting-set', {
					section: 'loam.autonomy',
					key: 'cap',
					value: 'act',
					level: 'person',
				})
			).error?.code
		).toBe('SETTING_USE_AUTONOMY');
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('refuses run-list/-share and app-get/-command-list invalid targets before autonomy enforcement', async () => {
		const { kernel } = await setupProvider();
		await signIn(kernel, 'owner@acme.example');
		await kernel.call('project-create', { name: 'Public', slug: 'public-slug' });
		await kernel.call('project-create', {
			name: 'Hidden',
			slug: 'hidden-slug',
			access: { mode: 'restricted', members: [OWNER_ID] },
		});

		await signIn(kernel, 'member@acme.example');
		// run-share is human-only: refuses HUMAN_REQUIRED without asking.
		expect(
			(
				await kernel.agent.call('run-share', {
					run: 'run_0000000000000001',
					project: 'public-slug',
				})
			).error?.code
		).toBe('HUMAN_REQUIRED');

		// Under a real `suggest` cap, run-list (unjournaled), app-get and app-command-list refuse invalid targets before suggest.
		data(await kernel.call('autonomy-set', { level: 'person', cap: 'suggest' }));
		// Positive control: a valid `app-get` on a deployed app is caught by the `suggest` cap.
		expect((await kernel.agent.call('app-get', { instance: 'probe' })).error?.code).toBe(
			'AUTONOMY_SUGGEST_ONLY'
		);
		const runRestricted = await kernel.agent.call('run-list', { project: 'hidden-slug' });
		const runMissing = await kernel.agent.call('run-list', { project: 'no-such-project' });
		expect(runRestricted.error?.code).toBe('PROJECT_NOT_FOUND');
		expect(runMissing.error).toEqual(runRestricted.error);
		expect((await kernel.agent.call('run-list', { cursor: 'not-a-cursor' })).error?.code).toBe(
			'VALIDATION_ERROR'
		);
		expect((await kernel.agent.call('app-get', { instance: 'ghost' })).error?.code).toBe(
			'APP_NOT_FOUND'
		);
		expect((await kernel.agent.call('app-command-list', { instance: 'ghost' })).error?.code).toBe(
			'APP_NOT_FOUND'
		);
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('refuses person setting-set/-reset on workspace-only keys with SETTING_LEVEL_UNAVAILABLE without asking', async () => {
		const { kernel } = await setupLocal();
		for (const [cmd, input] of [
			['setting-set', { section: 'loam.documents', key: 'trashDays', value: 7, level: 'person' }],
			['setting-reset', { section: 'loam.documents', key: 'trashDays', level: 'person' }],
		] as const) {
			const agentRes = await kernel.agent.call(cmd, input);
			const humanRes = await kernel.call(cmd, input);
			expect(agentRes.error?.code, cmd).toBe('SETTING_LEVEL_UNAVAILABLE');
			expect(agentRes.error, cmd).toEqual(humanRes.error);
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('matches document handler refusal error objects byte-for-byte across all 9 document refusal codes', async () => {
		const { kernel } = await setupLocal();
		const atlas = data<{ id: string }>(await kernel.call('project-create', { name: 'Atlas' }));
		const memo = data<DocumentRecordV1>(
			await kernel.call('document-create', {
				type: 'probe-memo',
				title: 'Project Memo',
				project: atlas.id,
			})
		);
		const validEnvelope = {
			loam_document: 1,
			type: 'probe',
			content_version: 1,
			title: 'Imported',
			tags: [],
			content: { text: 'hello' },
		};
		const bigEnvelope = { ...validEnvelope, content: { text: 'x'.repeat(1_100_000) } };
		const cases: Array<{
			label: string;
			command: string;
			input: Record<string, unknown>;
			scope?: { workspace: string; project?: string };
			code: string;
		}> = [
			{
				label: 'DOCUMENT_TYPE_UNAVAILABLE',
				command: 'document-create',
				input: { type: 'ghost-type', title: 'X' },
				code: 'DOCUMENT_TYPE_UNAVAILABLE',
			},
			{
				label: 'DOCUMENT_SCOPE_UNSUPPORTED',
				command: 'document-create',
				input: { type: 'probe-memo', title: 'Workspace Memo', project: null },
				code: 'DOCUMENT_SCOPE_UNSUPPORTED',
			},
			{
				label: 'DOCUMENT_TEMPLATE_UNKNOWN',
				command: 'document-create',
				input: { type: 'probe', title: 'Bad Template', template: 'missing-tpl' },
				code: 'DOCUMENT_TEMPLATE_UNKNOWN',
			},
			{
				label: 'DOCUMENT_EXPORT_UNAVAILABLE',
				command: 'document-export',
				input: { document: memo.id },
				scope: { workspace: 'personal', project: atlas.id },
				code: 'DOCUMENT_EXPORT_UNAVAILABLE',
			},
			{
				label: 'DOCUMENT_CONTENT_TOO_LARGE',
				command: 'document-import',
				input: { type: 'probe', envelope: bigEnvelope },
				code: 'DOCUMENT_CONTENT_TOO_LARGE',
			},
			{
				label: 'VALIDATION_ERROR (import envelope)',
				command: 'document-import',
				input: { type: 'probe', envelope: { bad: true } },
				code: 'VALIDATION_ERROR',
			},
			{
				label: 'DOCUMENT_TYPE_MISMATCH',
				command: 'document-import',
				input: { type: 'probe', envelope: { ...validEnvelope, type: 'other' } },
				code: 'DOCUMENT_TYPE_MISMATCH',
			},
			{
				label: 'DOCUMENT_IMPORT_VERSION_NEWER',
				command: 'document-import',
				input: { type: 'probe', envelope: { ...validEnvelope, content_version: 99 } },
				code: 'DOCUMENT_IMPORT_VERSION_NEWER',
			},
			{
				label: 'DOCUMENT_IMPORT_UNAVAILABLE',
				command: 'document-import',
				input: { type: 'probe-memo', envelope: { ...validEnvelope, type: 'probe-memo' } },
				scope: { workspace: 'personal', project: atlas.id },
				code: 'DOCUMENT_IMPORT_UNAVAILABLE',
			},
		];

		for (const item of cases) {
			const preflightRes = await kernel.agent.call(
				item.command,
				item.input,
				item.scope ? { scope: item.scope } : undefined
			);
			const handlerRes = await kernel.call(
				item.command,
				item.input,
				item.scope ? { scope: item.scope } : undefined
			);
			expect(preflightRes.error?.code, item.label).toBe(item.code);
			expect(preflightRes.error, item.label).toEqual(handlerRes.error);
		}
		expect(await confirmationsOf(kernel)).toEqual([]);
	});

	it('keeps document-list and project-work-list results inside the projects every() checks for agent autonomy (#6170)', async () => {
		const { kernel: windowA, store, deployment, ports } = await setupLocal();
		const windowB = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports,
		});
		disposers.push(() => windowB.dispose());

		await windowA.call('autonomy-set', { level: 'workspace', mode: 'act' });

		// Window B creates a project with an `ask` autonomy rule and a document inside it.
		const gated = data<{ id: string }>(await windowB.call('project-create', { name: 'Gated' }));
		data(
			await windowB.call('autonomy-set', {
				level: 'project',
				project: gated.id,
				mode: 'ask',
			})
		);
		const gatedDoc = data<DocumentRecordV1>(
			await windowB.call('document-create', {
				type: 'probe',
				title: 'Gated note',
				project: gated.id,
			})
		);

		// Window A's cache does not hold `Gated`, so `every()` cannot supply it to the autonomy gate;
		// neither `document-list { project: 'all' }` nor `project-work-list` may return it without gating.
		const listed = data<{ documents: DocumentRecordV1[] }>(
			await windowA.agent.call('document-list', { project: 'all' })
		);
		expect(listed.documents.map((doc) => doc.id)).not.toContain(gatedDoc.id);

		const work = data<{ projects: Array<{ id: string }> }>(
			await windowA.agent.call('project-work-list', {})
		);
		expect(work.projects.map((project) => project.id)).not.toContain(gated.id);
	});
});
