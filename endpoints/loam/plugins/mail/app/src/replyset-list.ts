/**
 * @fileoverview V9's list of reply sets, newest first by cursor (`mail-replyset-list`, E1; step F7k), apart from the
 * view: its rows, the cursor of its next page, and which of its readers owns them. Every first page read is recorded in
 * the store by revision and when it began, whatever reader owns the rows now (the contract in `replyset-sending.ts`, 2;
 * findings 131, 254 and 263); a next page only while its reader still owns them, as its rows follow another reader's.
 * The view keeps what it says of a read: its notice, its loading and when Mail was unreached.
 */

import type { Explained } from './errors.js';
import type { MailClient } from './reply.js';
import type { ListedReplySet } from './replyset-data.js';
import { type Dating, readPage } from './replyset-reads.js';
import type { ReplySetSending } from './replyset-sending.js';

/** What a read of a page did: refused, or read; `kept` for a first page a later reader stood over, true when it kept a row. */
export type PageRead = { failure: Explained } | { read: true } | { kept: boolean };

/** The list's rows and paging. */
export class ReplySetList {
	readonly #client: MailClient;
	readonly #sending: ReplySetSending;
	readonly #dating: Dating;
	/** Counts the list's readers: the latest owns its rows. */
	#token = 0;
	#cursor: string | null = null;
	/** The rows shown, as each read listed them. */
	listed: ListedReplySet[] = [];
	/** Whether the rows shown came from a successful read of the first page: only then is it said empty (finding 271). */
	read = false;
	more = false;

	constructor(client: MailClient, sending: ReplySetSending, dating: Dating) {
		this.#client = client;
		this.#sending = sending;
		this.#dating = dating;
	}

	/** A reader begins, and owns the rows until another does: its token. An action begun takes them too. */
	claim(): number {
		return ++this.#token;
	}

	/** Whether `token`'s reader still owns the rows. */
	owns(token: number): boolean {
		return token === this.#token;
	}

	/** Whether there is a next page to read. */
	get paged(): boolean {
		return this.#cursor !== null;
	}

	/** Opening the list: no rows until its first page is read. */
	clear(): void {
		this.listed = [];
		this.#cursor = null;
		this.more = false;
		this.read = false;
	}

	/**
	 * Reads the first page for `token`'s reader, null once `current` says the editor moved on. A page a later reader stands
	 * over is still a read: its rows are kept by revision and when they began (the contract, 2; findings 254 and 263).
	 */
	async first(token: number, current: () => boolean): Promise<PageRead | null> {
		// Taken just before the list is read, so it is ordered with every other read (finding 131).
		const begun = this.#sending.begin();
		const read = await readPage(this.#client, null, this.#dating, begun);
		if (!current()) return null;
		if (!this.owns(token)) {
			if ('failure' in read) return null;
			let kept = false;
			for (const row of read.rows) kept = this.#sending.sawListed(row, begun) || kept;
			return { kept };
		}
		if ('failure' in read) {
			this.read = false; // No empty said from a failed read (finding 287).
			return read;
		}
		this.#cursor = read.next;
		this.more = read.next !== null;
		this.listed = read.rows;
		this.read = true;
		for (const row of read.rows) this.#sending.sawListed(row, begun);
		return { read: true };
	}

	/** Reads the next page for `token`'s reader, its rows after those shown: null once `current` says it is moot. */
	async next(token: number, current: () => boolean): Promise<PageRead | null> {
		const begun = this.#sending.begin();
		const read = await readPage(this.#client, this.#cursor, this.#dating, begun);
		if (!current() || !this.owns(token)) return null;
		if ('failure' in read) return read;
		this.#cursor = read.next;
		this.more = read.next !== null;
		this.listed = [...this.listed, ...read.rows];
		for (const row of read.rows) this.#sending.sawListed(row, begun);
		return { read: true };
	}
}
