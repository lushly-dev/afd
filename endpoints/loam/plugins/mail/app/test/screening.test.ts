/**
 * V4, Screening (the app's amendment, section 4; job 5; step F7g), and the app's half of A-T14: the view reads the
 * waiting senders with each one's `mail-sender-show`, the mail waiting and `blockedLately`; a decision on up to 19
 * senders reads `mail-sender-screen-batch-show`, shows it, and calls the held `mail-sender-screen-batch` with the
 * digest it read; a 20th is refused in the view before any call, with the way forward; and each outcome of 5.3 is said
 * as the section gives it. The desktop half (one confirmation in the slot, the bound at the shell, the copilot's tool
 * list) is `endpoints/loam/packages/desktop/test/mail.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { MOST_DECISIONS } from '../src/decisions.js';
import { ScreeningView } from '../src/screening.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const DIGEST = 'D'.repeat(43);
const person = (sender: number) => ({
	trust: 'content',
	name: `Person ${sender}`,
	address: `p${sender}@example.org`,
});

/** The preview `mail-sender-screen-batch-show` gives for the decisions asked, each now `current`. */
const previewOf =
	(current = 'undecided', digest = DIGEST) =>
	(input: Record<string, unknown>) =>
		ok({
			decisions: (input.decisions as Array<{ sender: number; decision: string }>).map((each) => ({
				sender: each.sender,
				decision: each.decision,
				current,
				changes: 2,
				written: 0,
				content: person(each.sender),
			})),
			digest,
		});

/** The batch's result: each decision with the one before it. */
const decidedOf = (input: Record<string, unknown>) =>
	ok({
		decisions: (input.decisions as Array<{ sender: number; decision: string }>).map((each) => ({
			sender: each.sender,
			decision: each.decision,
			previous: 'undecided',
			changed: 2,
		})),
		changed: 2 * (input.decisions as unknown[]).length,
	});

function world(senders: number[], answers: Record<string, Answer[]> = {}) {
	const status = statusOf([1, 1]);
	return scripted({
		'mail-sender-list': [
			ok({
				senders: senders.map((sender) => ({ sender, content: person(sender) })),
				nextCursor: null,
			}),
		],
		'mail-sender-show': [
			(input) =>
				ok({
					sender: input.sender,
					written: 0,
					decision: null,
					classes: { unknown: 3, known: 0, bulk: 0, blocked: 0 },
					content: person(input.sender as number),
					suggestions:
						input.sender === 1
							? [
									{
										suggestion: 70,
										sender: 1,
										decision: 'in',
										state: 'open',
										proposer: { kind: 'agent', name: 'triage' },
									},
								]
							: [],
				}),
		],
		'mail-status': [
			ok({
				...status,
				screening: {
					...status.screening,
					blockedLately: [
						{
							sender: 900,
							blockedAt: 1_700_000_000_000,
							by: { kind: 'person' },
							content: { trust: 'content', address: 'blocked@example.org' },
						},
					],
					blockedLatelyTotal: 4,
				},
			}),
		],
		'mail-message-list': [
			ok({
				class: 'unknown',
				messages: [
					{
						message: 11,
						thread: 11,
						date: 1,
						content: { sender: person(1), subject: 'Hello', snippet: 'Hi' },
					},
				],
				nextCursor: 'c2',
			}),
		],
		'mail-sender-screen-batch-show': [previewOf()],
		'mail-sender-screen-batch': [decidedOf],
		...answers,
	});
}

