/**
 * @fileoverview V5, Stories (the app's amendment, section 4; jobs 6 and 11; step F7g), apart from its element so a test
 * can drive it with a scripted client. `stories` lists them (`mail-story-list`, newest first, by cursor) and marks
 * each that changed since the person last looked, from `mail-story-changes` read on from the stories' cursor (M46),
 * which `cursor.ts` keeps across sessions. With no cursor the engine gives no change and the cursor of now, so a lost
 * or empty store resets "since you last looked" to now without an error; a cursor the engine did not give is treated
 * the same; and `reset: true` (a rebuild, or another store's cursor) reads the list again and follows on from
 * `nextCursor` (A-T10). `story/<id>` opens one (`mail-story-open`: its card, its kinds, a proposed story's proposer,
 * its members by cursor). The changes of 4.1 act on a story through `changes.ts` (`mail-selection-create { story,
 * account }`, one call per account); a member is unsubscribed from with `mail-unsubscribe`, held for the person, after
 * its preview `mail-unsubscribe-show` (5.3); a proposed story is dismissed with `mail-story-dismiss` (job 11).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { CursorStore } from './cursor.js';
import { type Explained, explain } from './errors.js';
import type { Status } from './lists.js';
import type { MailClient } from './reply.js';
import { dateOf, oneLine, who } from './text.js';
import { type ListedStory, proposerOf } from './waiting.js';

const STORY_PAGE = 50;
const MEMBER_PAGE = 50;
/** `mail-story-changes` is read on this many pages of 100 at most per read; the rest comes with the next. */
const CHANGE_PAGES = 10;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One story of the list, as V5 shows it. */
export interface StoryRow {
	story: number;
	/** Labelled content: its title, as one line. */
	title: string;
	/** Engine facts: what made it, how many messages, the newest one's date. */
	about: string;
	/** "Changed since you last looked", or nothing. */
	changed: string;
}

/** One story opened. */
export interface StoryCard {
	story: number;
	title: string;
	about: string;
	/** Labelled content: the list's id and the sender's address, when the engine gives them. */
	from: string[];
	/** Its most common kinds of mail, each with a count and its newest subject (content). */
	kinds: string[];
	proposed: boolean;
}

/** One member of an opened story. */
export interface MemberRow {
	message: number;
	thread: number;
	/** Its account (E6), by which a change of it is sent (4.1); null when no mailbox shows it now. */
	account: number | null;
	sender: string;
	subject: string;
	snippet: string;
	when: string;
	/** Engine facts: its class, and whether it is routine for the story. */
	facts: string;
	/** Labelled content: the passage a proposed story's member rests on. */
	passage: string;
	/** What an unsubscribe would do, as `mail-unsubscribe-show` gives it. */
	unsubscribe: string[];
	/** False once the engine said no single account could be named for it (omitted account held by more than one). */
	canUnsubscribe: boolean;
	/** True while an unsubscribe's outcome is not known yet (asked in the shell, or the engine stopped answering). */
	unresolved: boolean;
	acting: boolean;
	notification: string | null;
	note: string;
}

interface ListedMember {
	message: number;
	thread: number;
	account?: number | null;
	date?: number;
	class?: string;
	exception?: boolean;
	content?: {
		sender?: { name?: string | null; address?: string | null } | null;
		subject?: string | null;
		snippet?: string | null;
		passage?: string | null;
	};
}

interface OpenedStory {
	story: ListedStory & {
		exceptions?: number;
		kinds?: number;
		content?: {
			trust?: string;
			title?: string | null;
			listId?: string | null;
			senderAddress?: string | null;
		};
	};
	kindsShown?: Array<{ kind: string; messages: number; content?: { subject?: string | null } }>;
	kindsCut?: boolean;
	messages: ListedMember[];
	nextCursor: string | null;
}

interface StoryChanges {
	changes: Array<{ story: number; state: string }>;
	reset: boolean;
	more: boolean;
	nextCursor: string;
}

/** `mail-unsubscribe-show`'s preview. `content` came from mail. */
interface UnsubscribeShown {
	unsubscribe: {
		message: number;
		account?: { id?: number; address?: string | null };
		method: string;
		digest: string;
		content?: {
			target?: string | null;
			listId?: string | null;
			sender?: { name?: string | null; address?: string | null } | null;
			mailto?: { to?: string | null; subject?: string | null; body?: string | null } | null;
		};
	};
}

