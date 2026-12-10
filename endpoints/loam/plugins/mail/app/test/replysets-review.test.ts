/**
 * V9's fixes from F7k's first review (step F7k, #4308), one test for each finding, each named `review N:` so one `-t`
 * pattern selects it: a send's outcome learnt after it was lost or confirmed in the inbox is counted reply by reply
 * against the set and Mail's outbound, never said not to have gone while any reply went or is unknown, and never sent
 * again; saved answers and shared text show invisible characters as visible escapes; a value typed back to the saved
 * one is no longer an edit; a set is created once however often Start is pressed; and one reply too long for Loam's
 * 64 KB is told to be shortened, not sent fewer at a time.
 */

import { describe, expect, it } from 'vitest';
import { partPastCeiling } from '../src/ceiling.js';
import { ReplySetsView, UNKNOWN_TEXT } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));

/** A set after a send of replies 1 and 2 that delivered the first and failed on the second. */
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

/** V9 showing set 1 at revision 4, replies 1 and 2 chosen and checked, then Send pressed. */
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

describe('V9: the outcome of a send learnt later (F7k review, findings 1 to 3)', () => {
	it('review 1: a lost send Mail lists as unknown, or that went meanwhile, is never said not to have gone', async () => {
		// Read on open, then after the send (F7k re-check 29 / F9b).
		const before = [ok(three)];
		// Mail's read shows reply 1 of unknown outcome: said so, reply by reply (F7k re-check 9: Mail's states only).
		const listed = await sent({
			'mail-replyset-show': [
				...before,
				ok(
					replysetData(1, 5, [{ reply: 1, state: 'unknown', text: 'Yes.' }, ...written(2, 2)], {
						state: 'unknown',
					})
				),
			],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		expect(undated(listed.view.outcome)).not.toMatch(/did not go/);
		expect(undated(listed.view.outcome)).toBe(
			'A send of it has an outcome not known: settle it on the Inbox page'
		);
		expect(undated(listed.view.replies[0]?.facts[0])).toBe(
			'Whether it went is not known: settle it on the Inbox page'
		);

		// Mail cannot be read after the lost answer: nothing says it did not go, and no count is said (re-check 29).
		const short = await sent({
			'mail-replyset-show': [...before, failed('MOUNT_UNREACHABLE')],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		await short.view.refresh();
		await short.view.refresh();
		expect(undated(short.view.outcome)).not.toMatch(/did not go|Not sent/);

		// The send went meanwhile: the set read after it says so.
		const went = await sent({
			'mail-replyset-show': [
				...before,
				ok(
					replysetData(
						1,
						5,
						[
							{ reply: 1, state: 'sent', text: 'Yes.' },
							{ reply: 2, state: 'sent', text: 'Yes.' },
							...written(1, 3),
						],
						{ state: 'partial' }
					)
				),
			],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});
		expect(undated(went.view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(went.view.replies.map((row) => undated(row.facts[0])).slice(0, 2)).toEqual([
			'Sent',
			'Sent',
		]);
		for (const each of [listed, short, went])
			expect(each.named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('review 2: an inbox send confirmed as MOUNT_UNREACHABLE is checked like a lost one, never dropped', async () => {
		const { view, named } = await sent({
			// Open, after the send; then failing once Loam answers, then read.
			'mail-replyset-show': [ok(three), ok(three), failed('MOUNT_UNREACHABLE'), ok(halfSent)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		// Loam's answer event names it: a signal, never a lookup (re-check 29).
		view.answered(['n1']);
		await view.refresh();
		// Mail cannot be read: nothing says it failed or did not go, and it is still read (F7k re-check 9).
		expect(undated(view.outcome)).not.toBe(UNKNOWN_TEXT);
		await view.refresh();
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(named('confirmation-get')).toEqual([]);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('review 3: a send that delivered one reply and failed the next says how many went and how many failed', async () => {
		const lost = await sent({
			'mail-replyset-show': [ok(three), ok(halfSent)],
			'mail-replyset-part-send': [failed('MOUNT_UNREACHABLE')],
		});

		const inbox = await sent({
			'mail-replyset-show': [ok(three), ok(three), ok(halfSent)],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		inbox.view.answered(['n1']);
		await inbox.view.refresh();

		// Reply by reply, and the count, from Mail's read after it (re-check 29).
		for (const { view, named } of [lost, inbox]) {
			expect(view.replies.map((row) => undated(row.facts[0]))).toEqual([
				'Sent',
				'Not sent: its last try failed. Select this reply to try again',
				'Not sent',
			]);
			expect(undated(view.about[0])).toMatch(/· 1 sent ·/);
			expect(named('mail-replyset-part-send')).toHaveLength(1);
		}
	});
});

describe('V9: what is typed (F7k review, findings 4 and 5)', () => {
	it('review 4: direction controls in a saved answer and shared text show as visible escapes, saved only when edited', async () => {
		const { client, named } = scripted({
			'mail-replyset-show': [
				ok(
					replysetData(1, 4, written(1), {
						sharedText: 'Pay ‮gnp.exe',
						questions: [{ id: 9, revision: 1, replies: [1], question: 'Q', answer: 'Yes​‮no' }],
					})
				),
			],
			'mail-replyset-update': [ok(replysetData(1, 5, written(1)))],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		expect(view.shared).toBe('Pay [U+202E]gnp.exe');
		expect(view.questions[0]?.answer).toBe('Yes[U+200B][U+202E]no');
		expect(view.unsaved).toBe(false);
		await view.saveSet();
		expect(named('mail-replyset-update')).toEqual([]);
	});

	it("review 5: a value typed back to the saved one is no longer an edit, so a refresh takes another writer's change", async () => {
		const mine = replysetData(1, 4, written(1), {
			sharedText: 'S',
			questions: [{ id: 9, revision: 1, replies: [1], question: 'Q', answer: 'A' }],
		});
		const theirs = replysetData(1, 5, [{ reply: 1, text: 'Other', differs: true }], {
			sharedText: 'T',
			questions: [{ id: 9, revision: 2, replies: [1], question: 'Q', answer: 'B' }],
		});
		const { client, named } = scripted({
			'mail-replyset-show': [ok(mine), ok(theirs)],
			'mail-replyset-update': [ok(theirs)],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.typeReply(1, 'Mine');
		view.typeReply(1, 'Yes.');
		view.typeAnswer(9, 'X');
		view.typeAnswer(9, 'A');
		view.typeShared('Z');
		view.typeShared('S');
		expect(view.unsaved).toBe(false);
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		expect(view.replies[0]?.text).toBe('Other');
		expect(view.replies[0]?.changed).toBe(false);
		expect(view.questions[0]?.answer).toBe('B');
		expect(view.shared).toBe('T');
		expect(view.unsaved).toBe(false);
		await view.saveReply(1);
		await view.saveSet();
		expect(named('mail-replyset-update')).toEqual([]);
	});
});

describe('V9: starting a set (F7k review, finding 6)', () => {
	it('review 6: a second Start while the first create runs makes no second set', async () => {
		const { client, calls, waiting } = deferred();
		const view = new ReplySetsView(client);
		const first = view.create({ story: 4 });
		const second = view.create({ story: 4 });
		await settle();
		expect(view.creating).toBe(true);
		expect(waiting('mail-replyset-create')).toHaveLength(1);
		waiting('mail-replyset-create')[0]?.answer(ok(replysetData(8, 1, written(1))));
		expect(await first).toEqual({ replyset: 8 });
		expect(await second).toBeNull();
		expect(view.creating).toBe(false);
		expect(calls.filter((call) => call.name === 'mail-replyset-create')).toHaveLength(1);
	});
});

describe('V9: one reply past 64 KB (F7k review, finding 7)', () => {
	it('review 7: one reply too long for Loam to show is told to be shortened, not sent fewer at a time', async () => {
		const long = partPreview(1, 4, [{ reply: 3, text: 'x'.repeat(70_000) }]);
		const measured = partPastCeiling(long);
		expect(measured?.text).toMatch(
			/^Reply 3 is too long for Loam to show whole to confirm it \(69 KB, of at most 64 KB\)\. Shorten it or your shared text, then check again$/
		);

		// The engine's own refusal of one reply too large says the same.
		const { client } = scripted({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [failed('PREVIEW_TOO_LARGE')],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		await previewIds(view, [3]);
		expect(undated(refusedPreviewText(view))).toBe(
			'Mail said: Reply 3 is too long for Loam to show whole to confirm it. Shorten it or your shared text, then check again (PREVIEW_TOO_LARGE)'
		);
		const preview = lastPreview(view);
		expect(preview && 'refused' in preview).toBe(true);
	});
});
