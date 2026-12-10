/**
 * V9's fixes from F7k's first re-check (step F7k, #4308), findings 9 to 13, each named `recheck N:` so one `-t` pattern
 * selects it: a send's outcome is worked out again from the named replies' states each time the set is read, so no
 * words outlive the set they came from; a lost send is checked a bounded number of times, then let go with an explicit
 * Check again; the rows the element keeps are rebuilt when a save clears an edit; a send answered in the slot is counted
 * reply by reply; and delivered replies with no copy in Sent are said.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { describe, expect, it } from 'vitest';
import { type QuestionRow, ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { LOST, undated, undatedClaims } from './replyset-dates.js';
import {
	FAILED_FACT,
	facts,
	partPreview,
	replysetData,
	UNKNOWN_FACT,
	written,
} from './replyset-fixtures.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));

/** Replies 1 and 2 after a send of both: the first sent, the second of unknown outcome. */
const mixed = replysetData(
	1,
	5,
	[
		{ reply: 1, state: 'sent', text: 'Yes.' },
		{ reply: 2, state: 'unknown', text: 'Yes.' },
		...written(1, 3),
	],
	{ state: 'unknown' }
);

/**
 * V9 showing set 1 at revision 4, replies 1 and 2 chosen and checked, then Send pressed; its clock is the test's. Mail
 * is read on opening, after the preview's answer and after the send's (F7k re-check 29), each from the show queue.
 */
async function sent(answers: Record<string, Answer[]>) {
	const clock = { now: 1_000_000 };
	const script = scripted({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	await view.openSet(1);
	view.choose(1, true);
	view.choose(2, true);
	await view.review();
	await view.send();
	return { ...script, view, clock };
}

describe('V9: outcomes worked out from the set as read (F7k re-check)', () => {
	it('recheck 9: words concluded at one revision give way to the replies’ states when the set read next differs', async () => {
		// The answer was lost; the read after it shows nothing moved, and the set read next shows reply 1 sent and reply 2
		// of unknown outcome: each said from Mail's own read (re-check 29).
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(mixed)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		// The lost answer's "Awaiting refresh" goes with the read after it (finding 188).
		expect(view.notice).toBeNull();
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		expect(undated(view.outcome)).not.toMatch(/did not go/);
		expect(facts(view)).toEqual(['Sent', UNKNOWN_FACT, 'Not sent']);
	});

	it('recheck 11: the rows kept for the page are rebuilt when a save clears an edit, so a saved control shows escaped', async () => {
		const { client } = scripted({
			'mail-replyset-show': [
				ok(
					replysetData(1, 4, written(1), {
						questions: [{ id: 9, revision: 1, replies: [1], question: 'Q', answer: 'A' }],
					})
				),
			],
			'mail-replyset-update': [
				ok(
					replysetData(1, 5, written(1), {
						questions: [{ id: 9, revision: 2, replies: [1], question: 'Q', answer: 'Yes‮no' }],
					})
				),
			],
		});
		// The element's cache: rows taken again only when the view's key for them changes.
		let key: string | undefined = '';
		let rows: QuestionRow[] = [];
		let rebuilt = 0;
		const view: ReplySetsView = new ReplySetsView(client, () => {
			if (view.rowsKey === key) return;
			key = view.rowsKey;
			rows = view.questions;
			rebuilt++;
		});
		await view.openSet(1);
		const before = rebuilt;
		view.typeAnswer(9, 'Yes‮n');
		view.typeAnswer(9, 'Yes‮no');
		// Typing never replaces the field it is typed in.
		expect(rebuilt).toBe(before);
		await view.saveSet();
		expect(undated(view.outcome)).toBe('Saved');
		expect(rows[0]?.answer).toBe('Yes[U+202E]no');
	});

	it('recheck 12: a send answered in the slot that went part-way is counted reply by reply from the set read after it', async () => {
		// A handover of unknown outcome by this send names its reply and the count (finding 79).
		const unknown = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(mixed)],
			'mail-replyset-part-send': [
				failed('SEND_OUTCOME_UNKNOWN', 'unknown', { details: { reply: 2, sent: 1 } }),
			],
		});
		expect(facts(unknown.view)).toEqual(['Sent', UNKNOWN_FACT, 'Not sent']);
		// Its own result keeps its reason, never a count (re-check 29), awaiting a refresh while the reply it named is of
		// unknown outcome (re-check 32, finding 212).

		const halfSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'failed', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const provider = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(halfSent)],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'refused', {
					details: { revision: 5, state: 'partial', failedReply: 2, sent: 1, remaining: 1 },
				}),
			],
		});
		expect(facts(provider.view)).toEqual(['Sent', FAILED_FACT, 'Not sent']);
		expect(undated(provider.view.notice?.text)).not.toMatch(/\d sent/);
		for (const each of [unknown, provider])
			expect(each.named('mail-replyset-part-send')).toHaveLength(1);
	});
});

