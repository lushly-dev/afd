/**
 * @fileoverview `loam-documents-section` (documents specification, 8.2), in the `documents` chunk: main's
 * documents list, shown when the documents section is open with no tab, which the editor area's columns
 * take the place of once one opens (5.1). `h1` Documents; a filter field, `document-list`'s `query`; type,
 * tag and status filters and `All projects`; a table of title, type, project with `All projects`, updated
 * and owner. Its Trash status shows the same table with Restore and `Trashed <date>, kept until <date>`.
 * Empty, it offers what the New button's menu does, inline. A press on a title opens it as a preview, a
 * second press keeps it (5.3). Every title is text (D8): rows are built with the DOM API.
 */

import { css, FASTElement, html, observable, Updates, when } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/select/define';
import type { VioletSelect } from '@lushly-dev/violet-elements/select';
import { formatRoute } from '../route-format.js';
import type { Keepers } from './connected.js';
import { keepersOf, keptIn, openRow } from './documents-kept.js';
import { documentsStyles } from './documents-styles.js';
import { changesDocuments, dateOf, el, isoOf, numberOf, resetsProjectAccess } from './dom.js';

const DAY_MS = 86_400_000;
/** How many rows the list reads at a time. */
const PAGE = 200;
/**
 * Collision-free encoding for optional filter values in `<violet-option>`: `VioletOption` replaces an empty
 * `value=""` with its label text, so the unfiltered choice uses `'*'` and every real value is prefixed with `'v:'`.
 */
const ANY_FILTER = '*';
const encodeFilter = (value: string): string => (value ? `v:${value}` : ANY_FILTER);
const decodeFilter = (value: string): string => (value.startsWith('v:') ? value.slice(2) : '');

type Status = 'active' | 'archived' | 'trashed';

/** Who a record's owner is, as text: `local` is this browser's person, signed out. */
export const ownerOf = (owner: string): string =>
	owner === 'local' ? 'You, signed out' : owner.replace(/^mock-user-/, '');

const template = html<LoamDocumentsSection>`
	<section class="section" aria-labelledby="heading" aria-busy="${(x) => String(!x.loaded)}">
		<h1 id="heading" tabindex="-1">${(x) => (x.status === 'trashed' ? 'Trash' : 'Documents')}</h1>
		<div class="tools">
			<label
				>Filter
				<input
					class="field"
					type="search"
					maxlength="200"
					autocomplete="off"
					@input="${(x, c) => x.setQuery((c.event.target as HTMLInputElement).value)}"
			/></label>
			<violet-select
				data-ref="type"
				label="Type"
				@change="${(x, c) => x.setType(decodeFilter((c.event.target as VioletSelect).value))}"
			></violet-select>
			<violet-select
				data-ref="tag"
				label="Tag"
				@change="${(x, c) => x.setTag(decodeFilter((c.event.target as VioletSelect).value))}"
			></violet-select>
			<violet-select
				data-ref="status"
				label="Show"
				value="${(x) => x.status}"
				@change="${(x, c) => x.setStatus((c.event.target as VioletSelect).value as Status)}"
			>
				<violet-option value="active">Active</violet-option>
				<violet-option value="archived">Archived</violet-option>
				<violet-option value="trashed">Trash</violet-option>
			</violet-select>
			<label class="check"
				><input
					type="checkbox"
					?checked="${(x) => x.all}"
					@change="${(x, c) => x.setAll((c.event.target as HTMLInputElement).checked)}"
				/>All projects</label
			>
		</div>
		${when((x) => !x.loaded, html<LoamDocumentsSection>`<p class="muted">Loading…</p>`)}
		${when(
			(x) => x.loaded && x.documents.length === 0,
			html<LoamDocumentsSection>`<p class="empty">${(x) => x.emptyText}</p>`
		)}
		<div class="new" data-ref="new" ?hidden="${(x) => !x.offering}"></div>
		<table aria-labelledby="heading" ?hidden="${(x) => x.documents.length === 0}">
			<thead data-ref="head"></thead>
			<tbody data-ref="rows"></tbody>
		</table>
		<div class="more" ?hidden="${(x) => x.documents.length >= x.total}">
			<p class="muted">${(x) => `Showing ${numberOf(x.documents.length)} of ${numberOf(x.total)}`}</p>
			<button type="button" class="button" @click="${(x) => x.showMore()}">Show more</button>
		</div>
	</section>
	<p class="failure read-failure" role="alert" ?hidden="${(x) => !x.failure}">${(x) => x.failure}</p>
	<p class="said" role="status">${(x) => x.said}</p>
`;