describe('V4: Screening', () => {
	it("reads the waiting senders with each one's mail-sender-show, the mail waiting, and the senders blocked lately", async () => {
		const { client, named } = world([1, 2]);
		const view = new ScreeningView(client);
		await view.open();

		expect(view.notice).toBeNull();
		expect(named('mail-sender-list')[0]?.input).toMatchObject({ waiting: true });
		expect(named('mail-sender-show').map((call) => call.input.sender)).toEqual([1, 2]);
		expect(named('mail-message-list')[0]?.input).toMatchObject({ class: 'unknown' });
		expect(view.senders.map((row) => row.senderLine)).toEqual([
			'Person 1 <p1@example.org>',
			'Person 2 <p2@example.org>',
		]);
		expect(view.senders[0]?.facts).toBe(
			'Now undecided · never written to · 3 waiting to be screened'
		);
		expect(view.senders[0]?.suggestions).toEqual([
			{
				suggestion: 70,
				text: 'Screen in, suggested by an agent (triage)',
				acting: false,
				note: '',
			},
		]);
		// A wrong block is seen (the engine's 7.3), and can be taken back.
		expect(view.blocked).toMatchObject([
			{ sender: 900, address: 'blocked@example.org', choice: null },
		]);
		expect(view.blocked[0]?.about).toMatch(/^Blocked by you/);
		expect(view.blockedNote).toBe('The latest 1 of 4 senders blocked in the last 30 days');
		expect(view.mail).toMatchObject([
			{ message: 11, subject: 'Hello', sender: 'Person 1 <p1@example.org>' },
		]);
		expect(view.mailMore).toBe(true);
		// Nothing is decided by reading.
		expect(named('mail-sender-screen-batch')).toEqual([]);
	});

	it('decides: reads the preview, shows it, calls the held batch with the digest it read, and shows each previous decision', async () => {
		const { client, named, calls } = world([1, 2, 900]);
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		view.choose(2, 'out');
		// Choosing the same again clears it; choosing calls nothing.
		view.choose(2, 'out');
		expect(view.chosen).toBe(1);
		view.choose(2, 'out');
		view.choose(900, 'undecided');
		expect(view.chosen).toBe(3);
		expect(view.senders.map((row) => row.choice)).toEqual(['in', 'out', 'undecided']);
		const before = calls.length;

		await view.decide();

		const asked = calls.slice(before).map((call) => call.name);
		expect(asked.slice(0, 2)).toEqual([
			'mail-sender-screen-batch-show',
			'mail-sender-screen-batch',
		]);
		const decisions = [
			{ sender: 1, decision: 'in' },
			{ sender: 2, decision: 'out' },
			{ sender: 900, decision: 'undecided' },
		];
		expect(named('mail-sender-screen-batch-show')[0]?.input).toEqual({ decisions });
		expect(named('mail-sender-screen-batch')[0]?.input).toEqual({ decisions, digest: DIGEST });
		expect(view.preview).toEqual([
			'Person 1 <p1@example.org> · Screen in (now undecided) · 2 held messages change class · never written to',
			'Person 2 <p2@example.org> · Block (now undecided) · 2 held messages change class · never written to',
			'Person 900 <p900@example.org> · Take back the decision (now undecided) · 2 held messages change class · never written to',
		]);
		expect(view.outcome).toBe('Decided on 3 senders; 6 held messages changed class');
		expect(view.decided).toEqual([
			'Person 1 <p1@example.org>: was undecided, now screened in · 2 messages changed class',
			'Person 2 <p2@example.org>: was undecided, now blocked · 2 messages changed class',
			'Person 900 <p900@example.org>: was undecided, now undecided · 2 messages changed class',
		]);
		// The decided senders are forgotten, and the lists read again.
		expect(view.chosen).toBe(0);
		expect(named('mail-sender-list')).toHaveLength(2);
		expect(view.acting).toBe(false);
	});

	it('A-T14: 19 senders go as one batch, and a 20th is refused in the view before any call, with the way forward', async () => {
		const senders = Array.from({ length: MOST_DECISIONS + 1 }, (_, index) => index + 1);
		const { client, named, calls } = world(senders);
		const view = new ScreeningView(client);
		await view.open();
		for (const sender of senders) view.choose(sender, 'in');
		expect(view.chosen).toBe(20);
		expect(view.notice?.text).toBe(
			'You chose 20 senders, and Loam asks about at most 19 at once. Clear 1 of them, decide on the rest, then on those'
		);
		const before = calls.length;

		await view.decide();

		expect(calls.slice(before)).toEqual([]);
		expect(view.notice?.code).toBe('TOO_MANY_DECISIONS');
		expect(view.chosen).toBe(20);

		// One fewer fits one confirmation: one preview, one batch, with all 19.
		view.choose(20, 'in');
		expect(view.notice).toBeNull();
		await view.decide();
		expect(named('mail-sender-screen-batch-show')).toHaveLength(1);
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
		expect(named('mail-sender-screen-batch')[0]?.input.decisions).toHaveLength(MOST_DECISIONS);
		expect(view.outcome).toBe('Decided on 19 senders; 38 held messages changed class');
	});

	it("5.3: a decline decides nothing and keeps the person's choices", async () => {
		const { client } = world([1], {
			'mail-sender-screen-batch': [failed('CONFIRMATION_DECLINED', 'The person declined')],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'out');
		await view.decide();
		expect(view.outcome).toBe('Nothing was decided');
		expect(view.decided).toEqual([]);
		expect(view.chosen).toBe(1);
		expect(view.notice).toBeNull();
	});

	it('5.3: a confirmation waiting in the inbox is read with confirmation-get on the next read, and its outcome shown', async () => {
		const { client, named } = world([1], {
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-1' } }),
			],
			'confirmation-get': [
				ok({ state: 'pending' }),
				(input) =>
					ok({
						state: 'confirmed',
						result: decidedOf({ decisions: [{ sender: 1, decision: 'in' }], notification: input }),
					}),
			],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		expect(view.outcome).toBe('Waiting for your answer in the inbox');
		// Asked: the pick leaves, and the sender cannot be picked again while its answer waits.
		expect(view.chosen).toBe(0);
		expect(view.senders[0]?.asked).toBe(true);
		view.choose(1, 'out');
		expect(view.chosen).toBe(0);
		expect(view.notice?.text).toBe('A decision on this sender waits for your answer in Loam');

		// Still waiting: nothing changes.
		await view.refresh();
		expect(named('confirmation-get')[0]?.input).toEqual({ notification: 'n-1' });
		expect(view.outcome).toBe('Waiting for your answer in the inbox');

		// Leaving and reopening V4 keeps the question; its answer then arrives.
		view.close();
		await view.open();
		expect(named('confirmation-get')).toHaveLength(2);
		expect(view.outcome).toBe('Decided on 1 sender; 2 held messages changed class');
		expect(view.decided).toEqual([
			'Person 1 <p1@example.org>: was undecided, now screened in · 2 messages changed class',
		]);
		expect(view.chosen).toBe(0);

		// Answered once: not read again.
		await view.refresh();
		expect(named('confirmation-get')).toHaveLength(2);
	});

	it('5.3: an inbox answer declined or expired is said, and nothing was decided', async () => {
		for (const [state, said] of [
			['declined', 'Nothing was decided'],
			['expired', 'The question expired before you answered'],
		]) {
			const { client } = world([1], {
				'mail-sender-screen-batch': [
					failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-2' } }),
				],
				'confirmation-get': [ok({ state })],
			});
			const view = new ScreeningView(client);
			await view.open();
			view.choose(1, 'in');
			await view.decide();
			await view.refresh();
			expect(view.outcome, state).toBe(said);
			// Settled: the sender can be picked again.
			expect(view.senders[0]?.asked, state).toBe(false);
			view.choose(1, 'in');
			expect(view.chosen, state).toBe(1);
		}
	});

	it('5.3: asked in the shell already (details.overlay, or neither detail), it says to answer in Loam and reads the preview again on the next read, waiting for no event', async () => {
		for (const details of [{ overlay: 'o-1' }, undefined]) {
			const { client, named } = world([1], {
				'mail-sender-screen-batch': [
					failed('CONFIRMATION_PENDING', 'Asked', details ? { details } : {}),
				],
				'mail-sender-screen-batch-show': [previewOf(), previewOf('in')],
			});
			const view = new ScreeningView(client);
			await view.open();
			view.choose(1, 'in');
			await view.decide();
			expect(view.outcome).toBe('Answer it in Loam');
			expect(named('confirmation-get')).toEqual([]);

			// Answered in the shell: the preview's `current` is the decision asked.
			await view.refresh();
			expect(view.outcome).toBe('Decided on 1 sender');
			expect(view.chosen).toBe(0);
			expect(named('mail-sender-screen-batch')).toHaveLength(1);
			expect(named('confirmation-get')).toEqual([]);
		}
	});

	it('5.3: a question in the shell found not decided on the next read is said so and let go, not kept forever', async () => {
		const { client, named } = world([1], {
			'mail-sender-screen-batch': [
				failed('CONFIRMATION_PENDING', 'Asked', { details: { overlay: 'o' } }),
			],
			'mail-sender-screen-batch-show': [previewOf(), previewOf()],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		expect(view.outcome).toBe('Answer it in Loam');

		await view.refresh();
		expect(view.outcome).toBe('Not decided yet: Loam did not decide on these senders');
		expect(view.preview).toEqual([]);
		expect(view.senders[0]?.asked).toBe(false);
		// Let go: reopening clears it, and it is not read again.
		view.close();
		await view.open();
		expect(view.outcome).toBe('');
		expect(named('mail-sender-screen-batch-show')).toHaveLength(2);
	});

	it('5.3: a changed target (PREVIEW_CHANGED, MOUNT_PREVIEW_CHANGED, MOUNT_APPROVAL_UNAVAILABLE) is read again and shown, and nothing is decided', async () => {
		for (const code of ['PREVIEW_CHANGED', 'MOUNT_PREVIEW_CHANGED', 'MOUNT_APPROVAL_UNAVAILABLE']) {
			const { client, named } = world([1], {
				'mail-sender-screen-batch': [failed(code, 'Changed')],
				'mail-sender-screen-batch-show': [previewOf(), previewOf('out', 'E'.repeat(43))],
			});
			const view = new ScreeningView(client);
			await view.open();
			view.choose(1, 'in');
			await view.decide();
			expect(named('mail-sender-screen-batch-show'), code).toHaveLength(2);
			expect(named('mail-sender-screen-batch'), code).toHaveLength(1);
			expect(view.preview, code).toEqual([
				'Person 1 <p1@example.org> · Screen in (now blocked) · 2 held messages change class · never written to',
			]);
			expect(view.outcome, code).toBe(
				code === 'MOUNT_APPROVAL_UNAVAILABLE'
					? "Loam can't show all of this to confirm it"
					: 'This changed since you looked'
			);
			expect(view.decided, code).toEqual([]);
			expect(view.chosen, code).toBe(1);
		}
	});

	it("5.3: a changed target whose preview now fails says the preview's refusal", async () => {
		const { client } = world([1], {
			'mail-sender-screen-batch': [failed('MOUNT_APPROVAL_UNAVAILABLE', 'No preview')],
			'mail-sender-screen-batch-show': [
				previewOf(),
				failed('SENDER_NOT_FOUND', 'no sender has the id 1', {
					suggestion: 'Run mail-sender-list with waiting to see the senders.',
				}),
			],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		expect(view.notice).toMatchObject({
			code: 'SENDER_NOT_FOUND',
			text: 'This sender is no longer here',
		});
		// The engine's suggestion is for an agent, never shown (M47).
		expect(JSON.stringify(view)).not.toContain('Run mail-sender-list');
	});

	it("5.3: MOUNT_UNREACHABLE says Mail's engine isn't answering and offers Retry, which reads again rather than deciding again", async () => {
		const { client, named } = world([1], {
			'mail-sender-screen-batch': [failed('MOUNT_UNREACHABLE', 'No answer')],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		expect(view.notice).toMatchObject({
			code: 'MOUNT_UNREACHABLE',
			text: "Mail's engine isn't answering",
			offer: 'retry',
		});
		expect(view.decided).toEqual([]);
		await view.refresh();
		expect(named('mail-sender-screen-batch')).toHaveLength(1);
	});

	it("a refused preview is said in the app's words and nothing is held", async () => {
		const { client, named } = world([1], {
			'mail-sender-screen-batch-show': [
				failed('SCREENING_NOT_READY', 'Rebuilding', { retryable: true }),
			],
		});
		const view = new ScreeningView(client);
		await view.open();
		view.choose(1, 'in');
		await view.decide();
		expect(view.notice).toMatchObject({
			text: 'Mail is still sorting new messages',
			offer: 'retry',
		});
		expect(named('mail-sender-screen-batch')).toEqual([]);
		expect(view.preview).toEqual([]);
	});

	it("dismisses a suggestion on a sender (mail-sender-dismiss, E4), and words another caller's refusal", async () => {
		const { client, named } = world([1], {
			'mail-sender-dismiss': [ok({ suggestion: 70, state: 'dismissed' })],
		});
		const view = new ScreeningView(client);
		await view.open();
		await view.dismissSuggestion(70);
		expect(named('mail-sender-dismiss')[0]?.input).toEqual({ suggestion: 70 });
		expect(view.senders[0]?.suggestions).toEqual([]);
		expect(view.outcome).toBe('Suggestion dismissed');

		const refused = world([1], { 'mail-sender-dismiss': [failed('FORBIDDEN', 'Not yours')] });
		const other = new ScreeningView(refused.client);
		await other.open();
		await other.dismissSuggestion(70);
		expect(other.senders[0]?.suggestions[0]?.note).toBe(
			'Only the agent that proposed this, or you at the terminal, can remove it'
		);
	});

	it('reads the next page of the mail waiting by its cursor', async () => {
		const { client, named } = world([1]);
		const view = new ScreeningView(client);
		await view.open();
		await view.nextMail();
		expect(named('mail-message-list')[1]?.input).toEqual({
			class: 'unknown',
			limit: 50,
			cursor: 'c2',
		});
		expect(view.mail).toHaveLength(2);
	});
});
