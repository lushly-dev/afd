/**
 * @fileoverview `notes-editor`, the type's editor (documents specification, 5.6, 5.7 and 10): a
 * `violet-text-area` from the kit, filling the frame, holding a draft until `save()`. It reports dirty on each
 * edit and its selection as a `text-range` in UTF-16 units, both as the SDK's events. `documentChanged`
 * re-reads: a clean draft takes the stored text, keeping the caret by offset; a dirty one says the note
 * changed elsewhere, with Keep mine and Use theirs, since D46's conflict rule is per property and the text is
 * one. Its client is a surface port fixed to the note's scope, so it reads and writes nothing of another.
 * `Insert link` lists the scope's documents, filtered as typed, and inserts a link token; `Embed` adds one to
 * the note's embeds, each a `loam-embed` under the text. After each save the shell's index is brought to what
 * the text links and embeds, by `document-link-add` and `-remove` (10).
 */

import { css, FASTElement, html, observable, ref, repeat, Updates } from '@lushly-dev/fast-element';
import {
	type AppContextV1,
	type DocumentChangeV1,
	type DocumentRecordV1,
	type DocumentRefV1,
	EDITOR_DIRTY_EVENT,
	EDITOR_SELECTION_EVENT,
	type EditorPendingSaveV1,
	type LoamEditorElementV1,
} from '@lushly-dev/loam-sdk';
import { linkChanges, linkToken } from './links.js';
import { NotesEmbed, notesEmbedDefinition } from './notes-embed.js';
import { NotesInspector, notesInspectorDefinition } from './notes-inspector.js';

interface TextArea extends HTMLElement {
	value: string;
}

/** What the picker offers: a document of the note's scope, by its title. */
interface Found {
	id: string;
	title: string;
}

/** What a note holds. */
interface NoteContent {
	text: string;
	embeds: string[];
}

/** What a read of the note found, and its place among the reads, in the order they began. */
interface NoteRead {
	content: NoteContent;
	turn: number;
}

/** A failed command as a rejection, with its code and suggestion, so the shell's toast can say them. */
function refusal(
	error: { code?: string; message?: string; suggestion?: string } | undefined
): Error {
	return Object.assign(new Error(error?.message ?? 'The note could not be saved'), {
		code: error?.code,
		suggestion: error?.suggestion,
	});
}

/** The most embeds a note holds, as `notes-content-set` takes them. */
const MAX_EMBEDS = 20;

/**
 * The embeds to write when the person changed theirs from `base` to `mine` and the note now holds `stored`: the
 * stored list with the person's removals and additions applied, in its order. When the person also reordered the
 * ones they had, their order wins for those, and the embeds added elsewhere go at the end. It cuts nothing: a
 * list over the most a note holds is the save's to refuse.
 */
export function combineEmbeds(stored: string[], base: string[], mine: string[]): string[] {
	const had = mine.filter((id) => base.includes(id));
	const reordered = had.join(' ') !== base.filter((id) => mine.includes(id)).join(' ');
	return reordered
		? [
				...mine.filter((id) => stored.includes(id) || !base.includes(id)),
				...stored.filter((id) => !mine.includes(id) && !base.includes(id)),
			]
		: [
				...stored.filter((id) => mine.includes(id) || !base.includes(id)),
				...mine.filter((id) => !base.includes(id) && !stored.includes(id)),
			];
}