/** What the section reads of the shell, so it imports nothing first paint holds but FAST (2.4). */
export interface DocumentsHost {
	readonly kernel: LoamKernel | null;
	readonly shadowRoot: ShadowRoot | null;
	readonly ownerDocument: Document;
}

export class LoamDocumentsSection extends FASTElement {
	kernel: LoamKernel | null = null;
	/** The shell, which the inline New items create through. */
	host: DocumentsHost | null = null;
	base = '';
	workspace = '';
	/** Each project's slug and name by id, for the URLs and the project column. */
	projects = new Map<string, { slug: string; name: string }>();
	declare documents: DocumentRecordV1[];
	/** How many match, of which `documents` holds the first `#limit` (G-S4). */
	declare total: number;
	declare loaded: boolean;
	declare status: Status;
	declare all: boolean;
	declare failure: string;
	declare said: string;
	/** Whether the empty list offers what New creates. */
	declare offering: boolean;
	#query = '';
	#type = '';
	#tag = '';
	#types = new Map<string, DocumentTypeV1>();
	/** Whether a connected app keeps some of them, and how those show (D263). */
	#kept = false;
	#keepers: Keepers | undefined;
	#trashDays = 30;
	#reads = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#unsubscribe: (() => void) | null = null;
	/** The document a press last opened as a preview, which a second press keeps (5.3). */
	#pressed: string | null = null;
	/** How many rows a read asks for: 200 at a time, as the tree's branches (8.1). */
	#limit = PAGE;
	/** The row whose Restore was pressed, by its place, so focus goes on to the next once it leaves (A-B2). */
	#refocus: number | null = null;
	/** How many rows showed before a Show more: the first one after them takes focus once they render. */
	#shown: number | null = null;
	/** Replaced when the project or person changes, so what an earlier one's call ends with is dropped. */
	#scope = {};
	/** Counts what is said, so the newest wins. */
	#saying = 0;

	constructor() {
		super();
		this.documents = [];
		this.total = 0;
		this.loaded = false;
		this.status = 'active';
		this.all = false;
		this.failure = '';
		this.said = '';
		this.offering = false;
	}

