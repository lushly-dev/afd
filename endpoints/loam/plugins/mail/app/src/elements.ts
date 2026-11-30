/**
 * @fileoverview Mail's main surface (the app's amendment, section 4): its routes and navigation, V1 (home and lists),
 * V2 (a thread, read and replied to, F6's slice kept) and V3 (search), and the update loop of M45. Each view's logic
 * lives apart from this element (`lists.ts`, `reading.ts`, `reply.ts`, `search.ts`, `updates.ts`) so a test drives it
 * with a scripted client; this element routes, binds and forwards. The element keeps F6's name, `mail-reply`, and
 * F6's thread field, reply fields and `phase`, `to` and `noticeText`, which Loam's desktop suite (P5-A9) drives.
 */

import { FASTElement, observable } from '@lushly-dev/fast-element';
import type { AppContextV1, LoamSurfaceElementV1 } from '@lushly-dev/loam-sdk';
import type { Explained } from './errors.js';
import { Lists, type MailboxItem, type ThreadRow } from './lists.js';
import { type MessageView, Reading } from './reading.js';
import { type Notice, type Phase, Reply, type ThreadMessage, threadOfRoute } from './reply.js';
import { pathOf, type Route, routeOf } from './routes.js';
import { type HitRow, Search } from './search.js';
import { oneLine } from './text.js';
import { Updates } from './updates.js';
import { mainStyles, mainTemplate } from './views.js';

export class MailReply extends FASTElement implements LoamSurfaceElementV1 {
	context?: AppContextV1;
	declare route?: string;
	// The reply (F6).
	declare phase: Phase;
	declare notice: Notice | null;
	declare messages: ThreadMessage[];
	declare cut: boolean;
	declare to: string;
	declare subject: string;
	declare body: string;
	declare draftLine: string;
	declare cc: string;
	declare bcc: string;
	declare threadText: string;
	// The view on screen.
	declare view: Route;
	declare viewNotice: string;
	declare viewTone: 'info' | 'danger';
	declare canRetry: boolean;
	// V1.
	declare summary: string[];
	declare limits: string[];
	declare mailboxes: MailboxItem[];
	declare rows: ThreadRow[];
	declare listTitle: string;
	declare listLoading: boolean;
	declare listMore: boolean;
	// V2's reading.
	declare views: MessageView[];
	declare threadTitle: string;
	declare recordsNote: string;
	// V3.
	declare query: string;
	declare hits: HitRow[];
	declare searchLoading: boolean;
	declare searchMore: boolean;

	#reply: Reply | undefined;
	#reading: Reading | undefined;
	#lists: Lists | undefined;
	#search: Search | undefined;
	#updates: Updates | undefined;
	/** The path last shown, so a route the shell echoes back is not read twice. */
	#shown: string | null = null;
	readonly #wake = () => void this.#updates?.wake();

	constructor() {
		super();
		this.phase = 'empty';
		this.notice = null;
		this.messages = [];
		this.cut = false;
		this.to = '';
		this.subject = '';
		this.body = '';
		this.draftLine = '';
		this.cc = '';
		this.bcc = '';
		this.threadText = '';
		this.view = { view: 'inbox' };
		this.viewNotice = '';
		this.viewTone = 'info';
		this.canRetry = false;
		this.summary = [];
		this.limits = [];
		this.mailboxes = [];
		this.rows = [];
		this.listTitle = 'Inbox';
		this.listLoading = false;
		this.listMore = false;
		this.views = [];
		this.threadTitle = '';
		this.recordsNote = '';
		this.query = '';
		this.hits = [];
		this.searchLoading = false;
		this.searchMore = false;
	}

	get busy(): boolean {
		return this.phase === 'loading' || this.phase === 'saving' || this.phase === 'sending';
	}

	/**
	 * The reply's fields are read-only, and Save and Send off, while Loam asks the person to send it, once it is sent,
	 * and when the thread or its draft could not be read.
	 */
	get locked(): boolean {
		return this.phase === 'sending' || this.phase === 'sent' || this.phase === 'failed';
	}

