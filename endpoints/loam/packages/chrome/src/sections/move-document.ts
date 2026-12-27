/**
 * @fileoverview `loam-move-document` (documents specification, 8.1; D265), in a chunk of its own: the dialog that asks which
 * project a document goes to. Any menu opens it with the event `loam-move-document`, whose detail is `{ document }` and, where
 * the menu can tell, `goesOn`, whether it may still take focus; `apps/surfaces.ts` loads this. A field searches the
 * projects the person can open, as `project-list` does, and a `violet-listbox` shows them. The field keeps focus and points
 * at the chosen row, which the arrows move and Enter moves the document to. Archived projects, and the one the document is
 * in, are not offered.
 *
 * `document-move` does the rest. What it refuses is said here, and the dialog stays. What it did is said in a toast,
 * which opens the document where it is now, and has Undo when the command says how to undo it. Every name said is one
 * read once the call has answered. Every call, a toast's too, is that of the person who asked: once they have left, each is
 * refused, so nobody after them is told. The dialog goes with the project and the person it was asked in.
 */

import { css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type { AppSummary, LoamKernel, ProjectV1 } from '@lushly-dev/loam-kernel';
import type {
	CommandResult,
	DocumentRecordV1,
	DocumentTypeV1,
	ScopeV1,
} from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/listbox/define';
import '@lushly-dev/violet-elements/option/define';
import type { VioletListbox } from '@lushly-dev/violet-elements/listbox';
import { actionButton } from '../apps/action-styles.js';
import { focusFallback } from '../apps/focus-fallback.js';
import { deepActiveElement } from '../elements/events.js';
import { trapTab } from '../elements/focus.js';
import type { LoamShell } from '../elements/shell.js';
import { bindUndo, type LoamToast } from '../elements/toast.js';
import { el, resetsProjectAccess } from './dom.js';
import {
	backWords,
	homeArchivedWords,
	inToast,
	isFinal,
	type MoveNames,
	movedOnWords,
	movedWords,
	noAppWords,
	notBackWords,
	READ_FAILED,
	refusedWords,
	thereWords,
} from './move-words.js';
import type { LoamTree } from './tree.js';

/** How many projects show at once: a search finds the others. */
const ROWS = 100;
/** As long as a toast may last, since its Undo goes with it. */
const TOAST_MS = 30_000;

type Call = LoamKernel['call'];
type Refusal = Awaited<ReturnType<Call>>['error'];

const template = html<LoamMoveDocument>`
	<dialog
		aria-labelledby="heading"
		@keydown="${(x, c) => x.keydown(c.event as KeyboardEvent)}"
		@close="${(x) => x.closed()}"
	>
		<h2 id="heading" dir="auto">${(x) => `Move ${x.heading}`}</h2>
		<p class="note" ?hidden="${(x) => !x.note}">${(x) => x.note}</p>
		<form id="move" ?hidden="${(x) => x.fixed}" @submit="${(x, c) => x.submit(c.event)}">
			<label
				>Project
				<input
					type="text"
					role="combobox"
					aria-autocomplete="list"
					aria-expanded="${(x) => String(x.any)}"
					aria-controls="projects"
					maxlength="200"
					autocomplete="off"
					spellcheck="false"
					placeholder="Search by name, customer or purpose"
					@input="${(x) => x.search(true)}"
					@keydown="${(x, c) => x.fieldKey(c.event as KeyboardEvent)}"
			/></label>
			<violet-listbox
				id="projects"
				label="Projects"
				selection-follows-focus
				@change="${(x) => x.pressed()}"
				@click="${(x, c) => x.rowPressed(c.event)}"
				@keydown="${(x, c) => x.listKey(c.event as KeyboardEvent)}"
			></violet-listbox>
			<p class="found" role="status">${(x) => x.found}</p>
		</form>
		<p class="failure" role="alert">${(x) => x.failure}</p>
		<div class="actions">
			<button type="submit" form="move" class="action primary" ?hidden="${(x) => x.fixed}">
				Move
			</button>
			<button type="button" class="action" @click="${(x) => x.close()}">
				${(x) => (x.fixed ? 'Close' : 'Cancel')}
			</button>
		</div>
	</dialog>
`;

const styles = css`
	:host {
		display: contents;
	}
	dialog {
		box-sizing: border-box;
		inline-size: min(92vw, calc(var(--violet-shell-size-main-min) * 1.4));
		max-block-size: 80dvh;
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
	}
	dialog[open],
	form {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
	}
	[hidden],
	p:empty {
		display: none !important;
	}
	h2,
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	h2 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	p {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	label {
		display: grid;
		gap: var(--violet-space-stack-tight);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	label,
	.found {
		color: var(--violet-color-text-secondary);
	}
	.failure {
		color: var(--violet-color-state-danger-text);
	}
	input {
		box-sizing: border-box;
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-field-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-field-background);
		color: var(--violet-color-field-text);
		font: inherit;
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	input::placeholder {
		color: var(--violet-color-field-placeholder);
	}
	input:hover {
		border-color: var(--violet-color-field-border-hover);
	}
	input:focus-visible {
		border-color: var(--violet-color-field-border-focus);
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	dialog::backdrop {
		background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
	}
	/* The list scrolls by itself, and its rows wrap: two names may differ only at their ends. */
	violet-listbox {
		--violet-listbox-min-inline-size: 0;
		--violet-listbox-max-block-size: 40dvh;
	}
	violet-option::part(label),
	violet-option::part(description) {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	violet-listbox:not(:has(violet-option)) {
		display: none;
	}
	/* The chosen row is where Enter moves the document while focus stays in the field. */
	violet-option[selected]::part(control) {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	.actions {
		display: flex;
		justify-content: end;
		gap: var(--violet-space-inline-tight);
	}
	@media (forced-colors: active) {
		dialog {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
		label,
		.found,
		.failure {
			color: CanvasText;
		}
		input {
			border-color: ButtonText;
			background: Field;
			color: FieldText;
		}
		input:focus-visible {
			outline-color: Highlight;
		}
		violet-option[selected]::part(control) {
			outline-color: Highlight;
		}
	}
`;

export class LoamMoveDocument extends FASTElement {
	/** The document's title. */
	declare heading: string;
	/** What to know before the move: that it cannot be undone, or that there can be none. */
	declare note: string;
	/** No choice of project would move it, so there is none to make. */
	declare fixed: boolean;
	/** Whether the list has a project in it. */
	declare any: boolean;
	/** Why there are no projects, or not all of them. */
	declare found: string;
	declare failure: string;
	shell!: LoamShell;
	call!: Call;
	record!: DocumentRecordV1;
	goesOn?: (() => boolean) | undefined;
	/** What had focus, then what is beside it, since the document's row or tab may go with it. */
	#back: Array<() => Element | null | undefined> = [];
	#projects = new Map<string, string>();
	/** What the person chose by a press or an arrow, which a search keeps while it finds it. */
	#picked = '';
	#pressing = false;
	#unread = false;
	#searches = 0;
	#searching: Promise<void> | undefined;
	#moving = false;
	#shown = false;
	#closed = false;
	#off?: () => void;

	constructor() {
		super();
		this.heading = this.note = this.found = this.failure = '';
		this.fixed = this.any = false;
	}

	get #dialog(): HTMLDialogElement {
		return this.shadowRoot?.querySelector('dialog') as HTMLDialogElement;
	}
	get #field(): HTMLInputElement {
		return this.shadowRoot?.querySelector('input') as HTMLInputElement;
	}
	get #list(): VioletListbox {
		return this.shadowRoot?.querySelector('violet-listbox') as VioletListbox;
	}
	get isClosed(): boolean {
		return this.#closed;
	}
	get isOpen(): boolean {
		return this.#shown && !this.#closed && this.isConnected;
	}

	override disconnectedCallback(): void {
		this.#off?.();
		super.disconnectedCallback();
	}

	/** Close once the project or the person it is asked in has gone: from before the first read, so none is missed. */
	watch(): void {
		this.#off = this.shell.kernel?.subscribe((event) => {
			if (event.scopeChanged || resetsProjectAccess(event)) this.close();
		});
	}

	/** Show it, with focus in the field, once the projects are read. */
	async open(): Promise<void> {
		this.#back = placesFrom(this.shell);
		if (!this.fixed) await this.search();
		// The person has gone on to something else while all this was read.
		if (this.goesOn?.() === false) this.close();
		if (this.#closed) return;
		this.#shown = true;
		this.#dialog.showModal();
		if (!this.fixed) this.#field.focus();
	}

	/** The projects the search finds, by name; the first is chosen once the person has typed. */
	search(typed = false): Promise<void> {
		this.#searching = this.#search(typed);
		return this.#searching;
	}

	async #search(typed: boolean): Promise<void> {
		const search = ++this.#searches;
		// Read again with nothing typed, whatever was chosen stands or goes.
		if (!typed) this.#picked = this.#list.value;
		const before = this.#picked;
		const query = this.#field.value.trim();
		// One more than show, for the project the document is in.
		const { data, error } = await this.call<{ projects: ProjectV1[]; total: number }>(
			'project-list',
			{ sort: 'name', limit: ROWS + 1, ...(query ? { query } : {}) }
		);
		if (search !== this.#searches || this.#closed) return;
		const home = this.record.scope.project;
		const listed = data?.projects ?? [];
		const others = listed.filter(({ id }) => id !== home);
		const rows = others.slice(0, ROWS);
		const list = this.#list;
		this.#projects = new Map(rows.map(({ id, name }) => [id, name]));
		this.any = rows.length > 0;
		list.replaceChildren(
			...rows.map(({ id, name, customer }) =>
				el(
					'violet-option',
					{ value: id, dir: 'auto', 'aria-label': customer ? `${name}, ${customer}` : name },
					name,
					...(customer ? [el('span', { slot: 'description', dir: 'auto' }, customer)] : [])
				)
			)
		);
		const other = home === undefined ? '' : 'other ';
		// The one it is in is counted when it matches, and is not one to find.
		const total = (data?.total ?? 0) - (listed.length - others.length);
		this.#unread = Boolean(error);
		this.failure = error ? READ_FAILED : '';
		this.found = error
			? ''
			: rows.length === 0
				? query
					? `No ${other}project matches “${query}”`
					: `There is no ${other}project you can move it to. Make one on the Projects page first.`
				: total > rows.length
					? `Showing the first ${ROWS}. Search to find the others.`
					: '';
		await Updates.next();
		if (search !== this.#searches || this.#closed) return;
		// The first match is for who types. A choice made since, or read again, that has gone leaves nothing chosen.
		const picked = this.#picked;
		const first = typed && query && picked === before ? (rows[0]?.id ?? '') : '';
		if (!this.#projects.has(picked)) this.#picked = '';
		this.#choose(this.#picked || first);
	}

	/** Choose `project`, or none, in the list too: its own keys go on from there. */
	#choose(project: string): void {
		const list = this.#list;
		list.value = project;
		list.activeValue = project;
		this.#mark();
	}

	/** The person pressed a row, or moved to one in the list. */
	pressed(): void {
		this.#picked = this.#list.value;
		this.#pressing = true;
		setTimeout(() => {
			this.#pressing = false;
		});
		this.#mark();
	}

	/** A press on the row that is chosen already is a choice too, of which the list says nothing. */
	rowPressed(event: Event): boolean {
		const row = event.composedPath().find((at) => (at as Element).localName === 'violet-option');
		if (row) this.#picked = (row as Element & { value: string }).value;
		return true;
	}

	/** The field points at the chosen row, which stays in view. */
	#mark(): void {
		const list = this.#list;
		const row = list.options.find(({ value }) => value === list.value);
		if (row) {
			this.#field.setAttribute('aria-activedescendant', row.id);
			row.scrollIntoView({ block: 'nearest' });
		} else this.#field.removeAttribute('aria-activedescendant');
	}

	/** Up and Down choose a row from the field, round either end. */
	fieldKey(event: KeyboardEvent): boolean {
		const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
		if (!step) return true;
		const ids = [...this.#projects.keys()];
		const at = ids.indexOf(this.#list.value);
		this.#picked =
			ids[at < 0 && step < 0 ? ids.length - 1 : (at + step + ids.length) % ids.length] ?? '';
		this.#choose(this.#picked);
		return false;
	}

	/** Enter on the list moves the document to the row that is chosen, and chooses one that is not. */
	listKey(event: KeyboardEvent): boolean {
		// As a press is, a key that chooses is a choice of the row that was chosen already.
		if (/^(.|Enter|Home|End|Arrow(Up|Down))$/.test(event.key)) this.#picked = this.#list.value;
		if (event.key === 'Enter' && !this.#pressing && !event.repeat) void this.#move();
		return true;
	}

	/** Tab stays in the dialog; Enter is the form's own, once for a press however long it is held. */
	keydown(event: KeyboardEvent): boolean {
		trapTab(event, this.#dialog);
		return !(event.key === 'Enter' && event.repeat);
	}

	submit(event: Event): void {
		event.preventDefault();
		void this.#move();
	}

	async #move(): Promise<void> {
		// What was typed last says where it goes, so an Enter right after it waits for what it finds, and for any later one.
		for (let last: unknown = null; last !== this.#searching; ) {
			last = this.#searching;
			await this.#searching;
		}
		if (this.#moving || this.#closed) return;
		const { shell, call } = this;
		const document = this.record.id;
		const id = this.#list.value;
		const chosen = this.#projects.get(id);
		// Emptied first, so the same words again are a change.
		this.failure = '';
		if (chosen === undefined) {
			await Updates.next();
			this.failure = this.any ? 'Choose a project first.' : this.#unread ? READ_FAILED : '';
			this.#field.focus();
			return;
		}
		this.#moving = true;
		// Where it is now, not where it was when this opened: somebody else may have moved it.
		const read = await call<DocumentRecordV1>('document-get', { document });
		// Called off before it began.
		if (this.#closed) return;
		const result = read.data
			? await call<DocumentRecordV1>('document-move', { document, project: id })
			: read;
		if (read.data && result.data) {
			this.close();
			await sayMoved(shell, call, read.data, result);
			return;
		}
		const names = await namesOf(call, result.error, { document, to: id });
		names.to ??= chosen;
		names.title ||= this.heading;
		this.#moving = false;
		// Closed while the move ran: its toast says it instead.
		if (this.#closed) {
			const words = inToast((name) =>
				refusedWords(result.error, {
					...names,
					title: name(names.title),
					home: names.home && name(names.home),
					to: names.to && name(names.to),
				})
			);
			await say(shell, call, words, 'danger', names.record);
			return;
		}
		if (names.record) this.record = names.record;
		if (isFinal(result.error, names)) {
			this.fixed = true;
			this.note = '';
		}
		// The project may be one of the list's no more.
		else await this.search();
		this.failure = refusedWords(result.error, names);
		await Updates.next();
		if (this.#closed) return;
		if (this.fixed) this.shadowRoot?.querySelector<HTMLElement>('button[type="button"]')?.focus();
		else this.#field.focus();
	}

	close(): void {
		this.shadowRoot?.querySelector('dialog')?.close();
		this.closed();
	}

	/** Escape, Cancel or a move: focus goes back to what had it, else to the next place that is still there. */
	closed(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#off?.();
		this.remove();
		// Never shown, it took no focus.
		if (!this.#shown) return;
		for (const place of this.#back) {
			const to = place() as HTMLElement | null | undefined;
			if (to?.isConnected && to.checkVisibility()) {
				to.focus();
				return;
			}
		}
		focusFallback(this.shell);
	}
}
for (const name of ['heading', 'note', 'fixed', 'any', 'found', 'failure'])
	observable(LoamMoveDocument.prototype, name);

const NAME = 'loam-move-document';
let defined: Promise<unknown> | undefined;
/** The one asked for last. */
let asked: LoamMoveDocument | undefined;

/**
 * Where focus may go once the dialog closes, best first: what has it now; for a tree's row, those the tree itself would
 * give it (`near`); and the tab that shows in the group it is in, or in any other.
 */
function placesFrom(shell: LoamShell): Array<() => Element | null | undefined> {
	const active = deepActiveElement(shell.ownerDocument);
	// The page's body has it after a press on what takes none.
	const now = active?.matches('body, html') ? null : active;
	const tree = now?.matches('violet-tree-item')
		? ((now.getRootNode() as ShadowRoot).host as LoamTree)
		: undefined;
	const rows = tree?.near((now as HTMLElement).dataset.id as string) ?? [];
	const groups = [...(shell.shadowRoot?.querySelectorAll('loam-editor-group') ?? [])];
	groups.sort((a, b) => Number(b.matches(':focus-within')) - Number(a.matches(':focus-within')));
	return [
		() => now,
		...rows.map((id) => () => tree?.row(id)),
		...groups.map(
			(group) => () => group.shadowRoot?.querySelector('[role="tab"][aria-selected="true"]')
		),
	];
}

/** Whether the app `instance` is an experiment that is off for the person. */
const isExperiment = async (call: Call, instance: string | undefined): Promise<boolean> =>
	(await call<{ apps: AppSummary[] }>('app-list')).data?.apps.find(
		(app) => app.instance === instance
	)?.state === 'gated';

const projectOf = async (call: Call, project: string | null | undefined) =>
	project ? (await call<ProjectV1>('project-get', { project })).data : undefined;

/** The names a refusal is about, as they are now, and which project is archived: the kernel asks the document's first. */
async function namesOf(
	call: Call,
	error: Refusal,
	{ document, to }: { document: string; to?: string | null }
): Promise<MoveNames & { record?: DocumentRecordV1 }> {
	const record = (await call<DocumentRecordV1>('document-get', { document })).data;
	const [home, target, experiment] = await Promise.all([
		projectOf(call, record?.scope.project),
		projectOf(call, to),
		error?.code === 'DOCUMENT_TYPE_UNAVAILABLE' && isExperiment(call, record?.instance),
	]);
	const names = {
		title: record?.title ?? '',
		home: home?.name,
		to: target?.name,
		experiment,
		record,
	};
	if (error?.code !== 'PROJECT_ARCHIVED') return names;
	if (home?.status === 'archived') return { ...names, archived: 'home' };
	return target?.status === 'archived' ? { ...names, archived: 'to' } : names;
}

/** Say it to the person who asked, in a toast that opens the document where it is. */
async function say(
	shell: LoamShell,
	call: Call,
	message: string,
	tone: 'success' | 'info' | 'danger',
	record?: DocumentRecordV1,
	undo?: () => void
): Promise<void> {
	const { data } = await call<{ overlayId: string }>('toast-show', {
		message,
		tone,
		durationMs: TOAST_MS,
		...(record && record.status !== 'trashed'
			? { link: { kind: 'document', document: record.id, scope: record.scope } }
			: {}),
	});
	if (data && undo) giveUndo(shell, data.overlayId, undo);
}

/**
 * Give the toast its Undo once it shows: it waits behind a modal. The region is this kernel's own, whose ids are never
 * used twice. The Undo goes with the person.
 */
function giveUndo(shell: LoamShell, overlayId: string, undo: () => void): void {
	const region = shell.shadowRoot?.querySelector('loam-toast-region');
	if (!region) return;
	let toast: LoamToast | undefined;
	let take: (() => void) | undefined;
	const look = () => {
		toast = ([...region.children] as LoamToast[]).find((each) => each.overlayId === overlayId);
		if (!toast) return;
		waiting.disconnect();
		take = bindUndo(toast, undo);
	};
	const waiting = new MutationObserver(look);
	waiting.observe(region, { childList: true });
	look();
	const off = shell.kernel?.subscribe((event) => {
		const left = resetsProjectAccess(event);
		if (!left && !(toast && !toast.isConnected)) return;
		waiting.disconnect();
		take?.();
		off?.();
	});
}

/** Say what a move did, by its own result, with Undo when it can be undone. */
async function sayMoved(
	shell: LoamShell,
	call: Call,
	before: DocumentRecordV1,
	{ data, undoCommand, undoArgs }: Awaited<ReturnType<typeof call<DocumentRecordV1>>>
): Promise<void> {
	if (!data) return;
	const place = data.scope.project;
	const name = (await projectOf(call, place))?.name;
	// Out of a project there is always a way back, and a move counts its document's `epoch` up: else it was there.
	if (!undoCommand && (before.scope.project !== undefined || before.epoch === data.epoch))
		return say(shell, call, thereWords(data.title, name), 'info', data);
	const undo = async () => {
		const to = (undoArgs as { project?: string | null } | undefined)?.project;
		const now = (await call<DocumentRecordV1>('document-get', { document: data.id })).data;
		// Moved again since, though it may be back where this move put it: nothing is put back.
		if (now && now.epoch !== data.epoch) {
			const at = now.scope.project ?? null;
			const where = at && (await projectOf(call, at))?.name;
			// Unless it is back already, which is all that was asked.
			return at === to
				? say(shell, call, backWords(now.title, where), 'success', now)
				: say(shell, call, movedOnWords(now.title, where), 'danger', now);
		}
		const back = await call<DocumentRecordV1>(undoCommand as string, undoArgs);
		if (back.data) {
			const at = back.data.scope.project ?? null;
			const where = at && (await projectOf(call, at))?.name;
			return say(shell, call, backWords(back.data.title, where), 'success', back.data);
		}
		const names = await namesOf(call, back.error, { document: data.id, to });
		names.title ||= data.title;
		await say(shell, call, notBackWords(back.error, names), 'danger', names.record);
	};
	await say(
		shell,
		call,
		movedWords(data.title, name),
		'success',
		data,
		undoCommand ? undo : undefined
	);
}

/** Ask where `document` goes, and move it there, as the person `call` is of, in the project they pressed `at`. */
export async function openMove(
	shell: LoamShell,
	call: Call,
	document: string,
	at: Promise<CommandResult<{ scope: ScopeV1 }>>,
	goesOn?: () => boolean
): Promise<void> {
	const root = shell.shadowRoot;
	if (!root) return;
	defined ??= LoamMoveDocument.define({ name: NAME, template, styles: [actionButton, styles] });
	await defined;
	// One that shows is the person's to end. One still on its way gives place to what they pressed last.
	if (asked?.isOpen) return;
	asked?.close();
	const move = shell.ownerDocument.createElement(NAME) as LoamMoveDocument;
	asked = move;
	Object.assign(move, { shell, call, goesOn });
	move.watch();
	const [was, now, read, types] = await Promise.all([
		at,
		call<{ scope: ScopeV1 }>('scope-get'),
		call<DocumentRecordV1>('document-get', { document }),
		call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
	]);
	const record = read.data;
	const home = await projectOf(call, record?.scope.project);
	// They left the project while this code came.
	if (was.data?.scope.project !== now.data?.scope.project) move.close();
	if (move.isClosed) return;
	if (!record) {
		move.close();
		return say(shell, call, refusedWords(read.error, { title: 'This document' }), 'danger');
	}
	const { title, scope } = record;
	const type = types.data?.types.find(({ id }) => id === record.type);
	const experiment = Boolean(types.data && !type) && (await isExperiment(call, record.instance));
	if (move.isClosed) return;
	Object.assign(move, { record, heading: title });
	move.fixed = true;
	if (home?.status === 'archived') move.note = homeArchivedWords(title, home.name);
	else if (types.data && !type) move.note = noAppWords(title, experiment);
	else if (type && !type.scopeLevels.includes('project'))
		move.note = `Every ${type.title} belongs to the workspace, so it cannot be moved into a project.`;
	else {
		move.fixed = false;
		// A type still made outside a project can go back there, and its move is undone as any other.
		if (scope.project === undefined && !type?.scopeLevels.includes('workspace'))
			move.note = type
				? 'It is in no project now. Once you move it into one, you cannot move it back out.'
				: 'It is in no project now. Once you move it into one, you may not be able to move it back out.';
	}
	root.append(move);
	await Updates.next();
	await move.open();
}
