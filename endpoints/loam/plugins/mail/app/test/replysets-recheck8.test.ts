/**
 * V9's fixes from F7k's eighth re-check (step F7k, #4308), findings 52 to 63, each named `recheck N:` so one `-t`
 * pattern selects it. Typing is kept, across a visit elsewhere and through a reply's lock; an older answer, read or
 * failure never undoes a newer one; and a refresh reads the set once. Re-check 9 replaced the view's hold with revision
 * fencing, and re-check 29 removed V9's lookups of its questions, so the tests of 53, 55 and 57 now show that a question
 * Loam still asks, expired or in the shell, locks nothing, is never looked up or concluded from time passing, and there
 * is no withdrawal.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
/** Reply 1 sent by another writer, reply 2 still open. */
const oneSent = replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
	state: 'partial',
});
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
const quiet = ok({ outbound: { sending: 0, unknown: 0, unknownSends: [] } });
const pending = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const shell = failed('CONFIRMATION_PENDING', 'asked');

/** V9 showing set 1 at revision 4, replies 1 and 2 chosen and checked, then Send pressed; its clock is the test's. */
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
	await previewIds(view, [1, 2]);
	await actIds(view, [1, 2]);
	return { ...script, view, clock };
}

/** Refreshes V9 `n` times, a minute apart. */
async function ticks(view: ReplySetsView, clock: { now: number }, n: number): Promise<void> {
	for (let tick = 0; tick < n; tick++) {
		clock.now += 60_000;
		await view.refresh();
	}
}

/**
 * V9 on a deferred client and the test's clock, set 1 shown, replies 1 and 2 sent and the send's answer `result`; the
 * reads after the preview and the send answered, the latter with `after`.
 */
async function held(result: CommandResult<unknown>, after: CommandResult<unknown> = ok(three)) {
	const script = deferred();
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	const opened = view.openSet(1);
	await settle();
	script.waiting('mail-replyset-show')[0]?.answer(ok(three));
	await opened;
	const reviewed = previewIds(view, [1, 2]);
	await settle();
	script.waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(2))));
	await reviewed;
	const sending = actIds(view, [1, 2]);
	await settle();
	script.waiting('mail-replyset-part-send')[0]?.answer(result);
	await settle();
	script.waiting('mail-replyset-show')[0]?.answer(after);
	await sending;
	return { ...script, view, clock };
}

/** Answers every held call of each command named but `kept`, a few turns over, so calls begun meanwhile are answered. */
async function drain(
	waiting: ReturnType<typeof deferred>['waiting'],
	answers: Record<string, () => CommandResult<unknown>>,
	kept?: unknown
): Promise<void> {
	for (let turn = 0; turn < 6; turn++) {
		await settle();
		for (const [name, answer] of Object.entries(answers))
			for (const call of waiting(name)) if (call !== kept) call.answer(answer());
	}
}

