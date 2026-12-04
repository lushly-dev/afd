/**
 * @fileoverview How the app learns that what it shows changed (the app's amendment, M45; Loam's phase 5, 9.2). Two
 * paths: Loam's `events` grant for changes made through Loam (the copilot's, another app's, a confirmation answered
 * in the inbox), which project `mount-mutated` and `confirmation-answered` for the mail instance; and, for what the
 * engine's own sync brought, which Loam never journals, a read of `mail-status` and `mail-story-changes` when a view
 * opens, when the window regains focus, and every 60 seconds while the view is visible. Either path asks the view to
 * read itself again; `EVENT_CURSOR_EXPIRED` resets the events' cursor and asks for a full read.
 */

import type { EventsV1 } from '@lushly-dev/loam-sdk';
import type { MailClient } from './reply.js';

/** How often a visible view reads the engine's status, in milliseconds. */
export const POLL_MS = 60_000;

/** The event kinds that say the mail instance changed through Loam. */
export const KINDS = ['mount-mutated', 'confirmation-answered'];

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
	#cursor: string | null = null;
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
	}) {
		this.#client = options.client;
		this.#events = options.events;
		this.#environment = options.environment;
		this.#refresh = options.refresh;
		this.#outstanding = options.outstanding ?? (() => false);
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

	/** The 60-second tick: reads the engine's status while the view is visible. */
	tick(): Promise<void> {
		return this.#ask('sync');
	}

	/** The window regained focus, or the page became visible. */
	wake(): Promise<void> {
		return this.#ask('sync');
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
		await Promise.all([this.#resetEvents(generation), this.#readSync(generation)]);
	}

	async #resetEvents(generation: number): Promise<void> {
		if (!this.#events) return;
		let cursor: string | null;
		try {
			cursor = (await this.#events.list({ limit: 1 })).cursor;
		} catch {
			// No events to follow (a Loam without the grant served): the status reads still keep the view current.
			cursor = null;
		}
		if (this.#current(generation)) this.#cursor = cursor;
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
		try {
			for (let page = 0; page < 20; page++) {
				const read = await this.#events.list({ since: cursor, kinds: KINDS, limit: 200 });
				cursor = read.cursor;
				seen += read.events.length;
				if (!read.hasMore) break;
			}
		} catch (error) {
			if (codeOf(error) === 'EVENT_CURSOR_EXPIRED' || codeOf(error) === 'EVENT_CURSOR_INVALID') {
				await this.#resetEvents(generation);
				await this.#again(generation, 'full');
			}
			return;
		}
		if (!this.#current(generation)) return;
		this.#cursor = cursor;
		if (seen > 0) await this.#again(generation, 'events');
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
		const moved = await this.#readSync(generation);
		if (moved || this.#outstanding()) await this.#again(generation, 'sync');
	}
}
