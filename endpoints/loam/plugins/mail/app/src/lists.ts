/**
 * @fileoverview V1, home and lists (the app's amendment, section 4), apart from its element so a test can drive it with
 * a scripted client. It reads `mail-status` (each account's mailboxes with their roles, sync, the screening queue, what
 * waits and runs, sends of unknown outcome), `mail-account-list` and `mail-policy-show`, and one of three lists: the
 * inbox, each account's mailbox of role `inbox` read with `mail-thread-list` a page at a time by its own cursor and
 * merged newest first; one mailbox; or a mailbox's snoozed threads. `mail-message-list { class: "known" }` is not an
 * inbox: it keeps archived and snoozed mail (2).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { type Explained, explain } from './errors.js';
import type { UnknownSend } from './outbound.js';
import type { MailClient } from './reply.js';
import type { Route } from './routes.js';
import { dateOf, oneLine, whoListed } from './text.js';

/** How many threads one page of a list asks for. */
export const PAGE = 50;
/** The most threads `mail-thread-list` gives in one page. */
const MOST_PAGE = 200;

/** One mailbox of `mail-status`, the fields the app reads. */
export interface StatusMailbox {
	mailbox: number;
	name?: { text?: string; trust?: string } | null;
	role?: string;
	state?: string;
	lastError?: string | null;
}

export interface StatusAccount {
	account: number;
	provider?: string;
	synced?: boolean;
	mailboxes: StatusMailbox[];
}

/** One of `mail-status`'s `screening.blockedLately`: a sender, when, and the person or the suggestion it came from. */
export interface BlockedLately {
	sender: number;
	blockedAt?: number;
	by?: {
		kind?: string;
		suggestion?: number;
		proposer?: { kind?: string; token?: string | null; name?: string | null } | null;
	} | null;
	content?: { trust?: string; address?: string | null };
}

/** `mail-status`'s result, the parts the app reads. */
export interface Status {
	accounts: StatusAccount[];
	screening?: {
		ready?: boolean;
		queue?: { senders?: number; messages?: number } | null;
		suggestionsWaiting?: number;
		/** The 20 latest senders blocked in the last 30 days, so a wrong block is seen (the engine's 7.3; V4). */
		blockedLately?: BlockedLately[];
		blockedLatelyTotal?: number;
	};
	operations?: { proposed?: number; running?: number; stopped?: number };
	outbound?: {
		sending?: number;
		unknown?: number;
		/** Each send or unsubscribe whose outcome is not known, by kind and account (the engine's 9.5). */
		unknownSends?: UnknownSend[];
	};
	work?: unknown;
}

interface Limits {
	askAbove?: number;
	changePerCall?: number;
	trashPerCall?: number;
	trashPerDay?: number;
}

/** `mail-policy-show`'s result with no target. */
export interface PolicyShown {
	policy?: Limits;
	accounts?: Array<{ account: number; policy?: Limits }>;
	proposals?: { perCaller?: number };
}

/** One thread of `mail-thread-list`. `content` is mail's own text. */
export interface ListedThread {
	thread: number;
	lastDate: number;
	messages?: number;
	unread?: number;
	attachments?: number;
	snoozedUntil?: number | null;
	content?: {
		trust?: string;
		subject?: string;
		snippet?: string;
		lastSender?: string;
		lastSenderAddress?: string;
	};
}

interface ThreadPage {
	mailbox: number;
	threads: ListedThread[];
	nextCursor: string | null;
}

/** A thread as a list shows it: every value from mail made safe to show as one line (section 6). */
export interface ThreadRow {
	thread: number;
	/** The account whose mailbox lists it, so a change can be sent per account (4.1). */
	account: number;
	subject: string;
	/** The last sender's name with its address beside it, or the address alone when it has no name (E6). */
	lastSender: string;
	snippet: string;
	when: string;
	lastDate: number;
	unread: boolean;
	count: string;
	snoozed: string;
}

/** One mailbox the navigation offers. */
export interface MailboxItem {
	account: number;
	mailbox: number;
	name: string;
	role: string;
}

export interface Source {
	account: number;
	mailbox: number;
	threads: ListedThread[];
	cursor: string | null;
	read: boolean;
}

/**
 * The merged threads that can be shown in order: every buffered thread no newer than the oldest thread read of an
 * account with more to read would be shown out of order, so those wait for its next page.
 */
