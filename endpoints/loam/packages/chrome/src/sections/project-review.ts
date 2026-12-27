/**
 * @fileoverview `loam-project-review` (#5769; phase 2 specification, 7.7), in a chunk of its own: what a project opens on.
 * What it is for, where it stands in a few sentences, what waits for the person, and each part it is made of, which opens
 * to the work in it. A person puts small things right here: a part ready, renamed, moved, added or taken out, and a
 * document in the part it is for.
 *
 * It reads `project-review-get`, which an agent may ask too, and the person's own notices of the project. The section
 * around it owns the heading, what the project is for and what is said. Every text here is a text node (13).
 */

import { FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type {
	LoamKernel,
	ProjectPartChangeV1,
	ProjectReviewV1,
	ProjectV1,
} from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1, NotificationV1 } from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/button/define';
import type { LoamShell } from '../elements/shell.js';
import { adoptAvatarStyles, avatarElement } from '../identity/avatar.js';
import { sayWhy } from '../new/shared-project.js';
import { resourceLinkUrl } from '../resource-link.js';
import { formatRoute } from '../route-format.js';
import { agoOf } from './ago.js';
import { sentences } from './cards.js';
import { dateOf, el, isoOf, numberOf } from './dom.js';
import type { PartsForm } from './project-parts-form.js';
import { withParts, withPlace } from './project-review-changes.js';
import { markOf, ringOf, svg } from './project-review-marks.js';
import { reviewStyles as styles } from './project-review-styles.js';
import {
	type PartStateV1,
	type Piece,
	readyOf,
	stateOf,
	storyOf,
	whenOf,
} from './project-review-words.js';

/** What the review needs of the section around it. */
export interface ReviewHost {
	readonly kernel: LoamKernel;
	readonly base: string;
	readonly workspace: string;
	readonly project: ProjectV1 | null;
	readonly shell: LoamShell | null;
	/** Say it in the section's live region. */
	say(text: string): void;
}

/** What the parts' form saves with, whatever page shows by then: a call that is refused once somebody else is here. */
interface Saving {
	project: string;
	place: object;
	call: LoamKernel['call'];
}

type Part = ProjectReviewV1['parts'][number];
type Work = ProjectReviewV1['documents'][number];

/** The documents in none of the parts, as a row of their own; no part's id, which starts `prt_`. */
const REST = 'rest';
/** Documents shown of a part, and of the latest work; the Documents section has them all. */
const MOST = 12;
const LATELY = 5;
/** The most notices one read gives. */
const PAGE = 100;

const SUGGEST =
	'Suggest the parts this project is made of, from what it is for and the work in it. Show me the list, and add them to the project’s page once I agree.';
const startOf = (title: string): string =>
	`Start “${title}” in this project. Ask me what you need to know, then make its first document and put it in that part.`;

const template = html<LoamProjectReview>`
	<div class="top">
		<div class="ring" data-ref="ring"></div>
		<div class="story">
			<slot></slot>
			<p data-ref="story"></p>
		</div>
	</div>
	<p class="failure" role="alert" ?hidden="${(x) => !x.refusal}">${(x) => x.refusal}</p>
	<section data-ref="needs" aria-labelledby="needs" hidden></section>
	<section data-ref="stands" aria-labelledby="stands" hidden></section>
	<section data-ref="lately" aria-labelledby="lately" hidden></section>
`;

/** A notice of the project that is the person's to answer or to look at. */
interface Need {
	id: string;
	title: string;
	at: number;
	/** The document it is about, and the part that is in, which needs the person then. */
	document?: string;
	part?: string;
	asks: boolean;
}

/**
 * The notices of `project` that need the person: a question that waits for their answer, and one unread that offers them
 * something to do or somewhere to look. One that only tells them something stays in the inbox.
 */
