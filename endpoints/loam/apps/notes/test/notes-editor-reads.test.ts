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

async function controlledEditor() {
	let stored = 'First';
	const pending: Array<() => void> = [];
	let hold = false;
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
	editor.context = {
		client: {
			call: async () => {
				const snapshot = stored;
				if (hold) await new Promise<void>((resolve) => pending.push(resolve));
				return { success: true, data: { text: snapshot, embeds: [] } };
			},
		},
	} as never;
	editor.connectedCallback();
	await settled();
	return {
		area,
		editor,
		setStored: (text: string) => {
			stored = text;
		},
		holdReads: (v = true) => {
			hold = v;
		},
		triggerChange: () => {
			editor.documentChanged({} as never);
		},
		resolveRead: async (index: number) => {
			const [fn] = pending.splice(index, 1);
			fn?.();
			await settled();
		},
	};
}

describe('NotesEditor out-of-order documentChanged reads', () => {
	it('control: in-order reads leave clean editor showing newest text', async () => {
		const { area, editor, setStored, holdReads, triggerChange, resolveRead } =
			await controlledEditor();
		holdReads(true);
		setStored('Second');
		triggerChange();
		setStored('Third');
		triggerChange();
		await resolveRead(0);
		await resolveRead(0);
		expect(area.value).toBe('Third');
		expect(editor.dirty).toBe(false);
	});

	it('out-of-order read reverts a clean editor to stale text', async () => {
		const { area, setStored, holdReads, triggerChange, resolveRead } = await controlledEditor();
		holdReads(true);
		setStored('Second');
		triggerChange();
		setStored('Third');
		triggerChange();
		await resolveRead(1);
		expect(area.value).toBe('Third');
		await resolveRead(0);
		expect(area.value, 'stale read overwrote newer text').toBe('Third');
	});

	it('out-of-order read after external undo re-raises stale conflict and Use theirs marks undone text saved', async () => {
		const { area, editor, setStored, holdReads, triggerChange, resolveRead } =
			await controlledEditor();
		area.value = 'My draft';
		holdReads(true);
		setStored('Second');
		triggerChange();
		setStored('First');
		triggerChange();
		await resolveRead(1);
		expect(editor.conflict).toBe(false);
		await resolveRead(0);
		expect(editor.conflict, 'stale read re-raised undone conflict').toBe(false);
	});
});