	/** The reply's notice, its tone said in words as well as color (state never rests on color alone). */
	get noticeText(): string {
		const notice = this.notice;
		if (!notice) return '';
		return notice.tone === 'danger' ? `Not done: ${notice.text}` : notice.text;
	}

	isMailbox(mailbox: number): boolean {
		return this.view.view === 'mailbox' && this.view.mailbox === mailbox;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		const context = this.context;
		const client = context?.client;
		if (client && !this.#reply) {
			this.#reply = new Reply(client, () => this.#syncReply());
			this.#reading = new Reading(client, () => this.#syncReading());
			this.#lists = new Lists(client, () => this.#syncLists());
			this.#search = new Search(client, () => this.#syncSearch());
			this.#updates = new Updates({
				client,
				...(context.events ? { events: context.events } : {}),
				environment: {
					every: (ms, run) => {
						const handle = setInterval(run, ms);
						return () => clearInterval(handle);
					},
					visible: () => document.visibilityState === 'visible',
				},
				refresh: () => this.#refresh(),
			});
		}
		window.addEventListener('focus', this.#wake);
		document.addEventListener('visibilitychange', this.#wake);
		void this.#updates?.start();
		void this.#follow();
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		window.removeEventListener('focus', this.#wake);
		document.removeEventListener('visibilitychange', this.#wake);
		this.#updates?.stop();
	}

	routeChanged(): void {
		void this.#follow();
	}

	/** Loam's wakeup for the `events` grant (M45). */
	eventsChanged(): void {
		void this.#updates?.eventsChanged();
	}

	/** Moves to `path`: the route follows, so a reload reopens the view; a route that cannot move still shows it. */
	go(path: string): void {
		this.context?.navigate?.(path)?.catch(() => undefined);
		void this.#show(routeOf(path));
	}

	async #follow(): Promise<void> {
		await this.#show(routeOf(this.route));
	}

	async #show(route: Route): Promise<void> {
		const path = pathOf(route);
		if (path === this.#shown || !this.#reply) return;
		this.#shown = path;
		this.view = route;
		this.#say(null);
		if (route.view !== 'thread') this.#reading?.close();
		if (route.view === 'thread') await this.#openThread(route.thread);
		else if (route.view === 'search') this.#syncSearch();
		else await this.#lists?.open(route);
	}

	async #openThread(thread: number): Promise<void> {
		const reply = this.#reply;
		if (!reply) return;
		this.threadText = String(thread);
		if (reply.thread !== thread || reply.phase === 'failed') await reply.open(thread);
		if (this.view.view === 'thread' && this.view.thread === thread && reply.thread === thread)
			await this.#reading?.open(thread, reply.messages);
	}

	/** Reads what is on screen again, as M45's paths ask. The reply is not read again: it would overwrite typing. */
	async #refresh(): Promise<void> {
		const route = this.view;
		if (route.view === 'thread') {
			// The thread's messages again, for mail that arrived in it; the reply's fields stay as typed.
			const reply = this.#reply;
			if (reply?.thread !== route.thread || !(await reply.refreshMessages())) return;
			// The person may have left the thread while it was read.
			if (this.view.view === 'thread' && this.view.thread === route.thread)
				await this.#reading?.update(route.thread, reply.messages);
		} else if (route.view === 'search') await this.#search?.refresh();
		else await this.#lists?.refresh();
	}

	#syncReply(): void {
		const reply = this.#reply;
		if (!reply) return;
		this.phase = reply.phase;
		this.notice = reply.notice;
		this.messages = reply.messages;
		this.cut = reply.cut;
		this.threadTitle = oneLine(reply.messages[0]?.content.subject) || 'No subject';
		// Assigned only when they differ, so what the person is typing is never written back under the caret.
		if (this.to !== reply.to) this.to = reply.to;
		if (this.subject !== reply.subject) this.subject = reply.subject;
		if (this.body !== reply.body) this.body = reply.body;
		this.cc = reply.draft?.cc.join(', ') ?? '';
		this.bcc = reply.draft?.bcc.join(', ') ?? '';
		this.draftLine = !reply.draft
			? 'Not saved yet'
			: reply.saved
				? `Draft saved, from ${reply.draft.from ?? 'your account'}`
				: 'Changed since it was saved';
	}

	#syncReading(): void {
		const reading = this.#reading;
		if (!reading) return;
		this.views = reading.messages;
		this.recordsNote = reading.recordsFailed
			? `Records about this thread could not be read: ${reading.recordsFailed.text}`
			: '';
	}

	#syncLists(): void {
		const lists = this.#lists;
		if (!lists) return;
		this.summary = lists.summary;
		this.limits = lists.limits;
		this.mailboxes = lists.mailboxes;
		this.rows = lists.rows;
		this.listTitle = lists.title;
		this.listLoading = lists.loading;
		this.listMore = lists.more;
		if (this.view.view === 'inbox' || this.view.view === 'mailbox') this.#say(lists.notice);
	}

	/** A view's notice: a refusal as "Not done", in the danger tone, with Retry when it offers it; a note as itself. */
	#say(notice: Explained | null): void {
		this.viewNotice = !notice
			? ''
			: notice.tone === 'info'
				? notice.text
				: `Not done: ${notice.text}`;
		this.viewTone = notice && notice.tone !== 'info' ? 'danger' : 'info';
		this.canRetry = notice?.offer === 'retry';
	}

	/** Retry, for a refusal that offers it: the view's reads again. */
	retry(): void {
		this.canRetry = false;
		if (this.view.view === 'search') void this.#search?.refresh();
		else if (this.view.view !== 'thread') void this.#lists?.open(this.view);
	}

	#syncSearch(): void {
		const search = this.#search;
		if (!search) return;
		this.hits = search.hits;
		this.searchLoading = search.loading;
		this.searchMore = search.more;
		if (this.view.view === 'search') this.#say(search.notice);
	}

	typeThread(value: string): void {
		this.threadText = value;
	}

	openTyped(): void {
		const thread = threadOfRoute(`thread/${this.threadText.trim()}`);
		if (thread === null || !this.#reply) {
			this.#say({ code: 'NOT_A_THREAD', text: 'A thread is opened by its number', offer: 'none' });
			return;
		}
		// A thread opened again by its number is read again, as F6 did.
		if (this.view.view === 'thread' && this.view.thread === thread) this.#shown = null;
		this.go(`thread/${thread}`);
	}

	toggleSnoozed(): void {
		if (this.view.view !== 'mailbox') return;
		this.go(pathOf({ ...this.view, snoozed: !this.view.snoozed }));
	}

	nextPage(): void {
		void this.#lists?.next();
	}

	typeQuery(value: string): void {
		this.query = value;
	}

	runSearch(): void {
		void this.#search?.run(this.query);
	}

	nextHits(): void {
		void this.#search?.next();
	}

	readMessage(message: number, more: boolean): void {
		void this.#reading?.read(message, more);
	}

	type(field: 'to' | 'subject' | 'body', value: string): void {
		this[field] = value;
		this.#reply?.edit(field, value);
	}

	save(): void {
		void this.#reply?.save();
	}

	send(): void {
		void this.#reply?.send();
	}
}
for (const name of [
	'route',
	'phase',
	'notice',
	'messages',
	'cut',
	'to',
	'subject',
	'body',
	'draftLine',
	'cc',
	'bcc',
	'threadText',
	'view',
	'viewNotice',
	'viewTone',
	'canRetry',
	'summary',
	'limits',
	'mailboxes',
	'rows',
	'listTitle',
	'listLoading',
	'listMore',
	'views',
	'threadTitle',
	'recordsNote',
	'query',
	'hits',
	'searchLoading',
	'searchMore',
])
	observable(MailReply.prototype, name);

export async function defineMailElements(context: AppContextV1): Promise<void> {
	const { registry } = context;
	await FASTElement.define(MailReply, {
		name: 'mail-reply',
		template: mainTemplate,
		styles: mainStyles,
		registry,
		shadowOptions: { mode: 'open' as const, customElementRegistry: registry },
	});
}
