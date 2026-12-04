/**
 * @fileoverview Snoozing a thread from V2 (the app's amendment, section 4; job 8; step F7i), apart from its element so
 * a test can drive it with a scripted client and a clock. `mail-thread-snooze` takes the thread and an absolute time
 * within the next year: the person picks a day, and the thread comes back at 8 in the morning that day, or as soon as
 * someone writes in it. Without a time the snooze ends. The thread leaves the inbox and its mailboxes' lists until
 * then, and shows in the mailbox's snoozed list (`mailbox/<id>/snoozed`, V1). A day outside the year is refused here,
 * before any call, in the person's words.
 */

import { type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';
import { dateOf } from './text.js';

/** The furthest ahead a thread may be snoozed, as the engine allows it: a year (`MOST_SNOOZE` in `drafts.rs`). */
export const MOST_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;
/** The hour of the day a snoozed thread comes back. */
export const BACK_AT_HOUR = 8;

/** A day as a date field gives it, `YYYY-MM-DD`, in the person's own time zone. */
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The time a thread snoozed until `day` comes back, or why that day cannot be picked. */
export function untilOf(day: string, now: number): number | Explained {
	const found = DAY.exec(day.trim());
	const refuse = (text: string): Explained => ({ code: 'NOT_A_DAY', text, offer: 'none' });
	if (!found) return refuse('Pick the day it comes back');
	const at = new Date(
		Number(found[1]),
		Number(found[2]) - 1,
		Number(found[3]),
		BACK_AT_HOUR,
		0,
		0,
		0
	);
	if (Number.isNaN(at.getTime()) || at.getDate() !== Number(found[3]))
		return refuse('Pick the day it comes back');
	const until = at.getTime();
	if (until <= now) return refuse('Pick a day after today');
	if (until > now + MOST_SNOOZE_MS) return refuse('Pick a day within the next year');
	return until;
}

/** A date field's value for a time: `YYYY-MM-DD` in the person's own time zone. */
export function dayOf(ms: number): string {
	const at = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** V2's snooze: its state and its two actions, for the thread on screen. */
export class Snoozing {
	readonly #client: MailClient;
	readonly #changed: () => void;
	readonly #now: () => number;
	/** Told when a snooze takes, so the open lists are read again once the thread comes back. */
	readonly #snoozed: (until: number) => void;
	/** The thread shown: an answer for another thread is dropped. */
	#thread: number | null = null;
	#action = 0;

	acting = false;
	/** What the last snooze did, in the person's words. */
	note = '';
	/** True once a snooze holds the thread, so the view offers to end it. */
	snoozed = false;
	notice: Explained | null = null;

	constructor(
		client: MailClient,
		changed: () => void = () => {},
		now: () => number = Date.now,
		snoozed: (until: number) => void = () => {}
	) {
		this.#client = client;
		this.#changed = changed;
		this.#now = now;
		this.#snoozed = snoozed;
	}

	/** The days a date field may offer: tomorrow to a year from now. */
	get range(): { min: string; max: string } {
		const now = this.#now();
		return {
			min: dayOf(now + 24 * 60 * 60 * 1000),
			max: dayOf(now + MOST_SNOOZE_MS - 24 * 60 * 60 * 1000),
		};
	}

	/** The thread on screen; a new one starts with nothing said. */
	show(thread: number | null): void {
		if (thread === this.#thread) return;
		this.#thread = thread;
		this.note = '';
		this.snoozed = false;
		this.notice = null;
		this.#changed();
	}

	/** Snoozes the thread on screen until 8 in the morning of `day`, refusing a day outside the year before any call. */
	async snooze(day: string): Promise<void> {
		const thread = this.#thread;
		if (thread === null || this.acting) return;
		const until = untilOf(day, this.#now());
		if (typeof until !== 'number') {
			this.notice = until;
			this.#changed();
			return;
		}
		await this.#call(
			thread,
			{ thread, until },
			(shown) =>
				`Snoozed until ${dateOf(shown)}. It leaves your lists until then, or until someone writes in it`
		);
	}

	/** Ends the thread's snooze: it is back in its lists now. */
	async end(): Promise<void> {
		const thread = this.#thread;
		if (thread === null || this.acting) return;
		await this.#call(thread, { thread }, (_, previous) =>
			previous === null ? 'It was not snoozed' : 'Its snooze ended: it is back in your lists'
		);
	}

	async #call(
		thread: number,
		input: Record<string, unknown>,
		words: (until: number | null, previous: number | null) => string
	): Promise<void> {
		const action = ++this.#action;
		this.acting = true;
		this.notice = null;
		this.#changed();
		try {
			const result = await this.#client.call<{ until: number | null; previous: number | null }>(
				'mail-thread-snooze',
				input
			);
			// The snooze took whatever is shown now: the lists learn when it comes back.
			if (result.success && typeof result.data?.until === 'number')
				this.#snoozed(result.data.until);
			if (thread !== this.#thread) return;
			if (!result.success || !result.data) {
				this.notice = explain(result, 'change');
				return;
			}
			const until = result.data.until ?? null;
			this.snoozed = until !== null;
			this.note = words(until, result.data.previous ?? null);
		} finally {
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}
}
