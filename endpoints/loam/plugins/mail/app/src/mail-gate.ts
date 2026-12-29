/**
 * @fileoverview The one gate between the views that hold writing (V2, V8 and V9) and Loam while the Mail element is out
 * of the page (#4338, review pass 11, findings 85, 90 and 91). Those views stay whole across a disconnect, with what runs
 * on their writing, so a continuation of theirs may still reach for Mail after the person left it. Here, not in each
 * continuation, it is decided what may go:
 *
 * - A read asked for while detached does not start. It is parked, and starts once the element is back, so the view
 *   reads again on reconnect through its own continuation, whose checks drop an answer something newer replaced. The
 *   same read parked twice, as the follow-up schedule's, goes once. An element never put back sends none of them.
 *   Its answer is dated by when it went, not when it was asked (`dispatchedAt`): every caller of it is told that time,
 *   so a read parked across a delivery never says the set stood so before it (review pass 12, finding 93).
 * - A write already in flight is Mail's: it finishes and its answer applies as before.
 * - No write starts while detached: it is refused before it reaches Loam, as nothing written (`DETACHED`), so no held
 *   send is asked out of the page (finding 57).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { MailClient } from './reply.js';

/** The code of a write refused because the element was out of the page: nothing of it reached Mail. */
export const DETACHED = 'MAIL_NOT_IN_PAGE';

/**
 * The commands V2, V8 and V9 call that only read. Any other is a write, refused while detached. `mail-attachment-open` is
 * left out though it reads: a file the person was saving when they left Mail is not asked about once they are back.
 */
const READS: ReadonlySet<string> = new Set([
	'confirmation-get',
	'mail-account-list',
	'mail-draft-list',
	'mail-draft-show',
	'mail-message-open',
	'mail-message-render',
	'mail-record-list',
	'mail-replyset-list',
	'mail-replyset-part-preview',
	'mail-replyset-show',
	'mail-status',
	'mail-thread-open',
]);

/** When each answer to a parked read was sent for: its own copy per call made, so no other answer is dated by it. */
const dispatched = new WeakMap<object, number>();

/**
 * When the call `result` answers was sent to Mail, by the gate's clock, for a read parked while detached; undefined for
 * any other answer, which went when it was asked (#4338, finding 93).
 */
export function dispatchedAt(result: unknown): number | undefined {
	return typeof result === 'object' && result !== null ? dispatched.get(result) : undefined;
}

/** A read parked while detached: every caller that asked it, answered by the one call made on reconnect. */
interface Parked {
	name: string;
	input: unknown;
	waiters: Array<{
		resolve: (result: CommandResult<unknown>) => void;
		reject: (cause: unknown) => void;
	}>;
}

/** The client V2, V8 and V9 call Mail through: as `client` while attached, and gated while detached. */
export class MailGate implements MailClient {
	readonly #client: MailClient;
	readonly #now: () => number;
	#attached = true;
	readonly #parked = new Map<string, Parked>();

	constructor(client: MailClient, now: () => number = Date.now) {
		this.#client = client;
		this.#now = now;
	}

	/** Whether the element is in the page. */
	get attached(): boolean {
		return this.#attached;
	}

	call<T = unknown>(name: string, input?: unknown): Promise<CommandResult<T>> {
		if (this.#attached) return this.#client.call<T>(name, input);
		if (!READS.has(name))
			return Promise.resolve({
				success: false,
				error: {
					code: DETACHED,
					message: 'Mail was closed before this began, so nothing was done',
				},
			} as CommandResult<T>);
		const key = `${name}\u0000${JSON.stringify(input ?? null)}`;
		const parked = this.#parked.get(key) ?? { name, input, waiters: [] };
		this.#parked.set(key, parked);
		return new Promise<CommandResult<T>>((resolve, reject) => {
			parked.waiters.push({
				resolve: resolve as (result: CommandResult<unknown>) => void,
				reject,
			});
		});
	}

	/** The element left the page: no read starts and no write begins until `attach`. */
	detach(): void {
		this.#attached = false;
	}

	/** The element is back: each read parked meanwhile starts now, once, its answer dated by now (finding 93). */
	attach(): void {
		this.#attached = true;
		const parked = [...this.#parked.values()];
		this.#parked.clear();
		for (const { name, input, waiters } of parked) {
			const at = this.#now();
			this.#client.call(name, input).then(
				(answer) => {
					const result = { ...answer };
					dispatched.set(result, at);
					for (const waiter of waiters) waiter.resolve(result);
				},
				(cause: unknown) => {
					for (const waiter of waiters) waiter.reject(cause);
				}
			);
		}
	}
}
