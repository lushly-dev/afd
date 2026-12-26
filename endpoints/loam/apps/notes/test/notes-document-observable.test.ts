import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', async () => {
	const { observable } = await vi.importActual<
		typeof import('@lushly-dev/fast-element/observable.js')
	>('@lushly-dev/fast-element/observable.js');
	return {
		FASTElement: class {
			connectedCallback(): void {}
			dispatchEvent(): boolean {
				return true;
			}
			matches(): boolean {
				return false;
			}
		},
		css: () => '',
		html: () => '',
		observable,
		ref: () => {},
		repeat: () => '',
		Updates: { next: () => Promise.resolve() },
	};
});

import { NotesEditor } from '../src/notes-editor.js';
import { NotesEmbed } from '../src/notes-embed.js';
import { NotesInspector } from '../src/notes-inspector.js';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('FAST observable("document") collides with Loam documentChanged hook', () => {
	it('NotesEditor fires two notes-content-get reads on mount (mount.ts sets context, document, then connects)', async () => {
		const calls: string[] = [];
		const editor = new NotesEditor();
		const area = { value: '' };
		editor.context = {
			client: {
				call: async (name: string) => {
					calls.push(name);
					return { success: true, data: { text: 'Stored note', embeds: [] } };
				},
			},
		} as never;
		editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
		editor.area = area as never;
		editor.connectedCallback();
		await settled();
		expect(calls, 'expected one initial read, got duplicate read from observable setter').toEqual([
			'notes-content-get',
		]);
	});

	it('NotesEditor opens blank and dirty when document setter read resolves before area attaches', async () => {
		const editor = new NotesEditor();
		editor.context = {
			client: {
				call: async () => ({ success: true, data: { text: 'Stored note', embeds: [] } }),
			},
		} as never;
		editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
		await settled();
		const area = { value: '' };
		editor.area = area as never;
		editor.connectedCallback();
		await settled();
		expect(area.value, 'editor opened blank despite stored text').toBe('Stored note');
		expect(editor.dirty, 'unmodified opened note reported dirty').toBe(false);
	});

	it('NotesEmbed and NotesInspector also fire duplicate reads on mount', async () => {
		const embedCalls: string[] = [];
		const embed = new NotesEmbed();
		embed.context = {
			client: {
				call: async (name: string) => {
					embedCalls.push(name);
					return { success: true, data: { text: 'Body', embeds: [] } };
				},
			},
		} as never;
		embed.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: true } as never;
		embed.connectedCallback();
		await settled();
		expect(embedCalls).toEqual(['notes-content-get']);

		const inspectorCalls: string[] = [];
		const inspector = new NotesInspector();
		inspector.context = {
			documents: {
				links: async (id: string) => {
					inspectorCalls.push(id);
					return { out: [], in: [] };
				},
			},
		} as never;
		inspector.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
		inspector.connectedCallback();
		await settled();
		expect(inspectorCalls).toEqual(['doc-1']);
	});
});

describe('NotesEmbed out-of-order documentChanged reads', () => {
	it('keeps the newest text when an earlier read answers last', async () => {
		const answers: Array<(text: string) => void> = [];
		const embed = new NotesEmbed();
		embed.context = {
			client: {
				call: () =>
					new Promise((resolve) =>
						answers.push((text) => resolve({ success: true, data: { text, embeds: [] } }))
					),
			},
		} as never;
		embed.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: true } as never;
		embed.connectedCallback();
		embed.documentChanged({} as never);
		answers[1]?.('Second');
		await settled();
		answers[0]?.('First');
		await settled();
		expect(embed.text).toBe('Second');
	});
});