export function merge(sources: readonly Source[]): { rows: ThreadRow[]; held: number } {
	const frontier = Math.max(
		Number.NEGATIVE_INFINITY,
		...sources
			.filter((source) => source.cursor !== null)
			.map((source) => source.threads.at(-1)?.lastDate ?? Number.POSITIVE_INFINITY)
	);
	const all = sources.flatMap((source) =>
		source.threads.map((thread) => rowOf(thread, source.account))
	);
	all.sort((a, b) => b.lastDate - a.lastDate || b.thread - a.thread);
	const rows = all.filter((row) => row.lastDate >= frontier);
	return { rows, held: all.length - rows.length };
}

export function rowOf(thread: ListedThread, account: number): ThreadRow {
	const content = thread.content ?? {};
	const count = thread.messages ?? 1;
	return {
		thread: thread.thread,
		account,
		subject: oneLine(content.subject) || 'No subject',
		lastSender: whoListed(content.lastSender, content.lastSenderAddress),
		snippet: oneLine(content.snippet),
		when: dateOf(thread.lastDate),
		lastDate: thread.lastDate,
		unread: (thread.unread ?? 0) > 0,
		count: count > 1 ? `${count} messages` : '',
		snoozed: thread.snoozedUntil ? `Snoozed until ${dateOf(thread.snoozedUntil)}` : '',
	};
}

