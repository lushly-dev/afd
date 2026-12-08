/**
 * V9 under revision fencing (F7k re-check 9, step F7k, #4308), findings 64 to 70, each named `recheck N:` so one `-t`
 * pattern selects it. Mail's engine is the guard: a part send goes only at the revision it was asked at, and every
 * save, and every send that delivers anything, raises it. So a reply is locked only while Mail's read shows it
 * `sending` or `unknown`; a question Loam still asks holds nothing and is never concluded from time passing; and what
 * the person typed keeps the revision it was typed on, so a Save after the set moved is told of the conflict. Findings
 * 67 to 69 were about the hold this replaced: their tests show the new behaviour.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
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
/** Reply 3 sent by another writer: replies 1 and 2 still open, at a revision moved on. */
const threeSent = replysetData(1, 5, [...written(2), { reply: 3, state: 'sent', text: 'Yes.' }], {
	state: 'partial',
});
const quiet = ok({ outbound: { sending: 0, unknown: 0, unknownSends: [] } });
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });

/** V9 showing set 1, its clock the test's. */
function viewOf(answers: Record<string, Answer[]>) {
	const clock = { now: 1_000_000 };
	const script = scripted(answers);
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	return { ...script, view, clock };
}

/** V9 showing set 1 at revision 4, replies 1 and 2 chosen and checked, then Send pressed. */
async function sent(answers: Record<string, Answer[]>) {
	const shown = viewOf({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	await shown.view.openSet(1);
	shown.view.choose(1, true);
	shown.view.choose(2, true);
	await shown.view.review();
	await shown.view.send();
	return shown;
}

/** V9 on a deferred client, set 1 shown, replies 1 and 2 sent, the send's answer `result` and the read after it `after`. */
async function held(result: CommandResult<unknown>, after: CommandResult<unknown> = ok(three)) {
	const script = deferred();
	const view = new ReplySetsView(script.client);
	const opened = view.openSet(1);
	await settle();
	script.waiting('mail-replyset-show')[0]?.answer(ok(three));
	await opened;
	view.choose(1, true);
	view.choose(2, true);
	const reviewed = view.review();
	await settle();
	script.waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(2))));
	await settle();
	script.waiting('mail-replyset-show')[0]?.answer(ok(three));
	await reviewed;
	const sending = view.send();
	await settle();
	script.waiting('mail-replyset-part-send')[0]?.answer(result);
	await settle();
	script.waiting('mail-replyset-show')[0]?.answer(after);
	await sending;
	return { ...script, view };
}

/** Answers every held call of each command named, a few turns over, so calls begun meanwhile are answered too. */
async function drain(
	waiting: ReturnType<typeof deferred>['waiting'],
	answers: Record<string, () => CommandResult<unknown>>
): Promise<void> {
	for (let turn = 0; turn < 6; turn++) {
		await settle();
		for (const [name, answer] of Object.entries(answers))
			for (const call of waiting(name)) call.answer(answer());
	}
}

describe('V9: drafts keep the revision they were typed on (F7k re-check 9)', () => {
	it('recheck 64: a draft’s base revision never moves on a read, so its Save is told of the conflict', async () => {
		// While a send of replies 1 and 2 waits, another writer's send of reply 3 is of unknown outcome at revision 5;
		// it is then settled as not sent, at 6. The send's checks read both whatever is typed.
		const unknown = replysetData(
			1,
			5,
			[...written(2), { reply: 3, state: 'unknown', text: 'Yes.' }],
			{
				state: 'unknown',
			}
		);
		const settled = replysetData(
			1,
			6,
			// Nothing sent is open, as Mail settles it (re-check 36, finding 240).
			[...written(2), { reply: 3, state: 'failed', text: 'Yes.' }],
			{
				state: 'open',
			}
		);
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(unknown), ok(settled)],
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		view.typeReply(3, 'Draft.');
		await view.refresh();
		await view.refresh();
		expect(view.replies[2]?.text).toBe('Draft.');
		expect(view.replies[2]?.editable).toBe(true);
		await view.saveReply(3);
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			reply: 3,
			text: 'Draft.',
		});
		expect(view.notice?.code).toBe('REPLYSET_CHANGED');
		expect(view.replies[2]?.text).toBe('Draft.');
	});

	it('recheck 65: a draft on a reply Mail shows sent goes before the read is weighed, so the read is shown', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(threeSent)],
			'mail-replyset-part-send': [inbox],
		});
		view.typeReply(3, 'Draft.');
		await view.refresh();
		// Reply 3 went: its draft is let go, nothing typed is left, and the newest read is shown whole.
		expect(view.unsaved).toBe(false);
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('Yes.');
		expect(view.replies[2]?.editable).toBe(false);
		// Another reply can be checked: nothing asks to be saved first.
		view.choose(1, true);
		await view.review();
		expect(undated(view.notice?.text) ?? '').not.toMatch(/Save what you changed/);
		expect(named('mail-replyset-part-preview')).toHaveLength(2);
	});

	it('recheck 66: a draft on a reply of unknown outcome is kept across a visit to the Inbox page', async () => {
		const unknown = replysetData(
			1,
			5,
			[...written(2), { reply: 3, state: 'unknown', text: 'Yes.' }],
			{
				state: 'unknown',
			}
		);
		// Settled on the Inbox page as not sent.
		const settled = replysetData(
			1,
			6,
			// Nothing sent is open, as Mail settles it (re-check 36, finding 240).
			[...written(2), { reply: 3, state: 'failed', text: 'Yes.' }],
			{
				state: 'open',
			}
		);
		const { view } = viewOf({ 'mail-replyset-show': [ok(three), ok(unknown), ok(settled)] });
		await view.openSet(1);
		view.typeReply(3, 'Draft.');
		// Away and back: Mail now shows reply 3 of unknown outcome, locked, its draft kept.
		view.close();
		await view.openSet(1);
		expect(view.replies[2]?.locked).toBe(true);
		// Mail's body is the one to check in Sent; the draft is shown apart (F7k re-check 11, finding 77).
		expect(view.replies[2]?.text).toBe('Yes.');
		expect(view.replies[2]?.kept).toBe('Draft.');
		// To the Inbox page to settle it, and back.
		view.close();
		await view.openSet(1);
		expect(view.replies[2]?.text).toBe('Draft.');
		expect(view.replies[2]?.editable).toBe(true);
		expect(view.unsaved).toBe(true);
	});
});

