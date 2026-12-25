/**
 * Unit tests for `NotesEditor` initial-load semantics (#3399):
 * loading an existing non-empty note populates the draft cleanly without flagging a false conflict,
 * while edits typed before the initial read returns are preserved.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => {
	class MockFASTElement {
		connectedCallback(): void {}
		dispatchEvent(): boolean {
			return true;
		}
		matches(): boolean {
			return false;
		}
	}
	const tag = () => '';
	return {
		FASTElement: MockFASTElement,
		css: tag,
		html: tag,
		observable: () => {},
		ref: () => {},
		repeat: () => '',
		Updates: { next: () => Promise.resolve() },
	};
});

vi.mock('../src/notes-embed.js', () => ({
	NotesEmbed: class {},
	notesEmbedDefinition: {},
}));

vi.mock('../src/notes-inspector.js', () => ({
	NotesInspector: class {},
	notesInspectorDefinition: {},
}));

import { NotesEditor } from '../src/notes-editor.js';

function makeEditor(call: (name: string, input: unknown) => Promise<unknown>): {
	editor: NotesEditor;
	area: { value: string };
} {
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = {
		id: 'doc-1',
		title: 'Alpha',
		type: 'notes',
		readOnly: false,
	} as never;
	editor.context = {
		client: { call },
	} as never;
	return { editor, area };
}

describe('NotesEditor initial load (#3399)', () => {
	it('populates an existing non-empty note cleanly without flagging a conflict', async () => {
		const { editor, area } = makeEditor(async () => ({
			success: true,
			data: { text: 'Alpha text', embeds: [] },
		}));

		editor.connectedCallback();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(area.value).toBe('Alpha text');
		expect(editor.conflict).toBe(false);
		expect(editor.dirty).toBe(false);
		expect(editor.pendingSave()).toBeNull();
	});

	it('preserves text typed before the initial read returns and flags conflict when stored text differs', async () => {
		let resolveRead: ((value: unknown) => void) | undefined;
		const { editor, area } = makeEditor(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				})
		);

		editor.connectedCallback();
		area.value = 'Typed before load';
		expect(editor.pendingSave()).toBeNull();

		resolveRead?.({ success: true, data: { text: 'Stored elsewhere', embeds: [] } });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(area.value).toBe('Typed before load');
		expect(editor.conflict).toBe(true);
		expect(editor.dirty).toBe(true);
		// A staged draft is written on the next boot without asking, so none is staged before the person chooses.
		expect(editor.pendingSave()).toBeNull();
		editor.keepMine();
		expect(editor.pendingSave()).toEqual({
			command: 'notes-content-set',
			input: { document: 'doc-1', text: 'Typed before load', embeds: [] },
		});
	});

	it('preserves text typed on a newly created blank note without conflict', async () => {
		let resolveRead: ((value: unknown) => void) | undefined;
		const { editor, area } = makeEditor(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				})
		);

		editor.connectedCallback();
		area.value = 'First draft';

		resolveRead?.({ success: true, data: { text: '', embeds: [] } });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(area.value).toBe('First draft');
		expect(editor.conflict).toBe(false);
		expect(editor.dirty).toBe(true);
		expect(editor.pendingSave()).toEqual({
			command: 'notes-content-set',
			input: { document: 'doc-1', text: 'First draft', embeds: [] },
		});
	});
});
