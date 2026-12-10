/**
 * V9's fixes from F7k's sixth and seventh re-checks (step F7k, #4308), findings 37 to 51, each named `recheck N:` so
 * one `-t` pattern selects it: every read that can change what V9 shows is numbered when it begins and an older answer
 * is dropped whole; and the summary is Mail's per-reply states once a read begun after the send's result is applied,
 * the engine's own count ("Mail reported …") before it. Re-check 9 replaced the view's hold with revision fencing: a
 * reply is locked only while Mail's read shows it `sending` or `unknown`, and a question Loam still asks can send only
 * at the revision it was asked at, so the tests of 37, 41, 42, 45 to 48 and 50 now show that, and 39's (Mail's status
 * read for a lost send) is gone with that read.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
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
const pending = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });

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
	view.choose(1, true);
	view.choose(2, true);
	await view.review();
	await view.send();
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
 * V9 on a deferred client, set 1 shown, replies 1 and 2 sent and the send's answer `result`; Mail's read after the
 * preview's answer shows the set unchanged, and its read after the send's answers `after` (F7k re-check 29).
 */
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

/**
 * Answers every held call of each command named but `kept`, a few turns over, so calls begun meanwhile are answered
 * too.
 */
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

describe('V9: one unsettled send per set, and reads applied in order (F7k re-check 6)', () => {
	it('recheck 37: while a question waits another send of the set may be asked, and nothing is locked', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(2))),
				ok(partPreview(1, 4, written(1, 3))),
			],
			'mail-replyset-part-send': [pending, failed('CONFIRMATION_DECLINED')],
		});
		await view.refresh();
		// F7k re-check 9: the engine sends either only at revision 4, and the first that delivers anything moves it.
		expect(view.replies[0]?.editable).toBe(true);
		view.choose(3, true);
		expect(view.chosen).toEqual([3]);
		await view.review();
		expect(view.canSend).toBe(true);
		await view.send();
		expect(named('mail-replyset-part-send').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [1, 2] },
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [3] },
		]);
		// The decline is said as its own result, and the first question still waits at revision 4 (re-check 29).
		expect(undated(view.notice?.text)).toMatch(
			/^Loam reported that this send was declined\. Nothing was sent$/
		);
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Nothing sent yet`);
		expect(view.canCancel).toBe(true);
	});

	it('recheck 38: a set read dropped as older settles nothing, and nothing is read from it', async () => {
		const handing = replysetData(
			1,
			4,
			[{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'sending' }
		);
		const { view, waiting, calls } = await held(failed('MOUNT_UNREACHABLE'));
		// A check begins, and its read is slow; a second check's read shows Mail sending reply 1.
		void view.refresh();
		await settle();
		const slow = waiting('mail-replyset-show')[0];
		void view.refresh();
		await settle();
		await drain(waiting, { 'mail-replyset-show': () => ok(handing) }, slow);
		// The slow read, of the set before Mail began, comes last: dropped whole.
		slow?.answer(ok(three));
		await drain(waiting, { 'mail-replyset-show': () => ok(handing) });
		expect(calls.filter((call) => call.name === 'mail-status')).toHaveLength(0);
		// A lost answer raises no question V9 knows of (re-check 29).
		expect(view.waiting).toBe(false);
		// The newest read stands: reply 1 is being sent, and Mail's state alone locks it (F7k re-check 9).
		expect(undated(view.replies[0]?.facts[0])).toBe('Being sent');
		expect(view.replies[0]?.editable).toBe(false);
		expect(view.replies[1]?.editable).toBe(true);
	});

	it('recheck 40: an older answer to the inbox question never reopens one answered since', async () => {
		const { view, waiting, calls } = await held(pending);
		expect(view.waiting).toBe(true);
		// Loam answers the question: V9 lets it go, and nothing it reads later raises it again (re-check 29).
		view.answered(['n1']);
		expect(view.waiting).toBe(false);
		void view.refresh();
		await drain(waiting, { 'mail-replyset-show': () => ok(three) });
		void view.refresh();
		await drain(waiting, { 'mail-replyset-show': () => ok(three) });
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(undated(view.outcome)).toBe('Nothing sent yet');
		expect(view.replies[0]?.editable).toBe(true);
		// Its state is never looked up (the contract, 5).
		expect(calls.filter((call) => call.name === 'confirmation-get')).toHaveLength(0);
	});

	it('recheck 41: an edit to a reply the send does not name is not its outcome, and fences the question', async () => {
		const before = replysetData(
			1,
			4,
			// Reply 4 sent before, so the set is partial as Mail settles it (re-check 36, finding 240).
			[
				{ reply: 1, state: 'failed', outbound: 7, text: 'Yes.' },
				...written(2, 2),
				{ reply: 4, state: 'sent', text: 'Yes.' },
			],
			{ state: 'partial' }
		);
		const edited = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'failed', outbound: 7, text: 'Yes.' },
				...written(1, 2),
				{ reply: 3, text: 'Changed.' },
				{ reply: 4, state: 'sent', text: 'Yes.' },
			],
			{ state: 'partial' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(before), ok(before), ok(before), ok(edited)],
			// Mail's preview names the recipient reply 4 went to (#4451).
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2), ['person4@example.com']))],
			'mail-replyset-part-send': [pending],
		});
		expect(view.waiting).toBe(true);
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		// The edit is no outcome of the send: reply 1 is said as Mail shows it. Under revision fencing it moved the set
		// on, so Loam's question can send nothing now, and no wait is said (F7k re-check 9; re-check 29).
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(view.outcome)).not.toMatch(/Sent|failed/);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(view.replies[0]?.editable).toBe(true);
	});

	it('recheck 43: a reported send is never said as not known, and rows read before it await a refresh', async () => {
		const { view, clock } = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [
				ok({ replyset: 1, revision: 5, state: 'partial', sent: 2, sentCopies: 2 }),
			],
		});
		// The send fences every set: reply 3, not named, awaits a read too (the contract, 2).
		// No count is said from rows read before the send (F7k re-check 17, finding 113).
		await ticks(view, clock, 10);
		expect(view.canRecheck).toBe(true);
		expect(undated(view.outcome)).not.toMatch(/not known/);
		await view.recheck();
		expect(undated(view.notice?.text)).toBe('Mail reported: the send finished');
	});

	it('recheck 44: a send of unknown outcome says what Mail reported, and never a count', async () => {
		const unknown = failed('SEND_OUTCOME_UNKNOWN', 'unknown', {
			details: { replyset: 1, reply: 2, outbound: 9, sent: 1, remaining: 0 },
		});
		const slot = await sent({
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [unknown],
		});
		// Its own result with its reason, while every reply awaits a fresh read (re-check 29).
		expect(undated(slot.view.notice?.text)).not.toMatch(/\d sent/);
	});

	it('recheck 45: a locked reply’s box is neither checked nor enabled', async () => {
		// Mail's read shows reply 1 being sent and reply 2 of unknown outcome: only that locks them (F7k re-check 9).
		const locked = replysetData(
			1,
			4,
			[
				{ reply: 1, state: 'sending', text: 'Yes.' },
				{ reply: 2, state: 'unknown', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'sending' }
		);
		const { view } = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(locked)],
			'mail-replyset-part-send': [pending],
		});
		expect(view.chosen).toEqual([]);
		for (const row of view.replies.slice(0, 2)) {
			expect(row.chosen).toBe(false);
			expect(row.locked).toBe(true);
			expect(row.choosable).toBe(false);
		}
		expect(view.replies[2]?.locked).toBe(false);
		// The template binds each box to the row's own selection, and disables it whenever the view would refuse the
		// choice, a lock among the reasons (F7k re-check 31, finding 205).
		const template = readFileSync(
			fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)),
			'utf8'
		);
		const box = template.slice(template.indexOf('class="choose-reply"'));
		expect(box.slice(0, box.indexOf('</violet-checkbox'))).toMatch(
			/\?disabled="\$\{\(r, c\) => c\.parent\.replysetBusy \|\| !r\.choosable\}"[\s\S]*\?checked="\$\{\(r\) => r\.chosen\}"/
		);
	});

	it('recheck 46: Save while a question waits saves, after saying it cancels that send', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [pending],
			'mail-replyset-update': [
				ok(replysetData(1, 5, written(3), { sharedText: 'Thursday works.' })),
			],
		});
		expect(view.saveNote).toBe(
			'Saving now cancels the send waiting for your answer in Loam, for replies 1 and 2'
		);
		view.typeShared('Thursday works.');
		expect(await view.saveSet()).toBe(true);
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, sharedText: 'Thursday works.' },
		]);
		// The revision moved, so Loam's question can send nothing now (F7k re-check 9).
		expect(undated(view.outcome)).toBe('Saved');
		expect(view.waiting).toBe(false);
		expect(view.saveNote).toBe('');
		const template = readFileSync(
			fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)),
			'utf8'
		);
		expect(template).toMatch(
			/class="save-answers"[\s\S]{0,80}\?disabled="\$\{\(x\) => x\.replysetBusy \|\| !x\.replysetSaving\.answers\}"[\s\S]{0,200}x\.replysetSaving\.note/
		);
	});
});

describe('V9: the held send, checked whatever is typed, and shown from the newest read (F7k re-check 7)', () => {
	it('recheck 47: a reply saved while a question waits is saved at the revision it was typed on', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [pending],
			'mail-replyset-update': [
				ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Thursday works.' }])),
			],
		});
		view.typeReply(3, 'Thursday works.');
		expect(await view.saveReply(3)).toBe(true);
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, reply: 3, text: 'Thursday works.' },
		]);
		expect(undated(view.outcome)).toBe('Reply 3 saved');
		expect(view.waiting).toBe(false);
		const template = readFileSync(
			fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)),
			'utf8'
		);
		expect(template).toMatch(
			/class="save-reply"[\s\S]{0,200}\?disabled="\$\{\(r, c\) => c\.parent\.replysetBusy \|\| !c\.parent\.replysetSaving\.replies\.includes\(r\.reply\)\}"/
		);
	});

	it('recheck 48: typing not saved never stops Mail’s reads of a send', async () => {
		let delivered = false;
		const { view, named, clock } = await sent({
			'mail-replyset-show': [() => ok(delivered ? both : three)],
			'mail-replyset-part-send': [pending],
		});
		view.typeShared('Thursday works.');
		await ticks(view, clock, 2);
		const reads = named('mail-replyset-show').length;
		// Mail sent both meanwhile, and the inbox's question still cannot be read.
		delivered = true;
		await view.refresh();
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(view.waiting).toBe(false);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(view.shared).toBe('Thursday works.');
	});

	it('recheck 49: a set opened while a check read it newer shows that read, never nothing', async () => {
		const { client, waiting } = deferred();
		const clock = { now: 1_000_000 };
		const view = new ReplySetsView(
			client,
			() => {},
			() => clock.now
		);
		const opened = view.openSet(1);
		await settle();
		waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opened;
		view.choose(1, true);
		view.choose(2, true);
		const reviewed = view.review();
		await settle();
		waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(2))));
		await settle();
		waiting('mail-replyset-show')[0]?.answer(ok(three));
		await reviewed;
		const sending = view.send();
		await settle();
		waiting('mail-replyset-part-send')[0]?.answer(failed('MOUNT_UNREACHABLE'));
		await settle();
		waiting('mail-replyset-show')[0]?.answer(failed('MOUNT_UNREACHABLE'));
		await sending;
		// A check whose reads fail spends one, so the next waits.
		const check = view.refresh();
		await drain(waiting, { 'mail-replyset-show': () => failed('MOUNT_UNREACHABLE') });
		await check;
		// The person opens the set again; its read is slow, and a check begun later reads both replies sent.
		view.close();
		const opening = view.openSet(1);
		await settle();
		const slow = waiting('mail-replyset-show')[0];
		clock.now += 60_000;
		void view.refresh();
		await drain(waiting, { 'mail-replyset-show': () => ok(both) }, slow);
		slow?.answer(ok(three));
		await opening;
		await settle();
		expect(view.loading).toBe(false);
		expect(view.set?.revision).toBe(5);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.about[0])).toMatch(/· 2 sent ·/);
	});

	it('recheck 50: a send Loam asks in the shell holds nothing, and Cancel this send fences it with no edit', async () => {
		const { view, named } = await sent({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'asked', { details: { overlay: 'o1' } }),
			],
			// The shared text saved again as it is: the engine raises the revision with no edit.
			'mail-replyset-update': [ok(replysetData(1, 5, written(3)))],
		});
		await view.refresh();
		expect(view.waiting).toBe(true);
		expect(view.replies[0]?.editable).toBe(true);
		expect(view.canCancel).toBe(true);
		await view.cancelSend();
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, sharedText: '' },
		]);
		expect(named('overlay-dismiss')).toHaveLength(0);
		expect(undated(view.outcome)).toBe(
			'Send cancelled: confirming Loam’s question now sends nothing'
		);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('recheck 51: a preview that fails is a failed read, and one refused for an earlier unknown send names it', async () => {
		const { client, named } = scripted({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [
				failed('MOUNT_UNREACHABLE'),
				failed('SEND_OUTCOME_UNKNOWN', 'unknown', { details: { outbound: 9 } }),
			],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.choose(1, true);
		await view.review();
		expect(undated(view.ceiling?.text)).toBe(
			'Loam didn’t get a usable answer from Mail. Try checking again'
		);
		expect(view.ceiling?.text).not.toMatch(/went|not known/);
		await view.review();
		expect(undated(view.ceiling?.text)).toMatch(/^Mail said: No new send of this set can start/);
		expect(view.ceiling?.text).toMatch(/an earlier send \(attempt 9\)/);
		expect(view.ceiling?.text).toMatch(/Inbox page/);
		expect(named('mail-replyset-part-send')).toHaveLength(0);
	});
});