const CLASS_WORDS: Record<string, string> = {
	bulk: 'Bulk or list mail',
	unknown: 'Waiting to be screened',
	known: 'From a sender you know',
	blocked: 'Blocked',
	own: 'Your own',
};

/** What made a story, in the app's words: the engine's facts, no content. */
export function aboutOf(story: ListedStory & { exceptions?: number }): string {
	const by =
		story.by === 'list'
			? "A list's mail"
			: story.by === 'sender'
				? "One sender's mail"
				: story.by === 'burst'
					? 'A burst of mail from people new to you'
					: `Proposed ${oneLine(story.kind) || 'story'} by ${proposerOf(story.proposer)}`;
	const parts = [by, plural(story.messages, 'message', 'messages')];
	if ((story.exceptions ?? 0) > 0)
		parts.push(`${plural(story.exceptions ?? 0, 'is', 'are')} not routine`);
	const last = dateOf(story.lastDate);
	if (last) parts.push(`newest ${last}`);
	return parts.join(' · ');
}

export function storyRowOf(story: ListedStory, changed: boolean): StoryRow {
	return {
		story: story.story,
		title: oneLine(story.content?.title) || 'Untitled story',
		about: aboutOf(story),
		changed: changed ? 'Changed since you last looked' : '',
	};
}

function memberOf(item: ListedMember): MemberRow {
	const content = item.content ?? {};
	const facts = [CLASS_WORDS[item.class ?? ''] ?? oneLine(item.class ?? '')];
	if (item.exception) facts.push('Not routine for this story');
	return {
		message: item.message,
		thread: item.thread,
		account: item.account ?? null,
		sender: who(content.sender),
		subject: oneLine(content.subject ?? '') || 'No subject',
		snippet: oneLine(content.snippet ?? ''),
		when: dateOf(item.date),
		facts: facts.filter(Boolean).join(' · '),
		passage: oneLine(content.passage ?? ''),
		unsubscribe: [],
		canUnsubscribe: true,
		unresolved: false,
		acting: false,
		notification: null,
		note: '',
	};
}

/** What an unsubscribe would do, from its preview: how, where (content), and from which list and sender. */
export function unsubscribeLinesOf(shown: UnsubscribeShown['unsubscribe']): string[] {
	const content = shown.content ?? {};
	const lines = [
		shown.method === 'one-click'
			? `By a one-click request to ${oneLine(content.target ?? '')}`
			: `By a mail to ${oneLine(content.mailto?.to ?? content.target ?? '')}`,
	];
	// A mail's subject and text, as they would be sent (content, from the list's header).
	if (shown.method !== 'one-click' && content.mailto) {
		if (content.mailto.subject) lines.push(`Its subject: ${oneLine(content.mailto.subject)}`);
		if (content.mailto.body) lines.push(`Its text: ${oneLine(content.mailto.body)}`);
	}
	if (content.listId) lines.push(`List: ${oneLine(content.listId)}`);
	lines.push(`From: ${who(content.sender)}`);
	if (shown.account?.address)
		lines.push(`Sent from your account ${oneLine(shown.account.address)}`);
	return lines;
}

/** The engine's refusal of a message more than one account holds when no account was named (`member.account === null`). */
const MANY_ACCOUNTS = /more than one account/i;

/** An unsubscribe whose outcome is not known yet: asked in the shell, or the engine stopped answering (5.3, 8). */
interface Unresolved {
	account: number | null;
	why: 'shell' | 'unknown';
	/** The engine's attempt, when it named one (`SEND_OUTCOME_UNKNOWN`'s `details.outbound`). */
	outbound?: number;
}

/** The codes after which an unsubscribe may or may not have gone: Loam's hand-over lost, or the engine's own (8). */
const UNKNOWN_OUTCOME = new Set(['MOUNT_UNREACHABLE', 'SEND_OUTCOME_UNKNOWN']);

/** An unsubscribe of unknown outcome, as the result said it: its attempt's id when the engine gave one. */
function unknownOf(result: CommandResult<unknown>, account: number | null): Unresolved {
	const outbound = (result.error?.details as { outbound?: unknown } | undefined)?.outbound;
	return typeof outbound === 'number'
		? { account, why: 'unknown', outbound }
		: { account, why: 'unknown' };
}

