/**
 * V9 under revision fencing, Astra's re-check 13 (step F7k, #4308): findings 92 to 98, each named `recheck N:` so one
 * `-t` pattern selects it. A conflict fences a question without saying what went; typing never drops a read in flight;
 * Retry reads whatever is typed; Check again follows a set whose reads are spent; a lost Save claims nothing; Cancel and the
 * Save warning name every reply they fence; and a field's "saved" goes once it changes again.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const template = () =>
	readFileSync(fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)), 'utf8');

/** V9 alone, on a scripted client and the test's clock, showing set 1. */
async function viewOf(answers: Record<string, Answer[]>) {
	const clock = { now: 1_000_000 };
	const script = scripted({ 'mail-replyset-show': [ok(three)], ...answers });
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	await view.openSet(1);
	return { ...script, view, clock };
}

/** V9 showing set 1 at revision 4, `replies` chosen, checked and sent. */
async function sent(replies: number[], answers: Record<string, Answer[]>) {
	const shown = await viewOf({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(replies.length)))],
		...answers,
	});
	for (const reply of replies) shown.view.choose(reply, true);
	await shown.view.review();
	await shown.view.send();
	return shown;
}

describe('V9: a conflict says only what it proves (F7k re-check 13)', () => {
	it('recheck 92: Cancel refused as changed, unread, fences the question and never says it was not sent', async () => {
		const oneSent = replysetData(
			1,
			6,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		// Confirmed in Loam meanwhile, its answer event not yet seen: reply 1 may have gone.
		const { view } = await sent([1, 2], {
			'mail-replyset-show': [
				ok(three),
				ok(three),
				ok(three),
				ok(three),
				failed('MOUNT_UNREACHABLE'),
				ok(oneSent),
			],
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 29, the contract, 6).
		await view.retry();
		expect(view.canCancel).toBe(true);
		await view.cancelSend();
		expect(view.waiting).toBe(false);
		expect(undated(view.notice?.text)).toMatch(/confirming that question now sends nothing/);
		expect(undated(view.outcome)).not.toMatch(/Not sent/);
		expect(undated(view.notice?.text)).not.toMatch(/Not sent/);
		expect(view.notice?.offer).toBe('retry');
		// Until a fresh read, every reply awaits a refresh (the contract, 3).
		// Mail's read says what went.
		await view.retry();
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: typing never drops a read (F7k re-check 13)', () => {
	it('recheck 93: a read in flight when the person types still locks the reply it shows unknown', async () => {
		const unknownTwo = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'unknown', outbound: 7, text: 'Mail’s body.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'unknown' }
		);
		const script = deferred();
		const view = new ReplySetsView(script.client);
		const opening = view.openSet(1);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opening;
		view.typeReply(2, 'Draft');
		const refreshing = view.refresh();
		await settle();
		// One more character while the read is in flight.
		view.typeReply(2, 'Draft.');
		script.waiting('mail-replyset-show')[0]?.answer(ok(unknownTwo));
		await refreshing;
		const row = view.replies[1];
		expect(row?.locked).toBe(true);
		expect(row?.editable).toBe(false);
		expect(row?.text).toBe('Mail’s body.');
		expect(row?.kept).toBe('Draft.');
	});
});

describe('V9: Retry reads whatever is typed (F7k re-check 13)', () => {
	it('recheck 94: Retry after a failed read reads the set with the draft kept, and never asks to save first', async () => {
		const { view, named } = await viewOf({
			'mail-replyset-show': [ok(three), failed('MOUNT_UNREACHABLE'), ok(three)],
		});
		view.typeReply(2, 'Draft.');
		await view.refresh();
		expect(view.notice?.offer).toBe('retry');
		const reads = named('mail-replyset-show').length;
		await view.retry();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		expect(view.notice).toBeNull();
		expect(view.replies[1]?.text).toBe('Draft.');
		expect(view.unsaved).toBe(true);
	});
});

describe('V9: Check again covers an earlier question (F7k re-check 13)', () => {
	it('recheck 95: a set whose reads are spent offers Check again, which reads how the earlier question’s reply went', async () => {
		const handing = replysetData(
			1,
			4,
			[{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'sending' }
		);
		let reads = 0;
		let back = false;
		const { view, named } = await sent([1], {
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			'mail-replyset-part-send': [inbox, failed('CONFIRMATION_DECLINED')],
			// Read as it opens and after the first preview, send and second preview; then Mail cannot be read until `back`.
			'mail-replyset-show': [
				() => (reads++ < 4 ? ok(three) : back ? ok(handing) : failed('MOUNT_UNREACHABLE')),
			],
		});
		view.choose(2, true);
		await view.review();
		await view.send();
		// As M45 does: V9 is read again on its own only while `outstanding` says so (the contract, 3).
		expect(view.canRecheck).toBe(true);
		// Check again reads Mail once more: reply 1 is being sent.
		back = true;
		const before = named('mail-replyset-show').length;
		await view.recheck();
		expect(named('mail-replyset-show').length).toBeGreaterThan(before);
		expect(undated(view.replies[0]?.facts[0])).toBe('Being sent');
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a Save whose answer was lost claims nothing (F7k re-check 13)', () => {
	// Rewritten in F7k re-check 15 to the draft rule: a lost Save is never decided by a read, so the draft stays.
	it('recheck 96: a lost Save is said as not known, never saved, and its draft stays through every read', async () => {
		const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Thursday.' };
		const asked = replysetData(1, 4, written(1), { questions: [question] });
		// Mail saved it, then sent the set, with the shared answer in the reply.
		const sentSet = replysetData(1, 6, [{ reply: 1, state: 'sent', text: 'Our answer.' }], {
			state: 'sent',
			sharedText: 'Our answer.',
			questions: [question],
		});
		const { view } = await viewOf({
			'mail-replyset-show': [ok(asked), failed('MOUNT_UNREACHABLE'), ok(sentSet)],
			'mail-replyset-update': [failed('MOUNT_UNREACHABLE')],
		});
		view.typeShared('Our answer.');
		expect(await view.saveSet()).toBe(false);
		expect(undated(view.notice?.text)).toBe(
			'Shared text: Loam didn’t get a usable answer from Mail. Whether this was saved is not known. Saving again reports a conflict if it was'
		);
		expect(undated(view.outcome)).not.toBe('Saved');
		expect(view.shared).toBe('Our answer.');
		// Read again, Mail holding the same words: no read says it saved, and once the set is sent the draft is kept apart.
		await view.retry();
		expect(undated(view.outcome)).not.toBe('Saved');
		expect(view.unsent).toEqual([
			{ label: 'Your shared answer, as typed here', text: 'Our answer.' },
		]);
		// Nothing says the writing went in no reply, nor that it was not saved.
		expect(template()).not.toMatch(/went in none of them|is not what Mail holds/);
	});
});

describe('V9: Cancel names what it cancels (F7k re-check 13)', () => {
	it('recheck 97: with two questions waiting, Cancel and the Save warning name every reply they fence', async () => {
		const { view } = await sent([1], {
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			// Two sends, two questions: Loam gives each its own notification (#4358).
			'mail-replyset-part-send': [
				inbox,
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n2' } }),
			],
		});
		view.choose(2, true);
		await view.review();
		await view.send();
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.canCancel).toBe(true);
		expect(view.cancelText).toBe('Cancel the sends waiting for replies 1 and 2');
		expect(view.saveNote).toBe(
			'Saving now cancels the sends waiting for your answer in Loam, for replies 1 and 2'
		);
		expect(template()).toMatch(
			/class="cancel-send"[\s\S]{0,200}\$\{\(x\) => x\.replysetCancelText\}/
		);
	});
});

describe('V9: "saved" goes once the field changes (F7k re-check 13)', () => {
	it('recheck 98: a reply edited again after its Save no longer says it was saved', async () => {
		const { view } = await viewOf({
			'mail-replyset-update': [
				ok(
					replysetData(1, 5, [
						{ reply: 1, text: 'New.' },
						{ reply: 2, text: 'Yes.' },
						{ reply: 3, text: 'Yes.' },
					])
				),
			],
		});
		view.typeReply(1, 'New.');
		expect(await view.saveReply(1)).toBe(true);
		expect(undated(view.outcome)).toBe('Reply 1 saved');
		// Another field changing leaves it; the same field changing again lets it go.
		view.typeReply(2, 'Other.');
		expect(undated(view.outcome)).toBe('Reply 1 saved');
		view.typeReply(1, 'Newer.');
		expect(undated(view.outcome)).not.toBe('Reply 1 saved');
	});
});