export function needsOf(notices: readonly NotificationV1[], project: string): Need[] {
	return notices
		.filter(
			(notice) =>
				notice.scope.project === project &&
				(notice.kind === 'confirmation'
					? notice.confirmation?.state === 'pending'
					: notice.readAt === undefined &&
						(notice.link !== undefined || (notice.action !== undefined && !notice.state)))
		)
		.map(({ id, title, createdAt, link, kind }) => ({
			id,
			title,
			at: createdAt,
			...(link?.kind === 'document' ? { document: link.document } : {}),
			asks: kind === 'confirmation',
		}));
}

const refusalOf = ({ error }: CommandResult<unknown>): string =>
	`Error: ${sentences(error?.message ?? 'That did not work', error?.suggestion)}`;

export class LoamProjectReview extends FASTElement {
	/** The section around it, set once it is made. */
	host: ReviewHost | null = null;
	/** Why a change here was refused. */
	declare refusal: string;
	#review: ProjectReviewV1 | null = null;
	#needs: Need[] = [];
	/** Whether every notice was read; if not, the page says that there may be more. */
	#whole = true;
	/** Where each document on its way to another part goes, which its own control shows whatever is painted meanwhile. */
	#going = new Map<string, { part: string | null }>();
	#names = new Map<string, string>();
	/** The parts shown open, by id. */
	#open = new Set<string>();
	#form: PartsForm | null = null;
	/** The controls the next paint may put focus on, by their keys: the first of them that is there. */
	#next: string[] = [];
	#reads = 0;
	/** The read begun last, whose answer an earlier one gives too. */
	#latest: Promise<number | undefined> = Promise.resolve(undefined);
	/** Another at each project and person: a change that ends elsewhere shows nothing here. */
	#place = {};

	constructor() {
		super();
		this.refusal = '';
	}

