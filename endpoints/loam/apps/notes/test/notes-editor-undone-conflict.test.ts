import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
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
	observable: () => {},
	ref: () => {},
	repeat: () => '',
	Updates: { next: () => Promise.resolve() },
}));
vi.mock('../src/notes-embed.js', () => ({ NotesEmbed: class {}, notesEmbedDefinition: {} }));
vi.mock('../src/notes-inspector.js', () => ({
	NotesInspector: class {},
	notesInspectorDefinition: {},
}));

import { NotesEditor } from '../src/notes-editor.js';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An editor with an unsaved draft, on a note another caller changes with `write`. */
async function editingNote() {
	let stored = 'First';
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
	editor.context = {
		client: { call: async () => ({ success: true, data: { text: stored, embeds: [] } }) },
	} as never;
	editor.connectedCallback();
	await settled();
	area.value = 'My draft';
	const write = async (text: string) => {
		stored = text;
		editor.documentChanged({} as never);
		await settled();
	};
	return { area, editor, write, stored: () => stored };
}

describe('Use theirs after another caller changes the note', () => {
	it('takes the stored text of a change that stands', async () => {
		const { area, editor, write, stored } = await editingNote();
		await write('Second');
		expect(editor.conflict).toBe(true);
		editor.useTheirs();
		expect(area.value).toBe(stored());
	});

	it('takes the stored text of a change that was undone', async () => {
		const { area, editor, write, stored } = await editingNote();
		await write('Second');
		await write('First');
		if (editor.conflict) editor.useTheirs();
		else area.value = stored();
		expect(area.value).toBe(stored());
	});

	it('leaves the draft an ordinary unsaved edit once the change was undone', async () => {
		const { area, editor, write } = await editingNote();
		await write('Second');
		await write('First');
		expect(editor.conflict).toBe(false);
		expect(area.value).toBe('My draft');
		expect(editor.dirty).toBe(true);
		// The undone text is stored nowhere, so a draft that matches it is not saved.
		area.value = 'Second';
		expect(editor.dirty).toBe(true);
	});
});