const template = html<NotesEditor>`
	<div class="conflict" role="alert" ?hidden="${(x) => !x.conflict}">
		<p>This note changed elsewhere</p>
		<div class="actions">
			<violet-button class="keep" @click="${(x) => x.keepMine()}">Keep mine</violet-button>
			<violet-button class="theirs" @click="${(x) => x.useTheirs()}">Use theirs</violet-button>
		</div>
	</div>
	<p class="status" role="status">${(x) => x.status}</p>
	<violet-text-area
		${ref('area')}
		class="text"
		label="${(x) => x.document?.title ?? 'Note'}"
		rows="12"
		?readonly="${(x) => x.document?.readOnly === true}"
		@input="${(x, c) => x.edited(c.event)}"
		@keyup="${(x) => x.selected()}"
		@mouseup="${(x) => x.selected()}"
		@select="${(x) => x.selected()}"
	></violet-text-area>
	<div class="tools" ?hidden="${(x) => x.document?.readOnly === true}">
		<violet-button class="link" @click="${(x) => x.pick('link')}">Insert link</violet-button>
		<violet-button class="embed" @click="${(x) => x.pick('embed')}">Embed</violet-button>
	</div>
	<div
		class="picker"
		role="group"
		aria-label="${(x) => (x.picking === 'embed' ? 'Embed a document' : 'Insert a link')}"
		?hidden="${(x) => x.picking === null}"
		@keydown="${(x, c) => x.pickerKey(c.event as KeyboardEvent)}"
	>
		<violet-text-field
			${ref('filter')}
			class="filter"
			label="Find a document"
			@input="${(x) => x.find()}"
		></violet-text-field>
		<p class="count" role="status">${(x) => x.counted}</p>
		<ul class="found" aria-label="Documents" ?hidden="${(x) => x.found.length === 0}">
			${repeat(
				(x) => x.found,
				html<Found, NotesEditor>`<li>
					<violet-button appearance="quiet" class="choice" @click="${(d, c) => c.parent.choose(d)}"
						>${(d) => d.title}</violet-button
					>
				</li>`
			)}
		</ul>
		<p class="none" ?hidden="${(x) => x.found.length > 0}">No documents match</p>
		<violet-button class="cancel" @click="${(x) => x.closePicker()}">Cancel</violet-button>
	</div>
	<ul class="embeds" aria-label="Embedded documents" ?hidden="${(x) => x.embeds.length === 0}">
		${repeat(
			(x) => x.embeds,
			html<string, NotesEditor>`<li>
				<loam-embed :document="${(id) => id}"></loam-embed>
				<violet-button
					class="unembed"
					:ariaLabel="${(id, c) => `Remove embed: ${c.parent.titles[id] ?? 'document'}`}"
					@click="${(id, c) => c.parent.unembed(id)}"
					>Remove embed</violet-button
				>
			</li>`
		)}
	</ul>
`;

const styles = css`
	:host {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		box-sizing: border-box;
		block-size: 100%;
		padding: var(--violet-space-layout-page);
		/* The text keeps a floor (below); when the picker and the embeds need more than the height, the editor scrolls. */
		overflow-y: auto;
	}
	[hidden] {
		display: none;
	}
	p {
		margin: 0;
	}
	.status:empty {
		display: none;
	}
	.status {
		color: var(--violet-color-state-danger-text);
	}
	.conflict {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		/*
		 * A message is its tint and state border, as violet-alert is (Refined, D159): the border is transparent in
		 * light and dark and the message's only edge in high contrast; forced colors draws it as CanvasText.
		 */
		border: 1px solid var(--violet-color-state-warning-border);
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
	.conflict[hidden] {
		display: none;
	}
	.actions {
		display: flex;
		gap: var(--violet-space-inline-tight);
	}
	.tools,
	.picker {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--violet-space-inline-tight);
	}
	.picker {
		flex-direction: column;
		align-items: stretch;
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		/* A card one surface step up with the card shadow, no drawn edge, as violet-card is (Refined, D159). */
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
	}
	.picker[hidden],
	.tools[hidden],
	.embeds[hidden],
	.none[hidden],
	.found[hidden] {
		display: none;
	}
	.count {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	ul {
		display: grid;
		gap: var(--violet-space-stack-tight);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.none {
		color: var(--violet-color-text-secondary);
	}
	.embeds li {
		display: grid;
		gap: var(--violet-space-stack-tight);
		justify-items: start;
	}
	.embeds loam-embed {
		justify-self: stretch;
	}
	.text {
		flex: 1 1 auto;
		/* About three lines and the frame: squashed below that, its frame spills over the tools under it. */
		min-block-size: calc(var(--violet-size-target-natural) * 3);
	}
	.text::part(field),
	.text::part(control-frame) {
		block-size: 100%;
	}
	.text::part(field) {
		display: flex;
		flex-direction: column;
	}
	.text::part(control-frame) {
		flex: 1 1 auto;
	}
	.text::part(control) {
		box-sizing: border-box;
		block-size: 100%;
		resize: none;
	}
	@media (forced-colors: active) {
		.conflict,
		.picker {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
		.status {
			color: CanvasText;
		}
	}
`;

