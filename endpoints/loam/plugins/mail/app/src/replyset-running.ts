/**
 * @fileoverview V9's actions running (step F7k; the contract in `replyset-sending.ts`): each by the set it began on, as
 * only that set's editor is busy (#4466, finding 322), and the set it writes to, captured as its write begins, or null
 * once it only reads, which neither changes nor keeps the writing: a preview's read (#4338, findings 25 and 33), or the
 * reads after a write (findings 32, 42, 88). Kept for each action, as two sets' actions may run at once, and let go with
 * it, even when its call throws. Also asks Loam once which inbox questions this V9's app raised still wait (#4358).
 */

import type { MailClient } from './reply.js';
import { waitingIn } from './replyset-checks.js';
import type { Question, ReplySetSending } from './replyset-sending.js';

/** The actions V9 runs, for one V9. */
export class RunningActions {
	readonly #running = new Map<number, { on: number; writes: number | null }>();

	/** `action` began on the set `on`, writing to `writes` or (null) only reading. */
	start(action: number, on: number, writes: number | null): void {
		this.#running.set(action, { on, writes });
	}

	/** `action`'s write returned: what it does now only reads, so it no longer keeps the writing (32, 42, 88). */
	readsOnly(action: number): void {
		const running = this.#running.get(action);
		if (running) running.writes = null;
	}

	/** `action` ended, whether its call answered or threw. */
	end(action: number): void {
		this.#running.delete(action);
	}

	/** Whether `action` is still tracked as running. */
	has(action: number): boolean {
		return this.#running.has(action);
	}

	/** Whether an action begun on `replyset` still runs. */
	on(replyset: number): boolean {
		for (const { on } of this.#running.values()) if (on === replyset) return true;
		return false;
	}

	/** `replyset` when a running action writes to it, else null. */
	writing(replyset: number | null): number | null {
		for (const { writes } of this.#running.values())
			if (writes !== null && writes === replyset) return writes;
		return null;
	}
}

/**
 * Whether Loam has told this V9 which of its inbox questions still wait (#4358): asked once a set is first opened, and
 * again on the next opening or refresh while no answer it could use came back.
 */
export class Recovery {
	#state: 'none' | 'asking' | 'done' = 'none';
	readonly #client: MailClient;
	readonly #sending: ReplySetSending;
	readonly #changed: () => void;

	constructor(client: MailClient, sending: ReplySetSending, changed: () => void) {
		this.#client = client;
		this.#sending = sending;
		this.#changed = changed;
	}

	/** Whether a set in `state`, as the newest accepted read shows it, may hold a send Loam has not yet listed. */
	mayWait(state: string | null): boolean {
		return (state === 'open' || state === 'partial') && this.#state !== 'done';
	}

	/**
	 * Finds the inbox questions this V9's app raised for part sends that still wait (`confirmation-list`): after a reload
	 * V9 holds none, so without them it would offer no Cancel and no warning beside Save. Each is kept as one V9 raised
	 * (the contract, 5 and 6), by its own set and copy, whatever is open when Loam answers; the engine stays the guard. A
	 * failed or unusable answer recovers nothing and is asked again later; the set's own read never waits for it. Not
	 * asked while one is under way or once Loam has answered; otherwise the element is told whatever came back.
	 */
	async ask(): Promise<void> {
		if (this.#state !== 'none') return;
		this.#state = 'asking';
		let found: Question[] | null = null;
		try {
			const listed = await this.#client.call<unknown>('confirmation-list', {});
			found = listed.success ? waitingIn(listed.data) : null;
		} catch {
			found = null;
		}
		this.#state = found === null ? 'none' : 'done';
		for (const question of found ?? []) this.#sending.recover(question);
		this.#changed();
	}
}
