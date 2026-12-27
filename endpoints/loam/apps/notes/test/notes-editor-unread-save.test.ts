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

/** An open editor on a stored note, whose first read answers `reads`, and what the store then holds. */
async function openNote(reads: boolean) {
	const store = { text: 'Stored text' };
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
	editor.context = {
		client: {
			call: async (name: string, input: { text: string }) => {
				if (name === 'notes-content-set') store.text = input.text;
				else if (!reads)
					return { success: false, error: { code: 'TIMEOUT', message: 'no answer' } };
				return { success: true, data: { text: store.text, embeds: [] } };
			},
		},
	} as never;
	editor.connectedCallback();
	await settled();
	return { area, editor, store };
}

describe('saving a note after its first read', () => {
	it('writes the draft over the text it was read from', async () => {
		const { area, editor, store } = await openNote(true);
		area.value = 'Stored text, edited';
		await editor.save();
		expect(store.text).toBe('Stored text, edited');
	});

	it('keeps the stored text when the note was never read', async () => {
		const { area, editor, store } = await openNote(false);
		expect(editor.status).toContain('could not be read');
		area.value = 'x';
		await editor.save().catch(() => {});
		expect(store.text).toBe('Stored text');
	});
});

/** An editor whose reads each wait for an answer: the stored note, or none when `answer(false)`. */
function heldNote(text: string, embeds: string[] = []) {
	const store = { text, embeds };
	const reads: Array<(reads: boolean) => void> = [];
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
	editor.context = {
		client: {
			call: async (name: string, input: { text: string; embeds?: string[] }) => {
				if (name === 'notes-content-set') {
					store.text = input.text;
					// As the command does: left out, the stored embeds stay.
					store.embeds = input.embeds ?? store.embeds;
				} else if (!(await new Promise<boolean>((resolve) => reads.push(resolve))))
					return { success: false, error: { code: 'TIMEOUT', message: 'no answer' } };
				return { success: true, data: { ...store } };
			},
		},
	} as never;
	editor.connectedCallback();
	const answer = async (read: boolean) => {
		await settled();
		reads.shift()?.(read);
		await settled();
	};
	return { answer, area, editor, store };
}

describe('saving a note whose first read failed', () => {
	it('reads the note again, and asks before it writes over text the person never saw', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		await answer(false);
		area.value = 'x';
		const refused = expect(editor.save()).rejects.toThrow('has text you have not seen');
		await answer(true);
		await refused;
		expect(store.text).toBe('Stored text');
		expect(editor.conflict).toBe(true);
		expect(area.value).toBe('x');

		// Nor is it staged as the page goes, to be written on the next boot.
		expect(editor.pendingSave()).toBeNull();
		// A second save is refused too, until a person chooses.
		await expect(editor.save()).rejects.toThrow('has text you have not seen');
		editor.keepMine();
		await editor.save();
		expect(store.text).toBe('x');
	});

	it('takes the stored text when the person chooses it, and then saves edits to it', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		await answer(false);
		area.value = 'x';
		const refused = expect(editor.save()).rejects.toThrow('has text you have not seen');
		await answer(true);
		await refused;
		editor.useTheirs();
		expect(area.value).toBe('Stored text');
		area.value = 'Stored text, edited';
		await editor.save();
		expect(store.text).toBe('Stored text, edited');
	});

	it('says the note could not be read when the second read fails too', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		await answer(false);
		area.value = 'x';
		const refused = expect(editor.save()).rejects.toMatchObject({
			code: 'TIMEOUT',
			message: 'This note could not be read: no answer',
			suggestion: expect.stringContaining('Save again'),
		});
		await answer(false);
		await refused;
		expect(store.text).toBe('Stored text');
		expect(editor.dirty).toBe(true);
	});

	it('saves a note that turns out to be blank', async () => {
		const { answer, area, editor, store } = heldNote('');
		await answer(false);
		area.value = 'First draft';
		const saved = editor.save();
		await answer(true);
		await saved;
		expect(store.text).toBe('First draft');
	});

	it('keeps an embed added before the note was read beside the stored ones', async () => {
		const { answer, area, editor, store } = heldNote('Stored text', ['doc-2']);
		await answer(false);
		editor.embeds = ['doc-3'];
		const saved = editor.save();
		await answer(true);
		// The embeds changed, so the save reads the note's again just before it writes.
		await answer(true);
		await saved;
		expect(area.value).toBe('Stored text');
		expect(store).toEqual({ text: 'Stored text', embeds: ['doc-2', 'doc-3'] });
	});

	it('keeps to the most embeds a note may hold', async () => {
		const held = Array.from({ length: 20 }, (_, n) => `doc-${n + 10}`);
		const { answer, area, editor, store } = heldNote('Stored text', held);
		await answer(false);
		editor.embeds = ['doc-3'];
		area.value = 'Stored text';
		const saved = editor.save();
		await answer(true);
		await saved;
		expect(editor.embeds).toEqual(held);
		expect(store.embeds).toEqual(held);
	});

	it('says the draft is clean when the note holds just what was typed', async () => {
		const { answer, area, editor } = heldNote('Stored text');
		const said = vi.spyOn(editor, 'dispatchEvent');
		await answer(false);
		area.value = 'Stored text';
		const saved = editor.save();
		await answer(true);
		await saved;
		expect(editor.dirty).toBe(false);
		const last = said.mock.calls.at(-1)?.[0] as CustomEvent<{ dirty: boolean }>;
		expect(last?.detail).toEqual({ dirty: false });
	});

	it('ends the conflict when a clean draft takes a later change', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		area.value = 'x';
		await answer(true);
		expect(editor.conflict).toBe(true);
		// The person types the stored text back, and then the note changes elsewhere.
		area.value = 'Stored text';
		store.text = 'Changed elsewhere';
		editor.documentChanged({} as never);
		await answer(true);
		expect(area.value).toBe('Changed elsewhere');
		expect(editor.conflict).toBe(false);
		area.value = 'Changed elsewhere, edited';
		await editor.save();
		expect(store.text).toBe('Changed elsewhere, edited');
	});

	it('still asks about text the person never saw when a change to it is undone', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		area.value = 'x';
		await answer(true);
		for (const text of ['Changed elsewhere', 'Stored text']) {
			store.text = text;
			editor.documentChanged({} as never);
			await answer(true);
		}
		expect(editor.conflict).toBe(true);
		await expect(editor.save()).rejects.toThrow('has text you have not seen');
		editor.useTheirs();
		expect(area.value).toBe('Stored text');
	});

	it('takes a later change as its first read', async () => {
		const { answer, area, editor } = heldNote('Stored text');
		await answer(false);
		editor.documentChanged({} as never);
		await answer(true);
		expect(area.value).toBe('Stored text');
		expect(editor.conflict).toBe(false);
		area.value = 'Stored text, edited';
		expect(editor.pendingSave()).not.toBeNull();
	});
});

describe('saving a note while its first read is under way', () => {
	it('does not write a draft over stored text the person never saw', async () => {
		const { answer, area, editor, store } = heldNote('Stored text');
		area.value = 'x';
		const refused = expect(editor.save()).rejects.toThrow('has text you have not seen');
		await answer(true);
		await refused;
		expect(store.text).toBe('Stored text');
		expect(editor.conflict).toBe(true);
	});
});
