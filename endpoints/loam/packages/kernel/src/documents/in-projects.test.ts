/**
 * Where a document is made (#5769; documents specification, 2.1): in a project, unless its type says that its documents
 * belong to the workspace. The `probe` type as most apps declare one, with no levels of its own.
 */

import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { scopedPackages } from '../scope/fixtures.js';
import type { ScopeV1 } from '../scope/records.js';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
	PROBE_DOCUMENTS_MANIFEST,
	replayKernel,
	type ScopedWorkspaceOptions,
} from '../testing.js';
import { PROBE_DOCUMENTS_DEFINITION } from '../testing-documents.js';
import { createFixturePorts } from '../testing-probe.js';
import type { LoamKernel } from '../types.js';
import { buildDocumentTypes } from './document-types.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

/** The fixture's manifest, whose `probe` says nothing of its levels. */
const plain = structuredClone(PROBE_DOCUMENTS_MANIFEST);
for (const type of (plain.ui?.documents ?? []) as Array<{ id: string; scope_levels?: string[] }>)
	if (type.id === 'probe') delete type.scope_levels;

async function workspaceOf(options: ScopedWorkspaceOptions = {}) {
	const workspace = await createScopedWorkspace({
		deployment: documentsDeployment(),
		ports: createFixturePorts({
			...scopedPackages(),
			'fixtures/probe/': { manifest: plain, definition: PROBE_DOCUMENTS_DEFINITION },
		}),
		agentsAct: true,
		...options,
	});
	kernels.push(workspace.kernel);
	return workspace;
}

const REFUSED = {
	code: 'DOCUMENT_SCOPE_UNSUPPORTED',
	message: 'A Probe note belongs in a project',
	suggestion:
		"Run it in a project. Small things go in 'one-offs', which project-create makes if there is none",
};

