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

/**
 * An editor on a note holding `First`, with `Mine` typed and its save under way. The save reaches the store at
 * `land` and answers at `answer`, so another caller's `write` can come before it, or between the two.
 */
async function savingNote() {
	let stored = 'First';
	let embeds: string[] = [];
	let fails = false;
	const removed: string[] = [];
	const editor = new NotesEditor();
	const area = { value: '' };
	const gates: Array<{ land: () => void; answer: (success: boolean) => void }> = [];
	const heldReads: Array<() => void> = [];
	const said = vi.spyOn(editor, 'dispatchEvent');
	let hold = false;
	editor.area = area as never;
	editor.document = { id: 'doc-1', title: 'Alpha', type: 'notes', readOnly: false } as never;
	const changed = async () => {
		editor.documentChanged({} as never);
		await settled();
	};
	editor.context = {
		client: {
			call: async (name: string, input: { text: string; embeds?: string[]; link: string }) => {
				if (name === 'document-link-remove') removed.push(input.link);
				if (name.startsWith('document-link')) return { success: true };
				if (name === 'notes-content-set') {
					// As the command does: the embeds stored keep theirs when the call leaves them out.
					let landed = embeds;
					const success = await new Promise<boolean>((answer) =>
						gates.push({
							land: () => {
								stored = input.text;
								embeds = input.embeds ?? embeds;
								landed = embeds;
							},
							answer,
						})
					);
					return success
						? { success, data: { text: input.text, embeds: landed } }
						: { success, error: { code: 'TIMEOUT', message: 'no answer' } };
				}
				if (fails) return { success: false, error: { code: 'TIMEOUT', message: 'no answer' } };
				const data = { text: stored, embeds };
				if (hold) await new Promise<void>((resolve) => heldReads.push(resolve));
				if (fails) return { success: false, error: { code: 'TIMEOUT', message: 'no answer' } };
				return { success: true, data };
			},
		},
		documents: {
			get: async () => undefined,
			links: async () => ({
				out: embeds.map((to) => ({ link: { id: `link-${to}`, to, kind: 'embed' } })),
			}),
		},
	} as never;
	editor.connectedCallback();
	await settled();

	/** Start a save, and hold it. */
	const begin = async () => {
		const done = editor.save();
		await settled();
		const gate = gates.shift();
		if (!gate) throw new Error('The save did not reach the store');
		return {
			/** The store takes the text, and says so to every editor, this one included. */
			land: async () => {
				gate.land();
				await changed();
			},
			answer: async (success = true) => {
				gate.answer(success);
				await done;
			},
		};
	};
	area.value = 'Mine';
	return {
		area,
		editor,
		begin,
		stored: () => stored,
		embeds: () => embeds,
		removed,
		/** Whether the shell was last told the note is unsaved: what a closing tab goes by. */
		told: () =>
			(said.mock.lastCall?.[0] as CustomEvent<{ dirty: boolean }> | undefined)?.detail.dirty,
		/** The person types over the draft. */
		type: (text: string) => {
			area.value = text;
			editor.edited(new CustomEvent('input'));
		},
		failReads: (failing = true) => {
			fails = failing;
		},
		write: async (text: string, held: string[] = []) => {
			stored = text;
			embeds = held;
			await changed();
		},
		/** Reads from now on see the store at once and answer at `release`. */
		holdReads: () => {
			hold = true;
		},
		release: async () => {
			hold = false;
			for (const resolve of heldReads.splice(0)) resolve();
			await settled();
		},
		/** One held read answers, by its place among those still held. */
		answerRead: async (index: number) => {
			heldReads.splice(index, 1)[0]?.();
			await settled();
		},
	};
}

const CONFLICT = { code: 'CONFLICT' };

type Note = Awaited<ReturnType<typeof savingNote>>;

/** Another caller's change after the save is stored: the note holds the change. */
async function changeAfter(note: Note) {
	const save = await note.begin();
	await save.land();
	await note.write('Theirs');
	// Rejected, so that a tab closing with this save keeps the editor and its notice.
	await expect(save.answer()).rejects.toMatchObject(CONFLICT);
}