describe('V9: one record of what is known of each named reply (F7k re-check 2)', () => {
	const both = replysetData(
		1,
		5,
		[
			{ reply: 1, state: 'sent', text: 'Yes.' },
			{ reply: 2, state: 'sent', text: 'Yes.' },
			...written(1, 3),
		],
		{ state: 'partial' }
	);

	it('recheck 14: a reply Mail is handing over is in progress, never said not to have been sent', async () => {
		const handing = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sending', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'sending' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(handing)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		expect(undated(view.outcome)).not.toMatch(/not sent/i);
		expect(facts(view)).toEqual(['Sent', 'Being sent', 'Not sent']);
		expect(undated(view.outcome)).toBe('Being sent');
		// Only that reply is locked, by a fresh read (the contract, 7).
		expect(view.replies[1]?.editable).toBe(false);
		expect(view.replies[2]?.editable).toBe(true);
	});

	it('recheck 15: delivery a check verified stays said while an unsaved edit keeps the set from being read again', async () => {
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(both)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		// Reply 3 was not chosen: the person may type in it while the send's outcome is learnt.
		view.typeReply(3, 'Mine');
		expect(view.unsaved).toBe(true);
		await view.refresh();
		// Untouched fields follow the newest read, the edit kept (F7k re-check 16, finding 110).
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('Mine');
		expect(view.waiting).toBe(false);
		expect(facts(view).slice(0, 2)).toEqual(['Sent', 'Sent']);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
	});

	it('recheck 16: a failed read after the slot answered says not known yet, never that nothing went, until Mail is read', async () => {
		const halfSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'failed', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE'), ok(halfSent)],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'refused', {
					details: {
						replyset: 1,
						revision: 5,
						state: 'partial',
						failedReply: 2,
						sent: 1,
						remaining: 2,
					},
				}),
			],
		});
		// Until a fresh read, its own result is said with its reason, never a count, and every reply awaits (re-check 29).
		expect(view.set?.revision).toBe(4);
		await view.refresh();
		expect(facts(view)).toEqual(['Sent', FAILED_FACT, 'Not sent']);
		// Its reason stays, its "Awaiting refresh" goes (finding 188).
		expect(undated(view.notice?.text)).toBe('The send returned SEND_FAILED: refused');
	});

	it('recheck 18: pasting the saved raw value, or saving with nothing changed, takes the rows again from what is shown', async () => {
		const { client } = scripted({
			'mail-replyset-show': [
				ok(
					replysetData(1, 4, [{ reply: 1, text: 'Pay ‮gnp' }], {
						questions: [{ id: 9, revision: 1, replies: [1], question: 'Q', answer: 'Yes‮no' }],
					})
				),
			],
		});
		let key: string | undefined = '';
		let rebuilt = 0;
		const view: ReplySetsView = new ReplySetsView(client, () => {
			if (view.rowsKey === key) return;
			key = view.rowsKey;
			rebuilt++;
		});
		await view.openSet(1);
		expect(view.questions[0]?.answer).toBe('Yes[U+202E]no');
		// The person pastes the saved raw value over its escaped display: nothing to save, but the field is shown again.
		let before = rebuilt;
		view.typeAnswer(9, 'Yes‮no');
		expect(rebuilt).toBe(before + 1);
		expect(view.unsaved).toBe(false);
		before = rebuilt;
		view.typeReply(1, 'Pay ‮gnp');
		expect(rebuilt).toBe(before + 1);
		// Save with nothing changed still shows each row again from the saved value.
		before = rebuilt;
		expect(await view.saveSet()).toBe(true);
		expect(rebuilt).toBe(before + 1);
		before = rebuilt;
		expect(await view.saveReply(1)).toBe(true);
		expect(rebuilt).toBe(before + 1);
		expect(view.replies[0]?.text).toBe('Pay [U+202E]gnp');
	});
});

