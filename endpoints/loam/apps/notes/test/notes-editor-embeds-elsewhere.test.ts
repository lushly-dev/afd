import type { AppCallContextV1, AppStoreV1 } from '@lushly-dev/loam-sdk';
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

import { handlers } from '../src/handlers.js';
import { combineEmbeds, NotesEditor } from '../src/notes-editor.js';

const DOC = 'doc_000000000001';
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function memoryStore(): AppStoreV1 {
	const data = new Map<string, unknown>();
	return {
		async get<T>(key: string) {
			const value = data.get(key);
			return value === undefined ? undefined : (structuredClone(value) as T);
		},
		async put(key: string, value: unknown) {
			data.set(key, structuredClone(value));
		},
		async delete(key: string) {
			data.delete(key);
		},
		async list() {
			return [...data.entries()].map(([key, value]) => ({ key, value: structuredClone(value) }));
		},
	};
}

type Result = { success: boolean; data?: unknown; undoArgs?: Record<string, unknown> };

/**
 * An editor on a note holding `First` and `embeds`, its calls run by Notes' own handlers over one store, and an
 * agent writing the same note through them. The agent's writes reach the editor only when `tell` says so: a
 * change the editor has not yet heard of is the case the issue names.
 */
async function openNote(embeds: string[]) {
	const store = memoryStore();
	const context = (): AppCallContextV1 => ({
		traceId: 'tr',
		store,
		now: () => 1_700_000_000_000,
		config: {},
		scope: { workspace: 'w1' },
		client: { call: async () => ({ success: true, data: { out: [] } }) } as never,
	});
	const commands = handlers as Record<
		string,
		(input: unknown, context: AppCallContextV1) => Promise<Result>
	>;
	const run = (name: string, input: unknown) => {
		const command = commands[name];
		if (!command) throw new Error(`Notes has no command ${name}`);
		return command(input, context());
	};
	await run('notes-content-set', { document: DOC, text: 'First', embeds });
	const saves: Result[] = [];
	/** The editor's next read waits at `read`, and its next save's answer at `save`, until released. */
	const gates: { read?: Promise<void>; save?: Promise<void>; failRead?: boolean } = {};
	const gate = (which: 'read' | 'save') => {
		let release = () => {};
		gates[which] = new Promise<void>((resolve) => {
			release = resolve;
		});
		return async () => {
			release();
			await settled();
		};
	};
	const editor = new NotesEditor();
	const area = { value: '' };
	editor.area = area as never;
	editor.document = { id: DOC, title: 'Alpha', type: 'notes', readOnly: false } as never;
	editor.context = {
		client: {
			call: async (name: string, input: unknown) => {
				if (name.startsWith('document-link')) return { success: true };
				if (name === 'notes-content-get') {
					const waiting = gates.read;
					gates.read = undefined;
					await waiting;
					if (gates.failRead) {
						gates.failRead = false;
						return { success: false, error: { code: 'TIMEOUT', message: 'no answer' } };
					}
				}
				const result = await run(name, input);
				if (name === 'notes-content-set') {
					saves.push(result);
					const waiting = gates.save;
					gates.save = undefined;
					await waiting;
				}
				return result;
			},
		},
		documents: { get: async () => undefined, links: async () => ({ out: [] }) },
	} as never;
	editor.connectedCallback();
	await settled();
	const held = async () =>
		(await run('notes-content-get', { document: DOC })).data as { text: string; embeds: string[] };
	return {
		editor,
		held,
		saves,
		/** The editor's next read waits; the release answers it. */
		holdRead: () => gate('read'),
		/** The editor's next save is stored at once and answers at the release. */
		holdSave: () => gate('save'),
		/** The editor's next read fails. */
		failRead: () => {
			gates.failRead = true;
		},
		type: (text: string) => {
			area.value = text;
			editor.edited(new CustomEvent('input'));
		},
		/** An agent writes the note; the editor hears of it only when `tell` is set. */
		agent: async (input: { text?: string; embeds: string[] }, tell = false) => {
			const { text } = await held();
			await run('notes-content-set', {
				document: DOC,
				text: input.text ?? text,
				embeds: input.embeds,
			});
			if (tell) {
				editor.documentChanged({} as never);
				await settled();
			}
		},
		/** The editor's last save undone, as the shell's undo runs it. */
		undo: async () => {
			const last = saves.at(-1);
			if (!last?.undoArgs) throw new Error('No save to undo');
			await run('notes-content-set', last.undoArgs);
			return held();
		},
	};
}