export class NotesEditor extends FASTElement implements LoamEditorElementV1 {
	context?: AppContextV1;
	/** What `document` holds, observed under this name: see there. */
	declare reference?: DocumentRefV1;
	declare conflict: boolean;
	declare status: string;
	declare area: TextArea;
	declare filter: TextArea;
	/** The documents embedded under the text, in order: the draft's, saved with it. */
	declare embeds: string[];
	/** The picker open, for a link or an embed, or null. */
	declare picking: 'link' | 'embed' | null;
	declare found: Found[];
	/** The picker's count of what it found, read out as it changes. */
	declare counted: string;
	/** Each embedded document's title, for its Remove button's name. */
	declare titles: Record<string, string>;
	/** The text as last read or saved: the draft is dirty when it differs, as it does from null, an unknown one. */
	#saved: string | null = '';
	/** The embeds as last read or saved, as a key. */
	#savedEmbeds = '';
	/** The caret when the picker opened, where a link goes. */
	#caret: [number, number] = [0, 0];
	#finding = 0;
	/** The other text a conflict found, until a person chooses. */
	#theirs = '';
	/** What the note held when last read or saved, not `#theirs` once a save has replaced that; null when unknown. */
	#note: NoteContent | null = null;
	/** Reads of the note begun, and the latest begun of those that have answered. */
	#begun = 0;
	#answered = 0;
	/** The latest begun that failed: an older one's answer does not end what it says. */
	#failed = 0;
	/** The latest begun that found text other than the save in flight's: an older one says nothing of a conflict. */
	#other = 0;
	#selection = '';
	/** What a save in flight is writing: its own event's re-read may land before the save returns. */
	#saving: NoteContent | null = null;
	/** A re-read during the save in flight found something other than what it is writing. */
	#met = false;
	/** The save in flight: one at a time, so two never overlap and a re-read never meets a half-written draft. */
	#writing: Promise<void> = Promise.resolve();
	#reading: Promise<void> | null = null;
	/** The re-reads under way, which a save waits for: one may hold text the save has since replaced. */
	#rereads: Promise<void> = Promise.resolve();
	/** Whether the note has been read: until then a save would write over text the person never saw. */
	#loaded = false;
	/** The first read found text under what was already typed: a save waits for the person to choose. */
	#unseen = false;
	/** The conflict arrived while a save ran, which did not settle it: a later save waits for the person too. */
	#arrived = false;
	/** Whether the shell was last told that the note is unsaved. */
	#told = false;
	/** Why the last read failed, for a save that needed it. */
	#failure: { code?: string; message?: string } | undefined;

	constructor() {
		super();
		this.conflict = false;
		this.status = '';
		this.embeds = [];
		this.picking = null;
		this.found = [];
		this.counted = '';
		this.titles = {};
	}

	/**
	 * Its note, which the template shows. FAST calls `<name>Changed` as an observable is set, and
	 * `documentChanged` is the shell's hook: observed as `document`, the note was read before the text area existed.
	 */
	get document(): DocumentRefV1 | undefined {
		return this.reference;
	}

	set document(value: DocumentRefV1 | undefined) {
		this.reference = value;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#reading ??= this.#read();
	}

	/** The text area takes focus, as Enter on the tab asks (5.8). */
	override focus(options?: FocusOptions): void {
		this.#control()?.focus(options);
	}

	get draft(): string {
		return this.area?.value ?? '';
	}

	get dirty(): boolean {
		return (
			this.draft !== this.#saved ||
			this.embeds.join(' ') !== this.#savedEmbeds ||
			(this.#arrived && this.conflict)
		);
	}

	#control(): HTMLTextAreaElement | null {
		return this.area?.shadowRoot?.querySelector('textarea') ?? null;
	}

