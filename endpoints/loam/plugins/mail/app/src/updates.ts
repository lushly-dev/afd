/**
 * @fileoverview How the app learns that what it shows changed (the app's amendment, M45; Loam's phase 5, 9.2). Two
 * paths: Loam's `events` grant for changes made through Loam (the copilot's, another app's, a confirmation answered
 * in the inbox), which project `mount-mutated` and `confirmation-answered` for the mail instance; and, for what the
 * engine's own sync brought, which Loam never journals, a read of `mail-status` and `mail-story-changes` when a view
 * opens, when the window regains focus, and every 60 seconds while the view is visible. Either path asks the view to
 * read itself again; `EVENT_CURSOR_EXPIRED` resets the events' cursor and asks for a full read.
 *
 * One catch-up per wakeup reads at most `MOST_PAGES` pages. A gap, a page with more to read whose cursor does not move
 * or was visited, or that holds fewer events than asked for, or the page cap with more to read, and any failure, reads
 * the view again whole and leaves the events to read again on the next tick or wake, never at once (F7k re-check 40,
 * the contract at the top of `replyset-sending.ts`, 3). So does a head that could not be read after a reset.
 */

import type { EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import type { MailClient } from './reply.js';

/** How often a visible view reads the engine's status, in milliseconds. */
export const POLL_MS = 60_000;

/** The event kinds that say the mail instance changed through Loam. */
export const KINDS = ['mount-mutated', 'confirmation-answered'];
/** The most pages one catch-up reads. */
const MOST_PAGES = 20;
/** The events one page asks for: Loam says there is more only once a page is this full. */
const PAGE = 200;

/** The notifications the `confirmation-answered` events among `events` name. */
function answersIn(events: readonly EventV1[]): string[] {
	const named: string[] = [];
	for (const event of events) {
		const notification = (event.subject as { notification?: unknown } | undefined)?.notification;
		if (event.kind === 'confirmation-answered' && typeof notification === 'string')
			named.push(notification);
	}
	return named;
}

/** Why the view is asked to read itself again. */
export type Why = 'events' | 'sync' | 'full';

/** The timers and page state the loop needs, given so a test can drive them. */
export interface Environment {
	every(ms: number, run: () => void): () => void;
	/** Whether the page is visible (`document.visibilityState`). */
	visible(): boolean;
}

/** The parts of `mail-status` whose change means sync brought or settled something. */
interface StatusShape {
	accounts?: Array<{
		account: number;
		synced?: boolean;
		mailboxes?: Array<{
			mailbox: number;
			listed?: number;
			headers?: number;
			state?: string;
			lastError?: string | null;
		}>;
	}>;
	screening?: { queue?: unknown; suggestionsWaiting?: unknown; stories?: unknown };
	operations?: { proposed?: unknown; running?: unknown; stopped?: unknown };
	outbound?: { sending?: unknown; unknown?: unknown };
}

/** A fingerprint of what sync changes in `mail-status`, without the times of its passes. */
export function fingerprintOf(status: StatusShape | undefined): string {
	if (!status) return '';
	return JSON.stringify([
		(status.accounts ?? []).map((account) => [
			account.account,
			account.synced,
			(account.mailboxes ?? []).map((mailbox) => [
				mailbox.mailbox,
				mailbox.listed,
				mailbox.headers,
				mailbox.state,
				mailbox.lastError,
			]),
		]),
		status.screening?.queue,
		status.screening?.suggestionsWaiting,
		status.screening?.stories,
		status.operations?.proposed,
		status.operations?.running,
		status.operations?.stopped,
		status.outbound?.sending,
		status.outbound?.unknown,
	]);
}

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

/** What the view on screen holds whose outcome is still to learn (5.3), each part as the element has it. */
export interface Outstanding {
	waiting?: { outstanding: boolean } | null;
	screening?: { outstanding: boolean } | null;
	stories?: { outstanding: boolean } | null;
	sends?: { outstanding: boolean } | null;
	unknown?: { outstanding: boolean } | null;
	lists?: { due(now: number): boolean } | null;
}

/**
 * Whether the view on screen holds an answer or an outcome still to learn, so focus and the tick read it again with
 * the status unchanged: V1's lists also once a snoozed thread they hold comes back, or a settle's answer was lost.
 */
export function outstandingOn(view: string, parts: Outstanding, now: number): boolean {
	if (view === 'waiting') return parts.waiting?.outstanding === true;
	if (view === 'screening') return parts.screening?.outstanding === true;
	if (view === 'stories' || view === 'story') return parts.stories?.outstanding === true;
	if (view === 'drafts' || view === 'draft' || view === 'thread')
		return parts.sends?.outstanding === true;
	if (view === 'inbox' || view === 'mailbox')
		return parts.unknown?.outstanding === true || parts.lists?.due(now) === true;
	return false;
}

export class Updates {
	readonly #client: MailClient;
	readonly #events: EventsV1 | undefined;
	readonly #environment: Environment;
	readonly #refresh: (why: Why) => Promise<void> | void;
	readonly #outstanding: () => boolean;
	readonly #answered: (notifications: string[]) => void;
	readonly #wakes: () => boolean;
	readonly #ticked: () => void;
	#cursor: string | null = null;
	/** True when the events are to read again on the next tick or wake: after a gap or a failure (F7k re-check 40). */
	#stalled = false;
	/** True from a wake until its status check: the view on screen may want reading then whatever the status says. */
	#woke = false;
	#stories: string | null = null;
	#status = '';
	/** True when the last status read failed, so the next one that succeeds counts as a change. */
	#statusFailed = false;
	#stop: (() => void) | null = null;
	/** Counts starts and stops: work begun under an earlier count neither writes state nor reads the view again. */
	#generation = 0;
	/** What is asked and not yet done; one loop drains it, so no request is lost to another running. */
	#want = { start: false, events: false, sync: false };
	#running: Promise<void> | null = null;

	constructor(options: {
		client: MailClient;
		events?: EventsV1;
		environment: Environment;
		refresh: (why: Why) => Promise<void> | void;
		/**
		 * Whether the view on screen holds an answer or an outcome still to learn (5.3). A question declined in the shell
		 * raises no event and may change nothing the status shows, so while one is held, focus and the tick read the view
		 * again whatever the status says. Otherwise the view is read again only when the status moved.
		 */
		outstanding?: () => boolean;
		/** Told the notifications each `confirmation-answered` event named, as each page is read (V9's questions). */
		answered?: (notifications: string[]) => void;
		/** Whether the view on screen is read again on focus whatever the status says (V9: the contract, 3). */
		wakes?: () => boolean;
		/**
		 * Told on every tick, before any read: what is shown is said again with the time now, so a read's date follows the
		 * today-or-not rule past midnight without reading Mail again (F7k re-check 41, finding 272).
		 */
		ticked?: () => void;
	}) {
		this.#client = options.client;
		this.#events = options.events;
		this.#environment = options.environment;
		this.#refresh = options.refresh;
		this.#outstanding = options.outstanding ?? (() => false);
		this.#answered = options.answered ?? (() => {});
		this.#wakes = options.wakes ?? (() => false);
		this.#ticked = options.ticked ?? (() => {});
	}

	/** The events' cursor, for a test. */
	get cursor(): string | null {
		return this.#cursor;
	}

	/**
	 * Starts the loop as the view opens: the events' head, the status and stories' baseline, and the 60-second tick.
	 * It runs in the same queue as every other read, so a wakeup that comes first waits for the baseline.
	 */
	start(): Promise<void> {
		this.stop();
		this.#stop = this.#environment.every(POLL_MS, () => {
			void this.tick();
		});
		this.#want.start = true;
		return this.#drain();
	}

	/** Stops the tick and drops what was asked: a read still in flight finishes without reading the view again. */
	stop(): void {
		this.#generation++;
		this.#stop?.();
		this.#stop = null;
		this.#want = { start: false, events: false, sync: false };
	}

	/** The 60-second tick: reads the engine's status while the view is visible, and the events after a gap. */
	tick(): Promise<void> {
		this.#ticked();
		this.#retryStalled();
		return this.#ask('sync');
	}

	/** The window regained focus, or the page became visible. */
	wake(): Promise<void> {
		this.#retryStalled();
		this.#woke = true;
		return this.#ask('sync');
	}

	/** After a gap or a failure, the events are read once more, on this tick or wake (F7k re-check 40). */
	#retryStalled(): void {
		if (!this.#stalled || this.#stop === null) return;
		this.#stalled = false;
		this.#want.events = true;
	}

	/** Loam's wakeup (`eventsChanged`): reads the events since the cursor, and the view again if any came. */
	eventsChanged(): Promise<void> {
		return this.#ask('events');
	}

	#ask(what: 'events' | 'sync'): Promise<void> {
		if (this.#stop === null) return Promise.resolve();
		if (what === 'sync' && !this.#environment.visible()) return Promise.resolve();
		this.#want[what] = true;
		return this.#drain();
	}

	/** Does what is asked, one read at a time, until nothing is: a request made meanwhile is done in turn. */
	#drain(): Promise<void> {
		if (this.#running) return this.#running;
		this.#running = (async () => {
			try {
				for (;;) {
					const generation = this.#generation;
					if (this.#want.start) {
						this.#want.start = false;
						await this.#begin(generation);
					} else if (this.#want.events) {
						this.#want.events = false;
						await this.#catchUp(generation);
					} else if (this.#want.sync) {
						this.#want.sync = false;
						await this.#check(generation);
					} else break;
				}
			} finally {
				this.#running = null;
			}
		})();
		return this.#running;
	}

	/** Whether work begun at `generation` is still current. */
	#current(generation: number): boolean {
		return generation === this.#generation;
	}

	async #again(generation: number, why: Why): Promise<void> {
		if (this.#current(generation)) await this.#refresh(why);
	}

	async #begin(generation: number): Promise<void> {
		this.#status = '';
		this.#statusFailed = false;
		this.#stories = null;
		this.#stalled = false;
		await Promise.all([this.#resetEvents(generation), this.#readSync(generation)]);
	}

	async #resetEvents(generation: number): Promise<void> {
		if (!this.#events) return;
		let cursor: string | null;
		try {
			const head = await this.#events.list({ limit: 1 });
			cursor = head.cursor;
			// An answer the head names is applied, so a question it settles is not kept waiting (findings 191 and 260).
			const answered = answersIn(head.events);
			if (answered.length > 0 && this.#current(generation)) this.#answered(answered);
		} catch {
			// No head read: it is read again on the next tick or wake (finding 260). A Loam without the grant served has no
			// events to follow, and the status reads still keep the view current.
			cursor = null;
		}
		if (!this.#current(generation)) return;
		this.#cursor = cursor;
		if (cursor === null) this.#stalled = true;
	}

	async #catchUp(generation: number): Promise<void> {
		if (!this.#events) return;
		if (this.#cursor === null) {
			await this.#resetEvents(generation);
			await this.#again(generation, 'full');
			return;
		}
		let cursor = this.#cursor;
		let seen = 0;
		let gap = false;
		const visited = new Set<string>();
		try {
			for (let page = 0; page < MOST_PAGES; page++) {
				visited.add(cursor);
				const read = await this.#events.list({ since: cursor, kinds: KINDS, limit: PAGE });
				if (!this.#current(generation)) return;
				const answered = answersIn(read.events);
				if (answered.length > 0) this.#answered(answered);
				seen += read.events.length;
				// More to read from a cursor that did not move or was visited, or a page not full, or the page cap: a gap.
				const stuck = visited.has(read.cursor) || read.events.length < PAGE;
				cursor = read.cursor;
				if (!read.hasMore) break;
				if (stuck || page === MOST_PAGES - 1) {
					gap = true;
					break;
				}
			}
		} catch (error) {
			if (!this.#current(generation)) return;
			const code = codeOf(error);
			// A reset reads the head; a passing failure keeps the cursor reached, read on from on the next tick or wake.
			if (code === 'EVENT_CURSOR_EXPIRED' || code === 'EVENT_CURSOR_INVALID')
				await this.#resetEvents(generation);
			else {
				this.#cursor = cursor;
				this.#stalled = true;
			}
			await this.#again(generation, 'full');
			return;
		}
		this.#cursor = cursor;
		if (gap) {
			this.#stalled = true;
			await this.#again(generation, 'full');
		} else if (seen > 0) await this.#again(generation, 'events');
	}

	/** Reads the status and the stories' changes, and remembers them. Says whether either moved. */
	async #readSync(generation: number): Promise<boolean> {
		const input: Record<string, unknown> = {};
		if (this.#stories !== null) input.cursor = this.#stories;
		const [status, stories] = await Promise.all([
			this.#client.call<StatusShape>('mail-status', {}),
			this.#client.call<{ changes: unknown[]; nextCursor: string; reset?: boolean }>(
				'mail-story-changes',
				input
			),
		]);
		if (!this.#current(generation)) return false;
		let moved = false;
		if (status.success && status.data) {
			const now = fingerprintOf(status.data);
			moved = (this.#status !== '' && now !== this.#status) || this.#statusFailed;
			this.#status = now;
			this.#statusFailed = false;
		} else {
			this.#statusFailed = true;
		}
		if (stories.success && stories.data) {
			if (this.#stories !== null && (stories.data.reset || stories.data.changes.length > 0))
				moved = true;
			this.#stories = stories.data.nextCursor;
		}
		return moved;
	}

	async #check(generation: number): Promise<void> {
		const woke = this.#woke;
		this.#woke = false;
		const moved = await this.#readSync(generation);
		if (moved || (woke && this.#wakes()) || this.#outstanding())
			await this.#again(generation, 'sync');
	}
}
