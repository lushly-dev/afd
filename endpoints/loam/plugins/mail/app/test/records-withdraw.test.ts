/**
 * V2 record withdrawal (the app's amendment, job 11; step F7e): withdrawing an active record beside a message
 * (`mail-record-withdraw`), handling `FORBIDDEN` (records stay with their proposer, Q3 (b)) without showing the
 * engine's suggestion, re-reading on `RECORD_NOT_FOUND` / `INVALID_INPUT`, and guarding concurrent or stale calls.
 */

import { describe, expect, it } from 'vitest';
import { Reading } from '../src/reading.js';
import { failed, ok, scripted } from './scripted.js';

const THREAD_MESSAGES = [
	{
		message: 8,
		date: 100,
		account: 1,
		class: 'known',
		content: {
			trust: 'content',
			sender: { name: 'Bea', address: 'bea@example.com' },
			subject: 'Invoice question',
			snippet: 'Can you send the invoice?',
		},
	},
];

const ACTIVE_RECORD = {
	record: 4,
	message: 8,
	type: 'request',
	state: 'active',
	proposer: { kind: 'agent', token: 'tok_1', name: 'copilot' },
	content: {
		trust: 'content',
		fields: { summary: 'Send the invoice' },
		passages: ['Can you send the invoice?'],
	},
};

describe('V2: withdrawing a record beside a message (job 11)', () => {
	it('calls mail-record-withdraw and removes the record on success', async () => {
		const { client, named } = scripted({
			'mail-record-list': [ok({ records: [ACTIVE_RECORD], nextCursor: null })],
			'mail-message-open': [
				ok({ message: 8, thread: 8, nextFrom: null, content: { trust: 'content', text: 'Hi' } }),
			],
			'mail-record-withdraw': [ok({ record: 4, state: 'withdrawn' })],
		});

		const reading = new Reading(client);
		await reading.open(8, THREAD_MESSAGES);
		expect(reading.messages[0]?.records.map((r) => r.record)).toEqual([4]);

		await reading.withdrawRecord(4);
		expect(named('mail-record-withdraw').map((c) => c.input)).toEqual([{ record: 4 }]);
		expect(reading.messages[0]?.records).toEqual([]);
	});

	it('keeps another agent’s record on FORBIDDEN with section 8 words and no engine suggestion', async () => {
		const { client } = scripted({
			'mail-record-list': [ok({ records: [ACTIVE_RECORD], nextCursor: null })],
			'mail-message-open': [
				ok({ message: 8, thread: 8, nextFrom: null, content: { trust: 'content', text: 'Hi' } }),
			],
			'mail-record-withdraw': [
				failed('FORBIDDEN', 'not proposer', { suggestion: 'Withdraw at the terminal' }),
			],
		});

		const reading = new Reading(client);
		await reading.open(8, THREAD_MESSAGES);
		await reading.withdrawRecord(4);

		expect(reading.messages[0]?.records).toHaveLength(1);
		expect(reading.messages[0]?.records[0]?.withdrawing).toBe(false);
		expect(reading.messages[0]?.records[0]?.note).toBe(
			'Only the agent that proposed this, or you at the terminal, can remove it'
		);
	});

	it('re-reads records on RECORD_NOT_FOUND or INVALID_INPUT', async () => {
		const { client, named } = scripted({
			'mail-record-list': [
				ok({ records: [ACTIVE_RECORD], nextCursor: null }),
				ok({ records: [], nextCursor: null }),
			],
			'mail-message-open': [
				ok({ message: 8, thread: 8, nextFrom: null, content: { trust: 'content', text: 'Hi' } }),
			],
			'mail-record-withdraw': [failed('INVALID_INPUT', 'already withdrawn')],
		});

		const reading = new Reading(client);
		await reading.open(8, THREAD_MESSAGES);
		await reading.withdrawRecord(4);

		expect(named('mail-record-list')).toHaveLength(2);
		expect(reading.messages[0]?.records).toEqual([]);
	});

	it('ignores duplicate clicks while withdrawing and drops stale completions after close', async () => {
		const hold = Promise.withResolvers<ReturnType<typeof ok>>();
		let withdrawCalls = 0;
		const { client: baseClient } = scripted({
			'mail-record-list': [ok({ records: [ACTIVE_RECORD], nextCursor: null })],
			'mail-message-open': [
				ok({ message: 8, thread: 8, nextFrom: null, content: { trust: 'content', text: 'Hi' } }),
			],
		});
		const client = {
			call: <T = unknown>(command: string, input?: Record<string, unknown>) => {
				if (command === 'mail-record-withdraw') {
					withdrawCalls++;
					return hold.promise as ReturnType<typeof baseClient.call<T>>;
				}
				return baseClient.call<T>(command, input);
			},
		};

		const reading = new Reading(client);
		await reading.open(8, THREAD_MESSAGES);
		const first = reading.withdrawRecord(4);
		const second = reading.withdrawRecord(4);
		expect(withdrawCalls).toBe(1);

		reading.close();
		hold.resolve(ok({ record: 4, state: 'withdrawn' }));
		await Promise.all([first, second]);
		expect(reading.messages).toEqual([]);
	});
});