describe('V9: a reply shown by its strongest, newest evidence (F7k re-check 3)', () => {
	const both = replysetData(
		1,
		5,
		[
			{ reply: 1, state: 'sent', text: 'Yes.' },
			{ reply: 2, state: 'sent', text: 'Yes.' },
			...written(1, 3),
		],
		{ state: 'partial' }
	);

	it('recheck 19: replies a check verified sent show as sent, and cannot be chosen or edited, while an edit elsewhere is kept', async () => {
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(both)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		view.typeReply(3, 'Mine');
		await view.refresh();
		// The newest read is shown, the edit elsewhere kept (F7k re-check 16, finding 110).
		expect(view.set?.revision).toBe(5);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		for (const row of view.replies.slice(0, 2)) {
			expect(undated(row.facts[0])).toBe('Sent');
			expect(row.unsent).toBe(false);
			expect(row.editable).toBe(false);
		}
		expect(view.replies[2]?.text).toBe('Mine');
		expect(view.replies[2]?.changed).toBe(true);
		expect(undated(view.about[0])).toMatch(/· 2 sent ·/);
		view.choose(1, true);
		expect(view.chosen).toEqual([]);
	});

	it('recheck 20: an error with no word of each reply, after one may have gone, is checked against Mail and never said to have sent nothing', async () => {
		const broken = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [failed('STORE_FAILED', 'the store failed')],
		});
		expect(undated(broken.view.outcome)).not.toBe('Nothing sent yet');
		// Its reason said at once, never that nothing went, and every reply awaits a fresh read (re-check 29).
		// Nothing is held while Mail is read: the engine sends only at the revision asked (F7k re-check 9).
		expect(broken.view.replies[2]?.editable).toBe(true);
		for (let tick = 0; tick < 100; tick++) {
			broken.clock.now += 60_000;
			await broken.view.refresh();
		}
		expect(broken.view.canRecheck).toBe(true);

		// Read again, the set shows the first reply went before the store failed.
		const partly = replysetData(
			1,
			5,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const read = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(partly)],
			'mail-replyset-part-send': [failed('STORE_FAILED', 'the store failed')],
		});
		expect(facts(read.view)).toEqual(['Sent', 'Not sent', 'Not sent']);
		expect(read.named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 21: reads that show a batch moving on spend no checks, and every reply verified sent ends the doubt', async () => {
		const four = replysetData(1, 4, written(4));
		const batch = (sent: number) =>
			ok(
				replysetData(
					1,
					4,
					[1, 2, 3, 4].map((reply) => ({
						reply,
						state: reply <= sent ? 'sent' : reply === sent + 1 ? 'sending' : 'open',
						text: 'Yes.',
					})),
					{ state: 'sending' }
				)
			);
		const done = ok(
			replysetData(
				1,
				5,
				[1, 2, 3, 4].map((reply) => ({ reply, state: 'sent', text: 'Yes.' })),
				{ state: 'sent' }
			)
		);
		const clock = { now: 1_000_000 };
		const { client, named } = scripted({
			// Opened, after the preview, after the send, then one read for each refresh (re-check 29).
			'mail-replyset-show': [ok(four), ok(four), batch(1), batch(2), batch(3), done],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(4)))],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		const view = new ReplySetsView(
			client,
			() => {},
			() => clock.now
		);
		await view.openSet(1);
		for (const reply of [1, 2, 3, 4]) view.choose(reply, true);
		await view.review();
		await view.send();
		expect(facts(view)).toEqual(['Sent', 'Being sent', 'Not sent', 'Not sent']);
		for (let read = 0; read < 2; read++) {
			clock.now += 60_000;
			await view.refresh();
		}
		// Each read is fresh: no check is spent, and nothing is said not sent of a reply being handed over.
		expect(facts(view)).toEqual(['Sent', 'Sent', 'Sent', 'Being sent']);
		expect(view.canRecheck).toBe(true);
		clock.now += 60_000;
		await view.refresh();
		expect(view.waiting).toBe(false);
		expect(view.canRecheck).toBe(true);
		expect(undated(view.outcome)).toBe('Every reply was sent');
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 22: a failed reply sent later is said as sent, not as going with the next send', async () => {
		const halfSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'failed', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const later = replysetData(
			1,
			6,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sent', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(halfSent), ok(later)],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'refused', {
					details: { replyset: 1, revision: 5, state: 'partial', failedReply: 2, sent: 1 },
				}),
			],
		});
		expect(facts(view)).toEqual(['Sent', FAILED_FACT, 'Not sent']);
		await view.refresh();
		expect(view.set?.revision).toBe(6);
		expect(undated(view.replies[1]?.facts[0])).not.toMatch(/try again/);
		expect(facts(view)).toEqual(['Sent', 'Sent', 'Not sent']);
	});

	it('recheck 23: a set made after the person went elsewhere is not opened over what they were doing', async () => {
		const { client, waiting } = deferred();
		const view = new ReplySetsView(client);
		let here = true;
		const made = view.create({ story: 4 }, () => here);
		await settle();
		// The person opens another set and types in it while the first is made.
		here = false;
		waiting('mail-replyset-create')[0]?.answer(ok(replysetData(8, 1, written(1))));
		expect(await made).toEqual({ replyset: 8, elsewhere: true });
		// Still where they were: a set made while they stayed is opened.
		const stayed = view.create({ story: 4 });
		await settle();
		waiting('mail-replyset-create')[0]?.answer(ok(replysetData(9, 1, written(1))));
		expect(await stayed).toEqual({ replyset: 9 });
	});

	it('recheck 24: an inbox question confirmed with no result kept is checked against Mail, not waited on for ever', async () => {
		const { view, named, clock } = await sent({
			'mail-replyset-show': [
				ok(three),
				ok(three),
				ok(three),
				failed('MOUNT_UNREACHABLE'),
				ok(three),
			],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		// Loam answers it: a signal, never a lookup; the question is let go (the contract, 2 and 5).
		view.answered(['n1']);
		expect(view.waiting).toBe(false);
		clock.now += 60_000;
		await view.refresh();
		// Mail cannot be read: never that the replies did not go.
		expect(undated(view.outcome)).not.toMatch(/did not go/);
		expect(view.replies[0]?.editable).toBe(true);
		clock.now += 60_000;
		await view.refresh();
		// Read: Mail's own read says how it stands, and no more reads are owed.
		expect(undated(view.outcome)).toBe('Nothing sent yet');
		expect(named('confirmation-get')).toEqual([]);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});
});