describe.each([
	['before the editor hears of it', false],
	['after the editor heard of it', true],
])('an embed another caller added to an open note, %s', (_, tell) => {
	it('survives a save of the text alone, and undo restores the note as it was before the save', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		await note.agent({ embeds: ['doc_a', 'doc_y'] }, tell);
		await note.editor.save();
		expect(await note.held()).toMatchObject({ text: 'Mine', embeds: ['doc_a', 'doc_y'] });
		expect(note.editor.embeds).toEqual(['doc_a', 'doc_y']);
		expect(note.editor.dirty).toBe(false);
		expect(await note.undo()).toMatchObject({ text: 'First', embeds: ['doc_a', 'doc_y'] });
	});

	it('survives a save where the person embedded another document', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		await note.agent({ embeds: ['doc_a', 'doc_y'] }, tell);
		await note.editor.save();
		expect((await note.held()).embeds).toEqual(['doc_a', 'doc_y', 'doc_x']);
		expect(note.editor.embeds).toEqual(['doc_a', 'doc_y', 'doc_x']);
		expect(note.editor.dirty).toBe(false);
		expect(await note.undo()).toMatchObject({ text: 'First', embeds: ['doc_a', 'doc_y'] });
	});

	it('survives a save where the person removed another embed', async () => {
		const note = await openNote(['doc_a', 'doc_b']);
		note.editor.unembed('doc_a');
		await note.agent({ embeds: ['doc_a', 'doc_b', 'doc_y'] }, tell);
		await note.editor.save();
		expect((await note.held()).embeds).toEqual(['doc_b', 'doc_y']);
		expect(note.editor.embeds).toEqual(['doc_b', 'doc_y']);
		expect(await note.undo()).toMatchObject({ embeds: ['doc_a', 'doc_b', 'doc_y'] });
	});

	it('leaves an embed the person removed removed, whatever else changed', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.unembed('doc_a');
		await note.agent({ text: 'First', embeds: ['doc_a', 'doc_y'] }, tell);
		await note.editor.save();
		expect(await note.held()).toMatchObject({ text: 'Mine', embeds: ['doc_y'] });
		expect(note.editor.embeds).toEqual(['doc_y']);
		expect(await note.undo()).toMatchObject({ text: 'First', embeds: ['doc_a', 'doc_y'] });
	});
});

