/**
 * @fileoverview The `inbox` chunk (phase 4 specification, 10.3 and 15), loaded when main first shows the inbox, at
 * `/<workspace>[/p/<project>]/~/inbox[/<notice>]`: `loam-inbox`, the person's notices, newest first, with any
 * confirmation waiting for them first. Each notice says who left it (6.6) and when, offers its action, its link, Mark
 * read and Archive; "Mark all read" and "Archive all" act on every one but a confirmation waiting for an answer. A
 * confirmation (7.2, step 6) shows the shell's header, the app's text and the input, and Confirm and Decline, each
 * naming the command (15); one that ended says how, "Declined automatically" with how many calls the window refused.
 * One whose input or preview is long is drawn by `long-question.ts`, loaded with the first such (#6491).
 * A path names a notice to open the inbox at, as a sticky toast's "Open inbox" does (6.7).
 *
 * Every read and write is a command: `notification-list`, `-read`, `-archive` and `-act`. Native controls with a
 * constructable sheet, tokens only, as the settings section's are, so the chunk needs nothing of FAST's.
 */

import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { edgeMark } from '../elements/edge-mark.js';
import type { LoamShell } from '../elements/shell.js';
import { accessChanged } from './inbox-words.js';
import type { LongQuestion, LongQuestions } from './long-question.js';

interface Answer<T = unknown> {
	success: boolean;
	data?: T;
	error?: { message?: string; suggestion?: string };
}

type Page = { notifications: NotificationV1[]; cursor: string | null; unread: number };

const PAGE = 50;

/** An element whose text is always text. */
function el(
	tag: string,
	attributes: Record<string, string> = {},
	...children: Array<Node | string>
) {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

/** The words for what an app or a server chose (7.2, #6490), loaded with the first page or answer. */
let words: typeof import('../preview-words.js');

/** A failure in words: its message and what to do, never a code alone. */
const failed = (answer: Answer): string =>
	words.visible(
		[answer.error?.message ?? 'That did not work', answer.error?.suggestion]
			.filter(Boolean)
			.join('. ')
	);

/** A time as the person's locale writes it. */
const when = (value: number): string => {
	try {
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
			new Date(value)
		);
	} catch {
		return '';
	}
};

/** How a confirmation that is no longer waiting ended (7.2), in words. */
const endedWords = (record: NonNullable<NotificationV1['confirmation']>): string => {
	const again =
		record.declinedAgain !== undefined && record.declinedAgain > 0
			? ` · Declined automatically ${record.declinedAgain === 1 ? 'once' : `${record.declinedAgain} times`}`
			: '';
	switch (record.state) {
		case 'confirmed':
			return 'Confirmed';
		case 'declined':
			return `${record.reason === 'access' ? 'Declined: access changed before it could run' : 'Declined'}${again}`;
		case 'expired':
			return 'Expired: no one answered within 10 minutes';
		case 'withdrawn':
			return 'Withdrawn by whoever asked';
		default:
			return '';
	}
};

/** A confirmation waiting for the person's answer, which sorts first (10.3) and no "all" hides (R10). */
const waiting = (notice: NotificationV1): boolean =>
	notice.kind === 'confirmation' &&
	(notice.confirmation as { state?: unknown } | undefined)?.state === 'pending';

const STYLES = `
	:host {
		display: block;
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	h1,
	h2,
	p {
		margin: 0;
	}
	h1 {
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
	}
	h2 {
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-label-weight);
	}
	.section,
	.notice,
	ul {
		display: grid;
		gap: var(--violet-space-stack-group);
	}
	.section {
		gap: var(--violet-space-stack-section);
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.notice {
		padding: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
	}
	.notice[data-unread] {
		position: relative;
	}
	.notice[data-unread]::before {
		${edgeMark}
		background: var(--violet-color-action-primary-background);
	}
	.notice[data-unread] h2 {
		font-weight: var(--violet-weight-semibold);
	}
	.notice:focus-visible,
	h1:focus-visible,
	.action:focus-visible,
	a:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-shell-size-focus);
	}
	.notice[data-target] {
		border-color: var(--violet-color-focus-ring);
	}
	.meta,
	.empty {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.body {
		overflow-wrap: anywhere;
		white-space: pre-wrap;
	}
	.status:empty {
		display: none;
	}
	.action {
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-action-secondary-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-action-secondary-background);
		color: var(--violet-color-action-secondary-text);
		font: inherit;
		cursor: pointer;
	}
	.action:hover {
		background: var(--violet-color-action-secondary-hover);
	}
	.action[aria-disabled='true'] {
		cursor: progress;
		opacity: 0.6;
	}
	.action.primary {
		border-color: var(--violet-color-action-primary-background);
		background: var(--violet-color-action-primary-background);
		color: var(--violet-color-action-primary-text);
	}
	.action.danger {
		border-color: var(--violet-color-action-danger-background);
		background: var(--violet-color-action-danger-background);
		color: var(--violet-color-action-danger-text);
	}
	.action.danger:hover {
		background: var(--violet-color-action-danger-hover);
	}
	a {
		color: inherit;
		font-weight: var(--violet-weight-semibold);
	}
	@media (forced-colors: active) {
		.notice[data-unread]::before {
			background: Highlight;
		}
		.action {
			border-color: ButtonText;
			background: ButtonFace;
			color: ButtonText;
		}
	}
`;