/** V5's state, reads and actions. */
export class StoriesView {
	readonly #client: MailClient;
	readonly #store: CursorStore;
	readonly #changed: () => void;
	#epoch = 0;
	#token = 0;
	/** The action running, so only it releases `acting`, whatever the person opened since. */
	#action = 0;
	/** The read of `mail-story-changes` latest begun: only it may keep its marks and cursor. */
	#follows = 0;
	/** The reads of the list and of the story open latest begun: an older one's answer is dropped. */
	#listReads = 0;
	#storyReads = 0;
	/** Whether the kept cursor was read this session: it is read once, then followed in memory and written back. */
	#started = false;
	#cursor: string | null = null;
	/** What changed since the person last looked, by story: `current` or `gone`. */
	readonly #marks = new Map<number, string>();
	#listCursor: string | null = null;
	#memberCursor: string | null = null;
	/** Unsubscribes whose answer waits in Loam's inbox, by message, kept across close and open until each settles (5.3). */
	readonly #pendingUnsubscribes = new Map<
		number,
		{ notification: string; account: number | null }
	>();
	/** Unsubscribes whose outcome is not known yet, by message, read against `mail-status`'s `outbound` (5.3, 8). */
	readonly #unresolved = new Map<number, Unresolved>();
	/** How an unsubscribe settled while its member was not on screen, shown when it is. */
	readonly #settled = new Map<number, string>();

	loading = false;
	acting = false;
	membersReadFailed = false;
	notice: Explained | null = null;
	/** The list. */
	stories: StoryRow[] = [];
	more = false;
	/** A note on what "since you last looked" covers. */
	sinceNote = '';
	/** How many stories seen before are no longer stories. */
	gone = 0;
	/** The story open, its members and whether more wait. */
	card: StoryCard | null = null;
	members: MemberRow[] = [];
	membersMore = false;
	/** What the last action did, in the person's words. */
	outcome = '';
	/** True once the story open was dismissed: the element goes back to the list. */
	dismissed = false;

	constructor(client: MailClient, store: CursorStore, changed: () => void = () => {}) {
		this.#client = client;
		this.#store = store;
		this.#changed = changed;
	}

	/** Whether an unsubscribe's answer or outcome still waits, so M45's focus and tick read V5 again (5.3). */
	get outstanding(): boolean {
		return this.#pendingUnsubscribes.size > 0 || this.#unresolved.size > 0;
	}