/** Each account's mailboxes as the navigation names them, its inbox first. */
export function mailboxesOf(status: Status | null): MailboxItem[] {
	const out: MailboxItem[] = [];
	for (const account of status?.accounts ?? []) {
		const sorted = [...account.mailboxes].sort(
			(a, b) => Number(b.role === 'inbox') - Number(a.role === 'inbox') || a.mailbox - b.mailbox
		);
		for (const mailbox of sorted)
			out.push({
				account: account.account,
				mailbox: mailbox.mailbox,
				name: oneLine(mailbox.name?.text) || `Mailbox ${mailbox.mailbox}`,
				role: mailbox.role ?? 'none',
			});
	}
	return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What needs the person and what is still going on (job 10), in the app's own words: sync, the screening queue,
 * changes waiting for approval, operations running or stopped, and sends whose outcome is not known.
 */
export function summaryOf(status: Status | null, addresses: ReadonlyMap<number, string>): string[] {
	if (!status) return [];
	const lines: string[] = [];
	for (const account of status.accounts) {
		const name = addresses.get(account.account) ?? `Account ${account.account}`;
		const failing = account.mailboxes.filter((mailbox) => mailbox.lastError).length;
		const syncing = account.mailboxes.some(
			(mailbox) => mailbox.state && mailbox.state !== 'synced'
		);
		lines.push(
			failing > 0
				? `${name}: ${plural(failing, 'mailbox', 'mailboxes')} could not be checked`
				: syncing || account.synced === false
					? `${name}: still syncing`
					: `${name}: up to date`
		);
	}
	const queue = status.screening?.queue?.senders ?? 0;
	if (queue > 0) lines.push(`${plural(queue, 'sender waits', 'senders wait')} to be screened`);
	const proposed = status.operations?.proposed ?? 0;
	if (proposed > 0)
		lines.push(`${plural(proposed, 'change waits', 'changes wait')} for your approval`);
	const suggestions = status.screening?.suggestionsWaiting ?? 0;
	if (suggestions > 0)
		lines.push(
			`${plural(suggestions, 'sender suggestion waits', 'sender suggestions wait')} for your decision`
		);
	const running = status.operations?.running ?? 0;
	if (running > 0) lines.push(`${plural(running, 'change is', 'changes are')} running`);
	const stopped = status.operations?.stopped ?? 0;
	if (stopped > 0) lines.push(`${plural(stopped, 'change', 'changes')} stopped part-way`);
	const sending = status.outbound?.sending ?? 0;
	if (sending > 0) lines.push(`${plural(sending, 'message is', 'messages are')} sending`);
	const unknown = status.outbound?.unknown ?? 0;
	if (unknown > 0)
		lines.push(
			`${plural(unknown, 'send', 'sends')} whose outcome is not known: check your sent mail`
		);
	return lines;
}

/**
 * What an agent, Loam included, may change alone (`mail-policy-show`), beside the changes waiting. The limits apply to
 * agents and scripts (`appliesTo`); a change past one becomes a proposal that waits for the person's approval (the
 * engine's 9.4). `askAbove` is not said: it is when the command line asks the person before their own change.
 */
export function policyOf(policy: PolicyShown | null): string[] {
	const limits = policy?.policy;
	if (!limits) return [];
	const lines = [
		`An agent, Loam included, may change up to ${limits.changePerCall ?? '?'} messages and trash up to ${limits.trashPerCall ?? '?'} at once, and ${limits.trashPerDay ?? '?'} a day; more than that waits for your approval`,
	];
	for (const account of policy?.accounts ?? []) {
		const own = account.policy;
		if (!own) continue;
		lines.push(
			own.changePerCall === 0 && own.trashPerCall === 0
				? `Account ${account.account}: every change waits for your approval`
				: `Account ${account.account}: up to ${own.changePerCall ?? '?'} changed and ${own.trashPerCall ?? '?'} trashed at once, and ${own.trashPerDay ?? '?'} a day`
		);
	}
	return lines;
}

/** V1's state and reads. */
export class Lists {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Counts what the lists were read from: `open` and `refresh` start anew, and a page of an earlier read is dropped. */
	#epoch = 0;
	/** Counts readers: the latest owns `loading`, and an earlier one's pages are dropped. */
	#token = 0;
	#sources: Source[] = [];
	/**
	 * When snoozed threads come back, as far as V1 knows them: the snoozes made in the app and the threads a snoozed
	 * list holds. A thread back from its snooze changes nothing `mail-status` shows, so the lists are read again once
	 * the earliest has passed (F7i), and only then. Learned from each page read, and let go only by a read of every
	 * list that began after them, so a read that failed keeps them.
	 */
	readonly #returns = new Set<number>();

	route: Route = { view: 'inbox' };
	loading = false;
	readFailed = false;
	failedAccounts: ReadonlySet<number> = new Set();
	notice: Explained | null = null;
	status: Status | null = null;
	policy: PolicyShown | null = null;
	addresses = new Map<number, string>();
	rows: ThreadRow[] = [];
	/** True when any list has more to read. */
	more = false;

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	get mailboxes(): MailboxItem[] {
		return mailboxesOf(this.status);
	}

	get summary(): string[] {
		return summaryOf(this.status, this.addresses);
	}

	get limits(): string[] {
		return policyOf(this.policy);
	}

	/** How many proposals and sender suggestions wait for the person in V6 (`mail-status`). */
	get waitingCount(): number {
		return (
			(this.status?.operations?.proposed ?? 0) + (this.status?.screening?.suggestionsWaiting ?? 0)
		);
	}

	/** The title of the list on screen. */
	get title(): string {
		if (this.route.view !== 'mailbox') return 'Inbox';
		const mailbox = this.route.mailbox;
		const found = this.mailboxes.find((each) => each.mailbox === mailbox);
		const name = found?.name ?? `Mailbox ${mailbox}`;
		return this.route.snoozed ? `${name}: snoozed` : name;
	}

	/** A thread snoozed in the app until `until` comes back then: the lists are read again once it has passed. */
	noteReturn(until: number): void {
		if (Number.isFinite(until)) this.#returns.add(until);
	}

	/** Whether a snoozed thread has come back since the lists were read, so M45's tick reads them again. */
	due(now: number): boolean {
		for (const until of this.#returns) if (until <= now) return true;
		return false;
	}

	/** The returns a page read holds: a snoozed list's threads, each back at its `snoozedUntil`. */
	#learn(threads: ListedThread[], started: number): void {
		for (const thread of threads)
			if (typeof thread.snoozedUntil === 'number' && thread.snoozedUntil > started)
				this.#returns.add(thread.snoozedUntil);
	}

	/** After every list was read whole from a read begun at `started`: the returns that passed before it are let go. */
	#forget(started: number): void {
		for (const until of [...this.#returns]) if (until <= started) this.#returns.delete(until);
	}

	/** Reads the status, accounts and policy (job 10's facts), without the list. */
	async readStatus(): Promise<boolean> {
		const epoch = this.#epoch;
		const [status, accounts, policy] = await Promise.all([
			this.#client.call<Status>('mail-status', {}),
			this.#client.call<{ accounts: Array<{ account: number; address?: string }> }>(
				'mail-account-list',
				{}
			),
			this.#client.call<PolicyShown>('mail-policy-show', {}),
		]);
		if (this.#epoch !== epoch) return false;
		if (!status.success || !status.data) {
			this.notice = explain(status);
			return false;
		}
		this.status = status.data;
		if (accounts.success && accounts.data)
			this.addresses = new Map(
				accounts.data.accounts.map((each) => [each.account, oneLine(each.address ?? '')])
			);
		this.policy = policy.success && policy.data ? policy.data : null;
		return true;
	}

	/** Opens a V1 route: the status, then its list's first page. */
	async open(route: Route): Promise<void> {
		const started = Date.now();
		const epoch = ++this.#epoch;
		const token = this.#take();
		this.route = route;
		this.readFailed = false;
		this.failedAccounts = new Set();
		this.notice = null;
		this.rows = [];
		this.more = false;
		this.#sources = [];
		this.#changed();
		try {
			const read = await this.readStatus();
			if (!this.#current(epoch, token)) return;
			if (!read) {
				this.readFailed = true;
				return;
			}
			this.#sources = this.#sourcesOf(route);
			if (this.#sources.length === 0 && route.view === 'inbox')
				this.notice = {
					code: 'NO_INBOX',
					text: 'No account has an inbox yet',
					offer: 'none',
					tone: 'info',
				};
			if ((await this.#readMore(epoch, token, started)) && this.#current(epoch, token))
				this.#forget(started);
		} finally {
			this.#release(token);
		}
	}

	/**
	 * Reads what is shown again, as an update does (M45), in place: the status, and each list from its start to as
	 * many threads as were loaded, so the pages "Show more" read stay and a thread archived or snoozed elsewhere
	 * leaves. A list never read whole, or a route whose mailboxes changed, opens again. A "Show more" in flight is
	 * superseded and its page dropped: this read stops at the threads loaded before it, so the person presses "Show
	 * more" again, which is enabled once this read ends. A "Show more" pressed while this read runs does nothing.
	 */
	async refresh(): Promise<void> {
		const before = this.#sources;
		if (before.length === 0 || before.some((source) => !source.read)) {
			await this.open(this.route);
			return;
		}
		const started = Date.now();
		const epoch = ++this.#epoch;
		const token = this.#take();
		try {
			const read = await this.readStatus();
			if (!this.#current(epoch, token)) return;
			if (!read) {
				this.readFailed = true;
				return;
			}
			const now = this.#sourcesOf(this.route);
			const same =
				now.length === before.length &&
				now.every((source, index) => source.mailbox === before[index]?.mailbox);
			if (!same) {
				await this.open(this.route);
				return;
			}
			const snoozed = this.route.view === 'mailbox' && this.route.snoozed;
			const reread = await Promise.all(
				before.map((source) => this.#readTo(source.mailbox, snoozed, source.threads.length))
			);
			if (!this.#current(epoch, token)) return;
			this.notice = null;
			this.readFailed = false;
			const failed = new Set<number>();
			let whole = true;
			// New sources, so nothing an earlier reader still holds can write into them.
			this.#sources = before.map((source, index) => {
				const result = reread[index];
				if (!result || 'failure' in result) {
					whole = false;
					failed.add(source.account);
					if (result) this.notice = explain(result.failure);
					return { ...source, threads: [...source.threads] };
				}
				this.#learn(result.threads, started);
				return { ...source, threads: result.threads, cursor: result.cursor };
			});
			this.failedAccounts = failed;
			this.rows = merge(this.#sources).rows;
			this.more = this.#sources.some((source) => source.cursor !== null);
			if (whole) this.#forget(started);
		} finally {
			this.#release(token);
		}
	}

	/** A list from its start to at least `count` threads (one page at the least), page by page. */
	async #readTo(
		mailbox: number,
		snoozed: boolean,
		count: number
	): Promise<
		{ threads: ListedThread[]; cursor: string | null } | { failure: CommandResult<unknown> }
	> {
		const threads: ListedThread[] = [];
		let cursor: string | null = null;
		const limit = Math.min(MOST_PAGE, Math.max(PAGE, count));
		for (;;) {
			const input: Record<string, unknown> = { mailbox, limit };
			if (cursor !== null) input.cursor = cursor;
			if (snoozed) input.snoozed = true;
			const page = await this.#client.call<ThreadPage>('mail-thread-list', input);
			if (!page.success || !page.data) return { failure: page };
			threads.push(...page.data.threads);
			cursor = page.data.nextCursor;
			// Done at the count, at the list's end, or at a page that adds nothing.
			if (cursor === null || threads.length >= count || page.data.threads.length === 0)
				return { threads, cursor };
		}
	}

	/** The next page: of each account whose oldest thread read holds the merged list back. Nothing while a read runs. */
	async next(): Promise<void> {
		if (this.loading || !this.more) return;
		const token = this.#take();
		try {
			await this.#readMore(this.#epoch, token, Date.now());
		} finally {
			this.#release(token);
		}
	}

	/** Makes the caller the latest reader, and says the lists are loading. */
	#take(): number {
		const token = ++this.#token;
		this.loading = true;
		this.#changed();
		return token;
	}

	/** Whether a reader that began at `epoch` with `token` is still the latest. */
	#current(epoch: number, token: number): boolean {
		return epoch === this.#epoch && token === this.#token;
	}

	/** Ends a reader: only the latest says the lists are no longer loading. */
	#release(token: number): void {
		if (token !== this.#token) return;
		this.loading = false;
		this.#changed();
	}

	#sourcesOf(route: Route): Source[] {
		if (route.view === 'mailbox') {
			const account =
				this.status?.accounts.find((each) =>
					each.mailboxes.some((mailbox) => mailbox.mailbox === route.mailbox)
				)?.account ?? 0;
			return [{ account, mailbox: route.mailbox, threads: [], cursor: null, read: false }];
		}
		return (this.status?.accounts ?? []).flatMap((account) =>
			account.mailboxes
				.filter((mailbox) => mailbox.role === 'inbox')
				.map((mailbox) => ({
					account: account.account,
					mailbox: mailbox.mailbox,
					threads: [],
					cursor: null,
					read: false,
				}))
		);
	}

	/** Reads the next pages; true when every page asked was read. */
	async #readMore(epoch: number, token: number, started: number): Promise<boolean> {
		const sources = this.#sources;
		const snoozed = this.route.view === 'mailbox' && this.route.snoozed;
		const frontier = Math.max(
			Number.NEGATIVE_INFINITY,
			...sources
				.filter((source) => source.cursor !== null)
				.map((source) => source.threads.at(-1)?.lastDate ?? Number.POSITIVE_INFINITY)
		);
		// A list not read yet (or whose read failed and may be tried again), and each list whose oldest thread read is
		// the frontier: the others' next pages would only add to what is already held back.
		const due = sources
			.filter(
				(source) =>
					!source.read ||
					(source.cursor !== null &&
						(source.threads.at(-1)?.lastDate ?? Number.POSITIVE_INFINITY) >= frontier)
			)
			.map((source) => ({ source, cursor: source.cursor }));
		const pages = await Promise.all(
			due.map(({ source, cursor }) => {
				const input: Record<string, unknown> = { mailbox: source.mailbox, limit: PAGE };
				if (cursor !== null) input.cursor = cursor;
				if (snoozed) input.snoozed = true;
				return this.#client.call<ThreadPage>('mail-thread-list', input);
			})
		);
		// A page read for lists another reader has replaced, or from a cursor that has moved since, is dropped.
		if (!this.#current(epoch, token) || this.#sources !== sources) return false;
		const failed = new Set<number>();
		let whole = true;
		pages.forEach((page, index) => {
			const entry = due[index];
			if (!entry || entry.source.cursor !== entry.cursor) {
				whole = false;
				return;
			}
			const { source } = entry;
			if (!page.success || !page.data) {
				whole = false;
				failed.add(source.account);
				// One account's list failing leaves the others shown, and is said. Only a failure worth trying again
				// keeps "Show more" for it; a list that is gone, say, has nothing more to show.
				this.notice = explain(page);
				if (this.notice.offer !== 'retry') {
					source.read = true;
					source.cursor = null;
				}
				return;
			}
			source.threads.push(...page.data.threads);
			this.#learn(page.data.threads, started);
			// A page that adds nothing ends the list, so "Show more" never asks for it forever.
			source.cursor = page.data.threads.length > 0 ? page.data.nextCursor : null;
			source.read = true;
		});
		this.failedAccounts = failed;
		this.rows = merge(sources).rows;
		this.more = sources.some((source) => source.cursor !== null || !source.read);
		this.#changed();
		return whole;
	}
}
