/**
 * Review regression (F7e): an in-flight `Reading.update()` `mail-record-list` started before `withdrawRecord()` must
 * not overwrite `view.records` and resurrect the withdrawn record when it resolves afterward.
 */

import { describe, expect, it } from 'vitest';
import { Reading } from '../src/reading.js';
import { ok, scripted } from './scripted.js';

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

describe('Reading: withdrawRecord vs in-flight update() record list', () => {
	it('drops stale mail-record-list results started before withdrawRecord so the withdrawn record stays gone', async () => {
		const slowRecordList = Promise.withResolvers<ReturnType<typeof ok>>();
		let recordCalls = 0;
		const { client: base } = scripted({
			'mail-message-open': [
				ok({ message: 8, thread: 8, nextFrom: null, content: { trust: 'content', text: 'Hi' } }),
			],
			'mail-record-withdraw': [ok({ record: 4, state: 'withdrawn' })],
		});
		const client = {
			call: <T = unknown>(command: string, input?: Record<string, unknown>) => {
				if (command === 'mail-record-list') {
					recordCalls++;
					if (recordCalls === 2) return slowRecordList.promise as ReturnType<typeof base.call<T>>;
					return Promise.resolve(ok({ records: [ACTIVE_RECORD], nextCursor: null })) as ReturnType<
						typeof base.call<T>
					>;
				}
				return base.call<T>(command, input);
			},
		};

		const reading = new Reading(client);
		await reading.open(8, THREAD_MESSAGES);
		expect(reading.messages[0]?.records.map((r) => r.record)).toEqual([4]);

		// Start an update() whose mail-record-list stalls while still carrying record 4.
		const updating = reading.update(8, THREAD_MESSAGES);
		await reading.withdrawRecord(4);
		expect(reading.messages[0]?.records).toEqual([]);

		// The older update's record list resolves afterward; record 4 must NOT reappear.
		slowRecordList.resolve(ok({ records: [ACTIVE_RECORD], nextCursor: null }));
		await updating;
		expect(reading.messages[0]?.records).toEqual([]);
	});
});