describe('V9: a question Loam still asks holds nothing (F7k re-check 9)', () => {
	it('recheck 67: after a late confirmation, the view never says on its own guess that the replies did not go', async () => {
		let delivered = false;
		const { view, named, clock } = await sent({
			'mail-replyset-show': [() => ok(delivered ? both : three)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', {
					details: { notification: 'n1', expiresAt: 1_000_000 + 600_000 },
				}),
			],
			'mail-status': [quiet],
		});
		for (let tick = 0; tick < 30; tick++) {
			clock.now += 60_000;
			await view.refresh();
			if (view.canRecheck) await view.recheck();
			expect(undated(view.outcome)).not.toMatch(/did not go|^Not sent/);
		}
		expect(view.replies[0]?.editable).toBe(true);
		// The person confirms late, in Loam: the set read next shows both sent.
		delivered = true;
		await view.refresh();
		// Said from Mail's read alone (F7k re-check 29): both replies sent, the set partly sent.
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.replies[1]?.facts[0])).toBe('Sent');
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 68: a fresh view is not blocked, and a send that goes fences the question asked before it', async () => {
		// The second view's send of reply 3 goes, raising the revision; the engine then refuses the first question,
		// asked at revision 4 (`an_overlapping_send_approved_at_the_same_revision_is_refused` in the engine's
		// `tests/f7j_part_send_races.rs` pins that two confirmations at one revision cannot both send).
		let reads = 0;
		const script = scripted({
			// Each view reads the set as it opens, after its preview and after its send: the second's send moves it.
			'mail-replyset-show': [() => ok(reads++ < 5 ? three : threeSent)],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(2))),
				ok(partPreview(1, 4, written(1, 3))),
			],
			'mail-replyset-part-send': [
				inbox,
				ok({ replyset: 1, revision: 5, state: 'partial', sent: 1 }),
			],
		});
		const first = new ReplySetsView(script.client);
		await first.openSet(1);
		first.choose(1, true);
		first.choose(2, true);
		await first.review();
		await first.send();
		expect(first.waiting).toBe(true);
		// A reload: a fresh view of the same set.
		const fresh = new ReplySetsView(script.client);
		await fresh.openSet(1);
		expect(fresh.replies[0]?.editable).toBe(true);
		fresh.choose(3, true);
		await fresh.review();
		expect(fresh.canSend).toBe(true);
		await fresh.send();
		expect(script.named('mail-replyset-part-send').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [1, 2] },
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [3] },
		]);
		// The first view reads the set moved on: its question can send nothing now, so it no longer waits, and the set is
		// said as Mail's read shows it (F7k re-check 29), its replies 1 and 2 open and never said sent.
		await first.refresh();
		expect(first.waiting).toBe(false);
		expect(undated(first.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(first.replies[0]?.facts[0])).not.toBe('Sent');
		expect(first.canCancel).toBe(false);
	});

	it('recheck 69: a question declined in the shell leaves nothing locked', async () => {
		const { view, named, clock } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(2))),
				ok(partPreview(1, 4, written(2))),
			],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'asked', { details: { overlay: 'o1' } }),
				failed('CONFIRMATION_PENDING', 'asked', { details: { overlay: 'o2' } }),
			],
			'mail-replyset-update': [ok(replysetData(1, 5, written(3), { sharedText: 'Ours.' }))],
		});
		// The person declines in the shell: the view cannot read that, and the set is unchanged.
		for (let tick = 0; tick < 10; tick++) {
			clock.now += 60_000;
			await view.refresh();
		}
		for (const row of view.replies) expect(row.editable).toBe(true);
		// The same replies can be asked again, and Save saves.
		view.choose(1, true);
		view.choose(2, true);
		await view.review();
		await view.send();
		expect(named('mail-replyset-part-send')).toHaveLength(2);
		view.typeShared('Ours.');
		expect(await view.saveSet()).toBe(true);
		expect(named('mail-replyset-update')).toHaveLength(1);
	});
});

describe('V9: reads in order, failures with successes (F7k re-check 9)', () => {
	it('recheck 70: a failed read, once accepted, is never cleared by an older success arriving after it', async () => {
		const { view, waiting } = await held(failed('MOUNT_UNREACHABLE'));
		// A refresh's check reads the set, slowly.
		void view.refresh();
		await settle();
		const slow = waiting('mail-replyset-show')[0];
		// Retry reads it again, and that newer read fails.
		const retried = view.retry();
		await settle();
		waiting('mail-replyset-show')
			.find((call) => call !== slow)
			?.answer(failed('MOUNT_UNREACHABLE'));
		await retried;
		expect(undated(view.notice?.text)).toMatch(/didn’t get a usable answer from Mail/);
		// The older read succeeds last: dropped whole, so the failure and its Retry stay.
		slow?.answer(ok(three));
		await drain(waiting, { 'mail-replyset-show': () => failed('MOUNT_UNREACHABLE') });
		expect(undated(view.notice?.text)).toMatch(/didn’t get a usable answer from Mail/);
		expect(view.notice?.offer).toBe('retry');
	});
});
