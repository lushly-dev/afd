/**
 * @fileoverview `loam-documents-sidebar` (documents specification, 8.1; #6078), in the `documents` chunk: the project
 * panel's list, shared by a project's home and its documents. Every document of the project is in one list, whatever its
 * type, each with its type's icon, after the folders people made, and `Trash` ends it. A person filters the list by name
 * and sorts it by name, date or type; which order, and which folders are open, are each person's (`loam.documents`), and
 * the folders are everybody's (`project-update`'s `parts`). It re-reads on every `document-*` event, 200 documents of a
 * list at a time with `Show more`. A press opens a document as a preview, and a second press or Enter keeps it (5.3).
 *
 * A document goes in a folder by dragging it there, or from its menu, which the keyboard opens too. The rows' menus
 * (`panel-menu.ts`), dragging and which agents are at work (`panel-work.ts`) load after the list, and what is done to a row
 * (`panel-actions.ts`) on its first use. Every title is text (D8).
 */

import { css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type { LoamKernel, ProjectPartV1, ProjectV1, ScopeV1 } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import { registerVioletIcons } from '@lushly-dev/violet-elements/icon-registry';
import { systemDeleteIcon } from '@lushly-dev/violet-elements/icons/system-delete';
import type { LoamShell } from '../elements/shell.js';
import { deepFocus } from '../elements/whose-focus.js';
import { emptyWords } from '../rail/bands.js';
import { actions, keepersOf, keptIn, openRow } from './documents-kept.js';
import { documentsStyles } from './documents-styles.js';
import { changesDocuments, resetsProjectAccess } from './dom.js';
import type { PanelMenu } from './panel-menu.js';
import { type LoamTree, type LoamTreeNode, TREE_EXPAND_EVENT, TREE_SELECT_EVENT } from './tree.js';

/** How many documents a list shows, and how many more each `Show more` adds: the most one `document-list` gives. */
export const LIST_PAGE = 200;
const VIEW = 'loam.documents';
/** The list of documents in no folder, beside the folders' own ids. */
const ROOT = '';
const TRASH = 'trash';

export type Listed = { documents: DocumentRecordV1[]; total: number };

const template = html<LoamDocumentsSidebar>`
	<div class="bar">
		<input
			class="field"
			type="search"
			aria-label="Filter documents"
			placeholder="Filter"
			maxlength="200"
			autocomplete="off"
			@input="${(x, c) => x.setQuery((c.event.target as HTMLInputElement).value)}"
		/>
		<div class="button sort" title="Sort">
			<span aria-hidden="true">⇅</span>
			<select
				aria-label="Sort by"
				@change="${(x, c) => x.setSort((c.event.target as HTMLSelectElement).value)}"
			>
				<option value="title">Name</option>
				<option value="recent">Date changed</option>
				<option value="type">Type</option>
			</select>
		</div>
		<div class="new" ?hidden="${(x) => x.archived}">
			<button type="button" class="button primary" aria-haspopup="menu" aria-expanded="false"
				@click="${(x) => x.openNew()}"
				@keydown="${(x, c) => {
					const { key } = c.event as KeyboardEvent;
					return !/^Arrow(Down|Up)$/.test(key) || x.openNew(key);
				}}">
				<violet-icon icon="system/plus" decorative></violet-icon>New
			</button>
		</div>
	</div>
	<p class="empty" ?hidden="${(x) => !x.hint}">${(x) => x.hint}</p>
	<loam-tree label="Documents"></loam-tree>
	<p class="said" role="status">${(x) => x.said}</p>
`;

const styles = css`
	:host {
		display: block;
		box-sizing: border-box;
		min-block-size: 100%;
	}
	.bar {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		margin-block-end: var(--violet-space-stack-group);
	}
	.bar .field {
		flex: 1 1 calc(var(--violet-shell-size-sidebar-min) / 3);
		min-inline-size: 0;
	}
	.new {
		display: flex;
		position: relative;
	}
	.new button {
		display: flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	violet-icon {
		--violet-icon-size: var(--violet-type-caption-line);
	}
	/* The list's own picker lies over the sign, so what opens is the system's and the name is the picker's. */
	.sort {
		display: flex;
		position: relative;
		align-items: center;
		padding-inline: var(--violet-space-inline-tight);
	}
	.sort:focus-within {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
	}
	.sort select {
		position: absolute;
		inset: 0;
		inline-size: 100%;
		opacity: 0;
		cursor: pointer;
	}
	.empty {
		margin-block-end: var(--violet-space-stack-group);
	}
	@media (forced-colors: active) {
		.sort:focus-within {
			outline-color: Highlight;
		}
	}
`;

/** What a row stands for. */
export type Shown =
	| { kind: 'doc'; record: DocumentRecordV1 }
	| { kind: 'folder'; folder: ProjectPartV1 }
	/** `Show more`, or with no `more` that the list could not be read, which a press tries again. */
	| { kind: 'more'; list: string; more: number };

/**
 * A row as it was when its menu opened or a drag of it began, and what is near it. What is chosen then is about this one,
 * wherever its row is since, and about nothing once the person has left its project.
 */
export interface Held {
	id: string;
	shown: Shown | undefined;
	scope: LoamDocumentsSidebar['scope'];
	/** The rows focus goes to afterwards, best first; with none of them it goes to New. */
	near: string[];
}

export class LoamDocumentsSidebar extends FASTElement {
	kernel: LoamKernel | null = null;
	host: LoamShell | null = null;
	/** Why the list has nothing to show, or that it takes no change. */
	declare hint: string;
	/** Whether the project is archived: it is read, and nothing in it changes. */
	declare archived: boolean;
	/** What a row's action did, said politely, since its row may leave the tree (A-B2). */
	declare said: string;
	/** What it shows, another object each time, so an answer that comes late is for nothing here (`panel-actions.ts`). */
	scope: ScopeV1 | null = null;
	folders: ProjectPartV1[] = [];
	/** Whether a connected app keeps some of what shows (D263). */
	#kept = false;
	/** By list, how many of its documents it shows. */
	readonly #pages = new Map<string, number>();
	/** What each row of the tree stands for, by its id. */
	readonly #rows = new Map<string, Shown>();
	#queue: Promise<void> = Promise.resolve();
	#next: Promise<void> | null = null;
	#unsubscribe: (() => void) | null = null;
	/** The person's view, once it was read: the order, and the folders that are open, in every project. */
	#view: { sort: string; open: Set<string> } | null = null;
	/** Whether to read it again. What is held stays until that has answered. */
	#stale = true;
	/** Changes of the view on their way, whose own events tell nothing new. */
	#saving = 0;
	query = '';
	/** The words the open folders were chosen for. */
	#openFor: string | null = null;
	/** The folders opened for them, each once, so one the person closed since stays closed. */
	readonly #opened = new Set<string>();
	/** What the filter found, in words. */
	#found = '';
	#typing: ReturnType<typeof setTimeout> | undefined;
	/** The document a press last opened as a preview, which a second press keeps (5.3). */
	#pressed: string | null = null;
	/** Counts what is said, so the newest wins. */
	#saying = 0;
	#work: import('./panel-work.js').PanelWork | null = null;
	#menu: PanelMenu | null = null;
	#follows = 0;
	/** Ends what waits, once something newer is asked or the person goes on. */
	#asked = new AbortController();

	constructor() {
		super();
		this.hint = '';
		this.archived = false;
		this.said = '';
	}

	async openNew(key?: string): Promise<void> {
		const holder = this.shadowRoot?.querySelector<HTMLElement>('.new');
		const { host } = this;
		if (!holder || !host) return;
		const held = this.hold();
		const folder = held.scope?.project ? () => void this.act(held, 'folder') : undefined;
		const { goesOn } = this.#ask(holder);
		const late = await this.#late(import('../new/new-menu.js'));
		// A part of the menu comes later than the rest.
		if (late && goesOn()) await this.#late(late.openNew(host, holder, key, folder, goesOn));
	}

	get tree(): LoamTree {
		return this.shadowRoot?.querySelector('loam-tree') as LoamTree;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		registerVioletIcons([systemDeleteIcon]);
		const tree = this.tree;
		if (!tree.dataset.wired) {
			tree.dataset.wired = '';
			tree.branchesSelect = false;
			tree.menu = {
				// All but `Show more` and Trash. An archived project's folders have nothing to do to them.
				has: (id) => {
					const kind = this.#rows.get(id)?.kind;
					return kind === 'doc' || (kind === 'folder' && !this.archived);
				},
				open: (id, anchor, event) => void this.openMenu(id, anchor, event),
			};
			tree.addEventListener(TREE_SELECT_EVENT, (event) => {
				// The shell's app surfaces hear a list's choice; this one is the section's own.
				event.stopPropagation();
				const { id, how } = (event as CustomEvent<{ id: string; how: 'press' | 'enter' }>).detail;
				void this.#chosen(id, how);
			});
			tree.addEventListener(TREE_EXPAND_EVENT, (event) => {
				const { id, expanded } = (event as CustomEvent<{ id: string; expanded: boolean }>).detail;
				const shown = this.#rows.get(id);
				// What a filter opened is not how the person keeps the list.
				if (shown?.kind === 'folder' && !this.query) this.keepOpen(shown.folder.id, expanded);
				if (expanded) void this.read();
			});
		}
		this.#unsubscribe ??=
			this.kernel?.subscribe((event) => {
				const { command, success } = event;
				if (event.scopeChanged || resetsProjectAccess(event)) {
					const previous = this.scope;
					this.#reset();
					// The scope synchronizer supplies a new key. A different person in the same scope
					// must also start with a clean tree, even if no navigation follows.
					if (!event.scopeChanged && previous) void this.show(previous);
				} else if (changesDocuments(event, this.#kept)) void this.read();
				// Somebody else's change of the view, such as an agent the person asked for it.
				else if (command === 'view-state-set' && success && !this.#saving) {
					this.#stale = true;
					void this.read();
				}
				// A query's own event is not heard: this reads by queries.
				else if (event.mutation && /^(document-open|editor-|section-open|app-)/.test(command))
					void this.#follow();
				if (command === 'document-open' && success && this.host?.presentation.sidebar === 'drawer')
					void this.kernel?.call('layout-set', { compact: { drawer: null } });
				if (command === 'project-update' && success && this.host) {
					const host = this.host;
					void import('./documents.js').then((m) => m.syncDocuments(host));
				}
			}) ?? null;
		// Asked for again by the first press that needs it.
		void this.#loadMenu().catch(reportError);
		void import('./panel-work.js')
			.then(({ PanelWork }) => {
				if (this.isConnected)
					this.#work ??= new PanelWork(this, (id) => {
						const held = this.hold(id);
						return (folder) => void this.act(held, 'drop', folder);
					});
			})
			.catch(reportError);
	}

	override disconnectedCallback(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		this.#work?.stop();
		this.#work = null;
		this.#reset();
		super.disconnectedCallback();
	}

	/** Say `text`: the region empties first, so the same words again are a change (#5559). */
	async say(text: string): Promise<void> {
		const saying = ++this.#saying;
		this.said = '';
		await Updates.next();
		if (saying === this.#saying) this.said = text;
	}

	#reset(): void {
		this.scope = null;
		this.folders = [];
		void this.say('');
		clearTimeout(this.#typing);
		this.query = '';
		// Another person has a view of their own.
		this.#view = this.#openFor = null;
		this.#stale = true;
		const filter = this.shadowRoot?.querySelector('input');
		if (filter) filter.value = '';
		this.#hint();
		this.archived = false;
		this.#rows.clear();
		this.#asked.abort();
		this.#menu?.hide();
		this.shadowRoot?.querySelector('dialog')?.close();
		this.#pages.clear();
		this.#pressed = null;
		const { tree } = this;
		tree.expanded.clear();
		tree.items = [];
		tree.selected = null;
		tree.busy = true;
		tree.failure = null;
	}

	/** A fresh identity guards late results, including switches back to the same project. */
	show(scope: ScopeV1): Promise<void> {
		const { workspace, project } = this.scope ?? {};
		if (scope.workspace !== workspace || scope.project !== project) {
			this.#reset();
			this.scope = { ...scope };
		}
		return this.read();
	}

	/** Read the list again, one read at a time, so a later one renders last. One that has not begun reads for this call too. */
	read(): Promise<void> {
		this.#next ??= this.#queue
			.then(() => {
				this.#next = null;
				return this.#read();
			})
			.catch((cause) => {
				reportError(cause);
				this.#failed();
			});
		this.#queue = this.#next;
		return this.#queue;
	}

	setQuery(text: string): void {
		clearTimeout(this.#typing);
		this.#typing = setTimeout(async () => {
			const query = text.trim();
			const { scope } = this;
			this.query = query;
			this.#pages.clear();
			await this.read();
			if (scope === this.scope && query === this.query) void this.say(this.#found);
		}, 150);
	}

	async setSort(sort: string): Promise<void> {
		if (this.#view) this.#view.sort = sort;
		void this.#keep({ sort });
		await this.read();
	}

	/** Keep a change of the person's view. */
	async #keep(state: object): Promise<void> {
		this.#saving += 1;
		await this.kernel?.call('view-state-set', { id: VIEW, state });
		this.#saving -= 1;
	}

	keepOpen(folder: string, open: boolean): void {
		const held = this.#view?.open;
		if (!held || held.has(folder) === open) return;
		if (open) held.add(folder);
		else held.delete(folder);
		void this.#keep({ open: [...held] });
	}

	/** The documents that match, a page of the command's at a time, up to as many as the list `of` shows. */
	async #list(of: string, input: object): Promise<CommandResult<Listed>> {
		const most = this.#pages.get(of) ?? LIST_PAGE;
		const documents: DocumentRecordV1[] = [];
		for (;;) {
			const read = (await this.kernel?.call<Listed>('document-list', {
				...input,
				limit: LIST_PAGE,
				offset: documents.length,
			})) as CommandResult<Listed>;
			if (!read.data) return read;
			documents.push(...read.data.documents);
			const { total } = read.data;
			if (read.data.documents.length === 0 || documents.length >= Math.min(most, total))
				return { ...read, data: { documents, total } };
		}
	}

	/** What the panel says in place of rows, and main where the project has no document to choose (#6307). */
	#hint(text = '', main?: string | false): void {
		this.hint = text;
		this.host?.rail.sayEmpty(main);
	}

	/** Say in the list's place why it could not be read. */
	#failed(error?: { message: string; suggestion?: string }): void {
		this.#found = '';
		this.#hint();
		// Its row is out of sight.
		this.#menu?.hide();
		this.tree.busy = false;
		this.tree.failure = error ?? {
			message: 'The documents could not be read',
			suggestion: 'Try again, or reload the page.',
		};
	}

	async #read(): Promise<void> {
		const { kernel, tree } = this;
		const scope = this.scope;
		if (!kernel || !scope) return;
		const query = this.query;
		const { project } = scope;
		const stale = this.#stale;
		this.#stale = false;
		const [types, held, kept] = await Promise.all([
			kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
			project ? kernel.call<ProjectV1>('project-get', { project }) : undefined,
			stale
				? kernel.call<{ state: { sort: string; open: string[] } }>('view-state-get', { id: VIEW })
				: undefined,
		]);
		if (scope !== this.scope) return;
		// What the person has changed meanwhile is newer than what was read.
		if (kept?.data && !this.#saving) {
			const { sort, open } = kept.data.state;
			this.#view = { sort, open: new Set(open) };
			// What a filter opened, and the person has closed since, is no part of it.
			this.#openFor ||= null;
		} else if (stale) this.#stale = true;
		// Shown and never held, since what is held is stored again with the next folder.
		const { sort, open } = this.#view ?? { sort: 'title', open: new Set() };
		const words = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());
		const folders = [...(held?.data?.parts ?? [])].sort((a, b) => words(a.title, b.title));
		const all = await this.#list(ROOT, {
			sort,
			...(query ? { query } : project ? { part: null } : {}),
		});
		// With none to list, whether the project has any: in a folder, or that the words are not in.
		const any = all.data?.total
			? undefined
			: await kernel.call<Listed>('document-list', { limit: 1 });
		if (scope !== this.scope) return;
		const failed = [types, held, all, any].find((each) => each && !each.data);
		if (failed || !all.data) return this.#failed(failed?.error);
		/** By list, what it shows, or `undefined` for one that could not be read. */
		let lists = new Map<string, Listed | undefined>([[ROOT, all.data]]);
		let shown = folders;
		/** The folders the words are in, whose documents all show. */
		let named: Set<string> | undefined;
		if (query) {
			const late = await actions();
			({ lists, shown, named } = await late.found(kernel, query, folders, all.data));
			if (scope !== this.scope) return;
		}
		// How the person keeps them, or while words are looked for those that hold what was found.
		if (this.#openFor !== query) {
			this.#openFor = query;
			this.#opened.clear();
			for (const { id } of folders) tree.expanded.delete(`folder:${id}`);
		}
		for (const { id } of shown) {
			if (this.#opened.has(id) || !(query || open.has(id))) continue;
			this.#opened.add(id);
			tree.expanded.add(`folder:${id}`);
		}
		const [trash] = await Promise.all([
			tree.expanded.has(TRASH)
				? this.#list(TRASH, { status: 'trashed', sort: 'recent' })
				: undefined,
			...folders.map(async ({ id }) => {
				if (!tree.expanded.has(`folder:${id}`) || named?.has(id) === false) return;
				lists.set(id, (await this.#list(id, { part: id, sort })).data);
			}),
		]);
		if (trash) lists.set(TRASH, trash.data);
		const keptOf =
			trash?.data &&
			(await actions()
				.then((late) => late.keptOf(kernel))
				.catch(reportError));
		await this.#menu?.follow(kernel, this.#rows);
		if (scope !== this.scope) return;
		this.#kept = keptIn([...lists.values()]);
		const keepers = await keepersOf(kernel, this.#kept);
		if (scope !== this.scope) return;
		this.folders = folders;
		this.archived = held?.data?.status === 'archived';
		const select = this.shadowRoot?.querySelector('select');
		if (select) select.value = sort;
		this.#rows.clear();
		const drag = project !== undefined && !this.archived;
		const row = (record: DocumentRecordV1): LoamTreeNode => {
			const trashed = record.status === 'trashed';
			const id = `${trashed ? TRASH : 'doc'}:${record.id}`;
			this.#rows.set(id, { kind: 'doc', record });
			const type = keepers?.kind(record) ?? types.data?.types.find(({ id }) => id === record.type);
			const note = trashed ? keptOf?.(record) : keepers?.note(record);
			return {
				id,
				title: record.title,
				// One whose app is not here now still shows, and says which type it is.
				kind: type?.title ?? record.type,
				icon: type?.icon ?? 'system/document',
				drag: drag && !trashed,
				...(note ? { description: note } : {}),
			};
		};
		const rowsOf = (list: string): LoamTreeNode[] => {
			if (!lists.has(list)) return [];
			const { documents, total } = lists.get(list) ?? { documents: [], total: -1 };
			const rows = documents.map(row);
			if (total < 0 || total > documents.length) {
				const id = `more:${list}`;
				this.#rows.set(id, { kind: 'more', list, more: total < 0 ? 0 : LIST_PAGE });
				rows.push({ id, title: total < 0 ? 'Could not be read. Try again' : 'Show more' });
			}
			return rows;
		};
		tree.failure = null;
		tree.busy = false;
		tree.items = [
			...shown.map((folder): LoamTreeNode => {
				const id = `folder:${folder.id}`;
				this.#rows.set(id, { kind: 'folder', folder });
				return {
					id,
					title: folder.title,
					kind: 'Folder',
					icon: 'system/folder',
					lazy: true,
					children: rowsOf(folder.id),
				};
			}),
			...rowsOf(ROOT),
			{
				id: TRASH,
				title: 'Trash',
				icon: 'system/delete',
				lazy: true,
				children: rowsOf(TRASH),
			},
		];
		let count = 0;
		for (const [list, read] of lists) if (list !== TRASH) count += read?.total ?? 0;
		count ||= shown.length;
		const nothing = `Nothing here is called “${query}”.`;
		this.#found = query && (count ? `${count} found` : nothing);
		if ([...lists.values()].includes(undefined)) {
			this.#found += `${query && '. '}Some documents could not be read`;
			void this.say(this.#found);
		}
		const bare = emptyWords(this.archived);
		this.#hint(
			this.archived || !(count || query) ? bare : count ? '' : nothing,
			any?.data?.total === 0 && bare
		);
		this.#work?.mark();
		await this.#follow();
	}

	/** Mark the row of the document main shows, whoever opened it. */
	async #follow(): Promise<void> {
		const { kernel } = this;
		const scope = this.scope;
		const follow = ++this.#follows;
		if (!kernel || !scope) return;
		const [main, editor] = await Promise.all([
			kernel.call<{ section: string | null; active: string | null }>('section-get'),
			kernel.call<{
				activeGroup: string;
				groups: Array<{
					id: string;
					active: string | null;
					tabs: Array<{ id: string; document: string }>;
				}>;
			}>('editor-get'),
		]);
		if (scope !== this.scope || follow !== this.#follows) return;
		const group = editor.data?.groups.find(({ id }) => id === editor.data?.activeGroup);
		const document = group?.tabs.find(({ id }) => id === group.active)?.document;
		this.tree.selected =
			document && main.data?.section === 'documents' && main.data.active === null
				? `doc:${document}`
				: null;
	}

	async #chosen(id: string, how: 'press' | 'enter'): Promise<void> {
		const shown = this.#rows.get(id);
		if (shown?.kind === 'more') {
			const { goesOn } = this.#ask(this.tree);
			const had = new Set(this.#rows.keys());
			this.#pages.set(shown.list, (this.#pages.get(shown.list) ?? LIST_PAGE) + shown.more);
			await this.read();
			// The rows are held in the order they show, so it is the first that was not there.
			if (goesOn())
				void this.tree.focusFirst([...this.#rows.keys()].filter((row) => !had.has(row)));
			return;
		}
		if (shown?.kind !== 'doc' || shown.record.status === 'trashed') return;
		// A press opens a preview; a second press on the same row, or Enter, keeps it (5.3).
		const preview = how === 'press' && this.#pressed !== shown.record.id;
		this.#pressed = shown.record.id;
		await openRow(this.kernel, shown.record, preview);
	}

	/** The row `id` as it is now, or with none what New asks for. */
	hold(id = ''): Held {
		const near = id ? this.tree.near(id) : [];
		return { id, shown: this.#rows.get(id), scope: this.scope, near };
	}

	/**
	 * Something is asked for from `place`, whose answer may have to wait and then takes focus. `goesOn` says whether it still
	 * may: not once something newer is asked for, a key or a button is pressed, focus is elsewhere, or the person has left.
	 */
	#ask(place: Element): { signal: AbortSignal; goesOn: () => boolean } {
		this.#asked.abort();
		const asked = new AbortController();
		this.#asked = asked;
		const { signal } = asked;
		const pressed = (event: Event) => {
			// A key still down from what was asked is nothing new.
			if (!(event as KeyboardEvent).repeat) asked.abort();
		};
		for (const type of ['pointerdown', 'keydown'])
			window.addEventListener(type, pressed, { capture: true, signal });
		const before = deepFocus(this.ownerDocument);
		const goesOn = () => {
			const now = deepFocus(this.ownerDocument);
			return !signal.aborted && (!now || now === before || place.matches(':focus-within'));
		};
		return { signal, goesOn };
	}

	/**
	 * What a person's press needs, on its first use. Where it does not load they are told, wherever they are by then, and the
	 * next press asks for it again.
	 */
	async #late<T>(part: Promise<T>, call = this.kernel?.personCall()): Promise<T | undefined> {
		try {
			return await part;
		} catch (cause) {
			reportError(cause);
			void call?.('toast-show', {
				message: 'That did not load, so nothing was changed. Try again, or reload the page.',
				tone: 'danger',
			});
		}
		return undefined;
	}

	async #loadMenu(): Promise<PanelMenu> {
		const { PanelMenu } = await import('./panel-menu.js');
		this.#menu ??= new PanelMenu(this);
		return this.#menu;
	}

	/** Open a row's menu: at once, or as it loads, unless the person has gone on to something else by then. */
	async openMenu(id: string, anchor: HTMLElement, event?: Event): Promise<void> {
		let press = event;
		const { signal, goesOn } = this.#ask(this.tree);
		if (!this.#menu) {
			// A button let go of meanwhile is waited for no more (#5789).
			const up = () => {
				press = undefined;
			};
			window.addEventListener('pointerup', up, { capture: true, signal });
			await this.#late(this.#loadMenu());
			if (!goesOn()) return;
		}
		this.#menu?.open(id, anchor, press, goesOn);
	}

	/**
	 * What a row's menu, New's `Folder` or a drop asks for; `into` is the folder a drop is on, or `null` for none. It is the
	 * person's and the project's, so it is done wherever they are by then, also with this panel gone. Only a dialog, which would
	 * take focus, does not open once they have gone on.
	 */
	async act(held: Held, action: string, into?: string | null): Promise<void> {
		if (held.scope !== this.scope) return;
		const { goesOn } = this.#ask(
			held.id ? this.tree : (this.shadowRoot?.querySelector('.new') as Element)
		);
		// By its name now, where the list still has it.
		const shown = this.#rows.get(held.id) ?? held.shown;
		if (action === 'move') {
			// `move-document.ts` asks which project, wherever that is offered (D265).
			if (shown?.kind === 'doc')
				this.$emit('loam-move-document', { document: shown.record.id, goesOn });
			return;
		}
		const folder = this.#rows.get(into ?? '');
		const call = this.kernel?.personCall();
		const late = await this.#late(actions(), call);
		if (call) await late?.act(this, { ...held, shown }, action, folder, goesOn, call);
	}
}
observable(LoamDocumentsSidebar.prototype, 'hint');
observable(LoamDocumentsSidebar.prototype, 'archived');
observable(LoamDocumentsSidebar.prototype, 'said');

export const documentsSidebarDefinition = {
	name: 'loam-documents-sidebar' as const,
	template,
	styles: [documentsStyles, styles],
};