	#ref<T extends HTMLElement>(name: string): T | null {
		return this.shadowRoot?.querySelector<T>(`[data-ref="${name}"]`) ?? null;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#unsubscribe ??=
			this.kernel?.subscribe((event) => {
				if (event.scopeChanged || resetsProjectAccess(event)) {
					this.#scope = {};
					void this.#say('');
				}
				// From anyone: a document or an app changed, or the actor did.
				if (changesDocuments(event, this.#kept)) void this.read();
			}) ?? null;
	}

	override disconnectedCallback(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		super.disconnectedCallback();
	}

	get emptyText(): string {
		if (this.#query || this.#type || this.#tag) return 'No document matches';
		return this.status === 'trashed'
			? 'The trash is empty'
			: this.status === 'archived'
				? 'No archived documents'
				: 'No documents yet';
	}

	/** Say `text`: the region empties first, so the same words again are a change (#5559). */
	async #say(text: string): Promise<void> {
		const saying = ++this.#saying;
		this.said = '';
		await Updates.next();
		if (saying === this.#saying) this.said = text;
	}

	focusHeading(): void {
		this.shadowRoot?.querySelector<HTMLElement>('h1')?.focus();
	}

	/** The first `#limit` rows, 200 a read, as `document-list` bounds one (4.1). */
	async #list(kernel: LoamKernel): Promise<{
		success: boolean;
		error?: { message?: string };
		data?: { documents: DocumentRecordV1[]; total: number };
	}> {
		const documents: DocumentRecordV1[] = [];
		let total = 0;
		for (let offset = 0; offset < this.#limit; offset += PAGE) {
			const page = await kernel.call<{ documents: DocumentRecordV1[]; total: number }>(
				'document-list',
				{
					status: this.status,
					sort: 'recent',
					limit: PAGE,
					offset,
					...(this.#query ? { query: this.#query } : {}),
					...(this.#type ? { type: this.#type } : {}),
					...(this.#tag ? { tag: this.#tag } : {}),
					...(this.all ? { project: 'all' } : {}),
				}
			);
			if (!page.success || !page.data) return page;
			documents.push(...page.data.documents);
			total = page.data.total;
			if (documents.length >= total) break;
		}
		return { success: true, data: { documents, total } };
	}

	/** The next 200 rows, said as how many show of how many (G-S4). */
	showMore(): void {
		// The first row it adds takes focus, since the button goes once every row shows (G-S4).
		this.#shown = this.documents.length;
		this.#limit += PAGE;
		void this.read(true);
	}

	#reset(): void {
		this.#shown = null;
		this.#limit = PAGE;
		void this.read(true);
	}

	setQuery(value: string): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#query = value.trim().slice(0, 200);
			this.#reset();
		}, 300);
	}
	setType(value: string): void {
		this.#type = value;
		this.#reset();
	}
	setTag(value: string): void {
		this.#tag = value;
		this.#reset();
	}
	setStatus(value: Status): void {
		this.status = value;
		// A Restore's or a Show more's focus belongs to the view it was pressed in, never to the next.
		this.#refocus = null;
		this.#reset();
	}
	setAll(value: boolean): void {
		this.all = value;
		this.#reset();
	}

