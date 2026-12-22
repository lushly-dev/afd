/**
 * @fileoverview Three calls over two days: the assistant finds Dana's order and refunds it, and
 * the next morning the bank turns the refund back. The home page of afd.dev shows what each kind
 * of log kept of them.
 */

import type { Actor, JournalEntry } from '@lushly-dev/afd-core';
import { createShop } from './shop.js';

export const ASSISTANT: Actor = { kind: 'agent', id: 'assistant', label: 'Assistant' };
const PAYMENTS: Actor = { kind: 'service', id: 'payments', label: 'Payments' };

const CALLS: Array<[at: string, actor: Actor, command: string, input: Record<string, unknown>]> = [
	['2030-03-06T10:02:10Z', ASSISTANT, 'order-find', { customer: 'Dana Reed', item: 'headphones' }],
	[
		'2030-03-06T10:05:31Z',
		ASSISTANT,
		'refund-create',
		{ orderId: 'ord-1042', reason: 'Dana said the black pair. The headband is cracked' },
	],
	['2030-03-07T09:15:02Z', PAYMENTS, 'refund-send', { id: 'ref-1' }],
];

/** Make the three calls, and return what the journal kept. */
export async function playStory(): Promise<JournalEntry[]> {
	const { registry, clock, journal } = createShop();
	for (const [at, actor, command, input] of CALLS) {
		clock.set(at);
		await registry.execute(command, input, { actor, clock });
	}
	const entries: JournalEntry[] = [];
	for await (const entry of await journal.read()) entries.push(entry);
	return entries;
}

/** The same call as a request log usually keeps it: when, who, what, and how it ended. */
export function requestLogLine({ timestamp, actor, command, result }: JournalEntry): string {
	const time = timestamp.replace(/\.\d+Z$/, 'Z');
	const end = result.success ? 'INFO  200' : `ERROR 422 ${result.error?.code}`;
	return `${time} ${end} ${command} user=${actor?.id}`;
}