	async #content(): Promise<NoteRead | undefined> {
		const id = this.document?.id;
		if (!id || !this.context) return undefined;
		const turn = ++this.#begun;
		const result = await this.context.client.call<{ text: string; embeds?: string[] }>(
			'notes-content-get',
			{ document: id }
		);
		if (!result.success || typeof result.data?.text !== 'string') {
			// A later read has said what the note holds.
			if (turn < this.#answered) return undefined;
			this.#failed = Math.max(this.#failed, turn);
			this.status = `This note could not be read: ${result.error?.message ?? 'no answer'}`;
			this.#failure = { code: result.error?.code, message: this.status };
			return undefined;
		}
		if (turn > this.#failed) this.status = '';
		return { content: { text: result.data.text, embeds: result.data.embeds ?? [] }, turn };
	}

	/**
	 * The embeds the note holds now, read just before a save that changes them, so one added elsewhere since the
	 * last read is kept. It changes nothing a read of the text does. Unread, the save is refused: an older list
	 * would remove what was added since.
	 */
	async #storedEmbeds(id: string): Promise<string[]> {
		const result = await this.context?.client.call<{ embeds?: unknown }>('notes-content-get', {
			document: id,
		});
		const embeds = result?.success ? result.data?.embeds : undefined;
		if (Array.isArray(embeds) && embeds.every((each) => typeof each === 'string')) return embeds;
		throw refusal({
			code: result?.error?.code,
			message: `This note's embeds could not be read, so it was not saved: ${result?.error?.message ?? 'no answer'}`,
			suggestion: 'Save again once the note can be read.',
		});
	}

	/** The note holds what this read found, unless one begun after it has already answered. */
	#hold({ content, turn }: NoteRead): boolean {
		if (turn < this.#answered) return false;
		this.#answered = turn;
		this.#note = content;
		return true;
	}