	/** Read the types and the rows again; a later read wins. With `say`, the count is said once it ends. */
	async read(say = false): Promise<void> {
		const kernel = this.kernel;
		if (!kernel) return;
		const read = ++this.#reads;
		const scope = this.#scope;
		try {
			const [types, listed, workspace, projects] = await Promise.all([
				kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
				this.#list(kernel),
				kernel.call<{ trashDays?: number }>('workspace-get'),
				// Read again with the rows, so a renamed project's column follows (T-N1).
				kernel.call<{ projects: Array<{ id: string; slug: string; name: string }> }>(
					'project-list',
					{
						status: 'all',
					}
				),
			]);
			if (read !== this.#reads) return;
			this.#kept = keptIn([listed.data]);
			const keepers = await keepersOf(kernel, this.#kept);
			if (read !== this.#reads) return;
			this.#keepers = keepers;
			if (!listed.success) throw new Error(listed.error?.message ?? 'document-list failed');
			this.#types = new Map((types.data?.types ?? []).map((type) => [type.id, type]));
			this.#trashDays = workspace.data?.trashDays ?? 30;
			this.projects = new Map(
				(projects.data?.projects ?? []).map((row) => [row.id, { slug: row.slug, name: row.name }])
			);
			this.documents = listed.data?.documents ?? [];
			this.total = listed.data?.total ?? 0;
			this.failure = '';
			if (say && scope === this.#scope) {
				const total = this.total;
				void this.#say(
					total > this.documents.length
						? `Showing ${numberOf(this.documents.length)} of ${numberOf(total)}`
						: total === 1
							? '1 document'
							: `${numberOf(total)} documents`
				);
			}
		} catch (cause) {
			if (read !== this.#reads) return;
			this.documents = [];
			this.failure = `The documents could not be read: ${String((cause as Error)?.message ?? cause).slice(0, 200)}`;
			reportError(cause);
		}
		this.loaded = true;
		await this.#paint();
	}

	#urlOf(id: string, project?: string): string {
		return formatRoute(
			{
				kind: 'section',
				workspace: this.workspace,
				...(project ? { project } : {}),
				section: 'documents',
				rest: [id],
			},
			this.base
		);
	}

	async #paint(): Promise<void> {
		await Updates.next();
		const trash = this.status === 'trashed';
		const columns = ['Title', 'Type', ...(this.all ? ['Project'] : []), 'Updated', 'Owner'];
		if (trash) columns.push('In the trash', 'Actions');
		this.#ref('head')?.replaceChildren(
			el('tr', {}, ...columns.map((column) => el('th', { scope: 'col' }, column)))
		);
		this.#replace(
			this.#ref('rows'),
			this.documents.map((record, index) => {
				const project =
					record.scope.project === undefined ? undefined : this.projects.get(record.scope.project);
				let title: HTMLElement;
				if (trash) title = el('span', { dir: 'auto' }, record.title);
				else {
					title = el(
						'a',
						{
							href: this.#urlOf(record.id, project?.slug),
							dir: 'auto',
							'data-document': record.id,
						},
						record.title
					);
					title.addEventListener('click', (event) => {
						if (
							event.button !== 0 ||
							event.metaKey ||
							event.ctrlKey ||
							event.shiftKey ||
							event.altKey
						)
							return;
						event.preventDefault();
						// A second press on the same preview keeps it (5.3).
						const preview = this.#pressed !== record.id;
						this.#pressed = record.id;
						void openRow(this.kernel, record, preview);
					});
				}
				const note = this.#keepers?.note(record);
				const cells: Array<Node | string> = [
					el('td', {}, title, ...(note ? [el('p', { class: 'muted', dir: 'auto' }, note)] : [])),
					el('td', { dir: 'auto' }, this.#types.get(record.type)?.title ?? record.type),
					...(this.all ? [el('td', { dir: 'auto' }, project?.name ?? 'Workspace')] : []),
					el('td', {}, el('time', { datetime: isoOf(record.updatedAt) }, dateOf(record.updatedAt))),
					el('td', { dir: 'auto' }, this.#keepers?.owner(record) ?? ownerOf(record.owner)),
				];
				if (trash) {
					const at = record.trashedAt ?? record.updatedAt;
					cells.push(
						el(
							'td',
							{},
							`Trashed ${dateOf(at)}, kept until ${dateOf(at + this.#trashDays * DAY_MS)}`
						)
					);
					const restore = el(
						'button',
						{
							type: 'button',
							class: 'button',
							'data-document': record.id,
							'aria-label': `Restore ${record.title}`,
						},
						'Restore'
					);
					restore.addEventListener('click', () => void this.#restore(record, index));
					cells.push(el('td', {}, restore));
				}
				return el('tr', {}, ...cells);
			}),
			this.#refocus,
			this.#shown
		);
		this.#refocus = this.#shown = null;
		this.#paintFilters();
		await this.#paintNew();
	}

	/** Read focus immediately before replacing controls, including after an asynchronous New read.
	 * Explicit actions take precedence. Only a missing row falls back to its former position. */
	#replace(
		holder: HTMLElement | null,
		children: HTMLElement[],
		restore?: number | null,
		shown?: number | null
	): void {
		if (!holder) return;
		// An inactive window keeps its active element but has no :focus match.
		const active = this.shadowRoot?.activeElement ?? null;
		const focused = holder.contains(active) ? (active as HTMLElement | null) : null;
		const at = restore ?? focused?.closest('tr')?.sectionRowIndex;
		holder.replaceChildren(...children);
		if (!focused && restore == null && shown == null) return;
		const controls = [...holder.querySelectorAll<HTMLElement>('a,button')];
		const key = (control: HTMLElement) => control.dataset.document ?? control.dataset.key;
		let target: HTMLElement | undefined;
		if (shown != null) target = controls[shown];
		else {
			if (restore == null && focused)
				target = controls.find((control) => key(control) === key(focused));
			if (at !== undefined) target ??= controls[Math.min(at, controls.length - 1)];
		}
		if (target) target.focus({ preventScroll: shown == null && restore == null });
		else this.focusHeading();
	}

	async #restore(record: DocumentRecordV1, at: number): Promise<void> {
		const scope = this.#scope;
		const result = await this.kernel?.call('document-restore', { document: record.id });
		if (scope !== this.#scope) return;
		// Only while the trash still shows: a view left meanwhile takes no focus from it later.
		if (result?.success && this.status === 'trashed') this.#refocus = at;
		await this.#say(
			result?.success
				? `${record.title} restored`
				: `${record.title} was not restored: ${result?.error?.message ?? 'it failed'}`
		);
	}

