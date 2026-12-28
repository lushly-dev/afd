/**
 * Document menus in the kernel (menus specification, sections 4, 5, 8 and 12; D245 to D249):
 * M-9 to M-18, M-23's code, per-caller journaling of `menu-list`, `menu-run`'s journal wrapper and
 * replay, `AT_CALL_SCOPE` for `workspace: false` agent members, experiment gating, and active-app
 * independence. Uses the synthetic `probe` document type so the kernel names no real app (D2).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1, ManifestV6 } from '@lushly-dev/loam-manifest';
import {
	type AppCallContextV1,
	defineApp,
	documentContentKey,
	type MenuEntryV1,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { journalsCommand } from '../journal-redact.js';
import { createKernelParts } from '../kernel.js';
import { scopedPackages } from '../scope/fixtures.js';
import {
	createFixedEnvironment,
	createScopedWorkspace,
	documentsDeployment,
	PROBE_DOCUMENTS_DEFINITION,
	PROBE_DOCUMENTS_MANIFEST,
	replayKernel,
	SCOPED_PROJECTS,
	type ScopedWorkspace,
} from '../testing.js';
import { createFixturePorts } from '../testing-probe.js';

const WORKSPACE = { workspace: 'personal' } as const;
const PERSON = 'mock-user-person@example.com';

const MENU_PROBE_MANIFEST: ManifestV6 = {
	...PROBE_DOCUMENTS_MANIFEST,
	manifest_version: 6,
	commands: [
		...(PROBE_DOCUMENTS_MANIFEST.commands ?? []),
		{
			name: 'probe-reset',
			title: 'Clear probe text',
			description: 'Clears the text of a probe document.',
			effects: ['store-write'],
			input_schema: {
				type: 'object',
				properties: { document: { type: 'string' } },
				required: ['document'],
				additionalProperties: false,
			},
		},
	],
	ui: {
		...PROBE_DOCUMENTS_MANIFEST.ui,
		documents: (PROBE_DOCUMENTS_MANIFEST.ui?.documents ?? []).map((doc) =>
			doc.id === 'probe'
				? {
						...doc,
						instance_commands: [...(doc.instance_commands ?? []), 'probe-reset'],
					}
				: doc
		),
		menus: [
			{
				place: 'document',
				command: 'probe-reset',
				label: 'Clear probe text',
			},
		],
	},
} as ManifestV6;

const MENU_PROBE_DEFINITION = defineApp({
	sdk: 1,
	handlers: {
		...PROBE_DOCUMENTS_DEFINITION.handlers,
		'probe-reset': (async (input: { document: string }, context: AppCallContextV1) => {
			await context.store?.put(documentContentKey(input.document), { text: '' });
			return success({ cleared: true, document: input.document });
		}) as never,
	},
});

const workspaces: ScopedWorkspace[] = [];

afterEach(async () => {
	await Promise.all(workspaces.splice(0).map((ws) => ws.kernel.dispose()));
});

async function seedWithProbeMenu(
	mutate?: (manifest: ManifestV6) => ManifestV6,
	options: { createDoc?: boolean } = {}
): Promise<{
	workspace: ScopedWorkspace;
	docId: string;
	ports: ReturnType<typeof createFixturePorts>;
}> {
	const manifest = mutate ? mutate(structuredClone(MENU_PROBE_MANIFEST)) : MENU_PROBE_MANIFEST;
	const ports = createFixturePorts({
		...scopedPackages(),
		'fixtures/probe/': {
			manifest,
			definition: MENU_PROBE_DEFINITION,
		},
	});
	const workspace = await createScopedWorkspace({
		deployment: documentsDeployment(),
		ports,
	});
	workspaces.push(workspace);
	// Activate a different app (`dual`) so every test proves active-app independence (D246).
	await workspace.kernel.call('app-open', { instance: 'dual' }, { scope: workspace.scopes.atlas });
	let docId = '';
	if (options.createDoc !== false) {
		const created = await workspace.kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Atlas probe' },
			{ scope: workspace.scopes.atlas }
		);
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		docId = created.data?.id as string;
	}
	return { workspace, docId, ports };
}

describe('menu-list and menu-run (docs/menus/spec.md)', () => {
	it('M-9 & M-23: returns [] when the app is disabled for the workspace, and menu-run fails with MENU_ENTRY_UNAVAILABLE', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu();
		const before = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(before.success).toBe(true);
		expect(before.data?.entries).toEqual([
			{
				id: 'probe:probe-reset',
				label: 'Clear probe text',
				command: 'probe-reset',
				instance: 'probe',
				app: 'Probe',
				input: { document: docId },
			},
		]);

		const disabled = await kernel.call('workspace-app-set', {
			instance: 'probe',
			enabled: false,
		});
		expect(disabled.success, JSON.stringify(disabled.error)).toBe(true);

		const listed = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(listed.success).toBe(true);
		expect(listed.data?.entries).toEqual([]);

		const ran = await kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(ran.success).toBe(false);
		expect(ran.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');
		expect(ran.error?.suggestion).toContain('Open the menu again');
	});

	it('M-10: honours `when = "!project"` and `when = "project"` against the call scope', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			ui: {
				...manifest.ui,
				menus: [
					{
						place: 'document',
						command: 'probe-reset',
						label: 'Clear workspace probe',
						when: '!project',
					},
				],
			},
		}));

		const inProject = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(inProject.data?.entries).toEqual([]);

		const created = await kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Workspace probe' },
			{ scope: WORKSPACE }
		);
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const wsDoc = created.data?.id as string;

		const inWorkspace = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: wsDoc },
			{ scope: WORKSPACE }
		);
		expect(inWorkspace.data?.entries).toHaveLength(1);
		expect(inWorkspace.data?.entries[0]?.label).toBe('Clear workspace probe');
	});

	it('M-11: refuses menu-list and menu-run outside the target scope with SCOPE_MISMATCH for person and agent', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu();
		for (const wrongScope of [WORKSPACE, scopes.beacon]) {
			const personList = await kernel.call(
				'menu-list',
				{ place: 'document', document: docId },
				{ scope: wrongScope }
			);
			expect(personList.error?.code).toBe('SCOPE_MISMATCH');
			expect(personList.error?.suggestion).toContain('scope-set');
			expect(personList.error?.suggestion).toContain('atlas');

			const personRun = await kernel.call(
				'menu-run',
				{ place: 'document', document: docId, entry: 'probe:probe-reset' },
				{ scope: wrongScope }
			);
			expect(personRun.error?.code).toBe('SCOPE_MISMATCH');
			expect(personRun.error?.suggestion).toContain('scope-set');

			const agentList = await kernel.agent.call(
				'menu-list',
				{ place: 'document', document: docId },
				{ scope: wrongScope }
			);
			expect(agentList.error?.code).toBe('SCOPE_MISMATCH');
			expect(agentList.error?.suggestion).toContain('document-get');
		}
	});

	it('M-12: returns the exact same DOCUMENT_NOT_FOUND bytes for a missing document and an inaccessible restricted project document', async () => {
		const {
			workspace: { kernel, scopes },
		} = await seedWithProbeMenu();
		// Citadel is restricted to someone@example.com; sign in as them to create a doc, then sign out.
		const signedIn = await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
		const secretDoc = await kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Private probe' },
			{ scope: scopes.citadel }
		);
		expect(secretDoc.success, JSON.stringify(secretDoc.error)).toBe(true);
		const secretDocId = secretDoc.data?.id as string;
		await kernel.call('auth-sign-out');

		const onMissing = await kernel.call(
			'menu-list',
			{ place: 'document', document: 'doc_missing000000001' },
			{ scope: WORKSPACE }
		);
		const onRestricted = await kernel.call(
			'menu-list',
			{ place: 'document', document: secretDocId },
			{ scope: WORKSPACE }
		);
		expect(onMissing.error?.code).toBe('DOCUMENT_NOT_FOUND');
		expect(onRestricted.error).toEqual(onMissing.error);

		const runMissing = await kernel.call(
			'menu-run',
			{ place: 'document', document: 'doc_missing000000001', entry: 'probe:probe-reset' },
			{ scope: WORKSPACE }
		);
		const runRestricted = await kernel.call(
			'menu-run',
			{ place: 'document', document: secretDocId, entry: 'probe:probe-reset' },
			{ scope: WORKSPACE }
		);
		expect(runMissing.error?.code).toBe('DOCUMENT_NOT_FOUND');
		expect(runRestricted.error).toEqual(runMissing.error);
	});

	it('allows a workspace:false installed agent member to call menu-list at its project scope (AT_CALL_SCOPE)', async () => {
		const store = new MemoryAdapter();
		const atlasProject = SCOPED_PROJECTS.find((p) => p.slug === 'atlas');
		expect(atlasProject).toBeDefined();
		const atlasId = atlasProject?.id as string;
		await store.batch([
			...SCOPED_PROJECTS.map((record) => ({
				method: 'PUT' as const,
				path: `/project/${record.id}`,
				body: record,
			})),
			{
				method: 'PUT' as const,
				path: '/agent-member/agt_atlas_only0000000001',
				body: {
					id: 'agt_atlas_only0000000001',
					workspace: 'personal',
					kind: 'installed',
					name: 'Atlas helper',
					sponsor: PERSON,
					installedBy: PERSON,
					access: { workspace: false, projects: [atlasId] },
					guidance: 'Atlas project only.',
					status: 'active',
					createdAt: 4,
					updatedAt: 4,
					updatedBy: PERSON,
				},
			},
		]);
		const ports = createFixturePorts({
			...scopedPackages(),
			'fixtures/probe/': {
				manifest: MENU_PROBE_MANIFEST,
				definition: MENU_PROBE_DEFINITION,
			},
		});
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['passkey', 'password'],
			} as IdentityV1,
			membership: {
				mode: 'provider',
				members: new Map([[PERSON, 'owner']]),
				digest: 'd1',
			},
			deployment: documentsDeployment(),
			ports,
		});
		try {
			await parts.kernel.call('auth-sign-in', {
				method: 'credentials',
				email: 'person@example.com',
				password: 'x',
			});
			const atlasScope = { workspace: 'personal', project: atlasId };
			const created = await parts.kernel.call<{ id: string }>(
				'document-create',
				{ type: 'probe', title: 'Atlas probe' },
				{ scope: atlasScope }
			);
			expect(created.success, JSON.stringify(created.error)).toBe(true);
			const docId = created.data?.id as string;

			const inAtlas = await parts.registries.agent.execute(
				'menu-list',
				{ place: 'document', document: docId },
				{
					traceId: 'agt-menu-atlas',
					actor: { kind: 'agent', id: 'agt_atlas_only0000000001' },
					scope: atlasScope,
				} as never
			);
			expect(inAtlas.success, JSON.stringify(inAtlas.error)).toBe(true);
			expect((inAtlas.data as { entries: MenuEntryV1[] })?.entries).toHaveLength(1);

			const atWorkspace = await parts.registries.agent.execute(
				'menu-list',
				{ place: 'document', document: docId },
				{
					traceId: 'agt-menu-ws',
					actor: { kind: 'agent', id: 'agt_atlas_only0000000001' },
					scope: WORKSPACE,
				} as never
			);
			expect(atWorkspace.success).toBe(false);
			expect(atWorkspace.error?.code).toBe('PROJECT_NOT_FOUND');
		} finally {
			await parts.kernel.dispose();
		}
	});

	it('returns [] for a trashed document and MENU_ENTRY_UNAVAILABLE on menu-run', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu();
		const trashed = await kernel.call(
			'document-trash',
			{ document: docId },
			{ scope: scopes.atlas }
		);
		expect(trashed.success, JSON.stringify(trashed.error)).toBe(true);

		const listed = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(listed.success).toBe(true);
		expect(listed.data?.entries).toEqual([]);

		const ran = await kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(ran.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');
	});

	it('honours the app experiment gate (rule 4)', async () => {
		const {
			workspace: { kernel, scopes },
		} = await seedWithProbeMenu(
			(manifest) => ({
				...manifest,
				app: {
					...manifest.app,
					requires_experiment: 'probe.quick-reset',
				},
				ui: {
					...manifest.ui,
					experiments: [
						...(manifest.ui?.experiments ?? []),
						{
							id: 'quick-reset',
							title: 'Quick reset',
							changes: 'Gate probe behind an experiment.',
							stage: 'visible' as const,
							ends: '2027-06-01',
						},
					],
				},
			}),
			{ createDoc: false }
		);

		const enabled = await kernel.call('experiment-enable', {
			experiment: 'probe.quick-reset',
			audience: 'person',
		});
		expect(enabled.success, JSON.stringify(enabled.error)).toBe(true);
		const created = await kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Gated probe' },
			{ scope: scopes.atlas }
		);
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const docId = created.data?.id as string;

		const on = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(on.data?.entries).toHaveLength(1);

		const disabled = await kernel.call('experiment-disable', {
			experiment: 'probe.quick-reset',
			audience: 'person',
		});
		expect(disabled.success, JSON.stringify(disabled.error)).toBe(true);

		const off = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(off.data?.entries).toEqual([]);
	});

	it('M-13: returns [] for a document in an archived project and MENU_ENTRY_UNAVAILABLE on menu-run', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu();
		const archived = await kernel.call('project-archive', { project: scopes.atlas.project });
		expect(archived.success, JSON.stringify(archived.error)).toBe(true);

		const listed = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(listed.success).toBe(true);
		expect(listed.data?.entries).toEqual([]);

		const ran = await kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(ran.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');
	});

	it('M-14: agent reads menu-list with input, gets HUMAN_REQUIRED on menu-run before any read, and calls the command directly', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu();
		await kernel.call(
			'probe-content-set',
			{ document: docId, text: 'Draft text' },
			{ scope: scopes.atlas }
		);

		const listed = await kernel.agent.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(listed.success).toBe(true);
		const entry = listed.data?.entries[0] as MenuEntryV1;
		expect(entry).toMatchObject({
			command: 'probe-reset',
			input: { document: docId },
		});

		const refusedMissing = await kernel.agent.call(
			'menu-run',
			{ place: 'document', document: 'doc_doesnotexist001', entry: entry.id },
			{ scope: scopes.atlas }
		);
		expect(refusedMissing.error?.code).toBe('HUMAN_REQUIRED');

		const refused = await kernel.agent.call(
			'menu-run',
			{ place: 'document', document: docId, entry: entry.id },
			{ scope: scopes.atlas }
		);
		expect(refused.error?.code).toBe('HUMAN_REQUIRED');

		const granted = await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'probe',
			command: 'probe-reset',
			mode: 'act',
		});
		expect(granted.success, JSON.stringify(granted.error)).toBe(true);
		const direct = await kernel.agent.call(entry.command, entry.input, { scope: scopes.atlas });
		expect(direct.success, JSON.stringify(direct.error)).toBe(true);
	});

	it('M-15: hides commands with `expose.agent = false` from agent menu-list while showing them to a person', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			commands: (manifest.commands ?? []).map((command) =>
				command.name === 'probe-reset'
					? { ...command, expose: { ...command.expose, agent: false } }
					: command
			),
		}));

		const agentList = await kernel.agent.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(agentList.success).toBe(true);
		expect(agentList.data?.entries).toEqual([]);

		const personList = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(personList.success).toBe(true);
		expect(personList.data?.entries).toHaveLength(1);
	});

	it('M-16: app ports get CALL_NOT_GRANTED on menu-list and menu-run', async () => {
		const {
			workspace: { kernel },
			docId,
		} = await seedWithProbeMenu();
		const port = kernel.appPort('dual');
		const listRes = await port.call('menu-list', { place: 'document', document: docId });
		expect(listRes.error?.code).toBe('CALL_NOT_GRANTED');
		const runRes = await port.call('menu-run', {
			place: 'document',
			document: docId,
			entry: 'probe:probe-reset',
		});
		expect(runRes.error?.code).toBe('CALL_NOT_GRANTED');
	});

	it('M-17: opens a confirmation in the slot when the entry command declares confirm_prompt; Decline runs nothing and busy slot is OVERLAY_MODAL_BUSY', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			commands: (manifest.commands ?? []).map((command) =>
				command.name === 'probe-reset'
					? { ...command, confirm_prompt: 'Clear the text of this probe?' }
					: command
			),
		}));
		await kernel.call(
			'probe-content-set',
			{ document: docId, text: 'Keep me' },
			{ scope: scopes.atlas }
		);

		const heldModal = await kernel.call<{ overlayId: string }>('modal-open', {
			title: 'Busy slot',
			body: 'Holding the modal slot',
		});
		expect(heldModal.success, JSON.stringify(heldModal.error)).toBe(true);
		const busy = await kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(busy.error?.code).toBe('OVERLAY_MODAL_BUSY');
		await kernel.call('overlay-dismiss', {
			overlayId: heldModal.data?.overlayId,
			result: 'cancel',
		});

		const pending = kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		let overlayId: string | undefined;
		for (let i = 0; i < 40; i++) {
			const overlays = await kernel.call<{
				overlays: Array<{ overlayId: string; kind: string }>;
			}>('overlay-list');
			const prompt = overlays.data?.overlays.find((o) => o.kind === 'prompt');
			if (prompt) {
				overlayId = prompt.overlayId;
				break;
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(overlayId).toBeDefined();

		const dismissed = await kernel.call('overlay-dismiss', { overlayId, result: 'cancel' });
		expect(dismissed.success, JSON.stringify(dismissed.error)).toBe(true);
		const declined = await pending;
		expect(declined.success).toBe(false);
		expect(declined.error?.code).toBe('CONFIRMATION_DECLINED');

		const after = await kernel.call<{ content: { text: string } }>(
			'probe-content-get',
			{ document: docId },
			{ scope: scopes.atlas }
		);
		expect(after.data?.content?.text).toBe('Keep me');
	});

	it('M-18: omits menu-list and menu-run from the MCP surface', async () => {
		const parts = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
		});
		try {
			const names = parts.mcpOptions()?.commands.map((command) => command.name) ?? [];
			expect(names.length).toBeGreaterThan(0);
			expect(names).not.toContain('menu-list');
			expect(names).not.toContain('menu-run');
		} finally {
			await parts.kernel.dispose();
		}
	});

	it('journals menu-list per caller (off for shell, on for agent) and nests menu-run with clean replay', async () => {
		expect(journalsCommand('menu-list', { interface: 'palette' })).toBe(false);
		expect(journalsCommand('menu-list', { interface: 'agent' })).toBe(true);
		expect(journalsCommand('menu-list', { interface: 'mcp' })).toBe(true);
		expect(journalsCommand('menu-list', { caller: 'probe' })).toBe(true);

		const {
			workspace: { kernel, journal, scopes },
			docId,
			ports,
		} = await seedWithProbeMenu();

		await kernel.call(
			'probe-content-set',
			{ document: docId, text: 'Replay me' },
			{ scope: scopes.atlas }
		);

		const beforeEntries = await journal.read();
		await kernel.call('menu-list', { place: 'document', document: docId }, { scope: scopes.atlas });
		expect((await journal.read()).length).toBe(beforeEntries.length);

		await kernel.agent.call(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect((await journal.read()).some((e: JournalEntry) => e.command === 'menu-list')).toBe(true);

		const ran = await kernel.call<{ command: string; data: { cleared: boolean } }>(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(ran.success, JSON.stringify(ran.error)).toBe(true);
		expect(ran.data).toMatchObject({ command: 'probe-reset', data: { cleared: true } });

		// A read AFTER menu-run must observe the cleared text during replay too (#2119 parity).
		const after = await kernel.call<{ content: { text: string } }>(
			'probe-content-get',
			{ document: docId },
			{ scope: scopes.atlas }
		);
		expect(after.success, JSON.stringify(after.error)).toBe(true);
		expect(after.data?.content?.text).toBe('');

		const recorded = await journal.read();
		const runEntry = recorded.find((e: JournalEntry) => e.command === 'menu-run');
		const childEntry = recorded.find(
			(e: JournalEntry) => e.command === 'probe-reset' && e.context?.parent === runEntry?.traceId
		);
		expect(runEntry).toBeDefined();
		expect(childEntry).toBeDefined();

		const replayed = await replayKernel(recorded, {
			deployment: documentsDeployment(),
			ports,
		});
		expect(replayed.report.diverged).toBe(false);
	});

	it('M-9 (scope-level): returns [] and MENU_ENTRY_UNAVAILABLE when the app stays ready but cannot open at the document scope (proves check.opens)', async () => {
		const workspaceAndProjectPorts = createFixturePorts({
			...scopedPackages(),
			'fixtures/probe/': {
				manifest: MENU_PROBE_MANIFEST,
				definition: MENU_PROBE_DEFINITION,
			},
		});
		const projectOnlyManifest: ManifestV6 = {
			...MENU_PROBE_MANIFEST,
			app: { scope_levels: ['project'] },
			ui: {
				...MENU_PROBE_MANIFEST.ui,
				documents: (MENU_PROBE_MANIFEST.ui?.documents ?? []).map((doc) => ({
					...doc,
					scope_levels: ['project'] as const,
				})),
			},
		} as ManifestV6;
		const projectOnlyPorts = createFixturePorts({
			...scopedPackages(),
			'fixtures/probe/': {
				manifest: projectOnlyManifest,
				definition: MENU_PROBE_DEFINITION,
			},
		});
		const baseDeployment = documentsDeployment();
		const store = new MemoryAdapter();
		const wsSetup = await createScopedWorkspace({
			store,
			deployment: baseDeployment,
			ports: workspaceAndProjectPorts,
		});
		const created = await wsSetup.kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Workspace probe' },
			{ scope: WORKSPACE }
		);
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const wsDocId = created.data?.id as string;
		const beaconScope = wsSetup.scopes.beacon;
		await wsSetup.kernel.dispose();

		// Reopen the same store with `probe` narrowed to project scope: `probe` stays ready & registered,
		// so `check.opens(registered, WORKSPACE)` is the guard that suppresses workspace-level entries.
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: { ...baseDeployment, generation: 'documents-project-only' },
			ports: projectOnlyPorts,
		});
		try {
			const appsList = await parts.kernel.call<{
				apps: Array<{ instance: string; state: string; error?: unknown }>;
			}>('app-list');
			const probeApp = appsList.data?.apps.find((a) => a.instance === 'probe');
			expect(probeApp?.state, JSON.stringify(probeApp?.error)).toBe('ready');

			const wsList = await parts.kernel.call<{ entries: MenuEntryV1[] }>(
				'menu-list',
				{ place: 'document', document: wsDocId },
				{ scope: WORKSPACE }
			);
			expect(wsList.success).toBe(true);
			expect(wsList.data?.entries).toEqual([]);

			const wsRun = await parts.kernel.call(
				'menu-run',
				{ place: 'document', document: wsDocId, entry: 'probe:probe-reset' },
				{ scope: WORKSPACE }
			);
			expect(wsRun.success).toBe(false);
			expect(wsRun.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');

			// In Beacon (project scope), the same ready app still lists its entry.
			const beaconDoc = await parts.kernel.call<{ id: string }>(
				'document-create',
				{ type: 'probe', title: 'Beacon probe' },
				{ scope: beaconScope }
			);
			expect(beaconDoc.success, JSON.stringify(beaconDoc.error)).toBe(true);
			const beaconList = await parts.kernel.call<{ entries: MenuEntryV1[] }>(
				'menu-list',
				{ place: 'document', document: beaconDoc.data?.id },
				{ scope: beaconScope }
			);
			expect(beaconList.data?.entries).toHaveLength(1);
		} finally {
			await parts.kernel.dispose();
		}
	});

	it('supports an instance command shared across two document types on the second type directly and via menu-run', async () => {
		const {
			workspace: { kernel, scopes },
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			ui: {
				...manifest.ui,
				documents: (manifest.ui?.documents ?? []).map((doc) =>
					doc.id === 'probe-memo'
						? {
								...doc,
								instance_commands: [...(doc.instance_commands ?? []), 'probe-reset'],
							}
						: doc
				),
			},
		}));
		const created = await kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe-memo', title: 'Second type memo' },
			{ scope: scopes.atlas }
		);
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const memoId = created.data?.id as string;

		const direct = await kernel.call('probe-reset', { document: memoId }, { scope: scopes.atlas });
		expect(direct.success, JSON.stringify(direct.error)).toBe(true);

		const listed = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: memoId },
			{ scope: scopes.atlas }
		);
		expect(listed.data?.entries).toHaveLength(1);

		const viaMenu = await kernel.call(
			'menu-run',
			{ place: 'document', document: memoId, entry: 'probe:probe-reset' },
			{ scope: scopes.atlas }
		);
		expect(viaMenu.success, JSON.stringify(viaMenu.error)).toBe(true);
	});

	it('honours tool_meta.ui.visibility for agents and expose.palette=false for humans', async () => {
		const {
			workspace: { kernel, scopes },
			docId,
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			commands: (manifest.commands ?? []).map((command) =>
				command.name === 'probe-reset'
					? {
							...command,
							tool_meta: { ui: { visibility: ['app'] } },
						}
					: command
			),
		}));
		const agentList = await kernel.agent.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(agentList.data?.entries).toEqual([]);
		const personList = await kernel.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: scopes.atlas }
		);
		expect(personList.data?.entries).toHaveLength(1);

		const {
			workspace: { kernel: k2, scopes: s2 },
			docId: doc2,
		} = await seedWithProbeMenu((manifest) => ({
			...manifest,
			commands: (manifest.commands ?? []).map((command) =>
				command.name === 'probe-reset'
					? { ...command, expose: { ...command.expose, palette: false } }
					: command
			),
		}));
		const hiddenForHuman = await k2.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: doc2 },
			{ scope: s2.atlas }
		);
		expect(hiddenForHuman.data?.entries).toEqual([]);
		const runHidden = await k2.call(
			'menu-run',
			{ place: 'document', document: doc2, entry: 'probe:probe-reset' },
			{ scope: s2.atlas }
		);
		expect(runHidden.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');
	});

	it('marks stored-only archive on menu-list/menu-run as recorded so two-window journals replay cleanly', async () => {
		const sharedStore = new MemoryAdapter();
		const ports = createFixturePorts({
			...scopedPackages(),
			'fixtures/probe/': {
				manifest: MENU_PROBE_MANIFEST,
				definition: MENU_PROBE_DEFINITION,
			},
		});
		const wsA = await createScopedWorkspace({
			store: sharedStore,
			deployment: documentsDeployment(),
			ports,
		});
		workspaces.push(wsA);
		const created = await wsA.kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Shared archive doc' },
			{ scope: wsA.scopes.atlas }
		);
		const docId = created.data?.id as string;

		// Another window archives Atlas directly in the shared store while wsA's cache still thinks it is active.
		const raw = await sharedStore.get<Record<string, unknown>>(
			'project',
			wsA.scopes.atlas.project as string
		);
		expect(raw).toBeDefined();
		await sharedStore.batch([
			{
				method: 'PUT',
				path: `/project/${wsA.scopes.atlas.project as string}`,
				body: { ...raw, status: 'archived' },
			},
		]);

		// Agent menu-list is journaled and observes the stored-only archive -> marked replay: 'recorded'.
		const listed = await wsA.kernel.agent.call<{ entries: MenuEntryV1[] }>(
			'menu-list',
			{ place: 'document', document: docId },
			{ scope: wsA.scopes.atlas }
		);
		expect(listed.success).toBe(true);
		expect(listed.data?.entries).toEqual([]);

		const ran = await wsA.kernel.call(
			'menu-run',
			{ place: 'document', document: docId, entry: 'probe:probe-reset' },
			{ scope: wsA.scopes.atlas }
		);
		expect(ran.error?.code).toBe('MENU_ENTRY_UNAVAILABLE');

		const recorded = await wsA.journal.read();
		const replayed = await replayKernel(recorded, {
			deployment: documentsDeployment(),
			ports,
		});
		expect(replayed.report.diverged).toBe(false);
	});
});
