/**
 * #882 (D82 amendment): apps creating and driving other plugins' documents under `[[calls]].documents`
 * and `ui.documents[].expose.apps`, routed through `appsCall` (`interface: 'apps'`), with zero-oracle
 * refusal, scope & recents confinement, nested/embed safety, inactive-caller confirmations (`ciface: 'apps'`),
 * L2 taint lowering, and `replayKernel` parity.
 */

import type { CommandResult, JournalEntry } from '@lushly-dev/afd-core';
import { callNotGranted } from '@lushly-dev/afd-core/internal/app-calls';
import type { ManifestV6, ProjectionV4 } from '@lushly-dev/loam-manifest';
import {
	type AppCallContextV1,
	type DocumentRecordV1,
	defineApp,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createCopilotParts } from '../copilot/commands.js';
import { APP_TAINT_TABLE, createTaint } from '../copilot/taint.js';
import { appWordsIn } from '../late/copilot-wiring.js';
import { TABLE as NOTIFICATION_TABLE } from '../settings/confirmation-parts.js';
import { createTestKernel, replayKernel } from '../testing.js';
import { PROBE_DOCUMENTS_DEFINITION, PROBE_DOCUMENTS_MANIFEST } from '../testing-documents.js';
import { createFixturePorts } from '../testing-probe.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import { documentCallGranted, documentExposeAllows } from './document-calls.js';

const ALL_ACTIONS = ['create', 'rename', 'update', 'move', 'trash', 'restore'] as const;

type ManifestDocExposeApps = NonNullable<
	NonNullable<NonNullable<ManifestV6['ui']>['documents']>[number]['expose']
>['apps'];
type ManifestCallDocuments = NonNullable<NonNullable<ManifestV6['calls']>[number]['documents']>;

interface FixtureOptions {
	probeExpose?: ManifestDocExposeApps;
	/** Whether a `probe` is made outside a project too; without it, as most types have it (#5769). */
	probeAnywhere?: boolean;
	memoExpose?: ManifestDocExposeApps;
	callerDocs?: ManifestCallDocuments;
	otherDocs?: ManifestCallDocuments;
	callerGrants?: Array<{ name: string; reason: string }>;
	callerScopeLevels?: ['workspace' | 'project', ...Array<'workspace' | 'project'>];
	callerKind?: 'native' | 'view';
	includeSecondCallee?: boolean;
}

const CALLER_DEF = defineApp({
	sdk: 1,
	handlers: {
		'driver-ping': async () => success({ ok: true }),
		'driver-nested': (async (
			input: { command: string; args?: Record<string, unknown> },
			context: AppCallContextV1
		) => success({ answer: await context.client.call(input.command, input.args ?? {}) })) as never,
	},
});