	/** The type and tag pickers, from the types and the tags of what is listed, the choice kept. */
	#paintFilters(): void {
		const fill = (name: string, any: string, values: Array<[string, string]>, chosen: string) => {
			const select = this.#ref<VioletSelect>(name);
			if (!select) return;
			select.replaceChildren(
				el('violet-option', { value: ANY_FILTER }, any),
				...values.map(([value, label]) =>
					el('violet-option', { value: encodeFilter(value) }, label)
				)
			);
			select.value = encodeFilter(chosen);
			select.handleSlotChange();
		};
		fill(
			'type',
			'All types',
			[...this.#types.values()].map((type) => [type.id, type.title]),
			this.#type
		);
		const tags = [
			...new Set([...this.documents.flatMap((record) => record.tags), this.#tag].filter(Boolean)),
		].sort();
		fill(
			'tag',
			'Any tag',
			tags.map((tag) => [tag, tag]),
			this.#tag
		);
	}

	/** With nothing yet, what New creates here, inline: the New button's menu, as buttons (8.2). */
	async #paintNew(): Promise<void> {
		const holder = this.#ref('new');
		const offering =
			this.loaded &&
			this.status === 'active' &&
			this.documents.length === 0 &&
			!this.#query &&
			!this.#type &&
			!this.#tag;
		this.offering = offering;
		if (!holder || !offering || !this.kernel || !this.host) {
			this.#replace(holder, []);
			return;
		}
		const { runNew, readNew } = await import('../new/new-menu.js');
		const offer = await readNew(this.kernel);
		const host = this.host;
		this.#replace(
			holder,
			offer.length === 0
				? [el('p', { class: 'muted' }, 'Nothing to create here')]
				: offer.map((item) => {
						const button = el(
							'button',
							{ type: 'button', class: 'button' },
							`New ${item.title}${item.into ? ` in ${item.into}` : ''}`
						);
						button.dataset.key = JSON.stringify(
							item.kind === 'creator'
								? [item.kind, item.instance, item.command]
								: [item.kind, item.type, item.template]
						);
						button.addEventListener('click', () => void runNew(host, item));
						return button;
					})
		);
	}
}
for (const name of ['documents', 'total', 'loaded', 'status', 'all', 'failure', 'said', 'offering'])
	observable(LoamDocumentsSection.prototype, name);

/** Main holds no padding while the documents section is open (5.1): the list scrolls in its own. */
const own = css`
	:host {
		display: block;
		flex: 1 1 auto;
		min-block-size: 0;
		overflow: auto;
		padding: var(--violet-space-layout-page);
	}
	.section {
		display: grid;
		gap: var(--violet-space-stack-section);
	}
	.read-failure:not([hidden]) {
		margin-block-start: var(--violet-space-stack-section);
	}
	.more:not([hidden]),
	.new:not([hidden]) {
		display: flex;
		flex-wrap: wrap;
	}
	.more {
		align-items: center;
		gap: var(--violet-space-inline-group);
	}
	.new {
		gap: var(--violet-space-inline-tight);
	}
`;

export const documentsSectionDefinition = {
	name: 'loam-documents-section' as const,
	template,
	styles: [documentsStyles, own],
};
