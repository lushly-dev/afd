// @vitest-environment happy-dom
/** How a document a connected app keeps is shown (D263): under its app's name, saying why it does not open. */

import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { keepers } from './connected.js';
import { changesOf } from './connected-can.js';
import { keepersOf, keptIn, openRow } from './documents-kept.js';
import { changesDocuments } from './dom.js';

const record = (more: Partial<DocumentRecordV1> = {}) =>
	({
		id: 'doc_1',
		instance: 'shelf',
		title: 'Opening',
		owner: 'app:shelf',
		status: 'active',
		source: { id: 'My Film', updatedAt: null, goneAt: null },
		...more,
	}) as DocumentRecordV1;
const app = (state: 'ready' | 'loading' | 'failed' | 'disabled') => [
	{ instance: 'shelf', kind: 'mounted', title: 'Shelf', state },
];
const kernelOf = (answers: Record<string, unknown> = {}) => {
	const calls: Array<[string, unknown]> = [];
	const call = async (name: string, input?: unknown) => {
		calls.push([name, input]);
		return { success: true, data: answers[name] };
	};
	return { kernel: { call } as unknown as LoamKernel, calls };
};

const shown = (apps: ReturnType<typeof app> | []) =>
	keepers(kernelOf({ 'app-list': { apps } }).kernel);