	async #read(): Promise<void> {
		const read = await this.#content();
		if (read === undefined) return;
		const { content } = read;
		const { text } = content;
		const first = !this.#loaded;
		const edited = this.dirty;
		const embeds = content.embeds.join(' ');
		const held = this.#note;
		const newest = this.#hold(read);
		if (this.#saving) {
			// An older one too: it may hold text this save has since replaced, which the person has not seen.
			this.#meet(read, this.#saving);
			return;
		}
		if (!newest) return;
		// Embeds follow the store while this draft has not changed them.
		if (first || this.embeds.join(' ') === this.#savedEmbeds) {
			this.#savedEmbeds = embeds;
			// Before the first read this holds only what the person added, which is kept.
			const added = first ? this.embeds.filter((id) => !content.embeds.includes(id)) : [];
			this.embeds = [...content.embeds, ...added].slice(0, MAX_EMBEDS);
		}
		if (first) {
			const typed = this.draft !== '';
			this.#saved = text;
			this.#loaded = true;
			// Do not clobber edits the person already typed before the initial read returned.
			if (!typed) {
				this.#replace(text);
			} else if (text !== '' && text !== this.draft) {
				this.#theirs = text;
				this.#unseen = true;
				this.conflict = true;
			}
			// The note may hold just what was typed or added.
			if (edited && !this.dirty) this.#report();
			return;
		}
		// The note still holds what a save wrote over the other text, which only this conflict now has.
		if (this.#arrived && text === (held ? held.text : this.#saved) && text !== this.#theirs) return;
		// The store holds the draft itself, as after this editor's own save: clean, with no conflict.
		if (text === this.draft) {
			this.#saved = text;
			this.#settle();
			this.#report();
			return;
		}
		// The other change was undone: no conflict is left, unless the person has yet to see the stored text.
		if (text === this.#saved) {
			this.#theirs = text;
			if (!this.#unseen) this.#settle();
			return;
		}
		if (!this.dirty) {
			this.#saved = text;
			this.#settle();
			this.#replace(text);
			return;
		}
		// Neither loses text until a person chooses (D7).
		this.#theirs = text;
		this.conflict = true;
	}

	/** A re-read while a save runs: it changes no draft, and other text is a conflict the save does not settle. */
	#meet({ content: { text, embeds }, turn }: NoteRead, saving: NoteContent): void {
		if (text === saving.text && embeds.join(' ') === saving.embeds.join(' ')) return;
		this.#met = true;
		if (text === saving.text || turn < this.#other) return;
		this.#other = turn;
		// The text the save began from: nothing else changed, or the other change was undone.
		if (text === this.#saved) this.#settle();
		else if (!this.conflict || text !== this.#theirs) this.#arrive(text);
	}

	#arrive(text: string): void {
		this.#theirs = text;
		this.#arrived = true;
		this.conflict = true;
		// A tab the shell takes for saved closes without asking.
		if (!this.#told) this.#report();
	}

	/** No conflict is left. */
	#settle(): void {
		this.#unseen = false;
		this.#arrived = false;
		this.conflict = false;
	}

	/** The draft becomes `text`, the caret kept by offset. */
	#replace(text: string): void {
		const control = this.#control();
		const start = control?.selectionStart ?? 0;
		const end = control?.selectionEnd ?? 0;
		if (this.area) this.area.value = text;
		void Updates.next().then(() => {
			const now = this.#control();
			if (now && this.matches(':focus-within')) {
				now.setSelectionRange(Math.min(start, text.length), Math.min(end, text.length));
			}
		});
	}

	#report(): void {
		this.#told = this.dirty;
		this.dispatchEvent(
			new CustomEvent(EDITOR_DIRTY_EVENT, {
				detail: { dirty: this.#told },
				bubbles: true,
				composed: true,
			})
		);
	}

	edited(event: Event): boolean {
		// The text area's own event: the native one, composed out of its shadow root, is the same edit.
		if (!(event instanceof CustomEvent)) return true;
		this.#report();
		this.selected();
		return true;
	}

	selected(): boolean {
		const control = this.#control();
		if (!control) return true;
		const range = { kind: 'text-range', start: control.selectionStart, end: control.selectionEnd };
		const key = `${range.start} ${range.end}`;
		if (key === this.#selection) return true;
		this.#selection = key;
		this.dispatchEvent(
			new CustomEvent(EDITOR_SELECTION_EVENT, { detail: range, bubbles: true, composed: true })
		);
		return true;
	}

	/** A save would write over text the person has not seen, and they have not chosen yet. */
	get #undecided(): boolean {
		return (this.#unseen || this.#arrived) && this.conflict;
	}

	/**
	 * Synchronous snapshot of the unsaved draft for `pagehide` staging (#3399). None while `save()` would refuse
	 * it, as a staged draft is written on the next boot without asking.
	 */
	pendingSave(): EditorPendingSaveV1 | null {
		const id = this.document?.id;
		if (!id || !this.#loaded || !this.dirty || this.#undecided) return null;
		// The embeds only when the person changed them, as a save sends them, combined with the newest the editor
		// has read, since it cannot read the note now. Too many to stage, the text goes alone and the stored stay;
		// with no text to save either, nothing is staged, so no old text is written on the next boot.
		const base = this.#savedEmbeds ? this.#savedEmbeds.split(' ') : [];
		const embeds =
			this.embeds.join(' ') === this.#savedEmbeds
				? undefined
				: combineEmbeds(this.#note?.embeds ?? base, base, this.embeds);
		const fits = !embeds || embeds.length <= MAX_EMBEDS;
		if (!fits && this.draft === this.#saved) return null;
		const staged = embeds && fits ? { embeds } : {};
		return {
			command: 'notes-content-set',
			input: { document: id, text: this.draft, ...staged },
		};
	}

	/** Write the draft through `notes-content-set`; rejecting keeps the tab dirty (5.5). */
	save(): Promise<void> {
		const next = this.#writing.then(() => this.#write());
		// The chain continues past a rejection; the caller sees it.
		this.#writing = next.catch(() => {});
		return next;
	}

	async #write(): Promise<void> {
		await this.#reading;
		const id = this.document?.id;
		if (!id || !this.context || !this.dirty) return;
		if (!this.#loaded) {
			await this.#read();
			if (!this.#loaded) {
				throw refusal({ ...this.#failure, suggestion: 'Save again once the note can be read.' });
			}
			if (!this.dirty) return;
		}
		if (this.#undecided) {
			throw refusal({
				code: 'CONFLICT',
				message: 'This note has text you have not seen, so it was not saved',
				suggestion: 'Choose Keep mine or Use theirs, then save again.',
			});
		}
		let text = this.draft;
		const mine = [...this.embeds];
		const before = this.#savedEmbeds ? this.#savedEmbeds.split(' ') : [];
		// Embeds go with the text only when the person changed them, combined with what the note holds now; left
		// out, the command keeps the stored ones, whoever added them since this editor last read the note.
		const changed = mine.join(' ') !== this.#savedEmbeds;
		let sent: NoteContent = { text, embeds: mine };
		// The save is under way from here: a change read meanwhile is one it has not settled.
		this.#saving = sent;
		this.#other = this.#answered;
		this.#met = false;
		let known = true;
		let note = sent;
		try {
			if (changed) {
				const embeds = combineEmbeds(await this.#storedEmbeds(id), before, mine);
				if (this.#undecided) {
					throw refusal({
						code: 'CONFLICT',
						message: 'This note changed elsewhere before it was saved, so it was not saved',
						suggestion: 'Choose Keep mine or Use theirs, then save again.',
					});
				}
				if (embeds.length > MAX_EMBEDS) {
					throw refusal({
						code: 'NOTE_EMBEDS_FULL',
						message: `With the embeds added elsewhere this note would hold ${embeds.length}, more than ${MAX_EMBEDS}, so it was not saved`,
						suggestion: 'Remove an embed, then save again.',
					});
				}
				// The draft as it is now, Use theirs or typing during the read included.
				text = this.draft;
				sent = { text, embeds };
				note = sent;
				this.#saving = sent;
			}
			const { embeds } = sent;
			const result = await this.context.client.call<{ text?: unknown; embeds?: unknown }>(
				'notes-content-set',
				{ document: id, text, ...(changed ? { embeds } : {}) }
			);
			if (!result.success) throw refusal(result.error);
			// What the save stored, read in the same step as its write.
			const stored = result.data?.embeds;
			if (Array.isArray(stored) && stored.every((each) => typeof each === 'string')) {
				sent = { text, embeds: stored };
				note = sent;
				this.#saving = sent;
			}
			await this.#reread();
			// Whether the other change came before this save or after it, only the note can say.
			while (this.#met) {
				this.#met = false;
				const held = await this.#content();
				if (held) this.#hold(held);
				known = held !== undefined;
				await this.#reread();
				note = this.#note ?? note;
			}
		} finally {
			this.#saving = null;
		}
		this.#saved = text;
		// Unread back, what the save's own answer said it stored.
		const held = (known ? note : sent).embeds;
		this.#savedEmbeds = held.join(' ');
		// The note's embeds, with what the person added and without what they removed, and any change they made to
		// the embeds while it saved applied to that, so an embed added elsewhere does not read as one they removed.
		this.embeds = combineEmbeds(combineEmbeds(held, before, mine), mine, this.embeds);
		this.#note = known ? note : null;
		if (note.text !== text && note.text === this.draft) {
			this.#saved = known ? note.text : null;
			this.#settle();
		} else if (note.text !== text) this.#arrive(note.text);
		else if (!this.#arrived) this.#settle();
		if (!this.#undecided) this.#report();
		// The links are of what the note holds: text that replaced this save's is its own writer's to link.
		if (known && note.text === text) await this.#link(id, text, note.embeds);
		// Resolved, the shell would let a closing editor go, and the choice with it.
		if (this.#undecided) {
			throw refusal({
				code: 'CONFLICT',
				message: 'This note changed elsewhere while it was being saved',
				suggestion: 'Choose Keep mine or Use theirs.',
			});
		}
	}

	/** Every re-read asked for so far, and any asked for meanwhile, has answered. */
	async #reread(): Promise<void> {
		let seen: Promise<void>;
		do {
			seen = this.#rereads;
			await seen;
		} while (seen !== this.#rereads);
	}

	/**
	 * The shell's index brought to what the saved note links and embeds, through this surface's port, so only
	 * links within the note's scope are read or changed (10). A link the shell refuses is left out.
	 */
	async #link(id: string, text: string, embeds: string[]): Promise<void> {
		const { client, documents } = this.context as AppContextV1;
		if (!documents) return;
		const held = (await documents.links(id)).out.map(({ link }) => link);
		const { add, remove } = linkChanges(text, embeds, held);
		for (const { to, kind } of add) await client.call('document-link-add', { from: id, to, kind });
		for (const link of remove) await client.call('document-link-remove', { link });
	}

	/** Open the picker for a link at the caret, or for an embed (10). */
	pick(mode: 'link' | 'embed'): void {
		const control = this.#control();
		this.#caret = [control?.selectionStart ?? 0, control?.selectionEnd ?? 0];
		this.picking = mode;
		if (this.filter) this.filter.value = '';
		void this.find();
		void Updates.next().then(() =>
			this.filter?.shadowRoot?.querySelector<HTMLInputElement>('input')?.focus()
		);
	}

	/** The scope's documents whose title holds what is typed, at most 20, by the `documents` grant. */
	async find(): Promise<void> {
		const turn = ++this.#finding;
		const query = this.filter?.value.trim() ?? '';
		const found: DocumentRecordV1[] =
			(await this.context?.documents?.list({ ...(query ? { query } : {}), limit: 20 })) ?? [];
		if (turn !== this.#finding) return;
		this.found = found.map(({ id, title }) => ({ id, title }));
		// Said politely, as the list changes under the field (A-S5).
		this.counted = found.length === 1 ? '1 document' : `${found.length} documents`;
	}

	/** A link's token inserted at the caret, or an embed added, and the picker closed. */
	choose(found: Found): void {
		if (this.picking === 'link') {
			const [start, end] = this.#caret;
			const token = linkToken(found.id, found.title);
			this.#replace(`${this.draft.slice(0, start)}${token}${this.draft.slice(end)}`);
			this.#caret = [start + token.length, start + token.length];
		} else if (!this.embeds.includes(found.id) && this.embeds.length < MAX_EMBEDS) {
			this.embeds = [...this.embeds, found.id];
		}
		this.closePicker();
		this.#report();
	}

	/** The embeds' titles, read through the `documents` grant as the list changes. */
	embedsChanged(): void {
		const documents = this.context?.documents;
		if (!documents || !this.embeds) return;
		void Promise.all(
			this.embeds.map(async (id) => [id, (await documents.get(id))?.title ?? 'document'] as const)
		).then((pairs) => {
			this.titles = Object.fromEntries(pairs);
		});
	}

	/** Remove an embed; focus goes to the next Remove, else the previous, else `Embed` (A-B2). */
	unembed(id: string): void {
		const at = this.embeds.indexOf(id);
		this.embeds = this.embeds.filter((each) => each !== id);
		this.#report();
		void Updates.next().then(() => {
			const buttons = [...(this.shadowRoot?.querySelectorAll<HTMLElement>('.unembed') ?? [])];
			(
				buttons[at] ??
				buttons[at - 1] ??
				this.shadowRoot?.querySelector<HTMLElement>('.embed')
			)?.focus();
		});
	}

	/** Escape closes the picker and gives focus back to the text. */
	pickerKey(event: KeyboardEvent): boolean {
		if (event.key !== 'Escape') return true;
		event.stopPropagation();
		this.closePicker();
		return false;
	}

	closePicker(): void {
		this.picking = null;
		const [start, end] = this.#caret;
		void Updates.next().then(() => {
			const control = this.#control();
			control?.focus();
			control?.setSelectionRange(start, end);
		});
	}

	/** Another call changed the note: an agent's, another editor's save, an undo, or this one's (5.7). */
	documentChanged(_change: DocumentChangeV1): void {
		this.#rereads = Promise.allSettled([this.#rereads, this.#read()]).then(() => {});
	}

	/** Keep the draft: the stored text is what it now differs from, and the next save writes it over. */
	keepMine(): void {
		this.#saved = this.#note?.text ?? null;
		this.#settle();
		this.#report();
	}

	/** Take the other text. The draft is clean, or an unsaved edit when a save had replaced that text. */
	useTheirs(): void {
		this.#saved = this.#note?.text ?? null;
		this.#replace(this.#theirs);
		this.#settle();
		this.#report();
	}

	dispose(): void {
		this.conflict = false;
	}
}
observable(NotesEditor.prototype, 'reference');
observable(NotesEditor.prototype, 'conflict');
observable(NotesEditor.prototype, 'status');
observable(NotesEditor.prototype, 'embeds');
observable(NotesEditor.prototype, 'picking');
observable(NotesEditor.prototype, 'found');
observable(NotesEditor.prototype, 'counted');
observable(NotesEditor.prototype, 'titles');

/** The type's editor, inspector and embed, each in the app's registry with its shadow root on it. */
export async function defineNotesElements(context: AppContextV1): Promise<void> {
	const { registry } = context;
	const shadowOptions = { mode: 'open' as const, customElementRegistry: registry };
	await Promise.all([
		FASTElement.define(NotesEditor, {
			name: 'notes-editor',
			template,
			styles,
			registry,
			shadowOptions,
		}),
		FASTElement.define(NotesInspector, { ...notesInspectorDefinition, registry, shadowOptions }),
		FASTElement.define(NotesEmbed, { ...notesEmbedDefinition, registry, shadowOptions }),
	]);
}