function buildFixture(options: FixtureOptions = {}) {
	const {
		probeExpose = true,
		probeAnywhere = true,
		memoExpose,
		callerDocs = [{ type: 'probe', actions: [...ALL_ACTIONS] }],
		otherDocs,
		callerGrants = [
			{ name: 'calls', reason: 'Drive probe documents' },
			{ name: 'documents', reason: 'Read documents' },
		],
		callerScopeLevels = ['workspace', 'project'],
		callerKind = 'native',
		includeSecondCallee = false,
	} = options;
	const hasProbeExpose = 'probeExpose' in options ? options.probeExpose : probeExpose;

	const probeManifest: ManifestV6 = {
		...PROBE_DOCUMENTS_MANIFEST,
		manifest_version: 4,
		ui: {
			...PROBE_DOCUMENTS_MANIFEST.ui,
			documents: (PROBE_DOCUMENTS_MANIFEST.ui?.documents ?? []).map((declared) => {
				const { scope_levels, ...unsaid } = declared;
				const doc = (probeAnywhere ? declared : unsaid) as typeof declared;
				if (doc.id === 'probe' && hasProbeExpose !== undefined) {
					return { ...doc, expose: { apps: hasProbeExpose } };
				}
				if (doc.id === 'probe-memo' && memoExpose !== undefined) {
					return { ...doc, expose: { apps: memoExpose } };
				}
				return doc;
			}),
		},
	};

	const driverManifest: ManifestV6 = {
		manifest_version: 4,
		protocol: 1,
		plugin: {
			id: 'driver',
			title: 'Driver',
			version: '1.0.0',
			description: 'Caller app driving probe documents.',
			kind: callerKind,
			domains: ['driver'],
		},
		...(callerKind === 'native'
			? { native: { entry: 'dist/native.js' } }
			: { view: { handlers: 'dist/handlers.html' } }),
		app: { scope_levels: callerScopeLevels },
		grants: callerGrants,
		...(callerDocs || otherDocs
			? {
					calls: [
						...(callerDocs ? [{ app: 'probe', documents: callerDocs }] : []),
						...(otherDocs ? [{ app: 'other', documents: otherDocs }] : []),
					],
				}
			: {}),
		commands: [
			{
				name: 'driver-ping',
				description: 'Ping',
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
			{
				name: 'driver-nested',
				description: 'Call a shell command from inside a handler',
				effects: ['inspect'],
				input_schema: {
					type: 'object',
					properties: {
						command: { type: 'string' },
						args: { type: 'object' },
					},
					required: ['command'],
					additionalProperties: false,
				},
			},
		],
		ui:
			callerKind === 'native'
				? { surfaces: { main: { element: 'driver-main' } } }
				: {
						resources: [{ uri: 'ui://driver/main', path: 'dist/main.html' }],
						surfaces: { main: { resource: 'ui://driver/main' } },
					},
	};

	const secondManifest: ManifestV6 = {
		manifest_version: 4,
		protocol: 1,
		plugin: {
			id: 'other',
			title: 'Other',
			version: '1.0.0',
			description: 'Second document plugin.',
			kind: 'native',
			domains: ['other'],
		},
		native: { entry: 'dist/native.js' },
		app: { scope_levels: ['workspace', 'project'] },
		grants: [{ name: 'store', reason: 'Store other docs' }],
		commands: [
			{
				name: 'other-get',
				description: 'Read other doc',
				effects: ['inspect'],
				input_schema: {
					type: 'object',
					properties: { document: { type: 'string' } },
					required: ['document'],
					additionalProperties: false,
				},
			},
		],
		ui: {
			documents: [
				{
					id: 'other',
					title: 'Other doc',
					scope_levels: ['workspace', 'project'],
					icon: 'system/document',
					content_schema: { type: 'object' },
					content_version: 1,
					instance_commands: ['other-get'],
					editor: { element: 'other-editor' },
					binding: {
						model: 'command',
						selection: 'none',
						locator: 'none',
						conflict: 'last-writer-wins',
					},
					templates: [{ id: 'blank', title: 'Blank other', content: {} }],
					expose: { apps: true },
				},
			],
		},
	};

	const deployment: ProjectionV4 = {
		deployment_version: 4,
		generation: 'doc-calls',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: 'https://sandbox.loam.test',
		apps: [
			{ instance: 'probe', app: 'probe', package: 'fixtures/probe/' },
			{ instance: 'driver', app: 'driver', package: 'fixtures/driver/' },
			...(includeSecondCallee
				? [{ instance: 'other', app: 'other', package: 'fixtures/other/' }]
				: []),
		],
	};

	const packages: Record<
		string,
		{ manifest: ManifestV6; definition?: unknown; files?: Record<string, string> }
	> = {
		'fixtures/probe/': {
			manifest: probeManifest,
			definition: PROBE_DOCUMENTS_DEFINITION,
		},
		'fixtures/driver/': {
			manifest: driverManifest,
			...(callerKind === 'native'
				? { definition: CALLER_DEF }
				: {
						files: {
							'dist/main.html': '<!doctype html><html><body>driver</body></html>',
							'dist/handlers.html': '<!doctype html><html><body>handlers</body></html>',
						},
					}),
		},
		...(includeSecondCallee
			? {
					'fixtures/other/': {
						manifest: secondManifest,
						definition: defineApp({
							sdk: 1,
							handlers: { 'other-get': async () => success({ content: {} }) },
						}),
					},
				}
			: {}),
	};

	const ports = createFixturePorts(packages as never);
	return { deployment, ports };
}

let activeKernel: LoamKernel | undefined;
afterEach(async () => {
	await activeKernel?.dispose();
	activeKernel = undefined;
});

async function boot(options: FixtureOptions = {}) {
	const { deployment, ports } = buildFixture(options);
	const store = new MemoryAdapter();
	const { kernel, journal } = await createTestKernel({
		store,
		deployment,
		ports,
	});
	activeKernel = kernel;
	return { kernel, store, journal, deployment, ports };
}

describe('documentCallGranted & documentExposeAllows unit checks (#882)', () => {
	const type = { id: 'probe', app: 'probe', instance: 'probe', exposeApps: true as const };
	const grants = new Set(['calls']);
	const calls = [
		{
			app: 'probe',
			documents: [{ type: 'probe', actions: ['create' as const, 'rename' as const] }],
		},
	];

	it('enforces callee opt-in, caller grant, non-self instance, and action matching', () => {
		expect(documentExposeAllows(undefined, 'create')).toBe(false);
		expect(documentExposeAllows(false, 'create')).toBe(false);
		expect(documentExposeAllows(true, 'trash')).toBe(true);
		expect(documentExposeAllows(['create', 'rename'], 'rename')).toBe(true);
		expect(documentExposeAllows(['create', 'rename'], 'trash')).toBe(false);

		expect(documentCallGranted(type, 'create', 'driver', grants, calls)).toBe(true);
		expect(documentCallGranted(type, 'rename', 'driver', grants, calls)).toBe(true);
		expect(documentCallGranted(type, 'trash', 'driver', grants, calls)).toBe(false);
		expect(documentCallGranted(type, 'create', 'probe', grants, calls)).toBe(false);
		expect(documentCallGranted(type, 'create', 'driver', new Set(), calls)).toBe(false);
		expect(
			documentCallGranted({ ...type, exposeApps: false }, 'create', 'driver', grants, calls)
		).toBe(false);
		expect(documentCallGranted(undefined, 'create', 'driver', grants, calls)).toBe(false);
	});
});

describe('cross-app document lifecycle under [[calls]].documents (#882)', () => {
	it('runs all 6 lifecycle mutations through interface: apps when active caller is granted and callee opts in', async () => {
		const { kernel, journal } = await boot();
		// Create a project and make driver active so calls run directly without inbox confirmation.
		const prj = (await kernel.call<{ id: string }>('project-create', { name: 'Alpha' })).data as {
			id: string;
		};
		await kernel.call('scope-set', { project: prj.id });
		await kernel.call('app-open', { instance: 'driver' });

		const driver = kernel.appPort('driver');
		const created = await driver.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title: 'From driver',
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const docId = (created.data as DocumentRecordV1).id;
		expect(created.data?.scope).toEqual({ workspace: 'personal', project: prj.id });

		const renamed = await driver.call<DocumentRecordV1>('document-rename', {
			document: docId,
			title: 'Renamed by driver',
		});
		expect(renamed.success, JSON.stringify(renamed.error)).toBe(true);
		expect(renamed.data?.title).toBe('Renamed by driver');

		const updated = await driver.call<DocumentRecordV1>('document-update', {
			document: docId,
			tags: ['driven'],
			status: 'archived',
		});
		expect(updated.success, JSON.stringify(updated.error)).toBe(true);
		expect(updated.data?.tags).toEqual(['driven']);
		expect(updated.data?.status).toBe('archived');

		const trashed = await driver.call<DocumentRecordV1>('document-trash', { document: docId });
		expect(trashed.success, JSON.stringify(trashed.error)).toBe(true);
		expect(trashed.data?.status).toBe('trashed');

		const restored = await driver.call<DocumentRecordV1>('document-restore', { document: docId });
		expect(restored.success, JSON.stringify(restored.error)).toBe(true);
		expect(restored.data?.status).toBe('archived');

		// Widening move to workspace (project: null) allowed because driver's scope_levels includes 'workspace'.
		const moved = await driver.call<DocumentRecordV1>('document-move', {
			document: docId,
			project: null,
		});
		expect(moved.success, JSON.stringify(moved.error)).toBe(true);
		expect(moved.data?.scope).toEqual({ workspace: 'personal' });

		const entries = (await journal.read()).filter((e) =>
			[
				'document-create',
				'document-rename',
				'document-update',
				'document-trash',
				'document-restore',
				'document-move',
			].includes(e.command)
		);
		expect(entries).toHaveLength(6);
		for (const entry of entries) {
			expect(entry.contextDigest.interface).toBe('apps');
			expect(entry.context?.caller).toBe('driver');
		}
	});

	it('names the app that wrote a title or tags, field by field, so a copilot read after a person’s tag edit stays tainted (D200, #4326)', async () => {
		const { kernel, store } = await boot();
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		const id = (
			(await driver.call<DocumentRecordV1>('document-create', { type: 'probe', title: 'Mail' }))
				.data as DocumentRecordV1
		).id;
		const get = async () =>
			(await kernel.call<DocumentRecordV1>('document-get', { document: id })) as CommandResult;
		expect((await get()).data).toMatchObject({ writers: { title: 'driver' } });
		// The person's tags: the title's writer stays, and the tags have none.
		await kernel.call('document-update', { document: id, tags: ['mine'] });
		const afterTags = (await get()).data as DocumentRecordV1;
		expect(afterTags.writers).toEqual({ title: 'driver' });
		// `driver` holds `mailfix`: a copilot read of the record carries it.
		await store.create(APP_TAINT_TABLE, {
			id: 'driver~mailfix',
			instance: 'driver',
			source: 'mailfix',
			at: 1,
		});
		await store.create('copilot-session', { id: 'cps_0000000000000a01', taint: [] } as never);
		const taint = createTaint({
			store,
			sessionTable: 'copilot-session',
			commandOf: () => ({ mounted: false, labels: 'per-part' as const }),
			mountWordsOf: () => ({ whole: [], vouched: [] }),
			appWordsOf: appWordsIn,
			personOf: () => 'local',
			now: () => 2,
		});
		const trace = { session: 'cps_0000000000000a01', turn: 1, call: 'cpc_0001' };
		const copilotRead = async () => {
			const result = await get();
			await taint.record('document-get', { document: id }, { trace } as never, async () => result);
			return taint.take(trace);
		};
		expect(await copilotRead()).toMatchObject({ mode: 'whole', sources: ['mailfix'] });
		// An export's envelope holds the title without the record: the copilot's read of it is marked from the store's.
		const exportTrace = { session: 'cps_0000000000000a01', turn: 1, call: 'cpc_0002' };
		await taint.record(
			'document-export',
			{ document: id },
			{ trace: exportTrace } as never,
			async () => ({
				success: true,
				data: { loam_document: 1, title: 'Mail', tags: ['mine'], content: {} },
			})
		);
		expect(taint.take(exportTrace)).toMatchObject({ mode: 'whole', sources: ['mailfix'] });
		// So do a document's links, by the other end of each, and the palette's document rows (#4363). The asked document,
		// and a row that is not a document, mark nothing.
		const other = (
			(await kernel.call<DocumentRecordV1>('document-create', { type: 'probe', title: 'Plain' }))
				.data as DocumentRecordV1
		).id;
		const marked = async (name: string, data: unknown, call: string) => {
			const at = { session: 'cps_0000000000000a01', turn: 1, call };
			await taint.record(
				name,
				{ document: other, query: 'x' },
				{ trace: at } as never,
				async () => ({
					success: true,
					data,
				})
			);
			return taint.take(at);
		};
		const row = (document: string, from: string) => ({
			link: { from, to: document },
			document: { id: document, title: 'Mail' },
		});
		// The asked document is `other`, a person's.
		expect(
			await marked('document-link-list', { out: [row(id, other)], in: [] }, 'cpc_0003')
		).toMatchObject({ mode: 'whole', sources: ['mailfix'] });
		const third = (
			(await kernel.call<DocumentRecordV1>('document-create', { type: 'probe', title: 'Third' }))
				.data as DocumentRecordV1
		).id;
		expect(
			(
				await marked(
					'document-link-list',
					{ out: [], in: [{ link: { from: third, to: other }, document: { id: third } }] },
					'cpc_0004'
				)
			)?.sources
		).toEqual([]);
		// A link added to an app-written document gives no title: it marks nothing.
		expect(
			(await marked('document-link-add', { from: other, to: id }, 'cpc_0007'))?.sources
		).toEqual([]);
		// Nor does an id the person types into the palette's query.
		const typed = { session: 'cps_0000000000000a01', turn: 1, call: 'cpc_0008' };
		await taint.record('palette-search', { query: id }, { trace: typed } as never, async () => ({
			success: true,
			data: { items: [] },
		}));
		expect(taint.take(typed)?.sources).toEqual([]);
		expect(
			await marked(
				'palette-search',
				{ items: [{ name: id, kind: 'document', title: 'Mail' }] },
				'cpc_0005'
			)
		).toMatchObject({ mode: 'whole', sources: ['mailfix'] });
		expect(
			(await marked('palette-search', { items: [{ name: other, kind: 'document' }] }, 'cpc_0006'))
				?.sources
		).toEqual([]);
		// The driver's tags, then the person's title: the tags' writer stays; the person's title has none.
		await driver.call('document-update', { document: id, tags: ['driven'] });
		await kernel.call('document-rename', { document: id, title: 'Mine' });
		expect(((await get()).data as DocumentRecordV1).writers).toEqual({ tags: 'driver' });
		// The person's tags too: a record no app wrote any field of, which a copilot read gives as the shell's.
		await kernel.call('document-update', { document: id, tags: ['mine'] });
		expect(((await get()).data as DocumentRecordV1).writers).toEqual({});
		expect(await copilotRead()).toMatchObject({ mode: 'trusted', sources: [] });
		// A document the person created names no writer.
		const own = (await kernel.call<DocumentRecordV1>('document-create', { type: 'probe' }))
			.data as DocumentRecordV1;
		expect(own.writers).toBeUndefined();
	});

	it('keeps an app’s writers through a person’s move, trash and restore, and clears its tags writer when it writes no tags (D200, #4407)', async () => {
		const { kernel } = await boot();
		const project = (await kernel.call<{ id: string }>('project-create', { name: 'Alpha' }))
			.data as { id: string };
		await kernel.call('scope-set', { project: project.id });
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		const id = (
			(await driver.call<DocumentRecordV1>('document-create', { type: 'probe', title: 'Mail' }))
				.data as DocumentRecordV1
		).id;
		await driver.call('document-update', { document: id, tags: ['inbox'] });
		const writers = async () =>
			(
				(await kernel.call<DocumentRecordV1>('document-get', { document: id }))
					.data as DocumentRecordV1
			).writers;
		const both = { title: 'driver', tags: 'driver' };
		expect(await writers()).toEqual(both);
		// Neither field changes: the stored record, a moved row in a new scope among them, keeps who wrote each.
		const moved = await kernel.call<DocumentRecordV1>('document-move', {
			document: id,
			project: null,
		});
		expect(moved.data?.scope).toEqual({ workspace: 'personal' });
		expect(await writers()).toEqual(both);
		expect((await kernel.call('document-trash', { document: id })).success).toBe(true);
		expect(await writers()).toEqual(both);
		expect((await kernel.call('document-restore', { document: id })).success).toBe(true);
		expect(await writers()).toEqual(both);
		// Back where the app works, the app's own empty tags hold none of its words: its tags writer goes, its title's stays.
		await kernel.call('document-move', { document: id, project: project.id });
		expect(await writers()).toEqual(both);
		const emptied = await driver.call<DocumentRecordV1>('document-update', {
			document: id,
			tags: [],
		});
		expect(emptied.success, JSON.stringify(emptied.error)).toBe(true);
		expect(await writers()).toEqual({ title: 'driver' });
	});

	it('refuses an app’s document-import, which is not among the six document calls, so no app writes a record that way (D200, #4407)', async () => {
		const { kernel, store } = await boot();
		await kernel.call('app-open', { instance: 'driver' });
		const envelope = {
			loam_document: 1,
			type: 'probe',
			content_version: 1,
			title: 'Imported',
			tags: ['in'],
			content: {},
		};
		const imported = await kernel
			.appPort('driver')
			.call('document-import', { type: 'probe', envelope });
		expect(imported.error?.code).toBe('CALL_NOT_GRANTED');
		expect((await store.list('document')).data).toEqual([]);
	});

	it('marks the copilot’s read of document-link-list and palette-search, run for real, from the app that wrote each document they name (D200, #4407)', async () => {
		const { kernel, store } = await boot();
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		const written = (
			(
				await driver.call<DocumentRecordV1>('document-create', {
					type: 'probe',
					title: 'Quarterly',
				})
			).data as DocumentRecordV1
		).id;
		const own = (
			(await kernel.call<DocumentRecordV1>('document-create', { type: 'probe', title: 'Agenda' }))
				.data as DocumentRecordV1
		).id;
		expect((await kernel.call('document-link-add', { from: own, to: written })).success).toBe(true);
		await store.create(APP_TAINT_TABLE, {
			id: 'driver~mailfix',
			instance: 'driver',
			source: 'mailfix',
			at: 1,
		});
		await store.create('copilot-session', { id: 'cps_0000000000000b01', taint: [] } as never);
		const taint = createTaint({
			store,
			sessionTable: 'copilot-session',
			commandOf: () => ({ mounted: false, labels: 'per-part' as const }),
			mountWordsOf: () => ({ whole: [], vouched: [] }),
			appWordsOf: appWordsIn,
			personOf: () => 'local',
			now: () => 2,
		});
		let calls = 0;
		// The command's own result, as the kernel answered it, is what the copilot's gate reads.
		const read = async (name: string, input: Record<string, unknown>) => {
			const result = await kernel.call(name, input);
			expect(result.success, JSON.stringify(result.error)).toBe(true);
			const trace = { session: 'cps_0000000000000b01', turn: 1, call: `cpc_${++calls}` };
			await taint.record(name, input, { trace } as never, async () => result);
			return taint.take(trace);
		};
		// The person's document's links name the app's at their other end.
		expect(await read('document-link-list', { document: own })).toMatchObject({
			mode: 'whole',
			sources: ['mailfix'],
		});
		expect(await read('palette-search', { query: 'Quarterly', kind: 'document' })).toMatchObject({
			mode: 'whole',
			sources: ['mailfix'],
		});
		// The person's own document alone, in both reads, marks nothing.
		expect((await read('document-link-list', { document: own, direction: 'in' }))?.sources).toEqual(
			[]
		);
		expect((await read('palette-search', { query: 'Agenda', kind: 'document' }))?.sources).toEqual(
			[]
		);
	});

	it('enforces callee expose.apps opt-in (fail-closed when omitted/false, fine-grained action subset)', async () => {
		const { kernel } = await boot({
			probeExpose: ['create', 'rename'],
		});
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');

		const created = await driver.call<DocumentRecordV1>('document-create', { type: 'probe' });
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const docId = (created.data as DocumentRecordV1).id;

		const renamed = await driver.call<DocumentRecordV1>('document-rename', {
			document: docId,
			title: 'Allowed',
		});
		expect(renamed.success).toBe(true);

		// Callee did not opt in 'trash' or 'update' -> zero-oracle CALL_NOT_GRANTED.
		const trashed = await driver.call('document-trash', { document: docId });
		expect(trashed.success).toBe(false);
		expect(trashed.error).toEqual(callNotGranted());

		const updated = await driver.call('document-update', { document: docId, tags: ['x'] });
		expect(updated.success).toBe(false);
		expect(updated.error).toEqual(callNotGranted());
		await kernel.dispose();
		activeKernel = undefined;

		// End-to-end fail-closed when expose is omitted or expose.apps is false.
		for (const expose of [undefined, false] as const) {
			const booted = await boot({ probeExpose: expose });
			await booted.kernel.call('app-open', { instance: 'driver' });
			expect(
				(await booted.kernel.appPort('driver').call('document-create', { type: 'probe' })).error
			).toEqual(callNotGranted());
			await booted.kernel.dispose();
			activeKernel = undefined;
		}
	});

	it('#5769: makes another app’s document only where a project is open, and moves none out of one', async () => {
		const { kernel } = await boot({ probeAnywhere: false });
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		// It runs where the shell is, so the answer tells it to run in a project first.
		expect((await driver.call('document-create', { type: 'probe' })).error).toMatchObject({
			code: 'DOCUMENT_SCOPE_UNSUPPORTED',
			message: 'A Probe note belongs in a project',
			suggestion: expect.stringMatching(/^Run it in a project/),
		});
		const { data: atlas } = await kernel.call<ProjectV1>('project-create', { name: 'Atlas' });
		await kernel.call('scope-set', { project: 'atlas' });
		const made = await driver.call<DocumentRecordV1>('document-create', { type: 'probe' });
		expect(made.data?.scope).toEqual({ workspace: 'personal', project: atlas?.id });
		const out = { document: made.data?.id, project: null };
		expect((await driver.call('document-move', out)).error?.code).toBe(
			'DOCUMENT_SCOPE_UNSUPPORTED'
		);
		expect((await kernel.call('document-get', { document: made.data?.id })).data).toEqual(
			made.data
		);
	});

	it('#5769: says to an app nothing of the part a document is in, and lets it choose none', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'driver' });
		await kernel.call('project-create', { name: 'Atlas' });
		await kernel.call('scope-set', { project: 'atlas' });
		const outlined = await kernel.call<ProjectV1>('project-update', {
			project: 'atlas',
			parts: [{ title: 'Logo' }],
		});
		const part = outlined.data?.parts?.[0]?.id as string;
		const made = await kernel.call<DocumentRecordV1>('document-create', { type: 'probe', part });
		const document = made.data?.id as string;
		expect(made.data?.part).toBe(part);
		const driver = kernel.appPort('driver');
		for (const [command, input] of [
			['document-get', { document }],
			['document-list', {}],
			['document-rename', { document, title: 'Renamed' }],
			['document-update', { document, tags: ['mark'] }],
			['document-trash', { document }],
			['document-restore', { document }],
		] as const) {
			const answer = await driver.call(command, input);
			expect(answer.success, `${command}: ${JSON.stringify(answer.error)}`).toBe(true);
			expect(JSON.stringify(answer), command).toContain(document);
			expect(JSON.stringify(answer), command).not.toMatch(/"part"|prt_/);
		}
		for (const [command, input] of [
			['document-update', { document, part: null }],
			['document-update', { document, part }],
			['document-create', { type: 'probe', part }],
		] as const)
			expect((await driver.call(command, input)).error?.code).toBe('VALIDATION_ERROR');
		expect((await kernel.call('document-get', { document })).data).toMatchObject({
			title: 'Renamed',
			tags: ['mark'],
			part,
		});
	});

	it('enforces zero-oracle CALL_NOT_GRANTED for ungranted callers, ungranted types, self-owned types, and disabled callees', async () => {
		const { kernel } = await boot({
			probeExpose: true,
			includeSecondCallee: true,
		});
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		const probe = kernel.appPort('probe');

		// Create a document of type 'other' (which driver is NOT granted to drive).
		const otherDoc = (
			await kernel.call<DocumentRecordV1>('document-create', { type: 'other', title: 'Secret' })
		).data as DocumentRecordV1;

		// Ungranted type on document-create -> CALL_NOT_GRANTED (same bytes as nonexistent type).
		expect((await driver.call('document-create', { type: 'other' })).error).toEqual(
			callNotGranted()
		);
		expect((await driver.call('document-create', { type: 'no-such-type' })).error).toEqual(
			callNotGranted()
		);

		// Real document of an ungranted type on document-rename -> identical DOCUMENT_NOT_FOUND as missing ID (zero-oracle).
		const ungrantedDocErr = (
			await driver.call('document-rename', { document: otherDoc.id, title: 'Hack' })
		).error;
		const missingDocErr = (
			await driver.call('document-rename', { document: 'doc_missing0000', title: 'Nope' })
		).error;
		expect(ungrantedDocErr?.code).toBe('DOCUMENT_NOT_FOUND');
		expect(ungrantedDocErr).toEqual(missingDocErr);

		// Self-owned type: probe cannot call document-create for its own type.
		expect((await probe.call('document-create', { type: 'probe' })).error).toEqual(
			callNotGranted()
		);

		// Disabled callee -> CALL_NOT_GRANTED.
		await kernel.call('workspace-app-set', { instance: 'probe', enabled: false });
		expect((await driver.call('document-create', { type: 'probe' })).error).toEqual(
			callNotGranted()
		);
	});

	it('enforces scope confinement on document-create and document-move, and suppresses recent: true', async () => {
		const { kernel } = await boot({ callerScopeLevels: ['project'] });
		const alpha = (await kernel.call<{ id: string }>('project-create', { name: 'Alpha' })).data as {
			id: string;
		};
		const beta = (await kernel.call<{ id: string }>('project-create', { name: 'Beta' })).data as {
			id: string;
		};
		await kernel.call('scope-set', { project: alpha.id });
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');

		// Foreign project on document-create -> SCOPE_NOT_GRANTED.
		const foreignCreate = await driver.call('document-create', {
			type: 'probe',
			project: beta.id,
		});
		expect(foreignCreate.error?.code).toBe('SCOPE_NOT_GRANTED');

		// Workspace null on document-create while in a project -> SCOPE_NOT_GRANTED.
		const wsCreate = await driver.call('document-create', {
			type: 'probe',
			project: null,
		});
		expect(wsCreate.error?.code).toBe('SCOPE_NOT_GRANTED');

		// Create with recent: true succeeds, but does NOT alter the person's New recents.
		const created = await driver.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title: 'No recent',
			recent: true,
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const newList = await kernel.call<{ items: Array<{ kind: string; recent?: boolean }> }>(
			'new-list',
			{}
		);
		expect(newList.data?.items.some((item) => item.recent === true)).toBe(false);

		const docId = (created.data as DocumentRecordV1).id;
		// Cross-project move -> SCOPE_NOT_GRANTED.
		const crossMove = await driver.call('document-move', { document: docId, project: beta.id });
		expect(crossMove.error?.code).toBe('SCOPE_NOT_GRANTED');

		// Widening move to workspace (project: null) refused for project-only caller -> SCOPE_NOT_GRANTED.
		const wideMove = await driver.call('document-move', { document: docId, project: null });
		expect(wideMove.error?.code).toBe('SCOPE_NOT_GRANTED');

		// Widening call option `{ level: 'workspace' }` refused for project-only caller.
		const wsLevelEscape = await driver.call(
			'document-create',
			{ type: 'probe', title: 'Escaped' },
			{ level: 'workspace' } as never
		);
		expect(wsLevelEscape.error).toEqual(callNotGranted());

		// Document in beta is invisible (DOCUMENT_NOT_FOUND) to driver running in alpha.
		const betaDoc = (
			await kernel.call<DocumentRecordV1>('document-create', {
				type: 'probe',
				project: beta.id,
				title: 'Beta doc',
			})
		).data as DocumentRecordV1;
		expect(
			(await driver.call('document-rename', { document: betaDoc.id, title: 'Leak' })).error?.code
		).toBe('DOCUMENT_NOT_FOUND');
	});

	it('refuses sandboxed view frames, nested handler mutations, and embed mutations safely', async () => {
		// 1. Nested handler & embed mutations on native driver.
		{
			const { kernel } = await boot({
				callerDocs: [{ type: 'probe', actions: ['create'] }],
			});
			await kernel.call('app-open', { instance: 'driver' });
			const driver = kernel.appPort('driver');

			// Nested granted mutation -> NESTED_MUTATION_REFUSED.
			const nestedGranted = await driver.call<{ answer: CommandResult }>('driver-nested', {
				command: 'document-create',
				args: { type: 'probe' },
			});
			expect(nestedGranted.data?.answer.error?.code).toBe('NESTED_MUTATION_REFUSED');

			// Nested ungranted type on document-create -> CALL_NOT_GRANTED (zero-oracle).
			const nestedUngrantedType = await driver.call<{ answer: CommandResult }>('driver-nested', {
				command: 'document-create',
				args: { type: 'other' },
			});
			expect(nestedUngrantedType.data?.answer.error).toEqual(callNotGranted());

			// Nested ungranted action -> CALL_NOT_GRANTED (zero-oracle).
			const nestedUngranted = await driver.call<{ answer: CommandResult }>('driver-nested', {
				command: 'document-trash',
				args: { document: 'doc_123456789012' },
			});
			expect(nestedUngranted.data?.answer.error).toEqual(callNotGranted());

			// Embed (readOnly surface) granted mutation -> EMBED_READ_ONLY; ungranted type/action -> CALL_NOT_GRANTED.
			const embed = driver.surface({ scope: { workspace: 'personal' }, readOnly: true });
			expect((await embed.call('document-create', { type: 'probe' })).error?.code).toBe(
				'EMBED_READ_ONLY'
			);
			expect((await embed.call('document-create', { type: 'other' })).error).toEqual(
				callNotGranted()
			);
			expect((await embed.call('document-trash', { document: 'doc_123456789012' })).error).toEqual(
				callNotGranted()
			);
			await kernel.dispose();
			activeKernel = undefined;
		}

		// 2. Sandboxed view frame (binding.frame = true) -> always CALL_NOT_GRANTED.
		{
			const { kernel } = await boot({ callerKind: 'view' });
			const driver = kernel.appPort('driver');
			const view = driver.surface({ scope: { workspace: 'personal' } }).view;
			expect(view).toBeDefined();
			const fromFrame = (
				(await view?.toolsCall({
					name: 'document-create',
					arguments: { type: 'probe' },
				})) as { structuredContent?: { success?: boolean; error?: unknown } } | undefined
			)?.structuredContent;
			expect(fromFrame?.success).toBe(false);
			expect(fromFrame?.error).toEqual(callNotGranted());
		}
	});

	it('raises an inbox confirmation (ciface: apps) for an inactive caller, re-verifies exact target even with a second callee live, and refuses ungranted targets before asking', async () => {
		for (const revoke of [false, true]) {
			const { kernel, store, journal } = await boot({
				includeSecondCallee: true,
				otherDocs: [{ type: 'other', actions: ['create'] }],
			});
			// Leave 'driver' INACTIVE (probe is open instead).
			await kernel.call('app-open', { instance: 'probe' });
			const driver = kernel.appPort('driver');

			// Ungranted type must be refused BEFORE raising a confirmation.
			const ungranted = await driver.call('document-create', { type: 'nonexistent' });
			expect(ungranted.error).toEqual(callNotGranted());

			// Granted type from inactive caller raises CONFIRMATION_PENDING with ciface: 'apps' and caller-specific prompt.
			const asked = await driver.call('document-create', { type: 'probe', title: 'Confirmed doc' });
			expect(asked.error?.code, JSON.stringify(asked.error)).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string } | undefined)
				?.notification as string;
			const row = await store.get<{
				ciface?: string;
				source?: string;
				confirmation?: { prompt?: string };
			}>(NOTIFICATION_TABLE, notification);
			expect(row?.ciface).toBe('apps');
			expect(row?.source).toBe('driver');

			if (revoke) {
				// Disable 'probe' while 'other' remains live: settlement must still decline for 'probe'.
				await kernel.call('workspace-app-set', { instance: 'probe', enabled: false });
			}

			const before = (await journal.read()).length;
			const acted = await kernel.call('notification-act', {
				notification,
				answer: 'confirm',
			});
			expect(acted.success, JSON.stringify(acted.error)).toBe(true);
			const added = (await journal.read()).slice(before);
			const createdEntry = added.find((entry) => entry.command === 'document-create');

			if (revoke) {
				expect(createdEntry).toBeUndefined();
				expect((acted.data as { state?: string; reason?: string })?.state).toBe('declined');
			} else {
				expect(createdEntry?.contextDigest.interface).toBe('apps');
				expect(createdEntry?.context?.caller).toBe('driver');
				expect(createdEntry?.result.success).toBe(true);
				const list = await kernel.call<{ documents: DocumentRecordV1[] }>('document-list', {});
				expect(list.data?.documents.some((doc) => doc.title === 'Confirmed doc')).toBe(true);
			}

			await kernel.dispose();
			activeKernel = undefined;
		}
	});

	it('names the inactive caller and command in the confirmation prompt rather than agent autonomy', async () => {
		const { kernel, store } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const asked = await kernel
			.appPort('driver')
			.call('document-create', { type: 'probe', title: 'Prompt check' });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const notification = (asked.error?.details as { notification?: string } | undefined)
			?.notification as string;
		const row = await store.get<{ confirmation?: { prompt?: string } }>(
			NOTIFICATION_TABLE,
			notification
		);
		expect(row?.confirmation?.prompt).toContain('driver');
		expect(row?.confirmation?.prompt).toContain('document-create');
		expect(row?.confirmation?.prompt).not.toContain('autonomy');
	});

	it('replays app-to-app document lifecycle calls and confirmed inactive-caller calls with zero divergence', async () => {
		const { kernel, journal, deployment, ports } = await boot();
		// 1. Active caller: create + rename + trash + restore.
		await kernel.call('app-open', { instance: 'driver' });
		const driver = kernel.appPort('driver');
		const created = await driver.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title: 'Replay doc',
			recent: true,
		});
		expect(created.success).toBe(true);
		const docId = (created.data as DocumentRecordV1).id;
		expect(
			(await driver.call('document-rename', { document: docId, title: 'Replayed' })).success
		).toBe(true);

		// 2. Inactive caller: raise confirmation + confirm.
		await kernel.call('app-open', { instance: 'probe' });
		const asked = await driver.call('document-create', {
			type: 'probe',
			title: 'Confirmed replay',
		});
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const notification = (asked.error?.details as { notification?: string } | undefined)
			?.notification as string;
		const confirmed = await kernel.call('notification-act', { notification, answer: 'confirm' });
		expect(confirmed.success).toBe(true);

		const entries: JournalEntry[] = await journal.read();
		await kernel.dispose();
		activeKernel = undefined;

		const { report } = await replayKernel(entries, { deployment, ports });
		expect(report.diverged).toBe(false);
		for (const entry of report.entries) expect(entry.status, entry.command).not.toBe('different');
	});

	it('lowers app-to-app document mutations to ask under L2 taint when invoked with a tainted copilot trace', async () => {
		const store = new MemoryAdapter();
		await store.create('copilot-session', {
			id: 'cps_0000000000000099',
			person: 'local',
			taint: [{ source: 'mailfix', at: 1 }],
		} as never);
		const parts = createCopilotParts({
			store,
			workspace: 'personal',
			kit: (await import('../late/command-kit.js')).DOCUMENT_KIT,
			isMutation: (name) => name === 'document-create',
			isMounted: () => false,
			instanceOf: () => undefined,
			holdsHttp: () => false,
			agentCommands: () => [],
			callAsCopilot: async () => ({ success: true }),
			runBoot: async () => ({ success: true }),
			humanOnly: () => false,
			internal: () => false,
			digest: async () => 'sha256:0',
			now: () => 0,
			person: () => 'local',
		});
		const next = async () => ({ success: true }) as CommandResult;
		const trace = { session: 'cps_0000000000000099', turn: 1, call: 'cpc_0001' };
		const ctx: Record<string | symbol, unknown> = {
			interface: 'apps',
			caller: 'driver',
			trace,
		};
		await parts.gate('document-create', { type: 'probe' }, ctx as never, next);
		expect(ctx[Symbol.for('dev.loam/enforced')]).toMatchObject({
			ask: true,
			asked: { reason: 'taint', sources: ['mailfix'] },
		});
	});

	it('refuses cross-app document calls against the shared store when another kernel restricts the project (#6170)', async () => {
		const store = new MemoryAdapter();
		const { deployment, ports } = buildFixture();
		const { kernel: windowA } = await createTestKernel({ store, deployment, ports });
		try {
			await windowA.call('auth-sign-in', {
				method: 'credentials',
				email: 'alice@example.com',
				password: 'x',
			});
			const atlas = (await windowA.call<ProjectV1>('project-create', { name: 'Atlas' }))
				.data as ProjectV1;
			const beacon = (await windowA.call<ProjectV1>('project-create', { name: 'Beacon' }))
				.data as ProjectV1;
			const { kernel: windowB } = await createTestKernel({ store, deployment, ports });
			try {
				await windowB.call('auth-sign-in', {
					method: 'credentials',
					email: 'bob@example.com',
					password: 'x',
				});
				const atlasScope = { workspace: 'personal', project: atlas.id };
				const doc = (
					await windowA.call<DocumentRecordV1>(
						'document-create',
						{ type: 'probe', title: 'Atlas doc' },
						{ scope: atlasScope }
					)
				).data as DocumentRecordV1;
				expect(
					(
						await windowB.call('project-update', {
							project: 'atlas',
							access: { mode: 'restricted', members: ['mock-user-bob@example.com'] },
						})
					).error
				).toBeFalsy();

				await windowA.call('scope-set', { project: atlas.id });
				await windowA.call('app-open', { instance: 'driver' });
				const driver = windowA.appPort('driver');
				// Must return DOCUMENT_NOT_FOUND (not SCOPE_NOT_GRANTED) even when moving to another project.
				const moved = await driver.call('document-move', {
					document: doc.id,
					project: beacon.id,
				});
				expect(moved.error?.code).toBe('DOCUMENT_NOT_FOUND');
				// Creating a document in the newly restricted project is also refused before confirmation.
				const created = await driver.call('document-create', {
					type: 'probe',
					title: 'Blocked',
				});
				expect(created.error?.code).toBe('PROJECT_NOT_FOUND');
			} finally {
				await windowB.dispose();
			}
		} finally {
			await windowA.dispose();
		}
	});
});
