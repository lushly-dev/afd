/**
 * V6's accept path (the app's amendment, section 4 and Q1 (c); step F7g): a sender suggestion in Waiting for you is
 * accepted through the same held batch as V4, `mail-sender-screen-batch` with the suggested decision, after its
 * preview `mail-sender-screen-batch-show`, with 5.3's outcomes. A suggestion that is not in or out offers no Accept.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { WaitingView } from '../src/waiting.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const DIGEST = 'S'.repeat(43);
const NEWS = { trust: 'content', name: 'News Desk', address: 'news@example.com' };

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function heldAnswer() {
	let release: (result: CommandResult<unknown>) => void = () => {};
	const promise = new Promise<CommandResult<unknown>>((resolve) => {
		release = resolve;
	});
	return { answer: (() => promise) as unknown as Answer, release };
}

const showing = (suggestion: number) =>
	ok({
		sender: 5,
		written: 0,
		classes: { unknown: 4 },
		content: NEWS,
		suggestions: [
			{
				suggestion,
				sender: 5,
				decision: 'in',
				state: 'open',
				proposer: { kind: 'agent', name: 'triage-bot' },
			},
		],
	});

const decidedIn = ok({
	decisions: [{ sender: 5, decision: 'in', previous: 'undecided', changed: 4 }],
	changed: 4,
});

function world(decision: string, answers: Record<string, Answer[]> = {}) {
	return scripted({
		'mail-operation-list': [ok({ operations: [], nextCursor: null })],
		'mail-story-list': [ok({ stories: [], nextCursor: null })],
		'mail-sender-list': [ok({ senders: [{ sender: 5 }], nextCursor: null })],
		'mail-sender-show': [
			ok({
				sender: 5,
				written: 0,
				classes: { unknown: 4 },
				content: NEWS,
				suggestions: [
					{
						suggestion: 21,
						sender: 5,
						decision,
						state: 'open',
						proposer: { kind: 'agent', name: 'triage-bot' },
					},
				],
			}),
		],
		'mail-sender-screen-batch-show': [
			ok({
				decisions: [
					{ sender: 5, decision, current: 'undecided', changes: 4, written: 0, content: NEWS },
				],
				digest: DIGEST,
			}),
		],
		'mail-sender-screen-batch': [
			ok({ decisions: [{ sender: 5, decision, previous: 'undecided', changed: 4 }], changed: 4 }),
		],
		...answers,
	});
}

describe('V6: accepting a sender suggestion (Q1 (c))', () => {
	it('accepts through the batch with the suggested decision, after its preview, and the suggestion leaves', async () => {
		const { client, named } = world('out');
		const view = new WaitingView(client);
		await view.open();
		expect(view.suggestions[0]).toMatchObject({
			suggestion: 21,
			suggested: 'out',
			canAccept: true,
		});

		await view.acceptSuggestion(21);

		expect(named('mail-sender-screen-batch-show')[0]?.input).toEqual({
			decisions: [{ sender: 5, decision: 'out' }],
		});
		expect(named('mail-sender-screen-batch')[0]?.input).toEqual({
			decisions: [{ sender: 5, decision: 'out' }],
			digest: DIGEST,
		});
		expect(view.suggestions).toEqual([]);
		expect(view.outcome).toBe(
			'Accepted: News Desk <news@example.com>: was undecided, now blocked · 4 messages changed class'
		);
		expect(view.acting).toBe(false);
		// Never the terminal's command, and never Q1 (b)'s.
		expect(named('mail-sender-screen')).toEqual([]);
		expect(named('mail-sender-accept')).toEqual([]);
	});

	it('a decline leaves the suggestion waiting, said on its row', async () => {
		const { client } = world('in', {
			'mail-sender-screen-batch': [failed('CONFIRMATION_DECLINED', 'Declined')],
		});
		const view = new WaitingView(client);
		await view.open();
		await view.acceptSuggestion(21);
		expect(view.suggestions[0]).toMatchObject({
			suggestion: 21,
			acting: false,
			note: 'Nothing was decided',
		});
	});

	it('an answer waiting in the inbox is read with confirmation-get when V6 reads again, even after it is reopened', async () => {
		const { client, named } = world('in', {
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-9' } }),
			],
			'confirmation-get': [
				ok({ state: 'pending' }),
				ok({
					state: 'confirmed',
					result: ok({
						decisions: [{ sender: 5, decision: 'in', previous: 'undecided', changed: 4 }],
						changed: 4,
					}),
				}),
			],
		});
		const view = new WaitingView(client);
		await view.open();
		await view.acceptSuggestion(21);
		expect(view.suggestions[0]).toMatchObject({
			notification: 'n-9',
			note: 'Waiting for your answer in the inbox',
		});

		await view.refresh();
		expect(named('confirmation-get')[0]?.input).toEqual({ notification: 'n-9' });
		expect(view.suggestions[0]?.note).toBe('Waiting for your answer in the inbox');

		view.close();
		await view.open();
		expect(view.outcome).toBe(
			'Accepted: News Desk <news@example.com>: was undecided, now screened in · 4 messages changed class'
		);
		await view.refresh();
		expect(named('confirmation-get')).toHaveLength(2);
	});

	it('a changed preview is read again and said, and nothing is decided', async () => {
		const { client, named } = world('in', {
			'mail-sender-screen-batch': [failed('PREVIEW_CHANGED', 'Changed')],
		});
		const view = new WaitingView(client);
		await view.open();
		await view.acceptSuggestion(21);
		expect(named('mail-sender-screen-batch-show')).toHaveLength(2);
		expect(view.suggestions[0]?.note).toBe('This changed since you looked');
		expect(view.suggestions[0]?.preview).toEqual([
			'News Desk <news@example.com> · Screen in (now undecided) · 4 held messages change class · never written to',
		]);
	});

	it('offers no Accept for a suggestion that is not in or out, and calls nothing for it', async () => {
		const { client, named } = world('mine');
		const view = new WaitingView(client);
		await view.open();
		expect(view.suggestions[0]?.canAccept).toBe(false);
		await view.acceptSuggestion(21);
		expect(named('mail-sender-screen-batch-show')).toEqual([]);
		expect(named('mail-sender-screen-batch')).toEqual([]);
	});

	it("shows the batch's preview on the suggestion before Loam asks, as 5.3 asks", async () => {
		let release: (result: CommandResult<unknown>) => void = () => {};
		const asked = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client } = world('in', {
			'mail-sender-screen-batch': [(() => asked) as unknown as Answer],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(view.suggestions[0]?.preview).toEqual([
			'News Desk <news@example.com> · Screen in (now undecided) · 4 held messages change class · never written to',
		]);
		expect(view.suggestions[0]?.note).toBe('Confirm it in Loam to decide');
		release(failed('CONFIRMATION_DECLINED', 'Declined'));
		await accepting;
	});

	it('accepting closes every open suggestion on the sender, so an opposite one offers no Accept', async () => {
		const { client } = world('in', {
			'mail-sender-show': [
				ok({
					sender: 5,
					written: 0,
					content: NEWS,
					suggestions: [
						{
							suggestion: 21,
							sender: 5,
							decision: 'in',
							state: 'open',
							proposer: { kind: 'agent', name: 'a' },
						},
						{
							suggestion: 22,
							sender: 5,
							decision: 'out',
							state: 'open',
							proposer: { kind: 'agent', name: 'b' },
						},
					],
				}),
			],
		});
		const view = new WaitingView(client);
		await view.open();
		expect(view.suggestions.map((each) => each.suggestion)).toEqual([21, 22]);
		await view.acceptSuggestion(21);
		expect(view.suggestions).toEqual([]);
	});

	it('leaving V6 while the preview is read raises no confirmation', async () => {
		let release: (result: CommandResult<unknown>) => void = () => {};
		const slow = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client, named } = world('in', {
			'mail-sender-screen-batch-show': [(() => slow) as unknown as Answer],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await new Promise((resolve) => setTimeout(resolve, 0));
		view.close();
		release(
			ok({
				decisions: [
					{
						sender: 5,
						decision: 'in',
						current: 'undecided',
						changes: 4,
						written: 0,
						content: NEWS,
					},
				],
				digest: DIGEST,
			})
		);
		await accepting;
		expect(named('mail-sender-screen-batch')).toEqual([]);
	});

	it('an Accept whose answer waits in the inbox is not asked again, and its answer is still read after Dismiss', async () => {
		const { client, named } = world('in', {
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-7' } }),
			],
			'mail-sender-dismiss': [ok({ suggestion: 21, state: 'dismissed' })],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client);
		await view.open();
		await view.acceptSuggestion(21);
		await view.acceptSuggestion(21);
		expect(named('mail-sender-screen-batch-show')).toHaveLength(1);
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		await view.dismissSuggestion(21);
		await view.refresh();
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n-7' }]);
	});

	it('an Accept whose held call is out when V6 is left keeps V6 busy, and its inbox answer is read on reopening', async () => {
		let release: (result: CommandResult<unknown>) => void = () => {};
		const asked = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client, named } = world('in', {
			'mail-sender-screen-batch': [(() => asked) as unknown as Answer],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		view.close();
		await view.open();
		expect(view.acting).toBe(true);
		await view.acceptSuggestion(21);
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		release(failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-8' } }));
		await accepting;
		expect(view.acting).toBe(false);
		await view.refresh();
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n-8' }]);
		expect(view.suggestions[0]?.notification).toBe('n-8');
	});

	it('an Accept waiting for its answer refuses and disables Accept on every suggestion on that sender', async () => {
		const { client, named } = world('in', {
			'mail-sender-show': [
				ok({
					sender: 5,
					written: 0,
					content: NEWS,
					suggestions: [
						{
							suggestion: 21,
							sender: 5,
							decision: 'in',
							state: 'open',
							proposer: { kind: 'agent', name: 'a' },
						},
						{
							suggestion: 22,
							sender: 5,
							decision: 'out',
							state: 'open',
							proposer: { kind: 'agent', name: 'b' },
						},
					],
				}),
			],
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-9' } }),
			],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client);
		await view.open();
		await view.acceptSuggestion(21);
		expect(view.suggestions.find((each) => each.suggestion === 22)?.canAccept).toBe(false);
		await view.acceptSuggestion(22);
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		await view.refresh();
		expect(view.suggestions.find((each) => each.suggestion === 22)?.canAccept).toBe(false);
	});

	it('#4111: an Accept that succeeds after V6 was reopened reads the suggestions again: the closed one leaves, a newer one stays', async () => {
		const asked = heldAnswer();
		const { client, named } = world('in', {
			'mail-sender-screen-batch': [asked.answer],
			// Opened, reopened, then read again after the decision: the engine closed 21 and an agent suggested 22 since.
			'mail-sender-show': [showing(21), showing(21), showing(22)],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await tick();
		await tick();
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		view.close();
		await view.open();
		expect(view.suggestions.map((each) => each.suggestion)).toEqual([21]);
		asked.release(decidedIn);
		await accepting;
		expect(view.suggestions.map((each) => each.suggestion)).toEqual([22]);
		expect(view.outcome).toMatch(/^Accepted:/);
	});

	it('#4111: a read of the suggestions begun before an Accept settled never puts back what it closed', async () => {
		const asked = heldAnswer();
		const staleList = heldAnswer();
		const { client } = world('in', {
			'mail-sender-screen-batch': [asked.answer],
			'mail-sender-list': [
				ok({ senders: [{ sender: 5 }], nextCursor: null }),
				staleList.answer,
				ok({ senders: [], nextCursor: null }),
			],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await tick();
		await tick();
		view.close();
		// The reopened V6's read is still out when the decision lands.
		const reopening = view.open();
		await tick();
		asked.release(decidedIn);
		await accepting;
		staleList.release(ok({ senders: [{ sender: 5 }], nextCursor: null }));
		await reopening;
		expect(view.suggestions).toEqual([]);
		expect(view.outcome).toMatch(/^Accepted:/);
	});

	it('#4111: an Accept that succeeds while V6 is closed says its outcome when V6 opens', async () => {
		let release: (result: CommandResult<unknown>) => void = () => {};
		const asked = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client } = world('in', {
			'mail-sender-screen-batch': [(() => asked) as unknown as Answer],
		});
		const view = new WaitingView(client);
		await view.open();
		const accepting = view.acceptSuggestion(21);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		view.close();
		release(
			ok({
				decisions: [{ sender: 5, decision: 'in', previous: 'undecided', changed: 4 }],
				changed: 4,
			})
		);
		await accepting;
		expect(view.outcome).toBe('');
		await view.open();
		expect(view.outcome).toMatch(/^Accepted:/);
	});
});
