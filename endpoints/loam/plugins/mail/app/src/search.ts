/**
 * @fileoverview V3, search (the app's amendment, section 4; job 7), apart from its element so a test can drive it with
 * a scripted client: `mail-search` over every account, best matches first, a page at a time by its cursor up to the
 * first 1 000 hits. A hit opens its thread.
 */

import { type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';
import { dateOf, oneLine, whoListed } from './text.js';

/** The most hits the view reads, page by page. */
export const MOST_HITS = 1000;
const PAGE = 50;

/** One of `mail-search`'s hits. `content` is mail's own text. */
export interface SearchHit {
	message: number;
	thread: number;
	/** The account whose mailboxes show the message, or null when none does now (E6). */
	account?: number | null;
	date?: number;
	content?: {
		trust?: string;
		sender?: string;
		senderAddress?: string;
		subject?: string;
		snippet?: string;
	};
}

/** A hit as shown. */
export interface HitRow {
	message: number;
	thread: number;
	/** Its account (E6), by which a change of it is sent (4.1); null when no mailbox shows it now. */
	account: number | null;
	/** The sender's name with its address beside it, or the address alone when it has no name (E6). */
	sender: string;
	subject: string;
	snippet: string;
	when: string;
}

export function hitOf(hit: SearchHit): HitRow {
	const content = hit.content ?? {};
	return {
		message: hit.message,
		thread: hit.thread,
		account: hit.account ?? null,
		sender: whoListed(content.sender, content.senderAddress),
		subject: oneLine(content.subject) || 'No subject',
		snippet: oneLine(content.snippet),
		when: dateOf(hit.date),
	};
}

export class Search {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Counts searches: a page read for an earlier one is dropped. `run` and `refresh` start a new one. */
	#epoch = 0;
	/** Counts readers: the latest owns `loading`, and an earlier one still reading stops at its next page. */
	#token = 0;
	#cursor: string | null = null;

	query = '';
	searched = '';
	hits: HitRow[] = [];
	loading = false;
	readFailed = false;
	more = false;
	notice: Explained | null = null;

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	/** Searches for `query` from its first page. */
	async run(query: string): Promise<void> {
		const text = query.trim();
		this.query = query;
		const epoch = ++this.#epoch;
		const token = ++this.#token;
		this.notice = null;
		this.readFailed = false;
		this.more = false;
		if (text.length === 0) {
			this.searched = '';
			this.hits = [];
			this.loading = false;
			this.#changed();
			return;
		}
		this.searched = text;
		this.hits = [];
		this.#cursor = null;
		await this.#read({ epoch, token, from: [], cursor: null, until: 1, live: true });
	}

	/** The next page of the same search, until the first 1 000 hits. Nothing while another read runs. */
	async next(): Promise<void> {
		if (this.loading || !this.more) return;
		const token = ++this.#token;
		await this.#read({
			epoch: this.#epoch,
			token,
			from: this.hits,
			cursor: this.#cursor,
			until: this.hits.length + 1,
			live: true,
		});
	}

	/**
	 * Reads the search again from its start, as an update does, to as many hits as were shown. What is shown stays
	 * until the read ends. A new search or another refresh asked meanwhile takes over, and this one stops. A "Show
	 * more" pressed meanwhile does nothing; one already in flight is superseded and its page dropped, so the person
	 * presses "Show more" again once this read ends.
	 */
	async refresh(): Promise<void> {
		if (!this.searched) return;
		const epoch = ++this.#epoch;
		const token = ++this.#token;
		await this.#read({
			epoch,
			token,
			from: [],
			cursor: null,
			until: Math.max(1, this.hits.length),
			live: false,
		});
	}

	/**
	 * Reads pages from `cursor` onto `from` until there are `until` hits, the search has no more, a page adds nothing,
	 * or another reader takes over. Shows each page when `live`, or all of them at the end. Releases `loading` only
	 * while it is still the latest reader.
	 */
	async #read(read: {
		epoch: number;
		token: number;
		from: HitRow[];
		cursor: string | null;
		until: number;
		live: boolean;
	}): Promise<void> {
		const { epoch, token, live } = read;
		const current = () => epoch === this.#epoch && token === this.#token;
		let hits = read.from;
		let cursor = read.cursor;
		this.loading = true;
		this.#changed();
		try {
			for (;;) {
				const input: Record<string, unknown> = {
					query: this.searched,
					limit: Math.min(PAGE, MOST_HITS - hits.length),
				};
				if (cursor !== null) input.cursor = cursor;
				const found = await this.#client.call<{ hits: SearchHit[]; nextCursor: string | null }>(
					'mail-search',
					input
				);
				if (!current()) return;
				if (!found.success || !found.data) {
					this.readFailed = true;
					this.notice = explain(found);
					return;
				}
				const added = found.data.hits.map(hitOf);
				hits = [...hits, ...added];
				cursor = found.data.nextCursor;
				const more = cursor !== null && hits.length < MOST_HITS;
				if (live) {
					this.hits = hits;
					this.#cursor = cursor;
					this.more = more;
					this.#changed();
				}
				if (!more || added.length === 0 || hits.length >= read.until) {
					this.hits = hits;
					this.#cursor = cursor;
					this.more = more && added.length > 0;
					this.readFailed = false;
					this.notice =
						hits.length === 0
							? { code: 'NO_HITS', text: 'No message holds that', offer: 'none', tone: 'info' }
							: null;
					return;
				}
			}
		} finally {
			if (token === this.#token) {
				this.loading = false;
				this.#changed();
			}
		}
	}
}