describe('V9: Mail is the source of truth, and the newest read wins (F7k re-check 4)', () => {
	it('recheck 26: a reply Mail shows of unknown outcome is shown so, and cannot be chosen or edited', async () => {
		const unknown = replysetData(
			1,
			5,
			[{ reply: 1, state: 'unknown', text: 'Yes.' }, ...written(2, 2)],
			{
				state: 'unknown',
			}
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(unknown)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		await view.refresh();
		const first = view.replies[0];
		expect(undated(first?.facts[0])).toBe(
			'Whether it went is not known: settle it on the Inbox page'
		);
		expect(first?.unsent).toBe(false);
		expect(first?.locked).toBe(true);
		expect(first?.editable).toBe(false);
		view.choose(1, true);
		expect(view.chosen).not.toContain(1);
	});

	it('recheck 27: a failed reply a newer read shows being sent again is shown in progress', async () => {
		const halfSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'failed', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		// Another send of reply 2 has begun: the engine marks it sending before it raises the revision.
		const retrying = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sending', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'sending' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(halfSent), ok(retrying)],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'refused', {
					details: { replyset: 1, revision: 5, state: 'partial', failedReply: 2, sent: 1 },
				}),
			],
		});
		await view.refresh();
		expect(undated(view.replies[1]?.facts[0])).toBe('Being sent');
		expect(view.replies[1]?.editable).toBe(false);
		expect(undated(view.outcome)).toBe('Being sent');
	});

	it('recheck 28: a batch that moves on within each refresh is read until it ends, never let go unsure', async () => {
		const five = replysetData(1, 4, written(5));
		const batch = (sent: number) =>
			ok(
				replysetData(
					1,
					4,
					[1, 2, 3, 4, 5].map((reply) => ({
						reply,
						state: reply <= sent ? 'sent' : reply === sent + 1 ? 'sending' : 'open',
						text: 'Yes.',
					})),
					{ state: 'sending' }
				)
			);
		const done = ok(
			replysetData(
				1,
				5,
				[1, 2, 3, 4, 5].map((reply) => ({ reply, state: 'sent', text: 'Yes.' })),
				{ state: 'sent' }
			)
		);
		const clock = { now: 1_000_000 };
		// Each refresh's check reads the set once, and shows one more delivered (F7k re-check 8, finding 63: the refresh
		// does not read it again).
		const { client, named } = scripted({
			'mail-replyset-show': [ok(five), ok(five), batch(0), batch(1), batch(2), batch(3), done],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(5)))],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		const view = new ReplySetsView(
			client,
			() => {},
			() => clock.now
		);
		await view.openSet(1);
		for (const reply of [1, 2, 3, 4, 5]) view.choose(reply, true);
		await view.review();
		await view.send();
		for (let read = 0; read < 3; read++) {
			clock.now += 60_000;
			await view.refresh();
		}
		// Each read is fresh: no check is spent while the batch moves on (re-check 29).
		expect(undated(view.replies[3]?.facts[0])).toBe('Being sent');
		expect(view.canRecheck).toBe(true);
		clock.now += 60_000;
		await view.refresh();
		expect(view.waiting).toBe(false);
		expect(view.canRecheck).toBe(true);
		expect(undated(view.outcome)).toBe('Every reply was sent');
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 30: a failure with no word of each reply, PROVIDER_UNAVAILABLE among them, is checked against Mail', async () => {
		const partly = replysetData(
			1,
			5,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE'), ok(partly)],
			'mail-replyset-part-send': [failed('PROVIDER_UNAVAILABLE', 'no sender')],
		});
		expect(undated(view.outcome)).not.toBe('Nothing sent yet');
		// Its reason said at once; each reply's state is dated by the read it came from (re-check 40).
		expect(undatedClaims(view)).toEqual([]);
		await view.refresh();
		expect(facts(view)).toEqual(['Sent', 'Not sent', 'Not sent']);
	});
});