describe('V9: typing kept, sends released only by Mail or Loam, and reads in order (F7k re-check 8)', () => {
	it('recheck 52: typing V9 could not save is kept, on its revision, across a visit to the Inbox page', async () => {
		let reads = 0;
		const { view, named } = await sent({
			// The set changes elsewhere meanwhile: the typing stays on the revision it was typed on.
			'mail-replyset-show': [() => ok(reads++ < 2 ? three : replysetData(1, 5, written(3)))],
			'mail-replyset-part-send': [pending],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		view.typeReply(3, 'Thursday works.');
		view.typeShared('Our answer.');
		// To the Inbox page and back: V9 is left, then opened again.
		view.close();
		await view.openSet(1);
		expect(view.replies[2]?.text).toBe('Thursday works.');
		expect(view.shared).toBe('Our answer.');
		expect(view.unsaved).toBe(true);
		// The newest read is shown; the drafts keep the revision they were typed on (F7k re-check 16, finding 110).
		expect(view.set?.revision).toBe(5);
		// Saved by the revision it was typed on, so the change made elsewhere is a conflict, said.
		await view.saveSet();
		expect(named('mail-replyset-update')[0]?.input.revision).toBe(4);
		expect(view.notice?.code).toBe('REPLYSET_CHANGED');
	});

	it('recheck 53: an inbox question past its expiry locks nothing, is never looked up, and Cancel stays offered', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', {
					details: { notification: 'n1', expiresAt: 1_000_000 + 600_000 },
				}),
			],
		});
		// As M45 does: V9 is read again on its own only while `outstanding` says so.
		// F7k re-check 29: a question's state is never looked up, and nothing is concluded from time passing; the read after
		// the send is fresh, so nothing is outstanding and nothing is a dead end.
		expect(named('confirmation-get')).toHaveLength(0);
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		expect(undated(view.outcome)).not.toMatch(/did not go|Not sent/);
		expect(view.replies[0]?.editable).toBe(true);
		// A fresh read shows the set at the question's revision with nothing sending: Cancel is offered (the contract, 6).
		expect(view.canCancel).toBe(true);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 54: once the last edit is cleared, the newest read of the set is shown at once', async () => {
		const newer = replysetData(
			1,
			6,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sent', text: 'Yes.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'partial', sharedText: 'New shared.' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(newer)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		view.typeReply(3, 'Draft.');
		// The check reads revision 6 while reply 3 is typed in: untouched fields follow it, the draft kept (finding 110).
		await view.refresh();
		expect(view.set?.revision).toBe(6);
		expect(view.shared).toBe('New shared.');
		expect(view.replies[2]?.text).toBe('Draft.');
		view.typeReply(3, 'Yes.');
		expect(view.unsaved).toBe(false);
		expect(view.set?.revision).toBe(6);
		expect(view.shared).toBe('New shared.');
	});

	it('recheck 55: a send Loam asks in the shell locks nothing and is never concluded, read as often as V9 is', async () => {
		const { view, named, clock } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [shell],
		});
		await ticks(view, clock, 10);
		// Nothing is held (F7k re-check 9) and every read is fresh, so nothing awaits a refresh (re-check 29).
		expect(view.canRecheck).toBe(true);
		const reads = named('mail-replyset-show').length;
		await view.refresh();
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(view.replies[0]?.editable).toBe(true);
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		expect(undated(view.outcome)).not.toMatch(/^Not sent/);
	});

	it('recheck 56: a read that recovers lets go the notice an earlier failed read left', async () => {
		const { client } = scripted({
			'mail-replyset-show': [
				ok(three),
				failed('MOUNT_UNREACHABLE'),
				ok(replysetData(1, 5, written(3))),
			],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		await view.refresh();
		expect(undated(view.notice?.text)).toMatch(/didn’t get a usable answer from Mail/);
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		expect(view.notice).toBeNull();
	});

	it('recheck 57: a shell send is never let go as time passes, and Mail is never asked to withdraw it', async () => {
		const { view, named, clock } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'asked', { details: { overlay: 'o1' } }),
			],
		});
		await ticks(view, clock, 100);
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		expect(view.waiting).toBe(true);
		expect(view.replies[0]?.editable).toBe(true);
		// The way out is Cancel this send, which raises the revision; there is no withdrawal (F7k re-check 9).
		expect(view.canCancel).toBe(true);
		expect(named('overlay-dismiss')).toHaveLength(0);
	});

	it('recheck 58: a draft outlives a reply’s passing through another send, and is not dropped by a read', async () => {
		const handing = replysetData(
			1,
			4,
			[...written(2), { reply: 3, state: 'sending', text: 'Yes.' }],
			{ state: 'sending' }
		);
		const failedThree = replysetData(
			1,
			5,
			// Nothing sent is open, as Mail settles it (re-check 36, finding 240).
			[...written(2), { reply: 3, state: 'failed', outbound: 8, text: 'Yes.' }],
			{ state: 'open' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(handing), ok(failedThree)],
			'mail-replyset-part-send': [pending],
		});
		view.typeReply(3, 'Draft.');
		await view.refresh();
		// Mail shows reply 3 being sent: locked, its draft kept but not counted until it is settled (finding 66), and
		// shown apart from Mail's body (F7k re-check 11, finding 77).
		expect(view.replies[2]?.text).toBe('Yes.');
		expect(view.replies[2]?.kept).toBe('Draft.');
		expect(view.replies[2]?.locked).toBe(true);
		await view.refresh();
		expect(view.replies[2]?.text).toBe('Draft.');
		expect(view.replies[2]?.editable).toBe(true);
		expect(view.unsaved).toBe(true);
	});

	it('recheck 59: an older answer never undoes a send a newer read settled', async () => {
		const { view, waiting } = await held(pending);
		// A check begins and is slow to be answered.
		void view.refresh();
		await settle();
		const older = waiting('mail-replyset-show')[0];
		// Retry reads the set: reply 1 went, reply 2 did not.
		const retried = view.retry();
		await settle();
		waiting('mail-replyset-show')
			.filter((call) => call !== older)[0]
			?.answer(ok(oneSent));
		await retried;
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		// The older read answers with the set as it was: dropped whole (finding 61), and later failures say nothing of it.
		older?.answer(ok(three));
		await drain(waiting, {
			'mail-replyset-show': () => failed('MOUNT_UNREACHABLE'),
			'mail-status': () => quiet,
		});
		expect(view.set?.revision).toBe(5);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		// The question was asked at revision 4: a read at 5 lets it go (the contract, 5).
		expect(view.waiting).toBe(false);
	});

	it('recheck 60: a question the set moved past is let go, and Mail’s states are read whatever is typed', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(oneSent)],
			'mail-replyset-part-send': [pending],
		});
		view.typeShared('Our answer.');
		const reads = named('mail-replyset-show').length;
		await view.refresh();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(view.replies[0]?.editable).toBe(false);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(view.waiting).toBe(false);
		expect(view.shared).toBe('Our answer.');
	});

	it('recheck 61: a failed read older than an accepted one says nothing', async () => {
		const { view, waiting, clock } = await held(failed('MOUNT_UNREACHABLE'));
		// A check whose reads fail spends one, so the next waits.
		const check = view.refresh();
		await drain(waiting, { 'mail-replyset-show': () => failed('MOUNT_UNREACHABLE') });
		await check;
		view.close();
		const opening = view.openSet(1);
		await settle();
		const slow = waiting('mail-replyset-show')[0];
		clock.now += 60_000;
		void view.refresh();
		await drain(
			waiting,
			{ 'mail-replyset-show': () => ok(both), 'mail-status': () => quiet },
			slow
		);
		slow?.answer(failed('MOUNT_UNREACHABLE'));
		await opening;
		await settle();
		expect(view.set?.revision).toBe(5);
		expect(view.notice).toBeNull();
	});

	it('recheck 62: a preview that fails lets go the preview shown before it', async () => {
		const { client } = scripted({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				failed('SEND_OUTCOME_UNKNOWN', 'unknown', { details: { outbound: 9 } }),
			],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		await previewIds(view, [1], { part: 1 });
		const first = lastPreview(view);
		expect(first && 'raw' in first ? first.items : []).toHaveLength(1);
		await previewIds(view, [1], { part: 1 });
		const second = lastPreview(view);
		expect(second && 'raw' in second).toBe(false);
		expect(view.batchPreviews).toHaveLength(1);
		expect(undated(refusedPreviewText(view))).toMatch(
			/^Mail said: No new send of this set can start/
		);
		expect(second && 'refused' in second && second.kind).toBe('refused');
	});

	it('recheck 63: a refresh whose check read the set does not read it again', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [pending],
		});
		const reads = named('mail-replyset-show').length;
		await view.refresh();
		// No question is looked up (F7k re-check 29): the refresh is one read of the set.
		expect(named('confirmation-get')).toHaveLength(0);
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
	});
});
