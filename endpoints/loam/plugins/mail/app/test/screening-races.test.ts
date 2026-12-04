/**
 * V4's actions against time and the person's moves (the app's amendment, 5.3; step F7g, its review): no confirmation is
 * raised for a preview V4 no longer shows; each batch whose answer waits is kept until it settles, however many are
 * asked meanwhile; a pick is sent only for a sender V4 still shows; and a batch already asked keeps its outcome when V4
 * is left and reopened.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ScreeningView } from '../src/screening.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const DIGEST = 'D'.repeat(43);
const person = (sender: number) => ({
	trust: 'content',
	name: `P${sender}`,
	address: `p${sender}@x.org`,
});

/** An answer the test releases when it chooses. */
function held() {
	let release: (result: CommandResult<unknown>) => void = () => {};
	const promise = new Promise<CommandResult<unknown>>((resolve) => {
		release = resolve;
	});
	return { answer: (() => promise) as unknown as Answer, release };
}

const preview = (input: Record<string, unknown>) =>
	ok({
		decisions: (input.decisions as Array<{ sender: number; decision: string }>).map((each) => ({
			...each,
			current: 'undecided',
			changes: 1,
			written: 0,
			content: person(each.sender),
		})),
		digest: DIGEST,
	});

const decided = (input: Record<string, unknown>) =>
	ok({
		decisions: (input.decisions as Array<{ sender: number; decision: string }>).map((each) => ({
			...each,
			previous: 'undecided',
			changed: 1,
		})),
		changed: 1,
	});

function world(waiting: number[][], answers: Record<string, Answer[]> = {}) {
	return scripted({
		'mail-sender-list': waiting.map((senders) =>
			ok({ senders: senders.map((sender) => ({ sender })), nextCursor: null })
		),
		'mail-sender-show': [
			(input) =>
				ok({ sender: input.sender, content: person(input.sender as number), suggestions: [] }),
		],
		'mail-status': [ok(statusOf([1, 1]))],
		'mail-message-list': [ok({ messages: [], nextCursor: null })],
		'mail-sender-screen-batch-show': [preview],
		'mail-sender-screen-batch': [decided],
		...answers,
	});
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('V4 against time', () => {
	it('leaving V4 while its preview is read raises no confirmation, and nothing is decided', async () => {
		const slow = held();
		const { client, named } = world([[1]], { 'mail-sender-screen-batch-show': [slow.answer] });
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		const deciding = view.decide();
		await tick();
		view.close();
		slow.release(preview({ decisions: [{ sender: 1, decision: 'in' }] }));
		await deciding;
		expect(named('mail-sender-screen-batch')).toEqual([]);
		expect(view.acting).toBe(false);
		expect(view.preview).toEqual([]);
	});

	it('keeps each batch whose answer waits in the inbox, and reads every one until it settles', async () => {
		const { client, named } = world([[1, 2]], {
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-1' } }),
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-2' } }),
			],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		view.choose(2, 'out');
		await view.decide();
		await view.refresh();
		expect(named('confirmation-get').map((call) => call.input.notification)).toEqual([
			'n-1',
			'n-2',
		]);
		expect(view.senders.map((row) => [row.sender, row.asked])).toEqual([
			[1, true],
			[2, true],
		]);
	});

	it('sends a pick only for a sender V4 still shows: one that left the queue is dropped on reopening', async () => {
		const { client, named } = world([[1, 2], [2]]);
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		view.close();
		await view.open();
		expect(view.chosen).toBe(0);
		view.choose(2, 'in');
		await view.decide();
		expect(named('mail-sender-screen-batch')[0]?.input.decisions).toEqual([
			{ sender: 2, decision: 'in' },
		]);
	});

	it('a batch already asked keeps its outcome when V4 is left, shows it on reopening, and frees Decide', async () => {
		const slow = held();
		const { client } = world([[1]], { 'mail-sender-screen-batch': [slow.answer] });
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		const deciding = view.decide();
		await tick();
		await tick();
		expect(view.outcome).toBe('Confirm it in Loam to decide');
		view.close();
		// Still out: V4 stays busy, so nothing else is asked meanwhile.
		expect(view.acting).toBe(true);
		slow.release(decided({ decisions: [{ sender: 1, decision: 'in' }] }));
		await deciding;
		expect(view.acting).toBe(false);
		await view.open();
		expect(view.outcome).toBe('Decided on 1 sender; 1 held message changed class');
		expect(view.decided).toEqual([
			'P1 <p1@x.org>: was undecided, now screened in · 1 message changed class',
		]);
		expect(view.chosen).toBe(0);
	});
});