/** Another caller's change before the save is stored: the save has replaced it. */
async function changeBefore(note: Note) {
	const save = await note.begin();
	await note.write('Theirs');
	expect(note.editor.conflict).toBe(true);
	await save.land();
	await expect(save.answer()).rejects.toMatchObject(CONFLICT);
}

describe.each([
	['the note holds the other change', changeAfter, 'Theirs'],
	['the save replaced the other change', changeBefore, 'Mine'],
])('another caller changes a note while its save runs, and %s', (_, change, held) => {
	it('keeps the conflict, and refuses later saves and the staged draft until a person chooses', async () => {
		const note = await savingNote();
		await change(note);
		expect(note.editor.conflict).toBe(true);
		expect(note.editor.dirty).toBe(true);
		await expect(note.editor.save()).rejects.toMatchObject(CONFLICT);
		note.area.value = 'Mine, edited';
		await expect(note.editor.save()).rejects.toMatchObject(CONFLICT);
		expect(note.editor.pendingSave()).toBeNull();
		expect(note.stored()).toBe(held);
	});

	it('is still there after a re-read that finds nothing new', async () => {
		const note = await savingNote();
		await change(note);
		await note.write(note.stored());
		expect(note.editor.conflict).toBe(true);
		note.editor.useTheirs();
		expect(note.area.value).toBe('Theirs');
	});

	it('saves the draft after Keep mine', async () => {
		const note = await savingNote();
		await change(note);
		note.editor.keepMine();
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(note.stored() !== 'Mine');
		note.area.value = 'Mine, edited';
		const save = await note.begin();
		await save.land();
		await save.answer();
		expect(note.stored()).toBe('Mine, edited');
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(false);
	});

	it('shows the other text after Use theirs, unsaved when the note does not hold it', async () => {
		const note = await savingNote();
		await change(note);
		note.editor.useTheirs();
		expect(note.area.value).toBe('Theirs');
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(note.stored() !== 'Theirs');
	});
});

