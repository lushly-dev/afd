/**
 * @fileoverview `loam-project-hub` (#5769; phase 2 specification, 7.7), in a chunk of its own: the Projects section's
 * list. One search finds a project by any word of its name, customer, purpose or people; menus choose whose it is, who
 * works on it, whether it is archived, and how the list is arranged; and each row says who last did what, and when.
 *
 * It reads `project-work-list` once and searches what it answered with the command's own function, so typing asks for
 * nothing and an agent asking the same finds the same. The section around it owns the heading, the form and what is
 * said: New project is the hub's `action` slot, its form the default one. Every text here is a text node (13).
 */

import { css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type {
	LoamKernel,
	ProjectV1,
	ProjectWorkListV1,
	ProjectWorkV1,
} from '@lushly-dev/loam-kernel';
import { folded, searchWork } from '@lushly-dev/loam-kernel/project-search';
import '@lushly-dev/violet-elements/select/define';
import '@lushly-dev/violet-elements/text-field/define';
import type { VioletSelect } from '@lushly-dev/violet-elements/select';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { adoptAvatarStyles, avatarElement } from '../identity/avatar.js';
import { formatRoute } from '../route-format.js';
import { agoOf } from './ago.js';
import { dateOf, el, isoOf, numberOf } from './dom.js';

/** What the person chose, which the section keeps while they visit a project. */
export interface HubChoices {
	query: string;
	/** `undefined` for anyone's, `null` for the team's own. */
	customer?: string | null;
	person?: string;
	status: 'active' | 'archived' | 'all';
	arrange: 'customer' | 'latest' | 'name';
}

/** What the hub needs of the section around it. */
export interface HubHost {
	readonly kernel: LoamKernel;
	readonly base: string;
	readonly workspace: string;
	choices: HubChoices;
	/** Say it in the section's live region. */
	say(text: string): void;
}

/** The most projects a call of `project-work-list` answers, and the most names of closed ones shown at once. */
const PAGE = 200;
/** Rows shown of a customer's projects, and of a list that is not grouped, until the person asks for the rest. */
const FEW = 5;
const MANY = 100;
/** The projects only their own people can open, the person not one of them, by name (D260). */
type Closed = ProjectWorkListV1['closed'];
const NONE: Closed = { names: [], total: 0 };
/** Over them, and what to do about it. */
const CLOSED = 'Closed to you';
const ASK = 'Only the people on these can open them. An owner can add you.';
/** The team's own work, as a heading and a choice. */
const OWN = 'Our own';
/** Everyone's and the team's own, as a menu's value or a group's key, which no customer's prefixed one can be. */
const ANY = '*';
const OURS = 'own';
const keyOf = (customer: string | null | undefined): string =>
	customer == null ? OURS : `v:${folded(customer)}`;

const counted = (count: number, one: string, many: string): string =>
	`${numberOf(count)} ${count === 1 ? one : many}`;

const template = html<LoamProjectHub>`
	<div class="find">
		<violet-text-field
			data-ref="search"
			type="search"
			label="Find a project"
			placeholder="Name, customer, purpose or person"
			maxlength="200"
			?hidden="${(x) => x.held === 0}"
			@input="${(x, c) => x.choose({ query: (c.event.target as VioletTextField).value })}"
			@keydown="${(x, c) => x.searchKey(c.event as KeyboardEvent)}"
		></violet-text-field>
		<slot name="action"></slot>
	</div>
	<slot></slot>
	<div class="tools" ?hidden="${(x) => !x.held}">
		<violet-select
			data-ref="customer"
			label="Customer"
			@change="${(x, c) => x.chooseCustomer((c.event.target as VioletSelect).value)}"
		></violet-select>
		<violet-select
			data-ref="person"
			label="Person"
			@change="${(x, c) => {
				const { value } = c.event.target as VioletSelect;
				x.choose({ person: value === ANY ? undefined : value });
			}}"
		></violet-select>
		<violet-select
			data-ref="status"
			label="Show"
			@change="${(x, c) => x.choose({ status: (c.event.target as VioletSelect).value as HubChoices['status'] })}"
		>
			<violet-option value="active">Active</violet-option>
			<violet-option value="archived">Archived</violet-option>
			<violet-option value="all">All</violet-option>
		</violet-select>
		<violet-select
			data-ref="arrange"
			label="Arrange"
			@change="${(x, c) => x.choose({ arrange: (c.event.target as VioletSelect).value as HubChoices['arrange'] })}"
		>
			<violet-option value="customer">By customer</violet-option>
			<violet-option value="latest">Latest work first</violet-option>
			<violet-option value="name">By name</violet-option>
		</violet-select>
	</div>
	<p class="count" ?hidden="${(x) => !x.held}">${(x) => x.count}</p>
	<div class="groups" data-ref="groups"></div>
`;

export class LoamProjectHub extends FASTElement {
	/** The section around it, set once it is made. */
	host: HubHost | null = null;
	/** How many projects there are, once read, with those closed to the person: with none, nothing to choose among. */
	declare held: number | null;
	declare count: string;
	#work: ProjectWorkV1[] = [];
	#names = new Map<string, string>();
	#closed = NONE;
	/** Whether the whole team was read, so one without a name has left it. */
	#named = true;
	/** The groups shown whole, by key. */
	#whole = new Set<string>();
	#reads = 0;
	#saying: ReturnType<typeof setTimeout> | undefined;

	constructor() {
		super();
		this.held = null;
		this.count = '';
	}

	#ref<T extends HTMLElement>(name: string): T | null {
		return this.shadowRoot?.querySelector<T>(`[data-ref="${name}"]`) ?? null;
	}

	/** FAST keeps the list to show again after a project's home, where a change of person would not reach it. */
	override disconnectedCallback(): void {
		this.forget();
		super.disconnectedCallback();
	}

	/** Read the work, show it, and answer how many projects are `held`; nothing when a later read has begun. */
	async read(): Promise<number | undefined> {
		const host = this.host;
		if (!host) return;
		const read = ++this.#reads;
		// A call answers 200 at most, by name, so work done meanwhile moves none of them to another call.
		const work = new Map<string, ProjectWorkV1>();
		const names = new Map<string, string>();
		let named = true;
		let closed = this.#closed;
		for (let offset = 0, total = 1; offset < total; ) {
			const listed = await host.kernel.call<ProjectWorkListV1>('project-work-list', {
				status: 'all',
				sort: 'name',
				limit: PAGE,
				offset,
			});
			if (read !== this.#reads) return;
			if (!listed.success || !listed.data)
				throw new Error(listed.error?.message ?? 'project-work-list failed');
			const { projects } = listed.data;
			if (offset === 0) closed = listed.data.closed;
			for (const project of projects) work.set(project.id, project);
			offset += projects.length;
			// With none given there are no more, whatever the total says.
			total = projects.length > 0 ? listed.data.total : 0;
			named &&= listed.data.teamRead;
			for (const { id, name } of listed.data.people) if (name !== null) names.set(id, name);
		}
		this.#work = [...work.values()];
		this.#names = names;
		this.#closed = closed;
		this.#named = named;
		if (this.held === null) {
			adoptAvatarStyles(this.shadowRoot);
			const search = this.#ref<VioletTextField>('search');
			// The field can take input before the section sets host. forget() clears it on a change of person.
			if (search?.value && !host.choices.query) {
				host.choices = { ...host.choices, query: search.value };
			} else if (search) search.value = host.choices.query;
		}
		this.held = this.#work.length + closed.total;
		await this.paint();
		return this.held;
	}

	/** Another person, or another page: nothing of what was shown or typed stays while the list is read again. */
	forget(): void {
		this.#reads += 1;
		clearTimeout(this.#saying);
		this.#work = [];
		this.#names.clear();
		this.#closed = NONE;
		this.#whole.clear();
		this.held = null;
		this.count = '';
		for (const name of ['customer', 'person']) {
			const select = this.#ref<VioletSelect>(name);
			if (select) select.value = ANY;
			select?.replaceChildren();
			select?.handleSlotChange();
		}
		this.#ref('groups')?.replaceChildren();
		const search = this.#ref<VioletTextField>('search');
		if (search) search.value = '';
	}

	chooseCustomer(value: string): void {
		this.choose({ customer: value === ANY ? undefined : value === OURS ? null : value.slice(2) });
	}

	/** Change a choice, show what it finds, and say how many once the person pauses. */
	choose(change: Partial<HubChoices>): void {
		if (!this.host) return;
		this.host.choices = { ...this.host.choices, ...change };
		this.#whole.clear();
		void this.paint();
		clearTimeout(this.#saying);
		this.#saying = setTimeout(() => this.host?.say(this.count), 500);
	}

	/**
	 * Show the project just made at once, before the list is read again. While the person is `here`, with the `choices`
	 * they had as they asked for it, whatever hides it is let go and its row takes focus. Answers whether it did.
	 */
	async reveal(made: ProjectV1, choices: HubChoices, here: () => boolean): Promise<boolean> {
		const { host } = this;
		if (this.held === null || !host) return false;
		const free = () => here() && host.choices === choices;
		// A search's count, still to be said, would replace that the project was made; one asked for since is said.
		if (host.choices === choices) clearTimeout(this.#saying);
		if (!this.#work.some(({ id }) => id === made.id))
			this.#work.push({
				// One just made has no parts.
				...(made as Omit<ProjectV1, 'parts'>),
				latest: null,
				people: [],
				documents: 0,
			});
		this.held = this.#work.length + this.#closed.total;
		const row = () =>
			this.shadowRoot?.querySelector<HTMLElement>(`a[data-project="${CSS.escape(made.id)}"]`);
		await this.paint(made.id);
		if (!row() && free()) {
			host.choices = choices = { query: '', status: 'active', arrange: choices.arrange };
			const search = this.#ref<VioletTextField>('search');
			if (search) search.value = '';
			await this.paint(made.id);
		}
		const shown = free() ? row() : null;
		shown?.focus();
		return Boolean(shown);
	}

	/** From the search, Enter or Down goes to the first project found; Escape clears it. */
	searchKey(event: KeyboardEvent): boolean {
		if (event.isComposing) return true;
		if (event.key === 'Escape' && this.host?.choices.query) {
			const search = this.#ref<VioletTextField>('search');
			if (search) search.value = '';
			this.choose({ query: '' });
			return false;
		}
		if (event.key !== 'Enter' && event.key !== 'ArrowDown') return true;
		const first = this.shadowRoot?.querySelector<HTMLElement>('a[data-project]');
		first?.focus();
		return !first;
	}

	#nameOf = (id: string): string | null => this.#names.get(id) ?? null;

	/** What the row says under the name: the latest work, or what the project is for when that is what was searched. */
	#lineOf({ latest, purpose, name, customer }: ProjectWorkV1, words: string[]): string {
		const elsewhere = folded(`${name} ${customer ?? ''}`);
		if (
			purpose &&
			words.some((word) => !elsewhere.includes(word) && folded(purpose).includes(word))
		)
			return purpose;
		// Not that there is none: another browser may hold some until documents are shared (phase 6).
		if (!latest) return purpose ?? 'No work to show yet';
		const by = latest.app ?? this.#nameOf(latest.by) ?? 'Someone';
		return `${by} ${latest.made ? 'made' : 'changed'} ${latest.title}`;
	}

	#rowOf(project: ProjectWorkV1, words: string[], now: number): HTMLElement {
		const { base, workspace } = this.host as HubHost;
		const at = project.latest?.at ?? project.updatedAt;
		const people = project.people.map((id) => this.#nameOf(id) ?? this.#nameless());
		const shown = people.slice(0, 3);
		const more = people.length - shown.length;
		const { parts } = project;
		const state =
			project.status === 'archived'
				? 'Archived'
				: parts && `${numberOf(parts.ready)} of ${numberOf(parts.total)} ready`;
		return el(
			'li',
			{},
			el('violet-icon', { icon: 'system/folder', decorative: '' }),
			el(
				'div',
				{ class: 'what' },
				el(
					'a',
					{
						href: formatRoute({ kind: 'project', workspace, project: project.slug }, base),
						'data-project': project.id,
						dir: 'auto',
					},
					project.name
				),
				el('p', { dir: 'auto' }, this.#lineOf(project, words))
			),
			state ? el('span', { class: 'state' }, state) : '',
			people.length > 0
				? el(
						'span',
						{ class: 'people', role: 'img', 'aria-label': `People: ${people.join(', ')}` },
						...shown.map((name) => avatarElement(document, { name }, { compact: true })),
						more > 0 ? el('span', { class: 'avatar compact' }, `+${numberOf(more)}`) : ''
					)
				: '',
			el('time', { datetime: isoOf(at), title: dateOf(at) }, agoOf(at, now))
		);
	}

	#nameless(): string {
		return this.#named ? 'Someone who left' : 'Someone';
	}

	/**
	 * Build the groups again from what the hub holds. Focus in a row stays on its project: a group that would now leave
	 * that row out, or the one of the project `made`, is shown whole.
	 */
	async paint(made?: string): Promise<void> {
		// First, so what is painted is what the hub holds then: nothing, once it forgot.
		await Updates.next();
		const { choices } = this.host ?? {};
		if (!choices || this.held === null) return;
		const { query, customer, person, status, arrange } = choices;
		const pool = this.#work.filter((project) => status === 'all' || project.status === status);
		const found = searchWork(pool, this.#nameOf, {
			query,
			customer,
			person,
			sort: arrange === 'name' ? 'name' : 'latest',
		});
		const whose = found.customers.filter((each) => each.customer !== null).length;
		const words = folded(query).split(' ').filter(Boolean);
		const closed = this.#closedTo(choices, words);
		const counts = [
			found.rows.length === 0
				? closed.total === 0 && this.#none(choices, pool.length)
				: counted(found.rows.length, 'project', 'projects'),
			whose > 0 && customer === undefined && counted(whose, 'customer', 'customers'),
			closed.total > 0 && `${numberOf(closed.total)} closed to you`,
		];
		this.count = counts.filter(Boolean).join(', ');
		if (!this.#named)
			this.count += '. The team could not be read, so a search misses people’s names';
		if (closed.unsent > 0)
			this.count += `. A search here misses ${numberOf(closed.unsent)} of those closed to you`;
		this.#paintMenus(choices, found);
		const now = Date.now();
		const grouped = arrange === 'customer' && whose > 0;
		const groups = new Map<string, ProjectWorkV1[]>();
		for (const row of found.rows) {
			const key = grouped ? keyOf(row.customer) : ANY;
			const held = groups.get(key);
			if (held) held.push(row);
			else groups.set(key, [row]);
		}
		const names = new Map(found.customers.map(({ customer }) => [keyOf(customer), customer]));
		const holder = this.#ref('groups');
		if (!holder) return;
		const active = (this.shadowRoot?.activeElement as HTMLElement | null)?.dataset;
		const focused = active?.project ?? active?.more;
		holder.replaceChildren(
			...[...groups].map(([key, rows], index) => {
				// What a search found, or one customer's, is shown whole.
				const all = words.length > 0 || (grouped && groups.size === 1);
				const few = all ? Infinity : grouped ? FEW : MANY;
				const short = rows.length <= few + 1;
				// Shown whole from now on only when the rest hides the one made, or the one that has focus.
				if (!short && rows.slice(few).some((row) => row.id === made || row.id === active?.project))
					this.#whole.add(key);
				const whole = short || this.#whole.has(key);
				const id = `group-${index}`;
				const list = el(
					'ul',
					grouped ? { 'aria-labelledby': id } : { 'aria-label': 'Projects' },
					...(whole ? rows : rows.slice(0, few)).map((row) => this.#rowOf(row, words, now))
				);
				const parts: Node[] = [];
				if (grouped)
					parts.push(
						el(
							'h2',
							{ id, dir: 'auto' },
							names.get(key) ?? OWN,
							' ',
							el('span', { class: 'n' }, numberOf(rows.length))
						)
					);
				parts.push(list);
				if (!whole) {
					const more = el(
						'button',
						{ type: 'button', class: 'more', 'data-more': key },
						`Show ${numberOf(rows.length - few)} more`
					);
					if (grouped) more.setAttribute('aria-describedby', id);
					more.addEventListener('click', () => void this.#showWhole(key, rows[few]?.id));
					parts.push(more);
				}
				return el('section', {}, ...parts);
			}),
			...(closed.total > 0 ? [this.#closedOf(closed)] : [])
		);
		if (focused !== undefined)
			(
				holder.querySelector<HTMLElement>(
					`[data-project="${CSS.escape(focused)}"], [data-more="${CSS.escape(focused)}"]`
				) ?? this.#ref('search')
			)?.focus({ preventScroll: true });
	}

	/**
	 * What is closed to the person and matches what they typed. As the command has it, a choice of whose, of who or of
	 * what is over asks what is not told of one. `unsent` is how many a search could not look at.
	 */
	#closedTo(
		{ customer, person, status }: HubChoices,
		words: string[]
	): Closed & { unsent: number } {
		if (customer !== undefined || person !== undefined || status === 'archived')
			return { ...NONE, unsent: 0 };
		const { names, total } = this.#closed;
		if (words.length === 0) return { names, total, unsent: 0 };
		const found = names.filter((name) => words.every((word) => folded(name).includes(word)));
		return { names: found, total: found.length, unsent: total - names.length };
	}

	/** Its rows, with nothing to press. */
	#closedOf({ names, total }: Closed): HTMLElement {
		const row = (name: string) =>
			el(
				'li',
				{},
				el('violet-icon', { icon: 'system/folder', decorative: '' }),
				el('span', { class: 'what', dir: 'auto' }, name)
			);
		const more = total - Math.min(names.length, PAGE);
		return el(
			'section',
			{ class: 'closed' },
			el('h2', { id: 'closed' }, CLOSED, ' ', el('span', { class: 'n' }, numberOf(total))),
			el('p', {}, ASK),
			el('ul', { 'aria-labelledby': 'closed' }, ...names.slice(0, PAGE).map(row)),
			more > 0
				? el(
						'p',
						{},
						`And ${numberOf(more)} more${names.length > PAGE ? ': search for one by name' : ''}`
					)
				: ''
		);
	}

	/** The rest of a group; the first row it adds takes focus, since the button goes. */
	async #showWhole(key: string, first: string | undefined): Promise<void> {
		this.#whole.add(key);
		await this.paint();
		if (first !== undefined)
			this.shadowRoot?.querySelector<HTMLElement>(`[data-project="${CSS.escape(first)}"]`)?.focus();
	}

	/** Why no project shows while there are some. */
	#none({ query, customer, person, status }: HubChoices, pool: number): string {
		if (pool > 0 || query.trim() || customer !== undefined || person !== undefined)
			return 'No project matches';
		return status === 'archived' ? 'No archived projects' : 'No active projects';
	}

	/**
	 * Each menu's choices, with how many projects each would show. One with nothing to choose among all the projects is
	 * not shown; one that a search or another choice narrows stays, so nothing moves while a person types.
	 */
	#paintMenus(
		{ customer, person, status, arrange }: HubChoices,
		{ customers, people }: Pick<ReturnType<typeof searchWork>, 'customers' | 'people'>
	): void {
		const all = searchWork(this.#work, this.#nameOf, {});
		const fill = (
			name: string,
			any: string,
			rows: Array<[string, string]>,
			chosen: string,
			useful: boolean
		) => {
			const select = this.#ref<VioletSelect>(name);
			if (!select) return;
			select.replaceChildren(
				el('violet-option', { value: ANY }, any),
				...rows.map(([value, label]) => el('violet-option', { value }, label))
			);
			// A choice that finds nothing now is still the person's, so it is still shown.
			select.value = chosen;
			select.handleSlotChange();
			select.hidden = !useful && chosen === ANY;
		};
		const theirs: Array<[string, string]> = customers.map((each) =>
			each.customer === null
				? [OURS, `${OWN} (${numberOf(each.projects)})`]
				: [`v:${each.customer}`, `${each.customer} (${numberOf(each.projects)})`]
		);
		const chosen =
			customer === undefined
				? ANY
				: customer === null
					? OURS
					: `v:${customers.find((each) => each.customer !== null && folded(each.customer) === folded(customer))?.customer ?? customer}`;
		if (chosen !== ANY && !theirs.some(([value]) => value === chosen))
			theirs.push([chosen, customer ?? OWN]);
		fill('customer', 'Any customer', theirs, chosen, all.customers.length > 1);
		const on: Array<[string, string]> = people.flatMap(({ id, name, projects }) =>
			name === null ? [] : [[id, `${name} (${numberOf(projects)})`]]
		);
		if (person !== undefined && !on.some(([id]) => id === person))
			on.push([person, this.#nameOf(person) ?? this.#nameless()]);
		// Even one, who is not on them all, is a choice; several on every one of them are none.
		const some = all.people.some(
			({ name, projects }) => name !== null && projects < this.#work.length
		);
		fill('person', 'Anyone', on, person ?? ANY, some);
		for (const [name, value] of [
			['status', status],
			['arrange', arrange],
		] as const) {
			const select = this.#ref<VioletSelect>(name);
			if (select && select.value !== value) select.value = value;
		}
	}
}
observable(LoamProjectHub.prototype, 'held');
observable(LoamProjectHub.prototype, 'count');

const styles = css`
	:host {
		display: grid;
		gap: var(--violet-space-layout-panel);
		min-inline-size: 0;
	}
	[hidden] {
		display: none !important;
	}
	.find,
	.tools {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--violet-space-inline-group);
	}
	.find violet-text-field {
		flex: 1 1 var(--violet-shell-size-sidebar-min);
		min-inline-size: 0;
	}
	.tools violet-select {
		flex: 0 1 var(--violet-shell-size-sidebar-min);
	}
	.count,
	.what p,
	.closed :is(p, .what),
	.state,
	time,
	.n {
		margin: 0;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-body-weight);
	}
	.groups {
		display: grid;
		gap: var(--violet-space-layout-panel);
	}
	section {
		display: grid;
		gap: var(--violet-space-stack-tight);
		justify-items: start;
	}
	h2 {
		margin: 0;
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-weight-semibold);
		overflow-wrap: anywhere;
	}
	ul {
		display: grid;
		inline-size: 100%;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		position: relative;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto auto minmax(calc(var(--violet-type-body-size) * 6), auto);
		align-items: center;
		gap: var(--violet-space-inline-group);
		padding-block: var(--violet-space-stack-tight);
		padding-inline: var(--violet-space-inline-tight);
		margin-inline: calc(-1 * var(--violet-space-inline-tight));
		border-radius: var(--violet-radius-control);
	}
	section:not(.closed) li:is(:hover, :focus-within) {
		background: var(--violet-color-surface-subtle);
	}
	li violet-icon {
		--violet-icon-size: var(--violet-type-body-line);
		color: var(--violet-color-text-secondary);
	}
	.what {
		grid-column: 2;
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	.state {
		grid-column: 3;
	}
	.people {
		grid-column: 4;
		display: flex;
		gap: var(--violet-space-inline-hairline);
	}
	time {
		grid-column: 5;
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	a {
		color: var(--violet-color-text-primary);
		font-weight: var(--violet-weight-semibold);
		text-decoration: none;
	}
	/* The whole row is the link. */
	a::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--violet-radius-control);
	}
	a:hover {
		text-decoration: underline;
		text-underline-offset: var(--violet-space-inline-hairline);
	}
	a:focus-visible {
		outline: none;
	}
	a:focus-visible::after,
	.more:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.more {
		min-block-size: var(--violet-size-target-compact);
		padding: 0;
		border: 0;
		border-radius: var(--violet-radius-inset);
		background: none;
		color: var(--violet-color-text-primary);
		font: inherit;
		font-size: var(--violet-type-label-size);
		text-decoration: underline;
		text-underline-offset: var(--violet-space-inline-hairline);
		cursor: pointer;
	}
	@media (max-width: 640px) {
		li {
			grid-template-columns: minmax(0, 1fr) auto;
		}
		li violet-icon,
		.people {
			display: none;
		}
		.what {
			grid-column: 1;
			grid-row: 1 / span 2;
		}
		.state,
		time {
			grid-column: 2;
			text-align: end;
		}
		.tools violet-select {
			flex: 1 1 40%;
		}
	}
	@media (forced-colors: active) {
		a,
		.more {
			color: LinkText;
		}
		a:focus-visible::after,
		.more:focus-visible {
			outline-color: Highlight;
		}
		.count,
		.what p,
		.closed :is(p, .what),
		.state,
		time,
		.n {
			color: CanvasText;
		}
	}
`;

let defined: Promise<unknown> | undefined;
/** Defined once, and settled before one is made, as the section is (`sections.ts`). */
export function defineHub(): Promise<unknown> {
	defined ??= customElements.get('loam-project-hub')
		? Promise.resolve()
		: Promise.resolve(LoamProjectHub.define({ name: 'loam-project-hub', template, styles }));
	return defined;
}