	#ref<T extends HTMLElement>(name: string): T {
		return this.shadowRoot?.querySelector(`[data-ref="${name}"]`) as T;
	}

	override disconnectedCallback(): void {
		this.forget();
		super.disconnectedCallback();
	}

	/** How many parts are ready, in words, or nothing while the project has none. */
	get summary(): string {
		return readyOf(this.#review?.parts ?? []);
	}

	/** Read where the project stands and show it; answers how many parts it has, or nothing once the person has left it. */
	read(): Promise<number | undefined> {
		this.#latest = this.#read();
		return this.#latest;
	}

	async #read(): Promise<number | undefined> {
		const { host } = this;
		const project = host?.project?.id;
		if (!host || project === undefined) return;
		const read = ++this.#reads;
		let whole = true;
		/** All of them, since those of other projects may fill the first page. With nobody signed in there are none. */
		const list = async (input: object): Promise<NotificationV1[]> => {
			const found: NotificationV1[] = [];
			let cursor: string | null | undefined;
			do {
				const { data, error } = await host.kernel.call<{
					notifications: NotificationV1[];
					cursor: string | null;
				}>('notification-list', { limit: PAGE, ...input, ...(cursor ? { cursor } : {}) });
				if (error && error.code !== 'HUMAN_REQUIRED') whole = false;
				found.push(...(data?.notifications ?? []));
				cursor = data?.cursor;
			} while (cursor && read === this.#reads);
			return found;
		};
		const [review, ...notices] = await Promise.all([
			host.kernel.call<ProjectReviewV1>('project-review-get', { project }),
			list({ kind: 'confirmation' }),
			list({ kind: 'notice', unread: true }),
		]);
		if (read !== this.#reads) return this.#latest;
		if (!review.success || !review.data)
			throw new Error(review.error?.message ?? 'project-review-get failed');
		const { parts, documents } = review.data;
		const partOf = new Map(documents.map(({ document, part }) => [document, part]));
		const needs = await Promise.all(
			needsOf(notices.flat(), project).map(async (need): Promise<Need> => {
				const { document } = need;
				if (document === undefined) return need;
				// An older document than those of the answer is asked for by itself.
				const part = partOf.has(document)
					? partOf.get(document)
					: (await host.kernel.call<DocumentRecordV1>('document-get', { document })).data?.part;
				const held = parts.find(({ id }) => id === part);
				return held ? { ...need, part: held.id } : need;
			})
		);
		if (read !== this.#reads) return this.#latest;
		if (this.#review === null) adoptAvatarStyles(this.shadowRoot);
		this.#review = review.data;
		this.#needs = needs;
		this.#whole = whole;
		this.#names = new Map(
			review.data.people.flatMap(({ id, name }) => (name === null ? [] : [[id, name] as const]))
		);
		await this.paint();
		return parts.length;
	}

	/** Another project or person: nothing of what was shown, opened or typed stays. */
	forget(): void {
		this.#reads += 1;
		this.#latest = Promise.resolve(undefined);
		this.#place = {};
		this.#review = null;
		this.#needs = [];
		this.#whole = true;
		this.#going.clear();
		this.#names.clear();
		this.#open.clear();
		this.#form = null;
		this.#next = [];
		this.refusal = '';
		if (!this.shadowRoot) return;
		for (const name of ['ring', 'story', 'needs', 'stands', 'lately'])
			this.#ref(name)?.replaceChildren();
	}

	#nameOf = (id: string): string =>
		this.#names.get(id) ?? (this.#review?.teamRead ? 'Someone who left' : 'Someone');

	/** Build it again from what it holds. Focus stays on the control it was on, or goes to the parts' own where that is gone. */
	async paint(): Promise<void> {
		// First, so what is painted is what it holds then: nothing, once it forgot.
		await Updates.next();
		const review = this.#review;
		if (!review || !this.host) return;
		const { parts } = review;
		const keys = this.#next.length > 0 ? this.#next : this.#focused;
		this.#next = [];
		const waiting = new Set(this.#needs.flatMap(({ part }) => part ?? []));
		const others = this.#needs.filter(({ part }) => part === undefined).length;
		const states = parts.map((part) => stateOf(part, waiting));
		this.#ref('ring').replaceChildren(
			...(parts.length ? [ringOf(states, parts.filter(({ ready }) => ready).length)] : [])
		);
		const now = Date.now();
		this.#ref('story').replaceChildren(
			...storyOf(review, { parts: waiting, others }, this.#nameOf, now).flatMap((sentence, at) => [
				...(at > 0 ? [' '] : []),
				...sentence.map((piece) => this.#pieceOf(piece)),
			])
		);
		this.#fill('needs', 'Needs you', this.#needsOf(now));
		// A form being typed in stays as it is; what changed meanwhile shows once it closes.
		if (!this.#form) this.#fill('stands', 'Where it stands', this.#standsOf(states, now));
		this.#fill('lately', 'Lately', parts.length ? this.#latelyOf(now) : []);
		const { activeElement, body } = this.ownerDocument;
		// Focus that went with its control. Where the person has put it since, it stays.
		if (keys.length > 0 && (!activeElement || activeElement === body))
			[...keys, 'edit']
				.map((key) => this.#keyed(key))
				.find((each) => each !== null)
				?.focus({ preventScroll: true });
	}

	/** The key of the control that has focus, or none. */
	get #focused(): string[] {
		const key = (this.shadowRoot?.activeElement as HTMLElement | null)?.dataset.key;
		return key === undefined ? [] : [key];
	}

	#keyed(key: string): HTMLElement | null {
		return this.shadowRoot?.querySelector(`[data-key="${CSS.escape(key)}"]`) ?? null;
	}

	/**
	 * Show what a change left, or what this holds when that cannot be read. Why it cannot is the section's to say, whose own
	 * read the change begins.
	 */
	async #again(): Promise<void> {
		await this.read().catch(() => this.paint());
	}

	/** One of the review's sections under its heading, or no section with nothing in it. */
	#fill(name: string, heading: string, content: Node[]): void {
		const section = this.#ref(name);
		section.hidden = content.length === 0;
		section.replaceChildren(
			...(content.length ? [el('h2', { id: name }, heading), ...content] : [])
		);
	}

	#linkOf(document: string, text: string, key: string): HTMLElement {
		const { base, workspace, project } = this.host as ReviewHost;
		const href = resourceLinkUrl(
			{ kind: 'document', document, scope: { workspace, project: project?.id as string } },
			base,
			{ workspace, slugOf: () => project?.slug }
		);
		return el('a', { ...(href ? { href } : {}), dir: 'auto', 'data-key': key }, text);
	}

	#button(text: string, key: string, run: () => unknown): HTMLElement {
		const made = el('violet-button', { appearance: 'secondary', 'data-key': key }, text);
		made.addEventListener('click', () => void run());
		return made;
	}

	/** Text, a document's link, or a part's name, which opens it below. */
	#pieceOf(piece: Piece): Node {
		if (typeof piece === 'string') return document.createTextNode(piece);
		if ('document' in piece)
			return this.#linkOf(piece.document, piece.text, `told:${piece.document}`);
		const told = el(
			'button',
			{ type: 'button', class: 'told', dir: 'auto', 'data-key': `told:${piece.part}` },
			piece.text
		);
		told.addEventListener('click', () => void this.#show(piece.part));
		return told;
	}

	/** Open the part and put focus on it. */
	async #show(part: string): Promise<void> {
		// The form is in the parts' place while they are edited.
		if (this.#form) return this.#form.focus();
		this.#open.add(part);
		await this.paint();
		const row = this.#keyed(`part:${part}`);
		row?.focus();
		row?.scrollIntoView({ block: 'nearest' });
	}

	#timeOf(at: number, now: number): HTMLElement {
		return el('time', { datetime: isoOf(at), title: dateOf(at) }, agoOf(at, now));
	}

	/** What waits, each leading to its notice in the inbox, where it is answered. */
	#needsOf(now: number): Node[] {
		const { base, workspace, project } = this.host as ReviewHost;
		const more = this.#whole
			? []
			: [el('p', { class: 'muted' }, 'Some notices could not be read. The inbox may have more.')];
		if (this.#needs.length === 0 || !project) return more;
		const titles = new Map(this.#review?.parts.map(({ id, title }) => [id, title]));
		return [
			...more,
			el(
				'ul',
				{ class: 'rows', 'aria-labelledby': 'needs' },
				...this.#needs.map((need) => {
					const part = titles.get(need.part ?? '');
					return el(
						'li',
						{},
						markOf('waiting'),
						el(
							'div',
							{ class: 'what' },
							el(
								'a',
								{
									class: 'whole',
									href: formatRoute(
										{
											kind: 'section',
											workspace,
											project: project.slug,
											section: 'inbox',
											rest: [need.id],
										},
										base
									),
									dir: 'auto',
									'data-key': `need:${need.id}`,
								},
								need.title
							),
							el(
								'p',
								{ dir: 'auto' },
								[need.asks ? 'Waits for your answer' : 'To look at', part]
									.filter(Boolean)
									.join(' · ')
							)
						),
						this.#timeOf(need.at, now)
					);
				})
			),
		];
	}

	/** Each part, which opens to the work in it, then the documents in none; or what to do while there are no parts. */
	#standsOf(states: readonly PartStateV1[], now: number): Node[] {
		const { project, parts, documents, total } = this.#review as ProjectReviewV1;
		const active = project.status === 'active';
		if (parts.length === 0) {
			if (!active) return [];
			return [
				el(
					'p',
					{ class: 'muted' },
					'List the parts this project is made of, and this page says how far along each one is.'
				),
				el(
					'div',
					{ class: 'tools' },
					this.#button('List its parts', 'edit', () => this.edit()),
					...this.#askOf('Ask the copilot to suggest them', 'ask', SUGGEST)
				),
			];
		}
		const inNone = documents.filter(({ part }) => part === null);
		const held = parts.reduce((sum, part) => sum + part.documents, 0);
		const rows = parts.map((part, at) => {
			const state = states[at] as PartStateV1;
			return this.#rowOf(part.id, part.title, state, this.#wordOf(part, state, now), () => {
				const work = documents.filter((each) => each.part === part.id);
				return [
					...this.#workOf(work, part.documents, now),
					...(active ? [this.#toolsOf(part)] : []),
				];
			});
		});
		if (total > held)
			rows.push(
				this.#rowOf(REST, 'Everything else', null, numberOf(total - held), () =>
					this.#workOf(inNone, total - held, now)
				)
			);
		return [
			el('ul', { class: 'parts', 'aria-labelledby': 'stands' }, ...rows),
			...(active
				? [
						el(
							'div',
							{ class: 'tools' },
							this.#button('Edit the parts', 'edit', () => this.edit())
						),
					]
				: []),
		];
	}

	#wordOf(part: Part, state: PartStateV1, now: number): string {
		if (state === 'waiting') return 'Needs you';
		if (state === 'ready') return 'Ready';
		if (!part.latest) return 'Nothing to show yet';
		return `${this.#nameOf(part.latest.by)}, ${whenOf(part.latest.at, now)}`;
	}

	/** A row that opens: its name is the button, and what it holds is built only while it is open. */
	#rowOf(
		id: string,
		title: string,
		state: PartStateV1 | null,
		word: string,
		content: () => Node[]
	): HTMLElement {
		const open = this.#open.has(id);
		const button = el(
			'button',
			{
				type: 'button',
				class: 'part',
				'aria-expanded': String(open),
				'data-key': `part:${id}`,
				...(open ? { 'aria-controls': `in-${id}` } : {}),
			},
			state === null ? el('violet-icon', { icon: 'system/folder', decorative: '' }) : markOf(state),
			el('span', { class: 'title', dir: 'auto' }, title),
			el('span', { class: 'word', dir: 'auto' }, word),
			svg(
				'svg',
				{ class: 'turn', viewBox: '0 0 18 18', 'aria-hidden': 'true' },
				svg('path', { d: 'm5 7 4 4 4-4' })
			)
		);
		button.addEventListener('click', () => {
			if (!this.#open.delete(id)) this.#open.add(id);
			void this.paint();
		});
		return el(
			'li',
			{},
			el('h3', {}, button),
			...(open ? [el('div', { class: 'in', id: `in-${id}` }, ...content())] : [])
		);
	}

	/** The latest of `count` documents, each with the part it is in, for the person to put it in another. */
	#workOf(work: readonly Work[], count: number, now: number): Node[] {
		if (count === 0) return [el('p', { class: 'muted' }, 'Nothing to show yet.')];
		const shown = work.slice(0, MOST);
		const more = count - shown.length;
		return [
			el(
				'ul',
				{ class: 'work' },
				...shown.map((each) =>
					el(
						'li',
						{},
						this.#linkOf(each.document, each.title, `doc:${each.document}`),
						el('span', { class: 'by' }, `${this.#nameOf(each.by)}, ${whenOf(each.at, now)}`),
						...(this.#review?.project.status === 'active' ? [this.#placeOf(each)] : [])
					)
				)
			),
			...(more > 0
				? [el('p', { class: 'muted' }, `And ${numberOf(more)} more in `, this.#allOf('more'))]
				: []),
		];
	}

	#allOf(key: string): HTMLElement {
		const { base, workspace, project } = this.host as ReviewHost;
		const route = { workspace, project: project?.slug as string, section: 'documents', rest: [] };
		return el(
			'a',
			{ href: formatRoute({ kind: 'section', ...route }, base), 'data-key': `all:${key}` },
			'Documents'
		);
	}

	/** Which part the document is in, to choose another. */
	#placeOf(work: Work): HTMLElement {
		const select = el('select', {
			'aria-label': `Part of ${work.title}`,
			'data-key': `place:${work.document}`,
		}) as HTMLSelectElement;
		const { document, title } = work;
		const going = this.#going.get(document);
		// One in a folder this page leaves out says so, since another choice takes it from there.
		const none = work.folder ? `No part (in ${work.folder})` : 'No part';
		for (const each of [...(this.#review?.parts ?? []), { id: '', title: none }])
			select.append(el('option', { value: each.id }, each.title));
		select.value = (going ?? work).part ?? '';
		// The part it goes to has been taken out meanwhile.
		if (select.selectedIndex < 0) select.value = work.part ?? '';
		select.addEventListener('change', async () => {
			const part = select.value || null;
			const to = select.selectedOptions[0]?.textContent;
			const mine = { part };
			this.#going.set(document, mine);
			const done = await this.#write('document-update', { document, part });
			if (!done) return;
			// Unless the person has chosen another since.
			if (this.#going.get(document) === mine) this.#going.delete(document);
			if (!done.success) return this.#refused(done);
			if (this.#review) this.#review = withPlace(this.#review, document, part);
			// Where it went is opened, so the document and the focus on it are still in sight: on that row when it is not among
			// the latest there.
			const row = part ?? REST;
			this.#open.add(row);
			const [key] = this.#focused;
			if (key === select.dataset.key && key) this.#next = [key, `part:${row}`];
			this.host?.say(part ? `Put ${title} in ${to}` : `Took ${title} out of its part`);
			await this.#again();
		});
		return select;
	}

	#toolsOf(part: Part): HTMLElement {
		return el(
			'div',
			{ class: 'tools' },
			this.#button(part.ready ? 'Not ready yet' : 'Mark as ready', `ready:${part.id}`, () =>
				this.#ready(part)
			),
			...(part.documents === 0 && !part.ready
				? this.#askOf('Ask the copilot to start it', `ask:${part.id}`, startOf(part.title))
				: []),
			this.#button('Copy for an agent', `copy:${part.id}`, () => {
				const { project, shell } = this.host ?? {};
				void shell?.copyForAgent({ project: project?.slug, part: part.id });
			})
		);
	}

	async #ready({ id, title, ready }: Part): Promise<void> {
		const done = await this.#change([{ id, ready: !ready }]);
		if (!done) return;
		if (!done.success) return this.#refused(done);
		this.host?.say(`Marked ${title} as ${ready ? 'not ready yet' : 'ready'}`);
		await this.#again();
	}

	/** A button that opens the copilot with `text` in its box, for the person to change and send; none with no copilot. */
	#askOf(label: string, key: string, text: string): HTMLElement[] {
		const shell = this.host?.shell;
		if (!shell?.copilot) return [];
		return [
			this.#button(label, key, async () => {
				const place = this.#place;
				this.refusal = '';
				const { askCopilot } = await import('../copilot/index.js');
				const project = this.host?.project?.id;
				const said = await askCopilot(shell, text, project, () => place === this.#place);
				if (place === this.#place) this.refusal = said;
			}),
		];
	}

	/** The latest work, whoever did it and whatever part it is in. */
	#latelyOf(now: number): Node[] {
		const { documents, parts, total } = this.#review as ProjectReviewV1;
		if (documents.length === 0) return [];
		const titles = new Map(parts.map(({ id, title }) => [id, title]));
		return [
			el(
				'ul',
				{ class: 'rows', 'aria-labelledby': 'lately' },
				...documents.slice(0, LATELY).map((each) => {
					const link = this.#linkOf(each.document, each.title, `late:${each.document}`);
					link.className = 'whole';
					const name = this.#nameOf(each.by);
					const part = titles.get(each.part ?? '');
					return el(
						'li',
						{},
						avatarElement(document, { name }, { compact: true }),
						el(
							'div',
							{ class: 'what' },
							`${name} ${each.made ? 'made' : 'changed'} `,
							link,
							...(part ? [el('p', { dir: 'auto' }, part)] : [])
						),
						this.#timeOf(each.at, now)
					);
				})
			),
			...(total > LATELY
				? [el('p', { class: 'muted' }, `All ${numberOf(total)} are in `, this.#allOf('lately'))]
				: []),
		];
	}

	/** List the parts in a form, to name, order, add and take out; its chunk loads then. */
	async edit(): Promise<void> {
		const place = this.#place;
		const { partsForm } = await import('./project-parts-form.js');
		await Updates.next();
		const review = this.#review;
		if (place !== this.#place || !review || this.#form || !this.host) return;
		this.refusal = '';
		const { id: project } = review.project;
		// A save goes on for this project and this person, wherever the page is by then.
		const saving = { project, place, call: this.host.kernel.personCall() };
		this.#form = partsForm(review.parts, {
			folders: async () => {
				const read = await saving.call<ProjectV1>('project-get', { project });
				return read.data
					? (read.data.parts ?? []).filter(({ onPage }) => onPage === false)
					: this.#notSaved(read, saving);
			},
			save: (changes) => this.#save(changes, saving),
			close: () => void this.#closed(false),
		});
		this.#fill('stands', 'Where it stands', [this.#form.element]);
		this.#form.focus();
	}

	/** Why the form's changes were refused; `null` when there is no more to do. */
	async #save(changes: ProjectPartChangeV1[], saving: Saving): Promise<string | null> {
		if (changes.length === 0) return this.#closed(false);
		const { project, place, call } = saving;
		const done = await call<ProjectV1>('project-update', { project, parts: changes });
		// Somebody has removed every folder they took out, which is no less out.
		const gone =
			done.error?.code === 'PROJECT_PART_NOT_FOUND' &&
			changes.every(({ onPage }) => onPage === false);
		if (!done.success && !gone) {
			if (place === this.#place) void this.#again();
			return this.#notSaved(done, saving);
		}
		// With what was left out, since somebody had taken a part out meanwhile.
		const more = done.warnings?.map(({ message }) => message) ?? [];
		const said = ['Saved the parts', ...more].join('. ');
		if (place !== this.#place) {
			const message = (done.data ? `${done.data.name}: ${said}` : said).slice(0, 200);
			void call('toast-show', { tone: 'success', message });
			return null;
		}
		this.host?.say(said);
		this.#hold(done);
		return this.#closed(true);
	}

	/** Why, to say beside what was typed. Where the page has gone it is said over the next one, and there is no more to do. */
	#notSaved(result: CommandResult<unknown>, { place, call }: Saving): string | null {
		if (place === this.#place) return refusalOf(result);
		sayWhy(call, 'The project’s parts were not saved', result.error);
		return null;
	}

	/** The form goes, and in its place are the parts it left, or, with nothing changed, those that were there. */
	async #closed(changed: boolean): Promise<null> {
		if (!this.#form) return null;
		this.#form = null;
		this.#next = ['edit'];
		await (changed ? this.#again() : this.paint());
		return null;
	}

	/** Hold the parts as a change left them: a read after it that fails still shows them. */
	#hold({ data }: CommandResult<unknown>): void {
		if (data && this.#review)
			this.#review = withParts(this.#review, (data as ProjectV1).parts ?? []);
	}

	/** Change the parts of the project that shows. */
	async #change(parts: ProjectPartChangeV1[]): Promise<CommandResult<unknown> | null> {
		const done = await this.#write('project-update', { project: this.host?.project?.id, parts });
		if (done) this.#hold(done);
		return done;
	}

	/** What a change answered, or nothing once the person has left. Several may be on their way: the kernel takes turns. */
	async #write(command: string, input: object): Promise<CommandResult<unknown> | null> {
		const { host } = this;
		if (!host) return null;
		const place = this.#place;
		this.refusal = '';
		const result = await host.kernel.call(command, input);
		return place === this.#place ? result : null;
	}

	/** Say why a change was refused, and show what still is: a part taken out meanwhile goes. */
	#refused(result: CommandResult<unknown>): void {
		this.refusal = refusalOf(result);
		void this.#again();
	}
}
observable(LoamProjectReview.prototype, 'refusal');

let defined: Promise<unknown> | undefined;
/** Defined once, and settled before one is made, as the hub is (`project-hub.ts`). */
export function defineReview(): Promise<unknown> {
	defined ??= customElements.get('loam-project-review')
		? Promise.resolve()
		: Promise.resolve(LoamProjectReview.define({ name: 'loam-project-review', template, styles }));
	return defined;
}