describe('a save that changes embeds, when the note changes around it', () => {
	it('is refused, and keeps the draft, when the note’s embeds cannot be read first', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		await note.agent({ embeds: ['doc_a', 'doc_y'] });
		note.failRead();
		await expect(note.editor.save()).rejects.toThrow('could not be read');
		expect(await note.held()).toMatchObject({ text: 'First', embeds: ['doc_a', 'doc_y'] });
		expect(note.editor.dirty).toBe(true);
		await note.editor.save();
		expect(await note.held()).toMatchObject({ text: 'Mine', embeds: ['doc_a', 'doc_y', 'doc_x'] });
	});

	it('is refused when other text arrives while it reads the embeds, and writes nothing', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		const release = note.holdRead();
		const saved = note.editor.save();
		await settled();
		await note.agent({ text: 'Theirs', embeds: ['doc_a'] }, true);
		expect(note.editor.conflict).toBe(true);
		const refused = expect(saved).rejects.toMatchObject({ code: 'CONFLICT' });
		await release();
		await refused;
		expect(note.saves).toHaveLength(0);
		expect((await note.held()).text).toBe('Theirs');
		expect(note.editor.pendingSave()).toBeNull();
	});

	it('writes the other text when the person takes it while the embeds are read', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		const release = note.holdRead();
		const saved = note.editor.save();
		await settled();
		await note.agent({ text: 'Theirs', embeds: ['doc_a'] }, true);
		note.editor.useTheirs();
		await release();
		await saved;
		expect(await note.held()).toMatchObject({ text: 'Theirs', embeds: ['doc_a', 'doc_x'] });
		expect(note.editor.conflict).toBe(false);
	});

	it('writes what the person typed while the embeds were read', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		const release = note.holdRead();
		const saved = note.editor.save();
		await settled();
		note.type('Mine, typed on');
		await release();
		await saved;
		expect(await note.held()).toMatchObject({ text: 'Mine, typed on', embeds: ['doc_a', 'doc_x'] });
		expect(note.editor.dirty).toBe(false);
	});

	it('is refused past the most embeds a note holds, and keeps the draft', async () => {
		const many = Array.from({ length: 19 }, (_, n) => `doc_${n}`);
		const note = await openNote(many);
		note.editor.embeds = [...many, 'doc_x'];
		await note.agent({ embeds: [...many, 'doc_y'] });
		await expect(note.editor.save()).rejects.toMatchObject({ code: 'NOTE_EMBEDS_FULL' });
		expect((await note.held()).embeds).toEqual([...many, 'doc_y']);
		expect(note.editor.dirty).toBe(true);
	});

	it('keeps an embed added elsewhere when the person changes embeds while a save runs', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		await note.agent({ embeds: ['doc_a', 'doc_y'] });
		const release = note.holdSave();
		const saved = note.editor.save();
		await settled();
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		await release();
		await saved;
		expect(note.editor.embeds).toEqual(['doc_a', 'doc_y', 'doc_x']);
		expect(note.editor.dirty).toBe(true);
		await note.editor.save();
		expect((await note.held()).embeds).toEqual(['doc_a', 'doc_y', 'doc_x']);
	});
});

describe('a draft staged as the page goes', () => {
	it('carries the embeds only when the person changed them, so the stored ones stay otherwise', async () => {
		const note = await openNote(['doc_a']);
		note.type('Mine');
		expect(note.editor.pendingSave()?.input).toEqual({ document: DOC, text: 'Mine' });
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		expect(note.editor.pendingSave()?.input).toEqual({
			document: DOC,
			text: 'Mine',
			embeds: ['doc_a', 'doc_x'],
		});
	});

	it('stages the text alone past the most embeds, and nothing when the text is unchanged', async () => {
		const many = Array.from({ length: 19 }, (_, n) => `doc_${n}`);
		const note = await openNote(many);
		note.editor.embeds = [...many, 'doc_x'];
		await note.agent({ embeds: [...many, 'doc_y'] }, true);
		expect(note.editor.pendingSave()).toBeNull();
		note.type('Mine');
		expect(note.editor.pendingSave()?.input).toEqual({ document: DOC, text: 'Mine' });
	});

	it('keeps an embed the editor has heard was added elsewhere', async () => {
		const note = await openNote(['doc_a']);
		note.editor.embeds = [...note.editor.embeds, 'doc_x'];
		await note.agent({ embeds: ['doc_a', 'doc_y'] }, true);
		expect(note.editor.pendingSave()?.input).toEqual({
			document: DOC,
			text: 'First',
			embeds: ['doc_a', 'doc_y', 'doc_x'],
		});
	});
});

describe('combineEmbeds', () => {
	it('starts from the stored list and applies the person’s additions and removals', () => {
		expect(combineEmbeds(['a', 'y', 'b'], ['a', 'b'], ['b', 'x'])).toEqual(['y', 'b', 'x']);
	});

	it('takes an embed both added once', () => {
		expect(combineEmbeds(['a', 'x'], ['a'], ['a', 'x'])).toEqual(['a', 'x']);
	});

	it('keeps an embed removed elsewhere removed', () => {
		expect(combineEmbeds(['b'], ['a', 'b'], ['a', 'b', 'x'])).toEqual(['b', 'x']);
	});

	it('keeps the person’s order for the embeds they had when they reordered, and puts others’ last', () => {
		expect(combineEmbeds(['c', 'a', 'y', 'b'], ['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual([
			'c',
			'b',
			'a',
			'y',
		]);
	});

	it('cuts nothing, so a list past the most a note holds is for the save to refuse', () => {
		const stored = Array.from({ length: 20 }, (_, n) => `s${n}`);
		expect(combineEmbeds(stored, [], ['x'])).toHaveLength(21);
	});
});