describe('V9: reads applied in order, and a send locked until a read settles it (F7k re-check 5)', () => {
	const both = replysetData(
		1,
		5,
		[
			{ reply: 1, state: 'sent', text: 'Yes.' },
			{ reply: 2, state: 'sent', text: 'Yes.' },
			...written(1, 3),
		],
		// Two of three sent is partial, as Mail settles it (re-check 36, finding 240).
		{ state: 'partial' }
	);

	it('recheck 31: a read begun before the set was opened again never undoes a newer one', async () => {
		const { client, waiting } = deferred();
		const view = new ReplySetsView(client);
		const opened = view.openSet(1);
		await settle();
		waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opened;
		view.choose(1, true);
		view.choose(2, true);
		const reviewed = view.review();
		await settle();
		waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(2))));
		// Its answer is a signal: the set is read again (re-check 29).
		await settle();
		waiting('mail-replyset-show')[0]?.answer(ok(three));
		await reviewed;
		const sending = view.send();
		await settle();
		waiting('mail-replyset-part-send')[0]?.answer(failed('MOUNT_UNREACHABLE'));
		await settle();
		waiting('mail-replyset-show')[0]?.answer(failed('MOUNT_UNREACHABLE'));
		await sending;
		// A refresh begins, and its read is slow.
		void view.refresh();
		await settle();
		const slow = waiting('mail-replyset-show')[0];
		// The person leaves and opens the set again: the reads of the new opening show both replies sent.
		view.close();
		const again = view.openSet(1);
		for (let turn = 0; turn < 4; turn++) {
			await settle();
			for (const read of waiting('mail-replyset-show')) if (read !== slow) read.answer(ok(both));
		}
		await again;
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		// The slow read, of the revision before, comes last.
		slow?.answer(ok(three));
		await settle();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(view.replies[0]?.editable).toBe(false);
		expect(undated(view.about[0])).toMatch(/· 2 sent ·/);
	});

	it('recheck 32: a send answered as sent whose set cannot be read again says what Mail reported, and is read a bounded number of times', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [
				ok({ replyset: 1, revision: 5, state: 'partial', sent: 2, sentCopies: 2 }),
			],
		});
		// Its own result is said as Mail's report, with no count (re-check 29).
		// The reads allowed are spent: Check again is offered, and the report still said.
		expect(view.canRecheck).toBe(true);
		// Only a fresh read locks (the contract, 7): the engine refuses a send or save at the revision this send moved.
		expect(view.replies[2]?.editable).toBe(true);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 33: a reply Mail shows of unknown outcome is final alone, and the rest are read until known', async () => {
		const later = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'unknown', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'unknown' }
		);
		const { view, clock } = await sent({
			// The read after the send and then the refresh's own both fail at first.
			'mail-replyset-show': [
				ok(three),
				ok(three),
				failed('MOUNT_UNREACHABLE'),
				failed('MOUNT_UNREACHABLE'),
				ok(later),
			],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		await view.refresh();
		expect(undated(view.outcome)).not.toMatch(/not sent/i);
		expect(undated(view.notice?.text)).toBe(LOST);
		clock.now += 60_000;
		await view.refresh();
		expect(facts(view)).toEqual(['Sent', UNKNOWN_FACT, 'Not sent']);
		expect(view.waiting).toBe(false);
		expect(view.replies[1]?.locked).toBe(true);
	});

	it('recheck 34: while its question waits in the inbox, the outcome says to answer it in Loam, and nothing is locked', async () => {
		const failedBefore = replysetData(
			1,
			4,
			// Reply 3 sent before, so the set is partial as Mail settles it (re-check 36, finding 240).
			[
				{ reply: 1, state: 'failed', text: 'Yes.' },
				...written(1, 2),
				{ reply: 3, state: 'sent', text: 'Yes.' },
			],
			{ state: 'partial' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(failedBefore)],
			// Mail's preview names the recipient reply 3 went to (#4451).
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2), ['person3@example.com']))],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		await view.refresh();
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Partly sent: the rest can be sent later`);
		// F7k re-check 9: Save stays, saying it cancels the send.
		expect(view.replies[0]?.editable).toBe(true);
		expect(view.saveNote).toBe(
			'Saving now cancels the send waiting for your answer in Loam, for replies 1 and 2'
		);
	});

	it('recheck 35: until the set is read again, a part failure is said with its count and the reply that failed', async () => {
		// Reply 3 was sent before: the result counts it among the set's sent replies.
		const earlier = replysetData(1, 4, [...written(2), { reply: 3, state: 'sent', text: 'Yes.' }], {
			state: 'partial',
		});
		const { view } = await sent({
			'mail-replyset-show': [ok(earlier), ok(earlier), failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'refused', {
					details: { replyset: 1, revision: 5, state: 'partial', failedReply: 2, sent: 2 },
				}),
			],
		});
		// Its own result is said with its reason, and no count, until Mail is read (re-check 29).
		expect(undated(view.notice?.text)).not.toMatch(/\d sent/);
		expect(undated(view.outcome)).not.toMatch(/not known/);
	});

	it('recheck 36: a send’s failure notice is let go once a read shows every named reply sent', async () => {
		// Every reply sent: a set is sent only then, as Mail settles it (re-check 36, finding 240).
		const all = replysetData(
			1,
			5,
			[1, 2, 3].map((reply) => ({ reply, state: 'sent', text: 'Yes.' })),
			{ state: 'sent' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE'), ok(all)],
			'mail-replyset-part-send': [
				failed('SEND_FAILED', 'unreachable', {
					details: { replyset: 1, revision: 5, state: 'partial', failedReply: 2, sent: 1 },
				}),
			],
		});
		expect(view.notice).not.toBeNull();
		await view.refresh();
		expect(undated(view.outcome)).toBe('Every reply was sent');
		expect(view.notice).toBeNull();
	});
});