describe('a document is made in a project', () => {
	it('reads where a type is made from the type, then from its app', () => {
		const levels = (app: string[] | undefined, own?: string[]) => {
			const manifest = structuredClone(plain) as typeof plain & { app?: object };
			manifest.app = app ? { scope_levels: app as never } : {};
			Object.assign(manifest.ui?.documents?.[0] as object, own ? { scope_levels: own } : {});
			const { types } = buildDocumentTypes([
				{ instance: 'probe', app: 'probe', kind: 'native', manifest },
			] as never);
			return types.get('probe')?.scopeLevels;
		};
		expect(levels(['workspace', 'project'])).toEqual(['project']);
		expect(levels(['project', 'workspace'])).toEqual(['project']);
		expect(levels(['project'])).toEqual(['project']);
		// Its own words come first, and an app that runs in no project has nowhere else.
		expect(levels(['workspace', 'project'], ['workspace', 'project'])).toEqual([
			'workspace',
			'project',
		]);
		expect(levels(['workspace', 'project'], ['workspace'])).toEqual(['workspace']);
		expect(levels(['workspace'])).toEqual(['workspace']);
		expect(levels(undefined)).toEqual(['workspace']);
	});

	it('refuses one made or imported outside a project, by a person or an agent, and says where it goes', async () => {
		const { kernel, scopes } = await workspaceOf();
		const envelope = {
			loam_document: 1,
			type: 'probe',
			content_version: 2,
			title: 'Kept',
			tags: [],
			content: { text: 'Hello' },
		};
		for (const [name, input] of [
			['document-create', { type: 'probe' }],
			['document-create', { type: 'probe', project: null }],
			['document-import', { type: 'probe', envelope }],
		] as const) {
			expect((await kernel.call(name, input)).error, name).toMatchObject(REFUSED);
			expect((await kernel.agent.call(name, input)).error, name).toMatchObject(REFUSED);
		}
		const listed = await kernel.call<{ total: number }>('document-list', { project: 'all' });
		expect(listed.data?.total).toBe(0);
		// The types of the level offer none, and all of them say where they are made.
		expect((await kernel.call<{ items: unknown[] }>('new-list')).data?.items).toEqual([]);
		const types = async (input: object) =>
			(await kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', input)).data?.types;
		expect(await types({})).toEqual([]);
		expect((await types({ all: true }))?.map(({ scopeLevels }) => scopeLevels)).toEqual([
			['project'],
			['project'],
		]);
		// In a project, as before; named by its slug from outside, as an agent does.
		const made = await kernel.call<DocumentRecordV1>(
			'document-create',
			{ type: 'probe' },
			{ scope: scopes.atlas }
		);
		expect(made.data?.scope).toEqual(scopes.atlas);
		const named = await kernel.agent.call('document-create', { type: 'probe', project: 'atlas' });
		expect((named.data as DocumentRecordV1).scope).toEqual(scopes.atlas);
	});

	it('gives an import into another project the scope of the call that fills it', async () => {
		const { kernel, scopes } = await workspaceOf();
		const content = { text: 'Hello' };
		const envelope = { loam_document: 1, type: 'probe', content_version: 2, content };
		const imported = await kernel.agent.call('document-import', {
			type: 'probe',
			envelope,
			project: 'atlas',
		});
		const { id, next } = imported.data as DocumentRecordV1 & {
			next: { command: string; input: object; scope: ScopeV1 };
		};
		expect(next.scope).toEqual(scopes.atlas);
		// Where the import was asked for, it is another project's document.
		expect((await kernel.agent.call(next.command, next.input)).error?.code).toBe('SCOPE_MISMATCH');
		const { scope } = next;
		expect((await kernel.agent.call(next.command, next.input, { scope })).error).toBeFalsy();
		const held = await kernel.call('probe-content-get', { document: id }, { scope });
		expect(held.data).toEqual({ content });
	});

	it('keeps one made outside a project before, and moves it into one for good', async () => {
		const store = new MemoryAdapter();
		const before = await workspaceOf({ store, ports: documentsPorts() });
		const record = (
			await before.kernel.call<DocumentRecordV1>('document-create', { type: 'probe' })
		).data as DocumentRecordV1;
		expect(record.scope).toEqual({ workspace: 'personal' });
		await before.kernel.dispose();

		const { scopes } = before;
		const { kernel } = await workspaceOf({ store, empty: true });
		const document = record.id;
		// It opens, reads, saves, goes to the trash and comes back, as ever.
		for (const [name, input] of [
			['document-open', { document }],
			['probe-content-set', { document, text: 'Still here' }],
			['document-rename', { document, title: 'Old note' }],
			['document-trash', { document }],
			['document-restore', { document }],
		] as const)
			expect((await kernel.call(name, input)).error, name).toBeFalsy();
		const moved = await kernel.call<DocumentRecordV1>('document-move', {
			document,
			project: 'atlas',
		});
		expect(moved.data?.scope).toEqual(scopes.atlas);
		// There is no way back to offer.
		expect(moved.undoCommand).toBeUndefined();
		const at = { scope: scopes.atlas };
		expect((await kernel.call('probe-content-get', { document }, at)).data).toEqual({
			content: { text: 'Still here' },
		});
		const back = { document, project: null };
		expect((await kernel.call('document-move', back, at)).error).toMatchObject(REFUSED);
		expect((await kernel.agent.call('document-move', back, at)).error).toMatchObject(REFUSED);
		// Between projects it is undone as before.
		const next = await kernel.call('document-move', { document, project: 'beacon' }, at);
		expect(next.undoCommand).toBe('document-move');
	});

	it('refuses document-create, document-move and document-import into a project restricted in another kernel (#6170)', async () => {
		const store = new MemoryAdapter();
		const windowA = await workspaceOf({ store });
		const windowB = await workspaceOf({ store, empty: true });
		await windowA.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'alice@example.com',
			password: 'x',
		});
		await windowB.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'bob@example.com',
			password: 'x',
		});
		const beaconDoc = (
			await windowA.kernel.call<DocumentRecordV1>(
				'document-create',
				{ type: 'probe', title: 'Beacon doc' },
				{ scope: windowA.scopes.beacon }
			)
		).data as DocumentRecordV1;
		expect(
			(
				await windowB.kernel.call('project-update', {
					project: 'atlas',
					access: { mode: 'restricted', members: ['mock-user-bob@example.com'] },
				})
			).error
		).toBeFalsy();

		expect(
			(await windowA.kernel.call('document-create', { type: 'probe', project: 'atlas' })).error
				?.code
		).toBe('PROJECT_NOT_FOUND');
		expect(
			(await windowA.kernel.call('document-move', { document: beaconDoc.id, project: 'atlas' }))
				.error?.code
		).toBe('PROJECT_NOT_FOUND');
		expect(
			(
				await windowA.kernel.call('document-import', {
					type: 'probe',
					project: 'atlas',
					envelope: {
						loam_document: 1,
						type: 'probe',
						content_version: 2,
						title: 'Imported',
						tags: [],
						content: { text: 'Blocked' },
					},
				})
			).error?.code
		).toBe('PROJECT_NOT_FOUND');
	});

	it('keeps a cached-archived project archived and replays cleanly when another kernel restores or renames it (#6170)', async () => {
		const store = new MemoryAdapter();
		const windowA = await createScopedWorkspace({
			store,
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		const windowB = await createScopedWorkspace({
			store,
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		kernels.push(windowA.kernel, windowB.kernel);

		const doc = (
			await windowA.kernel.call<DocumentRecordV1>(
				'document-create',
				{ type: 'probe', title: 'Archived doc' },
				{ scope: windowA.scopes.atlas }
			)
		).data as DocumentRecordV1;
		expect((await windowA.kernel.call('project-archive', { project: 'atlas' })).error).toBeFalsy();

		// Window B restores Atlas, renames it, and leaves it restored in the shared store.
		expect((await windowB.kernel.call('project-restore', { project: 'atlas' })).error).toBeFalsy();
		expect(
			(await windowB.kernel.call('project-update', { project: 'atlas', name: 'Atlas Restored' }))
				.error
		).toBeFalsy();

		// Narrow-only: Window A's cache still has Atlas archived, so writes refuse with PROJECT_ARCHIVED
		// using Window A's cached name and replay identically.
		const created = await windowA.kernel.call('document-create', {
			type: 'probe',
			project: 'atlas',
		});
		expect(created.error?.code).toBe('PROJECT_ARCHIVED');
		const renamed = await windowA.kernel.call(
			'document-rename',
			{ document: doc.id, title: 'Blocked rename' },
			{ scope: windowA.scopes.atlas }
		);
		expect(renamed.error?.code).toBe('PROJECT_ARCHIVED');

		const { report } = await replayKernel(await windowA.journal.read(), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(report.diverged).toBe(false);
		for (const entry of report.entries) expect(entry.status, entry.command).not.toBe('different');
	});
});