/** `loam-inbox` (10.3): the person's notices, newest first, a waiting confirmation first. */
export class LoamInbox extends HTMLElement {
	kernel: LoamKernel | null = null;
	/** The shell's base, for a notice's link (documents specification, 9.1). */
	base = '/';
	#notices: NotificationV1[] = [];
	#cursor: string | null = null;
	#unread = 0;
	#target: string | undefined;
	#reads = 0;
	/** Moved by each clear: a read by id begun before it shows nothing after it. */
	#cleared = 0;
	#list: HTMLElement;
	#status: HTMLElement;
	#count: HTMLElement;
	#more: HTMLElement;
	#unsubscribe: (() => void) | null = null;
	/** The notices whose action the person's press is running now. */
	#acting = new Set<string>();
	/** The confirmations whose input or preview is long, for the person whose they are. */
	#long: LongQuestions | undefined;

	constructor() {
		super();
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(STYLES);
		const root = this.attachShadow({ mode: 'open' });
		root.adoptedStyleSheets = [sheet];
		this.#count = el('p', { class: 'meta' });
		this.#status = el('p', { class: 'status', role: 'status' });
		this.#list = el('ul', { 'aria-label': 'Notices' });
		this.#more = this.#button('Show more', () => this.#read(true));
		this.#more.hidden = true;
		root.append(
			el(
				'section',
				{ class: 'section', 'aria-labelledby': 'inbox-heading' },
				el('h1', { id: 'inbox-heading', tabindex: '-1' }, 'Inbox'),
				this.#count,
				el(
					'div',
					{ class: 'row' },
					this.#button('Mark all read', () =>
						this.#write('notification-read', { all: true }, (data) => `Marked ${data.read} read`)
					),
					this.#button('Archive all', () =>
						this.#write(
							'notification-archive',
							{ all: true },
							(data) => `Archived ${data.archived}`
						)
					)
				),
				this.#status,
				this.#list,
				this.#more
			)
		);
	}

	connectedCallback(): void {
		this.#unsubscribe ??=
			this.kernel?.subscribe((event: KernelEvent) => {
				// A change of person or of what they may enter (the reviews' item 4): nothing read before shows, then the
				// list is read again for whoever it is now.
				if (accessChanged(event)) {
					this.#clear();
					void this.#read();
					return;
				}
				// A mutation that may change the list, never the list's own read, which would read again for ever; or a call
				// that raised or ended a confirmation, which may itself have failed (7.2).
				if (
					event.inbox === true ||
					(event.success &&
						event.mutation &&
						(event.command.startsWith('notification-') || event.command === 'toast-show'))
				)
					void this.#read();
			}) ?? null;
	}

	/** Forget every notice shown: a change of person or access, or a read refused, leaves none of them on screen. */
	#clear(): void {
		this.#reads++;
		this.#cleared++;
		this.#notices = [];
		this.#long = undefined;
		this.#cursor = null;
		this.#unread = 0;
		this.#render();
	}

	disconnectedCallback(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
	}

	focusHeading(): void {
		this.shadowRoot?.querySelector<HTMLElement>('h1')?.focus();
	}

	/** Show the inbox, at the notice `path` names when it does (6.7), past the first page too (the reviews' item 7). */
	async show(path: string): Promise<void> {
		this.#target = path === '' ? undefined : path;
		await this.#read();
		const target = this.#target;
		if (target === undefined || !words) return;
		const find = () => this.#list.querySelector<HTMLElement>(`[data-id="${CSS.escape(target)}"]`);
		if (!find()) {
			const one = await this.#one(target);
			if (!one) return;
			const found = one.data?.notifications[0];
			if (found && !this.#notices.some((each) => each.id === found.id)) {
				this.#notices = [...this.#notices, found];
				this.#render();
			}
		}
		const item = find();
		if (!item) {
			this.#say('That notice is no longer in your inbox');
			return;
		}
		item.scrollIntoView({ block: 'nearest' });
		item.focus();
	}

	#say(text: string): void {
		this.#status.textContent = text;
	}

	#button(label: string, run: () => unknown, primary = false, trusted = false): HTMLElement {
		const made = el(
			'button',
			{ type: 'button', class: primary ? 'action primary' : 'action' },
			label
		);
		// A confirmation's answer is a person's own press alone (the trust review's blocker 1): a script's `click()` or a
		// dispatched event answers nothing.
		made.addEventListener('click', (event) => {
			if (!trusted || event.isTrusted) void run();
		});
		return made;
	}

	/** One notice by its id, whole; nothing once the person or what they may enter changed (the reviews' item 4). */
	async #one(id: string): Promise<Answer<Page> | undefined> {
		const cleared = this.#cleared;
		const answer = (await this.kernel?.call<Page>('notification-list', {
			notification: id,
			body: true,
		})) as Answer<Page> | undefined;
		const loaded = await this.#load(answer?.data?.notifications);
		return loaded && cleared === this.#cleared ? answer : undefined;
	}

	/**
	 * Load {@link words}, without which nothing is listed, and what a long question among `notices` needs, without which
	 * it can't be confirmed. One that failed is asked for again by the next read. Whether the words are there.
	 */
	async #load(notices: NotificationV1[] = []): Promise<boolean> {
		try {
			if (!words) {
				words = await import('../preview-words.js');
				this.#say('');
			}
		} catch (cause) {
			reportError(cause);
			this.#say('The inbox did not load. Check your connection, then open it again.');
			return false;
		}
		try {
			if (
				!this.#long &&
				notices.some((each) => each.confirmation && words.isLong(each.confirmation))
			) {
				const root = this.shadowRoot as ShadowRoot;
				const [{ LongQuestions }, readers] = await Promise.all([
					import('./long-question.js'),
					words.pageReaders(words, root),
				]);
				this.#long = new LongQuestions(words, readers, root, {
					whole: async (id) => {
						const answer = await this.#one(id);
						const whole = answer?.data?.notifications[0]?.confirmation;
						if (answer && !whole) this.#say(failed(answer));
						return whole;
					},
					render: () => this.#render(),
				});
			}
		} catch (cause) {
			reportError(cause);
		}
		return true;
	}

	/** Read the first page again, or with `more` the next one after it. */
	async #read(more = false): Promise<void> {
		const kernel = this.kernel;
		if (!kernel) return;
		const mine = ++this.#reads;
		if (!(await this.#load())) return;
		const notices = more ? [...this.#notices] : [];
		const last = this.#notices.at(-1);
		let cursor = more ? this.#cursor : null;
		let end: NotificationV1 | undefined;
		// As far down as it was shown, so what a person reads on a later page stays (#6491).
		do {
			const answer = (await kernel.call<Page>('notification-list', {
				body: true,
				limit: PAGE,
				...(cursor ? { cursor } : {}),
			})) as Answer<Page>;
			if (mine !== this.#reads) return;
			if (!answer.success || !answer.data) {
				// Refused: what was read before may be another person's or out of reach now, so none of it stays.
				this.#clear();
				this.#say(failed(answer));
				return;
			}
			notices.push(...answer.data.notifications);
			({ cursor } = answer.data);
			this.#unread = answer.data.unread;
			end = answer.data.notifications.at(-1);
			// Match the kernel's newestFirst order even if the old last notice was archived.
		} while (
			!more &&
			cursor &&
			last &&
			end &&
			(end.createdAt > last.createdAt || (end.createdAt === last.createdAt && end.id < last.id))
		);
		if (!(await this.#load(notices)) || mine !== this.#reads) return;
		this.#notices = notices;
		this.#cursor = cursor;
		this.#render();
	}

	#render(): void {
		const focused = (this.shadowRoot?.activeElement as HTMLElement | null)?.closest?.('[data-id]');
		const keep = focused?.getAttribute('data-id');
		const ordered = [...this.#notices.filter(waiting), ...this.#notices.filter((n) => !waiting(n))];
		this.#count.textContent = this.#unread === 0 ? 'Nothing unread' : `${this.#unread} unread`;
		const put = this.#long?.draw();
		const items =
			ordered.length === 0
				? [
						el(
							'li',
							{ class: 'empty' },
							'No notices. What apps, agents and the shell leave for you shows here.'
						),
					]
				: ordered.map(
						(notice) => this.#long?.kept(notice, notice.id === this.#target) ?? this.#item(notice)
					);
		if (put) put(this.#list, items);
		else this.#list.replaceChildren(...items);
		this.#more.hidden = this.#cursor === null;
		// What is read in a long question keeps the keyboard's place itself.
		if (keep && !this.shadowRoot?.activeElement)
			this.#list.querySelector<HTMLElement>(`[data-id="${CSS.escape(keep)}"]`)?.focus();
	}

	/** Who left a notice (6.6), the kernel's owner line as a toast shows it; nothing for the shell's own. */
	#from(notice: NotificationV1): string {
		return words.ownerLine(notice.from);
	}

	/** A long question whose reader did not load: nothing confirms it. */
	#unloaded(title: string): LongQuestion {
		const show = this.#button('Try again', () => this.#read());
		show.setAttribute('aria-label', `Try again to load the input of ${title}`);
		return {
			// The button stands among the answers where there are any, and here where the question ended.
			body: [el('p', { class: 'body' }, words.UNLOADED), show],
			show,
		};
	}

	#item(notice: NotificationV1): HTMLElement {
		const unread = notice.readAt === undefined;
		const asked = notice.kind === 'confirmation' ? notice.confirmation : undefined;
		// A question's title is its command's, which an app or a server chose (#6490).
		const title = asked ? words.visible(notice.title) : notice.title;
		const heading = el('h2', {}, title);
		const pending = waiting(notice);
		const long =
			asked && words.isLong(asked)
				? (this.#long?.of(notice, title, pending) ?? this.#unloaded(title))
				: undefined;
		const meta = [
			pending ? 'Waiting for your answer' : asked ? endedWords(asked) : unread ? 'Unread' : '',
			this.#from(notice),
			when(notice.createdAt),
			notice.state === 'done'
				? 'Done'
				: notice.state === 'acting'
					? 'Running, or ran with no outcome recorded'
					: '',
		].filter(Boolean);
		const actions = el('div', { class: 'row' });
		const item = el(
			'li',
			{
				class: 'notice',
				tabindex: '-1',
				'data-id': notice.id,
				'aria-label': `${title}${unread ? ', unread' : ''}`,
				...(unread ? { 'data-unread': '' } : {}),
				...(notice.id === this.#target ? { 'data-target': '' } : {}),
			},
			// A confirmation's header is the shell's, above the app's own words (7.2).
			...(asked ? [el('p', { class: 'meta' }, words.visible(asked.header))] : []),
			heading,
			el('p', { class: 'meta' }, meta.join(' · ')),
			...(notice.body ? [el('p', { class: 'body' }, notice.body)] : []),
			...(asked
				? [
						el('p', { class: 'body' }, words.visible(asked.prompt)),
						...(long?.body ??
							words
								.listLines(asked)
								.map(([name, line]) => el('p', { class: `body ${name}` }, line))),
					]
				: []),
			actions
		);
		if (asked && pending) {
			// Confirm and Decline name the command (15); only the person's press answers, as `notification-act`.
			const answer = (given: 'confirm' | 'decline') => async () => {
				if (this.#acting.has(notice.id)) return;
				this.#acting.add(notice.id);
				try {
					await this.#write(
						'notification-act',
						{ notification: notice.id, answer: given },
						(data) => `${title}: ${(data as unknown as { state?: string }).state ?? given}`
					);
				} finally {
					this.#acting.delete(notice.id);
				}
			};
			const decline = this.#button('Decline', answer('decline'), false, true);
			decline.setAttribute('aria-label', `Decline ${title}`);
			// The person can read the whole input and preview before Confirm is offered (blocker 9, #2801, #6491).
			if (long?.show) actions.append(decline, long.show);
			else {
				const confirm = this.#button('Confirm', answer('confirm'), !asked.danger, true);
				confirm.setAttribute('aria-label', `Confirm ${title}`);
				if (asked.danger) confirm.classList.add('danger');
				long?.gate?.(confirm);
				actions.append(decline, confirm);
			}
		}
		if (notice.action && notice.state === undefined && notice.kind === 'notice') {
			const { label } = notice.action;
			const run = this.#button(
				label,
				async () => {
					// Once: the button says it is busy while the call runs, and a second press does nothing.
					if (this.#acting.has(notice.id)) return;
					this.#acting.add(notice.id);
					run.setAttribute('aria-disabled', 'true');
					try {
						await this.#write(
							'notification-act',
							{ notification: notice.id },
							() => `${label}: done`
						);
					} finally {
						this.#acting.delete(notice.id);
						run.removeAttribute('aria-disabled');
					}
				},
				true
			);
			if (this.#acting.has(notice.id)) run.setAttribute('aria-disabled', 'true');
			actions.append(run);
		}
		if (notice.link) void this.#link(actions, notice);
		if (unread && !pending)
			actions.append(
				this.#button('Mark read', () =>
					this.#write('notification-read', { notification: notice.id }, () => 'Marked read')
				)
			);
		if (!pending)
			actions.append(
				this.#button('Archive', () =>
					this.#write('notification-archive', { notification: notice.id }, () => 'Archived')
				)
			);
		this.#long?.keep(notice, notice.id === this.#target, item);
		return item;
	}

	/** A notice's link (10.1), formed as a toast's is, in the `overlays` chunk. */
	async #link(actions: HTMLElement, notice: NotificationV1): Promise<void> {
		const kernel = this.kernel;
		if (!kernel || !notice.link) return;
		const { toastHref } = await import('../apps/overlays.js');
		// A resource link (10.1), an app's route or a document's anchor too: the same guards form it, or none.
		const href = await toastHref(kernel, this.base, notice.link as never);
		if (!href) return;
		const link = el('a', { href, 'aria-label': `Open: ${notice.title}` }, 'Open');
		actions.prepend(link);
	}

	async #write(
		name: string,
		input: Record<string, unknown>,
		said: (data: Record<string, number>) => string
	): Promise<void> {
		if (!(await this.#load())) return;
		const answer = (await this.kernel?.call<Record<string, number>>(name, input)) as
			| Answer<Record<string, number>>
			| undefined;
		if (!answer) return;
		this.#say(answer.success ? said(answer.data ?? {}) : failed(answer));
		await this.#read();
	}
}

const ELEMENT = 'loam-inbox';

/** Adopted by `loam-main` from this chunk, as the settings chunk's sheet is, so first paint does not grow. */
const MAIN_WITH_INBOX = `
	:host([data-section]) .landing {
		display: none;
	}
	:host([data-section][route='not-found']) .landing {
		display: grid;
	}
	:host([route='not-found']) ::slotted(loam-inbox) {
		display: none;
	}
`;

/** Follow the state: show, update or remove the inbox in main (10.3). */
export async function syncInbox(shell: LoamShell): Promise<void> {
	const kernel = shell.kernel as LoamKernel;
	const main = shell.shadowRoot?.querySelector<HTMLElement>('loam-main');
	if (!kernel || !main) return;
	const state = await shell.readState();
	const held = main.querySelector<LoamInbox>(ELEMENT);
	if (state.section !== 'inbox' || state.active !== null) {
		if (!held) return;
		held.remove();
		if (main.dataset.section === 'inbox') delete main.dataset.section;
		return;
	}
	if (!customElements.get(ELEMENT)) customElements.define(ELEMENT, LoamInbox);
	let inbox = held;
	const entering = !inbox;
	if (!inbox) {
		inbox = shell.ownerDocument.createElement(ELEMENT) as LoamInbox;
		inbox.kernel = kernel;
		inbox.base = shell.base;
		if (main.dataset.inboxReady === undefined && main.shadowRoot) {
			main.dataset.inboxReady = '';
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(MAIN_WITH_INBOX);
			main.shadowRoot.adoptedStyleSheets = [...main.shadowRoot.adoptedStyleSheets, sheet];
		}
		main.dataset.section = 'inbox';
		main.append(inbox);
	}
	await inbox.show(state.path);
	// Focus goes to the heading as the inbox opens, unless it opens at a notice, which takes it (15, 6.7).
	if (entering && state.path === '') inbox.focusHeading();
}