describe('a document a connected app keeps', () => {
	it('says when the app no longer has it, or is not connected, and nothing while it is or may yet be', async () => {
		const gone = record({ source: { id: 'a', updatedAt: null, goneAt: 5 } });
		expect((await shown(app('ready'))).note(gone)).toBe('No longer in Shelf');
		// What is known for sure, whether or not the app can be asked.
		expect((await shown(app('failed'))).note(gone)).toBe('No longer in Shelf');
		expect((await shown(app('failed'))).note(record())).toBe('Shelf is not connected');
		expect((await shown(app('disabled'))).note(record())).toBe('Shelf is turned off');
		expect((await shown([])).note(record())).toBe('shelf is not connected');
		expect((await shown(app('ready'))).note(record())).toBeUndefined();
		expect((await shown(app('loading'))).note(record())).toBeUndefined();
	});

	it("is its app's, by the app's title", async () => {
		expect((await shown(app('ready'))).owner(record())).toBe('Shelf');
	});

	it('has the name and icon of its kind, and of its type where that says neither', async () => {
		const types = [
			{
				id: 'shelf',
				icon: 'system/video',
				templates: [
					{ id: 'short', title: 'Short', icon: 'system/clock' },
					{ id: 'reel', title: 'Reel' },
				],
			},
		];
		const held = await keepers(kernelOf({ 'document-type-list': { types } }).kernel);
		const kind = (id?: string) =>
			held.kind(
				record({ type: 'shelf', source: { id: 'a', updatedAt: null, goneAt: null, kind: id } })
			);
		expect(kind('short')).toEqual({ title: 'Short', icon: 'system/clock' });
		expect(kind('reel')).toEqual({ title: 'Reel', icon: 'system/video' });
		// One its type has no longer, or none, shows as its type.
		expect([kind('gone'), kind()]).toEqual([undefined, undefined]);
		expect(held.kind(record({ type: 'other' }))).toBeUndefined();
	});

	it('says nothing more of one in the trash, or one Loam keeps', async () => {
		const held = await shown(app('failed'));
		const gone = record({ status: 'trashed', source: { id: 'a', updatedAt: null, goneAt: 5 } });
		expect(held.note(gone)).toBeUndefined();
		const { source: _, ...own } = record({ owner: 'local' });
		expect([held.note(own), held.owner(own)]).toEqual([undefined, undefined]);
	});

	it('has the apps read for it, and for no list without one', async () => {
		const { kernel, calls } = kernelOf({ 'app-list': { apps: app('ready') } });
		const { source: _, ...rest } = record({ owner: 'local' });
		const own: DocumentRecordV1 = rest;
		expect(keptIn([{ documents: [own] }, undefined])).toBe(false);
		expect(keptIn([])).toBe(false);
		expect(await keepersOf(kernel, false)).toBeUndefined();
		expect(calls).toEqual([]);
		// Told by what is listed: an app that is off or removed has no document type left to tell by.
		expect(keptIn([{ documents: [own, record()] }])).toBe(true);
		expect(await keepersOf(kernel, true)).toBeDefined();
		expect(calls).toEqual([
			['app-list', undefined],
			['document-type-list', { all: true }],
			['app-get', { instance: 'shelf' }],
		]);
	});

	it('says that its app is not connected once a call could not reach it, though Loam holds it ready', async () => {
		const noted = async (codes: string[]) => {
			const notices = codes.map((code) => ({ code, message: 'x' }));
			const answers = { 'app-list': { apps: app('ready') }, 'app-get': { notices } };
			return (await keepers(kernelOf(answers).kernel)).note(record());
		};
		expect(await noted(['DOCUMENT_LIST_INVALID', 'MOUNT_UNREACHABLE'])).toBe(
			'Shelf is not connected'
		);
		expect(await noted(['DOCUMENT_LIST_INVALID'])).toBeUndefined();
	});

	it('offers what its app does with it, and nothing where the row says that it is not connected', async () => {
		const offered = async (state: Parameters<typeof app>[0], codes: string[] = []) => {
			const { kernel } = kernelOf({
				'app-list': { apps: app(state) },
				'app-get': { notices: codes.map((code) => ({ code, message: 'x' })) },
				'document-type-list': {
					types: [{ id: 'clip', icon: 'i', templates: [], can: ['create', 'rename', 'trash'] }],
				},
			});
			const clip = record({ type: 'clip' });
			const note = (await keepers(kernel)).note(clip);
			return [note, await changesOf(kernel.call, clip)];
		};
		expect(await offered('ready')).toEqual([undefined, ['rename', 'trash']]);
		expect(await offered('ready', ['MOUNT_UNREACHABLE'])).toEqual(['Shelf is not connected', []]);
		expect(await offered('failed')).toEqual(['Shelf is not connected', []]);
	});

	describe('opened from its row', () => {
		/** A kernel that refuses to open one with `error`, and what the person who pressed asked of it. */
		const refusing = (error?: { code: string; message: string; suggestion: string }) => {
			const calls: Array<[string, { message: string }]> = [];
			const call = async (name: string, input: { message: string }) => {
				calls.push([name, input]);
				return name === 'document-open' && error ? { success: false, error } : { success: true };
			};
			const others = () => {
				throw new Error('It was not asked for the person who pressed');
			};
			return { kernel: { call: others, personCall: () => call } as unknown as LoamKernel, calls };
		};
		const full = {
			code: 'EDITOR_TAB_LIMIT',
			message: 'This project has as many tabs as it can hold',
			suggestion: 'Close one first',
		};

		it('says nothing where it opens', async () => {
			const { kernel, calls } = refusing();
			await openRow(kernel, record(), true);
			expect(calls).toEqual([['document-open', { document: 'doc_1', preview: true }]]);
			await openRow(null, record(), true);
		});

		it('says why it did not, to the person who pressed, in a toast no longer than one holds', async () => {
			const { kernel, calls } = refusing({
				...full,
				suggestion: `Close one ${'x'.repeat(300)}`,
			});
			await openRow(kernel, record(), false);
			expect(calls.map(([name]) => name)).toEqual(['document-open', 'toast-show']);
			expect(calls[1]?.[1].message).toMatch(
				/^Opening: This project has as many tabs as it can hold\. Close one x+$/
			);
			expect(calls[1]?.[1].message).toHaveLength(200);
		});

		it('cuts a long title before why it did not open and what to do', async () => {
			const why = `: ${full.message}. ${full.suggestion}`;
			// Not between the two halves of a letter either.
			for (const title of ['T'.repeat(200), '🎞'.repeat(100)]) {
				const { kernel, calls } = refusing(full);
				await openRow(kernel, record({ title }), false);
				const message = calls[1]?.[1].message as string;
				expect(message.length).toBeLessThanOrEqual(200);
				expect(message.slice(-why.length)).toBe(why);
				expect(message).toMatch(/^(T{9,}|(🎞){9,})…: /u);
			}
		});
	});

	it('is read again after a list that changed one, and not after one that changed none', async () => {
		const synced = { command: 'document-sync', success: true, mutation: true } as KernelEvent;
		expect(changesDocuments(synced)).toBe(false);
		expect(changesDocuments({ ...synced, document: 'doc_1' } as KernelEvent)).toBe(true);
		expect(changesDocuments({ ...synced, command: 'document-rename' } as KernelEvent)).toBe(true);
		// An app that connects or drops changes only a list that shows some of what apps keep.
		const refreshed = { command: 'app-instance-refresh', success: false } as KernelEvent;
		expect(changesDocuments(refreshed)).toBe(false);
		expect(changesDocuments(refreshed, true)).toBe(true);
		// So does an ask that found one it could not reach, which Loam goes on holding ready. It names a document then.
		const lost = { ...synced, success: false, document: 'doc_1' } as KernelEvent;
		expect(changesDocuments(lost)).toBe(false);
		expect(changesDocuments(lost, true)).toBe(true);
		// One refused, as in a project just closed to who asked, tells nobody anything.
		expect(changesDocuments({ ...synced, success: false } as KernelEvent, true)).toBe(false);
		expect(changesDocuments(synced, true)).toBe(false);
	});
});