describe('a save that meets a change', () => {
	it('leaves no conflict when no one else changed the note, even as the person types on', async () => {
		const note = await savingNote();
		const save = await note.begin();
		note.area.value = 'Mine, typed on';
		await save.land();
		expect(note.editor.conflict).toBe(false);
		await save.answer();
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(true);
		expect(note.editor.pendingSave()).not.toBeNull();
	});

	it('leaves no conflict when its own change is read late', async () => {
		const note = await savingNote();
		const save = await note.begin();
		note.holdReads();
		await save.land();
		note.area.value = 'Mine, typed on';
		const answered = save.answer();
		await settled();
		await note.release();
		await answered;
		expect(note.editor.conflict).toBe(false);
	});

	it('does not take text it replaced from a read that answers after it', async () => {
		const note = await savingNote();
		const save = await note.begin();
		note.holdReads();
		await note.write('Theirs');
		await save.land();
		const answered = expect(save.answer()).rejects.toMatchObject(CONFLICT);
		await settled();
		await note.release();
		await answered;
		expect(note.area.value).toBe('Mine');
		expect(note.editor.conflict).toBe(true);
	});

	// The held reads, in the order they began, and the order they answer in.
	it.each([
		['the text it replaced', ['Theirs'], [1, 0], 'Theirs'],
		['the newest text it replaced', ['Theirs', 'Newest'], [2, 1, 0], 'Newest'],
		['the text it replaced, not the one before', ['First', 'Theirs'], [2, 1, 0], 'Theirs'],
		['nothing when the change was undone', ['Theirs', 'First'], [2, 1, 0], null],
		['nothing when the undone text answers before its undo', ['Theirs', 'First'], [2, 0, 0], null],
	] as const)('offers %s when reads answer out of order', async (_, writes, order, offered) => {
		const note = await savingNote();
		const save = await note.begin();
		note.holdReads();
		for (const text of writes) await note.write(text);
		await save.land();
		for (const index of order) await note.answerRead(index);
		const answered = save.answer().then(
			() => null,
			(cause) => cause
		);
		await settled();
		await note.release();
		expect((await answered)?.code ?? null).toBe(offered === null ? null : 'CONFLICT');
		expect(note.editor.conflict).toBe(offered !== null);
		if (offered === null) return;
		note.editor.useTheirs();
		expect(note.area.value).toBe(offered);
		expect(note.editor.dirty).toBe(true);
	});

	it.each([
		['the later read', 0, 'could not be read'],
		['the earlier read', 1, ''],
	])(
		'says the note could not be read by whether %s failed, whichever answers last',
		async (_, failing, status) => {
			const note = await savingNote();
			note.holdReads();
			await note.write('Second');
			await note.write('Third');
			// The later read answers first.
			for (const [turn, index] of [1, 0].entries()) {
				note.failReads(turn === failing);
				await note.answerRead(index);
			}
			if (status) expect(note.editor.status).toContain(status);
			else expect(note.editor.status).toBe('');
		}
	);

	it('clears a conflict that was shown before it began', async () => {
		const note = await savingNote();
		await note.write('Theirs');
		expect(note.editor.conflict).toBe(true);
		const save = await note.begin();
		await save.land();
		await save.answer();
		expect(note.stored()).toBe('Mine');
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(false);
	});

	it('asks again when the text it settled is written once more before it answers', async () => {
		const note = await savingNote();
		await note.write('Theirs');
		const save = await note.begin();
		await save.land();
		await note.write('Theirs');
		await expect(save.answer()).rejects.toMatchObject(CONFLICT);
		expect(note.editor.conflict).toBe(true);
		await expect(note.editor.save()).rejects.toMatchObject(CONFLICT);
	});

	it('leaves no conflict when the change is undone before the save is stored', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await note.write('Theirs');
		await note.write('First');
		await save.land();
		await save.answer();
		expect(note.editor.conflict).toBe(false);
		expect(note.editor.dirty).toBe(false);
	});

	it('keeps the conflict when the save fails', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await note.write('Theirs');
		await expect(save.answer(false)).rejects.toMatchObject({ code: 'TIMEOUT' });
		await expect(note.editor.save()).rejects.toMatchObject(CONFLICT);
		note.editor.useTheirs();
		expect(note.area.value).toBe('Theirs');
		expect(note.editor.dirty).toBe(false);
	});

	it('sees a change that lands while it is reading the note back', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await note.write('Theirs');
		await save.land();
		note.holdReads();
		const answered = expect(save.answer()).rejects.toMatchObject(CONFLICT);
		await settled();
		await note.write('Newest');
		await note.release();
		await answered;
		expect(note.editor.conflict).toBe(true);
		expect(note.area.value).toBe('Mine');
		note.editor.keepMine();
		expect(note.stored()).toBe('Newest');
		expect(note.editor.dirty).toBe(true);
	});

	it('sees a change whose read starts while it waits for an earlier one', async () => {
		const note = await savingNote();
		const save = await note.begin();
		note.holdReads();
		await save.land();
		const answered = expect(save.answer()).rejects.toMatchObject(CONFLICT);
		await settled();
		const releaseFirst = note.release();
		note.holdReads();
		void note.write('Theirs');
		await releaseFirst;
		await note.release();
		await answered;
		expect(note.editor.conflict).toBe(true);
	});

	it.each([
		['before', 'keepMine'],
		['before', 'useTheirs'],
		['after', 'keepMine'],
		['after', 'useTheirs'],
	] as const)(
		'leaves the draft unsaved when the note cannot be read back: changed %s, %s',
		async (when, choose) => {
			const note = await savingNote();
			const save = await note.begin();
			if (when === 'after') await save.land();
			await note.write('Theirs');
			note.failReads();
			if (when === 'before') await save.land();
			await expect(save.answer()).rejects.toMatchObject(CONFLICT);
			note.editor[choose]();
			expect(note.editor.dirty).toBe(true);
		}
	);

	it('offers text that arrives after a failed read back, not the older one', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await save.land();
		await note.write('Theirs');
		note.failReads();
		await expect(save.answer()).rejects.toMatchObject(CONFLICT);
		note.failReads(false);
		await note.write('Newest');
		note.editor.useTheirs();
		expect(note.area.value).toBe('Newest');
		expect(note.editor.dirty).toBe(false);
	});

	it('does not call a typed copy of replaced text saved when the note cannot be read back', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await note.write('Theirs');
		note.failReads();
		await save.land();
		note.type('Theirs');
		await save.answer().catch(() => {});
		expect(note.stored()).toBe('Mine');
		expect(note.told()).toBe(true);
	});

	it('does not take an embed the save replaced when the note cannot be read back', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await note.write('Mine', ['doc-3']);
		note.failReads();
		await save.land();
		await save.answer();
		expect(note.editor.embeds).toEqual(note.embeds());
	});

	it('keeps an embed removed when another caller writes it back beside its own', async () => {
		const note = await savingNote();
		note.area.value = 'First';
		await note.write('First', ['doc-2']);
		note.area.value = 'Mine';
		note.editor.embeds = [];
		const save = await note.begin();
		await save.land();
		await note.write('Mine', ['doc-2', 'doc-3']);
		await save.answer();
		expect(note.editor.embeds).toEqual(['doc-3']);
		expect(note.editor.dirty).toBe(true);
	});

	it('says the note is unsaved when the person had typed back to the saved text', async () => {
		const note = await savingNote();
		const save = await note.begin();
		note.type('First');
		expect(note.told()).toBe(false);
		await save.land();
		await note.write('Theirs');
		expect(note.told()).toBe(true);
		await expect(save.answer()).rejects.toMatchObject(CONFLICT);
		expect(note.told()).toBe(true);
	});

	it('takes what the note holds when the change is undone while it is read back', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await save.land();
		await note.write('Theirs');
		note.holdReads();
		const answered = expect(save.answer()).rejects.toMatchObject(CONFLICT);
		await settled();
		await note.write('Mine');
		await note.release();
		await answered;
		note.editor.useTheirs();
		expect(note.area.value).toBe('Theirs');
		expect(note.editor.dirty).toBe(true);
	});

	it('keeps an embed the person added when another change arrives', async () => {
		const note = await savingNote();
		note.editor.embeds = ['doc-2'];
		await changeAfter(note);
		expect(note.editor.embeds).toEqual(['doc-2']);
		note.editor.keepMine();
		const save = await note.begin();
		await save.land();
		await save.answer();
		expect(note.stored()).toBe('Mine');
		expect(note.embeds()).toEqual(['doc-2']);
	});

	it('takes an embed another caller added beside the person’s, and leaves its link', async () => {
		const note = await savingNote();
		note.editor.embeds = ['doc-2'];
		const save = await note.begin();
		await save.land();
		await note.write('Mine', ['doc-2', 'doc-3']);
		await save.answer();
		expect(note.editor.embeds).toEqual(['doc-2', 'doc-3']);
		expect(note.editor.dirty).toBe(false);
		expect(note.removed).toEqual([]);
	});

	it('leaves the links alone when the note cannot be read back', async () => {
		const note = await savingNote();
		const save = await note.begin();
		await save.land();
		await note.write('Mine', ['doc-3']);
		note.failReads();
		await save.answer();
		expect(note.removed).toEqual([]);
	});

	it('offers the newest text when the note changes again before a person chooses', async () => {
		const note = await savingNote();
		await changeBefore(note);
		await note.write('Newest');
		expect(note.area.value).toBe('Mine');
		expect(note.editor.conflict).toBe(true);
		note.editor.useTheirs();
		expect(note.area.value).toBe('Newest');
		expect(note.editor.dirty).toBe(false);
	});
});
