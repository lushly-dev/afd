/**
 * P7-C1, the document type kit's kernel half (phase 7 specification, 13.1 and 13.4; D216, D229): kit types in the
 * registry, `document_content`, `document-content-get` and `-set` with their revisions and refusals, undo and replay, an
 * app's reach, export and import, and a kit document whose app is gone or changed. The fixture is `kitprobe`
 * (`testing-documents.ts`); an artifact's writer and its taint are on `p7-doctype`, whose Groceries declares
 * `groceries-list`.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { p7Overlay } from '../../scenarios/seeds.js';
import { sha256TextDigest } from '../builder/redact.js';
import type { ResultLabelsV1 } from '../copilot/labels.js';
import {
	createScopedWorkspace,
	KIT_PROBE_ROW_SCHEMA,
	kitDeployment,
	kitPorts,
	replayKernel,
	type ScopedWorkspace,
} from '../testing.js';
import type { LoamKernel } from '../types.js';
import {
	KIT_CLAIM_TABLE,
	KIT_CONTENT_TABLE,
	type KitContentRowV1,
	keptOf,
	kitContentProblem,
} from './kit-content.js';

const kernels: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

async function workspace(
	options: {
		store?: DataAdapter;
		installed?: boolean;
		rowSchema?: object;
		clock?: () => number;
	} = {}
): Promise<ScopedWorkspace> {
	const ports = kitPorts(options.rowSchema);
	const opened = await createScopedWorkspace({
		deployment: kitDeployment(options.installed ?? true),
		ports,
		agentsAct: true,
		...(options.store ? { store: options.store } : {}),
		...(options.clock ? { clock: options.clock } : {}),
	});
	kernels.push(opened.kernel);
	return opened;
}

const LIST = 'kitprobe-list';
const NOTES = 'kitprobe-notes';

async function create(
	kernel: LoamKernel,
	type: string,
	title = 'Groceries'
): Promise<DocumentRecordV1> {
	const made = await kernel.call<DocumentRecordV1>('document-create', { type, title });
	expect(made.success, JSON.stringify(made.error)).toBe(true);
	return made.data as DocumentRecordV1;
}

const contentOf = (store: DataAdapter, document: string) =>
	store.get<KitContentRowV1>(KIT_CONTENT_TABLE, document);

const set = (
	kernel: LoamKernel,
	document: string,
	expectedRevision: number,
	content: unknown
): Promise<CommandResult<{ revision: number }>> =>
	kernel.call('document-content-set', { document, expectedRevision, content });

describe('P7-C1: kit types in the registry (13.1)', () => {
	it("P7-C1: lists a kit type with the shell's version, template, surfaces and all four of binding's fields", async () => {
		const { kernel } = await workspace();
		const listed = await kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', {
			all: true,
		});
		const list = listed.data?.types.find((type) => type.id === LIST);
		expect(list).toEqual({
			id: LIST,
			title: 'Kit list',
			icon: 'system/folder',
			instance: 'kitprobe',
			app: 'kitprobe',
			scopeLevels: ['workspace', 'project'],
			contentVersion: 1,
			templates: [{ id: 'blank', title: 'Kit list' }],
			surfaces: ['editor'],
			binding: {
				model: 'command',
				selection: 'none',
				locator: 'none',
				conflict: 'last-writer-wins',
			},
			instanceCommands: [],
			editorKind: 'kit',
			kit: 'table',
			rowSchema: KIT_PROBE_ROW_SCHEMA,
		});
		const notes = listed.data?.types.find((type) => type.id === NOTES);
		// With no icon, the shell's document icon; a text type has no row schema.
		expect(notes).toMatchObject({ icon: 'system/document', editorKind: 'kit', kit: 'text' });
		expect(notes).not.toHaveProperty('rowSchema');
	});

	it('P7-C1: document-create writes revision 0, the empty content and the descriptor with the record', async () => {
		const { kernel, store } = await workspace();
		const list = await create(kernel, LIST);
		const notes = await create(kernel, NOTES, 'Thoughts');
		expect(list).toMatchObject({ type: LIST, contentVersion: 1, binding: { model: 'command' } });
		expect(await contentOf(store, list.id)).toEqual({
			id: list.id,
			workspace: list.workspace,
			document: list.id,
			revision: 0,
			content: { rows: [] },
			writer: null,
			kit: 'table',
			rowSchema: KIT_PROBE_ROW_SCHEMA,
		});
		expect(await contentOf(store, notes.id)).toMatchObject({
			revision: 0,
			content: '',
			kit: 'text',
		});
		expect(await kernel.call('document-content-get', { document: notes.id })).toMatchObject({
			success: true,
			data: { document: notes.id, kit: 'text', revision: 0, content: '' },
		});
		// A template the type does not have.
		expect(
			(await kernel.call('document-create', { type: LIST, template: 'greeting' })).error?.code
		).toBe('DOCUMENT_TEMPLATE_UNKNOWN');
	});
});

describe('P7-C1: document-content-get and -set (13.1, 13.4)', () => {
	it('P7-C1: a write is the next revision, and a stale one is DOCUMENT_REVISION_CONFLICT with the revision', async () => {
		const { kernel } = await workspace();
		const list = await create(kernel, LIST);
		expect((await set(kernel, list.id, 0, { rows: [{ name: 'Tea', quantity: 2 }] })).data).toEqual({
			revision: 1,
		});
		const stale = await set(kernel, list.id, 0, { rows: [] });
		expect(stale.error).toMatchObject({
			code: 'DOCUMENT_REVISION_CONFLICT',
			details: { revision: 1 },
			suggestion: expect.stringContaining('document-content-get'),
		});
		expect((await kernel.call('document-content-get', { document: list.id })).data).toEqual({
			document: list.id,
			kit: 'table',
			revision: 1,
			content: { rows: [{ name: 'Tea', quantity: 2 }] },
			rowSchema: KIT_PROBE_ROW_SCHEMA,
		});
	});

	it('P7-C1: DOCUMENT_CONTENT_INVALID names the row and property of each rule broken', async () => {
		const { kernel } = await workspace();
		const list = await create(kernel, LIST);
		const notes = await create(kernel, NOTES);
		const cases: Array<[unknown, number | undefined, string | undefined]> = [
			[{ rows: [{ quantity: 1 }] }, 0, 'name'],
			[{ rows: [{ name: null }] }, 0, 'name'],
			[{ rows: [{ name: 'Tea' }, { name: 3 }] }, 1, 'name'],
			[{ rows: [{ name: 'x'.repeat(41) }] }, 0, 'name'],
			[{ rows: [{ name: 'Tea', quantity: 1.5 }] }, 0, 'quantity'],
			[{ rows: [{ name: 'Tea', quantity: -1 }] }, 0, 'quantity'],
			[{ rows: [{ name: 'Tea', quantity: 100 }] }, 0, 'quantity'],
			[{ rows: [{ name: 'Tea', size: 'huge' }] }, 0, 'size'],
			[{ rows: [{ name: 'Tea', done: 'yes' }] }, 0, 'done'],
			[{ rows: [{ name: 'Tea', note: { nested: true } }] }, 0, 'note'],
			[{ rows: ['Tea'] }, 0, undefined],
			[{ rows: {} }, undefined, undefined],
			[{ rows: [], extra: 1 }, undefined, undefined],
			['Tea', undefined, undefined],
		];
		for (const [content, row, property] of cases) {
			const refused = await set(kernel, list.id, 0, content);
			expect(refused.error?.code, JSON.stringify(content)).toBe('DOCUMENT_CONTENT_INVALID');
			expect(refused.error?.details, JSON.stringify(content)).toEqual(
				row === undefined ? undefined : property === undefined ? { row } : { row, property }
			);
		}
		expect((await set(kernel, notes.id, 0, { rows: [] })).error?.code).toBe(
			'DOCUMENT_CONTENT_INVALID'
		);
		// What is not required may be null or absent; nothing was written by the refusals.
		expect(
			(await set(kernel, list.id, 0, { rows: [{ name: 'Tea', quantity: null }, { name: 'Oats' }] }))
				.data
		).toEqual({ revision: 1 });
	});

	it('P7-C1: 2,000 rows and 120 KiB bound the content, DOCUMENT_CONTENT_TOO_LARGE past either', async () => {
		const { kernel } = await workspace();
		const list = await create(kernel, LIST);
		const notes = await create(kernel, NOTES);
		const rows = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `n${at}` }));
		expect((await set(kernel, list.id, 0, { rows: rows(2000) })).success).toBe(true);
		expect((await set(kernel, list.id, 1, { rows: rows(2001) })).error?.code).toBe(
			'DOCUMENT_CONTENT_TOO_LARGE'
		);
		// The encoded JSON's bytes: a string's quotes count.
		expect((await set(kernel, notes.id, 0, 'x'.repeat(120 * 1024 - 2))).success).toBe(true);
		expect((await set(kernel, notes.id, 1, 'x'.repeat(120 * 1024 - 1))).error?.code).toBe(
			'DOCUMENT_CONTENT_TOO_LARGE'
		);
		expect(kitContentProblem('text', undefined, 'é'.repeat(61_440))?.code).toBe(
			'DOCUMENT_CONTENT_TOO_LARGE'
		);
	});

	it("P7-C1: a write over the workspace's inputBytes is DOCUMENT_CONTENT_TOO_LARGE, so a taken write journals whole", async () => {
		const { kernel } = await workspace();
		const notes = await create(kernel, NOTES);
		const limit = await kernel.call('setting-set', {
			section: 'loam.limits',
			key: 'inputBytes',
			value: 65_536,
			level: 'workspace',
		});
		expect(limit.success).toBe(true);
		const over = await set(kernel, notes.id, 0, 'x'.repeat(70_000));
		expect(over.error?.code).toBe('DOCUMENT_CONTENT_TOO_LARGE');
		expect(over.error?.message).toContain('65536-byte input limit');
		expect((await set(kernel, notes.id, 0, 'x'.repeat(60_000))).success).toBe(true);
	});

	it("P7-C1: a native type's document is DOCUMENT_NOT_KIT, and a trashed kit document takes no write", async () => {
		const { kernel } = await workspace();
		const probe = await kernel.call<DocumentRecordV1>('document-create', { type: 'probe' });
		for (const name of ['document-content-get', 'document-content-set'])
			expect(
				(
					await kernel.call(name, {
						document: probe.data?.id,
						...(name.endsWith('set') ? { expectedRevision: 0, content: '' } : {}),
					})
				).error?.code
			).toBe('DOCUMENT_NOT_KIT');
		const notes = await create(kernel, NOTES);
		await kernel.call('document-trash', { document: notes.id });
		expect((await set(kernel, notes.id, 0, 'x')).error?.code).toBe('DOCUMENT_TRASHED');
		expect((await kernel.call('document-content-get', { document: notes.id })).success).toBe(true);
	});

	it('P7-C1: undo writes back the prior content and writer as a new revision, and a replay from an empty store reaches the same content', async () => {
		const { kernel, store, journal } = await workspace();
		const notes = await create(kernel, NOTES);
		// The app's write keeps it as the writer; the person's replaces it.
		const port = kernel.appPort('kitprobe');
		expect(
			(
				await port.call('document-content-set', {
					document: notes.id,
					expectedRevision: 0,
					content: 'From the app',
				})
			).success
		).toBe(true);
		expect((await contentOf(store, notes.id))?.writer).toBe('kitprobe');
		const mine = await set(kernel, notes.id, 1, 'Mine');
		expect((await contentOf(store, notes.id))?.writer).toBeNull();
		expect(mine.undoCommand).toBe('document-content-set');
		const undone = await kernel.call('document-content-set', mine.undoArgs);
		expect(undone.data).toEqual({ revision: 3 });
		expect(await contentOf(store, notes.id)).toMatchObject({
			revision: 3,
			content: 'From the app',
			writer: 'kitprobe',
		});
		// A stale undo is a conflict like any write.
		expect((await kernel.call('document-content-set', mine.undoArgs)).error?.code).toBe(
			'DOCUMENT_REVISION_CONFLICT'
		);
		await kernel.call('document-content-get', { document: notes.id });
		const entries = await journal.read();
		// A read's content is journaled as its digest (D215); a write's input whole.
		const read = entries.find((entry) => entry.command === 'document-content-get');
		expect((read?.result.data as { content?: unknown } | undefined)?.content).toEqual(
			sha256TextDigest(JSON.stringify('From the app'))
		);
		const replayed = new MemoryAdapter();
		const { report } = await replayKernel(entries, {
			deployment: kitDeployment(),
			ports: kitPorts(),
			store: replayed,
		});
		expect(report.diverged, JSON.stringify(report)).toBe(false);
		expect(await contentOf(replayed, notes.id)).toEqual(await contentOf(store, notes.id));
	});
});

describe("P7-C1: an app reaches its own types' documents alone (13.1)", () => {
	it("P7-C1: its port reads and writes them; another type's, or another app's call, is DOCUMENT_NOT_FOUND in a missing one's bytes", async () => {
		const { kernel } = await workspace();
		const list = await create(kernel, LIST);
		const probe = await kernel.call<DocumentRecordV1>('document-create', { type: 'probe' });
		const own = kernel.appPort('kitprobe');
		expect(
			(
				await own.call('document-content-set', {
					document: list.id,
					expectedRevision: 0,
					content: { rows: [{ name: 'Tea' }] },
				})
			).data
		).toEqual({ revision: 1 });
		expect((await own.call('document-content-get', { document: list.id })).data).toMatchObject({
			revision: 1,
		});
		const missing = JSON.stringify(
			(await own.call('document-content-get', { document: 'doc_nowhere00000' })).error
		);
		expect(JSON.parse(missing).code).toBe('DOCUMENT_NOT_FOUND');
		expect(
			JSON.stringify((await own.call('document-content-get', { document: probe.data?.id })).error)
		).toBe(missing);
		// `probe` holds the documents grant too, and declares no kit type.
		expect(
			JSON.stringify(
				(await kernel.appPort('probe').call('document-content-get', { document: list.id })).error
			)
		).toBe(missing);
	});

	it("P7-C1: a handler reads through its nested client, and its write is D68's NESTED_MUTATION_REFUSED", async () => {
		const { kernel, store } = await workspace();
		const list = await create(kernel, LIST);
		const reach = async (command: string, input: unknown) =>
			(await kernel.call<{ answer: CommandResult<unknown> }>('kitprobe-reach', { command, input }))
				.data?.answer as CommandResult<unknown>;
		expect((await reach('document-content-get', { document: list.id })).data).toMatchObject({
			revision: 0,
		});
		expect(
			(
				await reach('document-content-set', {
					document: list.id,
					expectedRevision: 0,
					content: { rows: [] },
				})
			).error?.code
		).toBe('NESTED_MUTATION_REFUSED');
		expect((await contentOf(store, list.id))?.revision).toBe(0);
	});
});

describe('P7-C1: export, import and the trash (13.1)', () => {
	it("P7-C1: a kit document's export and import round-trip its content, which an import checks", async () => {
		const { kernel, store } = await workspace();
		const list = await create(kernel, LIST, 'Week one');
		await set(kernel, list.id, 0, { rows: [{ name: 'Tea', quantity: 2, size: 'large' }] });
		const envelope = await kernel.call<Record<string, unknown>>('document-export', {
			document: list.id,
		});
		expect(envelope.data).toEqual({
			loam_document: 1,
			type: LIST,
			content_version: 1,
			title: 'Week one',
			tags: [],
			content: { rows: [{ name: 'Tea', quantity: 2, size: 'large' }] },
		});
		const imported = await kernel.call<DocumentRecordV1 & { next?: unknown }>('document-import', {
			type: LIST,
			envelope: envelope.data,
			title: 'Week two',
		});
		expect(imported.success, JSON.stringify(imported.error)).toBe(true);
		expect(imported.data).not.toHaveProperty('next');
		expect(await contentOf(store, imported.data?.id as string)).toMatchObject({
			revision: 0,
			content: { rows: [{ name: 'Tea', quantity: 2, size: 'large' }] },
		});
		const bad = await kernel.call('document-import', {
			type: LIST,
			envelope: { ...(envelope.data as object), content: { rows: [{ quantity: 2 }] } },
		});
		expect(bad.error).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			details: { row: 0, property: 'name' },
		});
	});

	it("P7-C1: the trash's expiry deletes a kit document's content with its record", async () => {
		// The expiry runs at boot (D166), so the second boot is a month later.
		const store = new MemoryAdapter();
		let now = Date.UTC(2026, 0, 1);
		const clock = () => (now += 1);
		const first = await workspace({ store, clock });
		const notes = await create(first.kernel, NOTES);
		for (const [revision, text] of ['one', 'two', 'three'].entries())
			expect((await set(first.kernel, notes.id, revision, text)).success).toBe(true);
		// A claim per written revision, kept until the content goes.
		expect((await store.list(KIT_CLAIM_TABLE)).data).toHaveLength(3);
		await first.kernel.call('document-trash', { document: notes.id });
		expect(await contentOf(store, notes.id)).toMatchObject({ kit: 'text' });
		await first.kernel.dispose();
		now += 31 * 86_400_000;
		await workspace({ store, clock });
		expect(await contentOf(store, notes.id)).toBeNull();
		expect((await store.list(KIT_CLAIM_TABLE)).data).toEqual([]);
	});
});

describe('P7-C1: a kit document whose app is gone or changed (13.1)', () => {
	it('P7-C1: after its app goes and the shell restarts, it reads but takes no write; a later install with a changed schema serves it again', async () => {
		const store = new MemoryAdapter();
		const first = await workspace({ store });
		const list = await create(first.kernel, LIST);
		await set(first.kernel, list.id, 0, { rows: [{ name: 'Tea', quantity: 2 }] });
		await first.kernel.dispose();
		const gone = await workspace({ store, installed: false });
		const types = await gone.kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', {
			all: true,
		});
		expect(types.data?.types.map((type) => type.id)).not.toContain(LIST);
		expect(
			(await gone.kernel.call('document-content-get', { document: list.id })).data
		).toMatchObject({
			kit: 'table',
			revision: 1,
		});
		// The row keeps the descriptor, so the editor can draw its columns.
		expect((await contentOf(store, list.id))?.rowSchema).toEqual(KIT_PROBE_ROW_SCHEMA);
		expect((await set(gone.kernel, list.id, 1, { rows: [] })).error?.code).toBe(
			'DOCUMENT_TYPE_UNAVAILABLE'
		);
		expect((await gone.kernel.call('document-create', { type: LIST })).error?.code).toBe(
			'DOCUMENT_TYPE_UNAVAILABLE'
		);
		await gone.kernel.dispose();
		const changed = {
			type: 'object',
			properties: { name: { type: 'string' }, aisle: { type: 'integer' } },
			required: ['name', 'aisle'],
			additionalProperties: false,
		};
		const again = await workspace({ store, rowSchema: changed });
		// The rows are not migrated: a write is held to the current schema, a field it dropped kept as it is.
		expect(
			(await set(again.kernel, list.id, 1, { rows: [{ name: 'Tea', quantity: 2 }] })).error
		).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			details: { row: 0, property: 'aisle' },
		});
		const filled = await set(again.kernel, list.id, 1, {
			rows: [{ name: 'Tea', quantity: 2, aisle: 4 }],
		});
		expect(filled.data).toEqual({ revision: 2 });
		// Its undo would restore rows the current schema refuses (no `aisle`), so none is offered.
		expect(filled.undoCommand).toBeUndefined();
		expect((await contentOf(store, list.id))?.rowSchema).toEqual(changed);
		// A dropped field keeps the value it held: a write may not change it, and an undo restores a deleted row whole.
		expect(
			(await set(again.kernel, list.id, 2, { rows: [{ name: 'Tea', quantity: 3, aisle: 4 }] }))
				.error
		).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			details: { row: 0, property: 'quantity' },
		});
		const emptied = await set(again.kernel, list.id, 2, { rows: [] });
		expect(emptied.success).toBe(true);
		const undone = await again.kernel.call('document-content-set', emptied.undoArgs);
		expect(undone.data).toEqual({ revision: 4 });
		expect((await contentOf(store, list.id))?.content).toEqual({
			rows: [{ name: 'Tea', quantity: 2, aisle: 4 }],
		});
		// An undo is held to what the content it restores held, alone: a dropped value both revisions hold once is
		// not twice.
		expect(
			(await set(again.kernel, list.id, 4, { rows: [{ name: 'Teas', quantity: 2, aisle: 4 }] }))
				.success
		).toBe(true);
		const doubled = await again.kernel.call('document-content-set', {
			document: list.id,
			expectedRevision: 5,
			undo: true,
			content: {
				rows: [
					{ name: 'Tea', quantity: 2, aisle: 4 },
					{ name: 'Tea', quantity: 2, aisle: 4 },
				],
			},
		});
		expect(doubled.error).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			details: { row: 1, property: 'quantity' },
		});
	});

	it('P7-C1: a type whose kit changed opens the old content read-only, its write DOCUMENT_TYPE_MISMATCH', async () => {
		const store = new MemoryAdapter();
		const first = await workspace({ store });
		const list = await create(first.kernel, LIST);
		await first.kernel.dispose();
		const opened = await createScopedWorkspace({
			deployment: kitDeployment(),
			ports: kitPorts(undefined, 'text'),
			store,
			agentsAct: true,
		});
		kernels.push(opened.kernel);
		expect(
			(await opened.kernel.call('document-content-get', { document: list.id })).data
		).toMatchObject({ kit: 'table' });
		expect((await set(opened.kernel, list.id, 0, 'text')).error?.code).toBe(
			'DOCUMENT_TYPE_MISMATCH'
		);
	});
});

describe("P7-C1: an artifact's kit document keeps its writer, and taints a copilot's read until a person writes (13.1, 3.7)", () => {
	it('P7-C1: the installed copy writes as artifact:<id>, a read taints by it, and a person’s write clears it', async () => {
		const seeded = await p7Overlay('p7-doctype');
		kernels.push(seeded);
		const { kernel, store } = seeded;
		const list = await create(kernel, 'groceries-list');
		const port = kernel.appPort('groceries');
		const written = await port.call('document-content-set', {
			document: list.id,
			expectedRevision: 0,
			content: { rows: [{ name: 'Milk', quantity: 1 }] },
		});
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		const source = `artifact:${GROCERIES.id}`;
		expect(
			(await (store as DataAdapter).get<KitContentRowV1>(KIT_CONTENT_TABLE, list.id))?.writer
		).toBe(source);
		const labelsOf = async (command: string): Promise<ResultLabelsV1 | undefined> => {
			let seen: ResultLabelsV1 | undefined;
			await kernel.agent.call(
				command,
				{ document: list.id },
				{ onLabels: (labels) => (seen = labels) }
			);
			return seen;
		};
		expect((await labelsOf('document-content-get'))?.sources).toContain(source);
		expect((await labelsOf('document-export'))?.sources).toContain(source);
		// The type's id and title are the author's: the type list names its instance.
		let listed: ResultLabelsV1 | undefined;
		await kernel.agent.call('document-type-list', {}, { onLabels: (labels) => (listed = labels) });
		expect(listed?.sources).toContain(source);
		await set(kernel, list.id, 1, { rows: [{ name: 'Milk', quantity: 2 }] });
		expect((await labelsOf('document-content-get'))?.sources ?? []).not.toContain(source);
	});
});

describe('P7-C1: the second review (#4704)', () => {
	it('P7-C1: two kernels on one store that both save from one revision: one write lands, the other is DOCUMENT_REVISION_CONFLICT', async () => {
		const store = new MemoryAdapter();
		const first = await workspace({ store });
		const second = await workspace({ store });
		const notes = await create(first.kernel, NOTES);
		const [mine, theirs] = await Promise.all([
			set(first.kernel, notes.id, 0, 'Mine'),
			set(second.kernel, notes.id, 0, 'Theirs'),
		]);
		const landed = [mine, theirs].filter((result) => result.success);
		expect(landed).toHaveLength(1);
		expect([mine, theirs].find((result) => !result.success)?.error).toMatchObject({
			code: 'DOCUMENT_REVISION_CONFLICT',
			details: { revision: 1 },
		});
		expect((await contentOf(store, notes.id))?.content).toBe(mine.success ? 'Mine' : 'Theirs');
	});

	it("P7-C1: an app's call for another type's trashed document is DOCUMENT_NOT_FOUND in a missing one's bytes, not its title", async () => {
		const { kernel } = await workspace();
		const probe = await kernel.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title: 'Secret plans',
		});
		await kernel.call('document-trash', { document: probe.data?.id });
		const own = kernel.appPort('kitprobe');
		const missing = JSON.stringify(
			(await own.call('document-content-get', { document: 'doc_nowhere00000' })).error
		);
		for (const [command, input] of [
			['document-content-get', { document: probe.data?.id }],
			['document-content-set', { document: probe.data?.id, expectedRevision: 0, content: '' }],
		] as const)
			expect(JSON.stringify((await own.call(command, input)).error)).toBe(missing);
	});

	it("P7-C1: an agent creates a kit document from its type's `blank` template", async () => {
		const { kernel } = await workspace();
		const made = await kernel.agent.call<DocumentRecordV1>('document-create', {
			type: NOTES,
			template: 'blank',
			title: 'Agent notes',
		});
		expect(made.success, JSON.stringify(made.error)).toBe(true);
		expect(
			(await kernel.agent.call('document-create', { type: NOTES, template: 'other' })).error?.code
		).toBe('DOCUMENT_TEMPLATE_UNKNOWN');
	});

	it('P7-C1: a write may keep a field the stored rows hold, never add one no schema declares, nor may an import', async () => {
		const { kernel } = await workspace();
		const list = await create(kernel, LIST);
		const added = await set(kernel, list.id, 0, { rows: [{ name: 'Tea', colour: 'green' }] });
		expect(added.error).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			details: { row: 0, property: 'colour' },
		});
		// One submitted row for each stored one: a dropped field's value is not copied to another row.
		const stored = {
			rows: [
				{ name: 'Tea', colour: 'green' },
				{ name: 'Milk', colour: 'white' },
			],
		};
		const kept = keptOf(KIT_PROBE_ROW_SCHEMA as never, stored);
		const check = (rows: object[]) =>
			kitContentProblem('table', KIT_PROBE_ROW_SCHEMA as never, { rows }, kept);
		expect(check([stored.rows[1] as object, stored.rows[0] as object])).toBeUndefined();
		expect(
			check([
				{ name: 'Tea', colour: 'white' },
				{ name: 'Milk', colour: 'white' },
			])
		).toMatchObject({
			code: 'DOCUMENT_CONTENT_INVALID',
			row: 1,
			property: 'colour',
		});
		const imported = await kernel.call('document-import', {
			type: LIST,
			envelope: {
				loam_document: 1,
				type: LIST,
				content_version: 1,
				title: 'Imported',
				tags: [],
				content: { rows: [{ name: 'Tea', colour: 'green' }] },
			},
		});
		expect(imported.error?.code).toBe('DOCUMENT_CONTENT_INVALID');
	});

	it("P7-C1: a kit read run by a notice's action is journaled as its digest and replays", async () => {
		const { kernel, journal } = await workspace();
		const notes = await create(kernel, NOTES);
		expect((await set(kernel, notes.id, 0, 'Noticed')).success).toBe(true);
		const pushed = await kernel.call<{ notification: { id: string } }>('notification-push', {
			title: 'Read the notes',
			action: { command: 'document-content-get', label: 'Read', input: { document: notes.id } },
		});
		expect(pushed.success, JSON.stringify(pushed.error)).toBe(true);
		const acted = await kernel.call<{ result?: { content?: unknown } }>('notification-act', {
			notification: pushed.data?.notification.id,
		});
		expect(acted.success, JSON.stringify(acted.error)).toBe(true);
		expect(acted.data?.result?.content).toBe('Noticed');
		const entries = await journal.read();
		const act = entries.find((entry) => entry.command === 'notification-act');
		expect(JSON.stringify(act)).not.toContain('Noticed');
		const { report } = await replayKernel(entries, {
			deployment: kitDeployment(),
			ports: kitPorts(),
		});
		expect(report.diverged, JSON.stringify(report)).toBe(false);
	});

	it('P7-C1: a save that waited while another kernel wrote revisions past it is DOCUMENT_REVISION_CONFLICT', async () => {
		const store = new MemoryAdapter();
		const first = await workspace({ store });
		const notes = await create(first.kernel, NOTES);
		const before = await contentOf(store, notes.id);
		for (const [revision, text] of ['one', 'two', 'three'].entries())
			expect((await set(first.kernel, notes.id, revision, text)).success).toBe(true);
		// The second kernel's read is from before those three writes, as a save paused after its read would be.
		let stale = true;
		const paused = new Proxy(store, {
			get(target, key, receiver) {
				if (key !== 'get') return Reflect.get(target, key, receiver);
				return async (table: string, id: string) => {
					if (stale && table === KIT_CONTENT_TABLE && id === notes.id) {
						stale = false;
						return before;
					}
					return target.get(table, id);
				};
			},
		});
		const second = await workspace({ store: paused });
		const late = await set(second.kernel, notes.id, 0, 'Rolled back');
		expect(late.error).toMatchObject({
			code: 'DOCUMENT_REVISION_CONFLICT',
			details: { revision: 3 },
		});
		expect(await contentOf(store, notes.id)).toMatchObject({ revision: 3, content: 'three' });
	});

	it('P7-C1: a write whose undo would be over inputBytes is taken with no undo', async () => {
		const { kernel } = await workspace();
		const notes = await create(kernel, NOTES);
		await kernel.call('setting-set', {
			section: 'loam.limits',
			key: 'inputBytes',
			value: 65_536,
			level: 'workspace',
		});
		const fill =
			65_536 - JSON.stringify({ document: notes.id, expectedRevision: 0, content: '' }).length;
		const full = await set(kernel, notes.id, 0, 'x'.repeat(fill));
		expect(full.success, JSON.stringify(full.error)).toBe(true);
		const short = await set(kernel, notes.id, 1, 'short');
		expect(short.success).toBe(true);
		expect(short.undoCommand).toBeUndefined();
	});

	it('P7-C1: an undo restores its content exactly though a reinstall dropped a column since the save', async () => {
		const store = new MemoryAdapter();
		const first = await workspace({ store });
		const list = await create(first.kernel, LIST);
		expect(
			(await set(first.kernel, list.id, 0, { rows: [{ name: 'Tea', quantity: 2 }] })).success
		).toBe(true);
		const renamed = await set(first.kernel, list.id, 1, { rows: [{ name: 'Teas', quantity: 2 }] });
		expect(renamed.undoCommand).toBe('document-content-set');
		await first.kernel.dispose();
		const again = await workspace({
			store,
			rowSchema: {
				type: 'object',
				properties: { name: { type: 'string' } },
				required: ['name'],
				additionalProperties: false,
			},
		});
		const undone = await again.kernel.call('document-content-set', renamed.undoArgs);
		expect(undone.data, JSON.stringify(undone.error)).toEqual({ revision: 3 });
		expect((await contentOf(store, list.id))?.content).toEqual({
			rows: [{ name: 'Tea', quantity: 2 }],
		});
	});

	it("P7-C1: an undo that does not restore the replaced content exactly is the caller's own write, its writer too", async () => {
		const { kernel, store } = await workspace();
		const notes = await create(kernel, NOTES);
		const own = kernel.appPort('kitprobe');
		await own.call('document-content-set', {
			document: notes.id,
			expectedRevision: 0,
			content: 'From the app',
		});
		const mine = await set(kernel, notes.id, 1, 'Mine');
		const altered = await kernel.call('document-content-set', {
			...(mine.undoArgs as object),
			content: 'From the app, edited',
		});
		expect(altered.data).toEqual({ revision: 3 });
		expect(await contentOf(store, notes.id)).toMatchObject({
			content: 'From the app, edited',
			writer: null,
		});
	});
});
