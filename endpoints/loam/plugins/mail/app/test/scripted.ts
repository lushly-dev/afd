/** A scripted client standing in for the mounted `mail` instance, shared by the views' tests. */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { MailClient } from '../src/reply.js';

export type Answer =
	| CommandResult<unknown>
	| ((input: Record<string, unknown>) => CommandResult<unknown>);

/**
 * What Loam answers when a test scripts nothing else: `confirmation-list` lists no question waiting (#4358), as for an
 * app that raised none.
 */
const DEFAULTS: Record<string, Answer[]> = {
	'confirmation-list': [{ success: true, data: { confirmations: [] } }],
};

/** A client that answers each command from a queue (its last answer repeats), or a function, and records calls. */
export function scripted(answers: Record<string, Answer[]>) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const client: MailClient = {
		async call<T>(name: string, input?: unknown) {
			const given = (input ?? {}) as Record<string, unknown>;
			calls.push({ name, input: given });
			const queue = answers[name] ?? DEFAULTS[name];
			const next = queue && queue.length > 1 ? queue.shift() : queue?.[0];
			if (!next) throw new Error(`no answer scripted for ${name}`);
			return (typeof next === 'function' ? next(given) : next) as CommandResult<T>;
		},
	};
	return { client, calls, named: (name: string) => calls.filter((call) => call.name === name) };
}

/**
 * The view's own reads of `mail-replyset-list`, without M45's reads of Mail's count of reply-set changes from its first
 * page, one row long (`limit: 1`; F7k re-check 35, finding 229).
 */
export const listReads = (
	named: (name: string) => Array<{ name: string; input: Record<string, unknown> }>
) => named('mail-replyset-list').filter((call) => call.input.limit !== 1);

export const ok = (data: unknown): CommandResult<unknown> => ({ success: true, data });

export const failed = (
	code: string,
	message = 'No',
	extra: Record<string, unknown> = {}
): CommandResult<unknown> => ({
	success: false,
	error: { code, message, ...extra },
});

/** `mail-status` for accounts given as `[account, inbox mailbox, other mailboxes...]`. */
export function statusOf(...accounts: Array<[number, number, ...number[]]>) {
	return {
		accounts: accounts.map(([account, inbox, ...others]) => ({
			account,
			provider: 'icloud',
			synced: true,
			mailboxes: [
				{
					mailbox: inbox,
					role: 'inbox',
					state: 'synced',
					listed: 1,
					headers: 1,
					lastError: null,
					name: { text: 'INBOX', trust: 'content' },
				},
				...others.map((mailbox) => ({
					mailbox,
					role: 'none',
					state: 'synced',
					listed: 1,
					headers: 1,
					lastError: null,
					name: { text: `Box ${mailbox}`, trust: 'content' },
				})),
			],
		})),
		screening: { ready: true, queue: { senders: 0, messages: 0 } },
		operations: { proposed: 0, running: 0, stopped: 0 },
		outbound: { sending: 0, unknown: 0 },
	};
}

/** One thread of `mail-thread-list`. */
export const listed = (thread: number, lastDate: number, extra: Record<string, unknown> = {}) => ({
	thread,
	lastDate,
	messages: 1,
	unread: 0,
	attachments: 0,
	snoozedUntil: null,
	content: {
		trust: 'content',
		subject: `Thread ${thread}`,
		snippet: '…',
		lastSender: `Sender ${thread}`,
		lastSenderAddress: `sender${thread}@example.com`,
	},
	...extra,
});

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** One call a `deferred` client holds until the test answers it. */
export interface HeldCall {
	name: string;
	input: Record<string, unknown>;
	answer(result: CommandResult<unknown>): void;
}

/**
 * A client that holds every call until the test answers it, so a test decides the order in which overlapping reads
 * finish. `waiting(name)` lists the calls of a command not answered yet.
 */
export function deferred() {
	const calls: HeldCall[] = [];
	const open = new Set<HeldCall>();
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			return new Promise<CommandResult<T>>((resolve) => {
				const held: HeldCall = {
					name,
					input: (input ?? {}) as Record<string, unknown>,
					answer: (result) => {
						open.delete(held);
						resolve(result as CommandResult<T>);
					},
				};
				calls.push(held);
				open.add(held);
			});
		},
	};
	const waiting = (name: string) => [...open].filter((call) => call.name === name);
	return { client, calls, waiting };
}

/** Lets every settled promise's continuations run. */
export async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
}