	/** Opens `stories`: answers that settled, what changed since the kept cursor, then the list, newest first. */
	async openList(): Promise<void> {
		const epoch = ++this.#epoch;
		const current = () => epoch === this.#epoch;
		this.card = null;
		this.members = [];
		this.dismissed = false;
		this.notice = null;
		this.loading = true;
		this.#changed();
		try {
			this.#start();
			await this.#collect(current);
			if (!current()) return;
			const followed = await this.#follow(current);
			if (!current()) return;
			if (!('reset' in followed)) this.notice = followed;
			await this.#readList(epoch, STORY_PAGE);
		} finally {
			if (current()) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** Opens `story/<id>`: answers that settled, then its card and its first members. */
	async openStory(story: number): Promise<void> {
		const epoch = ++this.#epoch;
		const current = () => epoch === this.#epoch;
		this.card = null;
		this.members = [];
		this.membersMore = false;
		this.outcome = '';
		this.dismissed = false;
		this.membersReadFailed = false;
		this.notice = null;
		this.loading = true;
		this.#changed();
		try {
			this.#start();
			await this.#collect(current);
			if (!current()) return;
			await this.#readStory(epoch, story);
		} finally {
			if (current()) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/**
	 * Leaves V5: a read in flight drops its result, and an unsubscribe whose preview is still being read is never asked.
	 * One already asked keeps going; its outcome is kept for its member. The cursor and the marks stay for the session.
	 */
	close(): void {
		this.#epoch++;
		this.loading = false;
		this.card = null;
		this.members = [];
		this.#changed();
	}

	/**
	 * Reads V5 again, as M45 asks (focus, the minute's tick, Loam's events such as `mount-mutated`): unsubscribes answered
	 * in the inbox or settled in `mail-status`'s `outbound`, then what changed since the cursor. On `reset` the list is
	 * read again and an open story with it; otherwise the list when anything changed, and an open story when it did.
	 */
	async refresh(): Promise<void> {
		if (this.acting || !this.#started) return;
		const epoch = this.#epoch;
		const token = ++this.#token;
		const current = () => epoch === this.#epoch && token === this.#token && !this.acting;
		try {
			await this.#collect(current);
			if (!current()) return;
			const followed = await this.#follow(current);
			if (!current()) return;
			if (!('reset' in followed)) {
				this.notice = followed;
				return;
			}
			const card = this.card;
			if (followed.reset) {
				// A rebuild, or another store's cursor: what was on screen may be gone, so all of it is read again.
				await this.#readList(epoch, Math.min(200, Math.max(STORY_PAGE, this.stories.length)));
				if (card && current()) await this.#readStory(epoch, card.story, true);
				return;
			}
			if (card) {
				if (this.#marks.has(card.story)) await this.#readStory(epoch, card.story, true);
				return;
			}
			if (followed.changed)
				await this.#readList(epoch, Math.min(200, Math.max(STORY_PAGE, this.stories.length)));
			else this.#mark();
		} finally {
			if (epoch === this.#epoch && token === this.#token) this.#changed();
		}
	}

	/** The list's next page. */
	async nextStories(): Promise<void> {
		if (this.loading || this.#listCursor === null) return;
		const epoch = this.#epoch;
		const reading = this.#listReads;
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#client.call<{ stories: ListedStory[]; nextCursor: string | null }>(
				'mail-story-list',
				{ limit: STORY_PAGE, cursor: this.#listCursor }
			);
			if (epoch !== this.#epoch || reading !== this.#listReads) return;
			if (!read.success || !read.data) {
				this.notice = explain(read);
				return;
			}
			this.stories = [
				...this.stories,
				...read.data.stories.map((story) =>
					storyRowOf(story, this.#marks.get(story.story) === 'current')
				),
			];
			this.#listCursor = read.data.nextCursor;
			this.more = read.data.nextCursor !== null;
		} finally {
			if (epoch === this.#epoch) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** The open story's next members. */
	async nextMembers(): Promise<void> {
		const card = this.card;
		if (!card || this.loading || this.#memberCursor === null) return;
		const epoch = this.#epoch;
		const reading = this.#storyReads;
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#client.call<OpenedStory>('mail-story-open', {
				story: card.story,
				limit: MEMBER_PAGE,
				cursor: this.#memberCursor,
			});
			if (epoch !== this.#epoch || reading !== this.#storyReads) return;
			if (!read.success || !read.data) {
				this.notice = explain(read);
				return;
			}
			this.members = [...this.members, ...read.data.messages.map((item) => this.#memberRow(item))];
			this.#memberCursor = read.data.nextCursor;
			this.membersMore = read.data.nextCursor !== null;
		} finally {
			if (epoch === this.#epoch) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/**
	 * Unsubscribes from a member's list (`mail-unsubscribe`, held for the person; 5.3): its preview is read and shown,
	 * then the call names the digest it read, and Loam asks in the slot. Nothing that sends is retried: an answer asked
	 * in the shell, or an unreachable engine, leaves the outcome unknown until `mail-status`'s `outbound` says (8).
	 */
	async unsubscribe(message: number): Promise<void> {
		const member = this.members.find((each) => each.message === message);
		if (!member || member.acting || !member.canUnsubscribe || this.acting) return;
		// An answer or an outcome still waits: it is kept until it settles, and nothing is asked twice.
		if (this.#pendingUnsubscribes.has(message) || this.#unresolved.has(message)) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		const account = member.account;
		this.#token++;
		this.acting = true;
		this.outcome = '';
		this.#putMember(message, {
			acting: true,
			notification: null,
			note: 'Reading where it unsubscribes',
		});
		try {
			const shown = await this.#readUnsubscribe(message, account);
			// Asked only while the story is still the one the person opened.
			if (epoch !== this.#epoch || !shown) return;
			const resolvedAccount =
				account ?? (typeof shown.account?.id === 'number' ? shown.account.id : null);
			this.#putMember(message, { note: 'Confirm it in Loam to unsubscribe' });
			const input: Record<string, unknown> = { message, digest: shown.digest };
			if (account !== null) input.account = account;
			const result = await this.#client.call('mail-unsubscribe', input);
			// Once asked, its outcome is kept for its member, even if the person left the story meanwhile.
			if (result.success) {
				this.#settle(message, 'Unsubscribed');
				// Said on the story it came from: one opened since shows none of it.
				if (epoch === this.#epoch) this.outcome = 'Unsubscribed';
				return;
			}
			const code = result.error?.code ?? '';
			const said = explain(result, 'unsubscribe');
			const details = result.error?.details as { notification?: unknown } | undefined;
			if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string') {
				this.#pendingUnsubscribes.set(message, {
					notification: details.notification,
					account: resolvedAccount,
				});
				this.#putMember(message, { notification: details.notification, note: said.text });
				return;
			}
			if (code === 'CONFIRMATION_PENDING' || UNKNOWN_OUTCOME.has(code)) {
				// Asked in the shell already, or it may have gone: read against `outbound` from now on, and never sent again
				// meanwhile (5.3, 8).
				this.#unresolved.set(
					message,
					code === 'CONFIRMATION_PENDING'
						? { account: resolvedAccount, why: 'shell' }
						: unknownOf(result, resolvedAccount)
				);
				this.#putMember(message, {
					unresolved: true,
					note: code === 'CONFIRMATION_PENDING' ? said.text : 'Whether it went is not known',
				});
				return;
			}
			if (said.offer === 'reread' || code === 'MOUNT_APPROVAL_UNAVAILABLE') {
				// Changed since the person looked: read it again and show it; nothing was contacted.
				if (epoch !== this.#epoch) return;
				const again = await this.#readUnsubscribe(message, account);
				if (epoch !== this.#epoch || !again) return;
			}
			this.#settle(message, said.text);
		} finally {
			if (this.members.some((each) => each.message === message && each.acting))
				this.#putMember(message, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Dismisses the proposed story open (`mail-story-dismiss`, job 11). */
	async dismiss(): Promise<void> {
		const card = this.card;
		if (!card?.proposed || this.acting) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.acting = true;
		this.outcome = 'Dismissing';
		this.#changed();
		try {
			const result = await this.#client.call('mail-story-dismiss', { story: card.story });
			if (epoch !== this.#epoch) return;
			if (result.success) {
				this.outcome = 'Proposed story dismissed';
				this.dismissed = true;
				return;
			}
			const said = explain(result, 'dismiss');
			this.outcome = '';
			this.notice = said;
			if (said.offer === 'back') this.dismissed = true;
		} finally {
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Reads the kept cursor once a session; none, or one that is not a cursor, starts from now. */
	#start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#cursor = this.#store.read();
		this.sinceNote =
			this.#cursor === null
				? 'Nothing is marked as changed yet: what changes from now on is marked'
				: '';
	}

	/**
	 * How unsubscribes the person was asked about went: an inbox answer by `confirmation-get`, kept while it waits; one
	 * asked in the shell or sent with no answer by `mail-status`'s `outbound`, which holds an unsubscribe of unknown
	 * outcome until it is settled (E7) and nothing once it went or never began. Nothing is ever sent again from here.
	 */
	async #collect(current: () => boolean): Promise<void> {
		for (const [message, pending] of [...this.#pendingUnsubscribes]) {
			const { notification, account } = pending;
			const read = await this.#client.call<{
				state: string;
				result?: CommandResult<unknown>;
			}>('confirmation-get', { notification });
			if (!read.success || !read.data) continue;
			// Another read settled this one meanwhile, and the person may have asked again: that answer is not this one.
			if (this.#pendingUnsubscribes.get(message) !== pending) continue;
			const { state, result } = read.data;
			if (state === 'pending') continue;
			this.#pendingUnsubscribes.delete(message);
			if (state === 'confirmed' && result && !result.success) {
				if (UNKNOWN_OUTCOME.has(result.error?.code ?? '')) {
					this.#unresolved.set(message, unknownOf(result, account));
					this.#putMember(message, {
						notification: null,
						unresolved: true,
						note: 'Whether it went is not known',
					});
					continue;
				}
			}
			this.#settle(
				message,
				state === 'confirmed' && result
					? result.success
						? 'Unsubscribed'
						: explain(result, 'unsubscribe').text
					: state === 'expired'
						? 'The question expired before you answered'
						: 'Not unsubscribed'
			);
		}
		if (this.#unresolved.size === 0 || !current()) return;
		// Only the unsubscribes unresolved before the read are read against it: one asked while it was out may be newer
		// than what it lists, and is left for the next read.
		const before = [...this.#unresolved];
		const status = await this.#client.call<Status>('mail-status', {});
		if (!status.success || !status.data) return;
		const outbound = status.data.outbound ?? {};
		const rows = outbound.unknownSends ?? [];
		const unknown = rows.filter((each) => each.kind === 'unsubscribe');
		// `mail-status` lists only the newest attempts of unknown outcome: past them, none can be shown absent.
		const whole = rows.length >= (outbound.unknown ?? 0);
		const sending = outbound.sending ?? 0;
		for (const [message, held] of before) {
			if (this.#unresolved.get(message) !== held) continue;
			const listed =
				held.outbound !== undefined
					? unknown.some((each) => each.outbound === held.outbound)
					: unknown.some((each) => held.account === null || each.account === held.account);
			if (listed) {
				this.#putMember(message, {
					note: 'Whether it went is not known: Mail holds an unsubscribe of unknown outcome from this account',
				});
				continue;
			}
			if (!whole) {
				// Not among the newest it listed: it may still be one Mail holds past them.
				this.#putMember(message, {
					note: 'Whether it went is still not known: Mail has more sends of unknown outcome than it listed',
				});
				continue;
			}
			if (sending > 0) {
				this.#putMember(message, { note: 'Mail is still sending' });
				continue;
			}
			this.#unresolved.delete(message);
			this.#settle(
				message,
				held.why === 'shell'
					? "Loam doesn't say whether you confirmed it: if this list's mail keeps coming, unsubscribe again"
					: "Mail holds nothing of it now: if this list's mail keeps coming, unsubscribe again"
			);
		}
	}

	/**
	 * Reads what changed since the cursor, page by page, and keeps the marks and the new cursor only when this read is
	 * the latest and its view still current, so an older read never writes back an older cursor. A cursor the engine
	 * refuses (`INVALID_INPUT`, one it did not give) is dropped and the read starts from now. `reset` clears the marks.
	 */
	async #follow(current: () => boolean): Promise<{ reset: boolean; changed: boolean } | Explained> {
		const follow = ++this.#follows;
		let cursor = this.#cursor;
		let dropped = false;
		let reset = false;
		const marks = new Map<number, string>();
		for (let page = 0; page < CHANGE_PAGES; page++) {
			const read = await this.#client.call<StoryChanges>(
				'mail-story-changes',
				cursor === null ? {} : { cursor }
			);
			if (!read.success || !read.data) {
				if (cursor !== null && read.error?.code === 'INVALID_INPUT') {
					cursor = null;
					dropped = true;
					marks.clear();
					continue;
				}
				return explain(read);
			}
			if (read.data.reset) {
				reset = true;
				marks.clear();
			}
			for (const change of read.data.changes) marks.set(change.story, change.state);
			cursor = read.data.nextCursor;
			if (!read.data.more) break;
		}
		if (follow !== this.#follows || !current()) return { reset: false, changed: false };
		if (dropped || reset) this.#marks.clear();
		if (dropped)
			this.sinceNote = 'Nothing is marked as changed yet: what changes from now on is marked';
		for (const [story, state] of marks) this.#marks.set(story, state);
		this.#cursor = cursor;
		if (cursor !== null) this.#store.write(cursor);
		this.gone = [...this.#marks.values()].filter((state) => state === 'gone').length;
		return { reset, changed: marks.size > 0 };
	}

	async #readList(epoch: number, limit: number): Promise<void> {
		const reading = ++this.#listReads;
		const read = await this.#client.call<{ stories: ListedStory[]; nextCursor: string | null }>(
			'mail-story-list',
			{ limit }
		);
		if (epoch !== this.#epoch || reading !== this.#listReads) return;
		if (!read.success || !read.data) {
			this.notice ??= explain(read);
			return;
		}
		this.stories = read.data.stories.map((story) =>
			storyRowOf(story, this.#marks.get(story.story) === 'current')
		);
		this.#listCursor = read.data.nextCursor;
		this.more = read.data.nextCursor !== null;
	}

	async #readStory(epoch: number, story: number, again = false): Promise<void> {
		const reading = ++this.#storyReads;
		const read = await this.#client.call<OpenedStory>('mail-story-open', {
			story,
			limit: MEMBER_PAGE,
		});
		if (epoch !== this.#epoch || reading !== this.#storyReads) return;
		if (!read.success || !read.data) {
			this.membersReadFailed = true;
			this.notice = explain(read);
			// A story that is gone leaves with its actions; any other refusal keeps what was read before.
			if (!again || read.error?.code === 'STORY_NOT_FOUND') {
				this.card = null;
				this.members = [];
				this.membersMore = false;
			}
			this.#changed();
			return;
		}
		this.membersReadFailed = false;
		const shown = read.data.story;
		const content = shown.content ?? {};
		const from: string[] = [];
		if (content.listId) from.push(`List: ${oneLine(content.listId)}`);
		if (content.senderAddress) from.push(`Sender: ${oneLine(content.senderAddress)}`);
		this.card = {
			story: shown.story,
			title: oneLine(content.title) || 'Untitled story',
			about: aboutOf(shown),
			from,
			kinds: (read.data.kindsShown ?? []).map(
				(kind) =>
					`${plural(kind.messages, 'message', 'messages')} like “${oneLine(kind.content?.subject ?? '') || 'No subject'}”`
			),
			proposed: shown.proposed === true || shown.by === 'proposed',
		};
		const kept = new Map(this.members.map((each) => [each.message, each]));
		this.members = read.data.messages.map((item) => {
			const row = this.#memberRow(item);
			const before = kept.get(item.message);
			return before && !row.note && before.account === row.account
				? {
						...row,
						unsubscribe: before.unsubscribe,
						canUnsubscribe: before.canUnsubscribe,
						note: before.note,
					}
				: row;
		});
		this.#memberCursor = read.data.nextCursor;
		this.membersMore = read.data.nextCursor !== null;
		this.#marks.delete(story);
		this.#changed();
	}

	/** A member's row, with what is known of an unsubscribe of it: waiting, not known yet, or settled while away. */
	#memberRow(item: ListedMember): MemberRow {
		const row = memberOf(item);
		const notification = this.#pendingUnsubscribes.get(item.message)?.notification ?? null;
		if (notification) return { ...row, notification, note: 'Waiting for your answer in the inbox' };
		const held = this.#unresolved.get(item.message);
		if (held)
			return {
				...row,
				unresolved: true,
				note: held.why === 'shell' ? 'Answer it in Loam' : 'Whether it went is not known',
			};
		const settled = this.#settled.get(item.message);
		if (settled !== undefined) {
			this.#settled.delete(item.message);
			return { ...row, note: settled };
		}
		return row;
	}

	/**
	 * Reads a member's unsubscribe preview and shows it, naming `account` when the member has one (#4107). A refusal
	 * is said as a read's (nothing was asked or sent); when no mailbox names an account and more than one historical
	 * account holds the message, its Unsubscribe goes until a refresh names one.
	 */
	async #readUnsubscribe(
		message: number,
		account: number | null
	): Promise<UnsubscribeShown['unsubscribe'] | null> {
		const input: Record<string, unknown> = { message };
		if (account !== null) input.account = account;
		const read = await this.#client.call<UnsubscribeShown>('mail-unsubscribe-show', input);
		if (!read.success || !read.data) {
			const many =
				read.error?.code === 'INVALID_INPUT' && MANY_ACCOUNTS.test(read.error?.message ?? '');
			this.#putMember(message, {
				acting: false,
				unsubscribe: [],
				...(many
					? {
							canUnsubscribe: false,
							note: 'This message is in more than one of your accounts, and no mailbox shows which to unsubscribe from: unsubscribe at the terminal, naming the account',
						}
					: { note: explain(read).text }),
			});
			return null;
		}
		this.#putMember(message, { unsubscribe: unsubscribeLinesOf(read.data.unsubscribe) });
		return read.data.unsubscribe;
	}

	/** An unsubscribe's outcome, on its member when it is on screen, or kept until it is. */
	#settle(message: number, note: string): void {
		if (this.members.some((each) => each.message === message))
			this.#putMember(message, { notification: null, unresolved: false, note });
		else this.#settled.set(message, note);
	}

	/** The list's marks again, from what changed. */
	#mark(): void {
		this.stories = this.stories.map((row) => ({
			...row,
			changed: this.#marks.get(row.story) === 'current' ? 'Changed since you last looked' : '',
		}));
		this.#changed();
	}

	#putMember(message: number, patch: Partial<MemberRow>): void {
		this.members = this.members.map((each) =>
			each.message === message ? { ...each, ...patch } : each
		);
		this.#changed();
	}
}
