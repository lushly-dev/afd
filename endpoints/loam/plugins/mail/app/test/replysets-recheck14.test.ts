/**
 * V9 under revision fencing, Astra's re-check 14 (step F7k, #4308): findings 99 to 101, each named `recheck N:` so one
 * `-t` pattern selects it. Another writer's save never lets a draft go; overlapping reads of the set are ordered by
 * revision; and a lost Save is never said saved. Rewritten in re-check 15 to its draft rule: a draft goes only by a
 * successful Save of it or the person's discard. Finding 102 is #4353's.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));

/** V9 showing set 1 at revision 4. */
async function opened(answers: Record<string, Answer[]>) {
	const script = scripted({ 'mail-replyset-show': [ok(three)], ...answers });
	const view = new ReplySetsView(script.client);
	await view.openSet(1);
	return { ...script, view };
}

describe('V9: only a lost Save is decided by its text (F7k re-check 14)', () => {
	it('recheck 99: another writer saving a draft’s words never lets the draft or its revision go', async () => {
		const matching = replysetData(1, 5, [
			{ reply: 1, text: 'Mine.' },
			{ reply: 2, text: 'Yes.' },
			{ reply: 3, text: 'Yes.' },
		]);
		const changed = replysetData(1, 6, [
			{ reply: 1, text: 'Theirs.' },
			{ reply: 2, text: 'Yes.' },
			{ reply: 3, text: 'Yes.' },
		]);
		const { view, named } = await opened({
			'mail-replyset-show': [ok(three), ok(matching), ok(changed)],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		view.typeReply(1, 'Mine.');
		view.typeReply(2, 'Other.');
		// No Save: another writer saves reply 1 as typed here, then changes it again.
		await view.refresh();
		await view.refresh();
		expect(view.replies[0]?.text).toBe('Mine.');
		expect(view.replies[0]?.changed).toBe(true);
		// Its Save still goes by the revision it was typed on, so it is told of the change.
		await view.saveReply(1);
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			reply: 1,
			text: 'Mine.',
		});
	});
});

describe('V9: overlapping reads are ordered by revision (F7k re-check 14)', () => {
	it('recheck 100: Retry’s read of a higher revision is shown though a refresh’s lower one came first', async () => {
		const unknownTwo = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'unknown', outbound: 7, text: 'Yes.' },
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
		const retrying = view.retry();
		await settle();
		const refreshing = view.refresh();
		await settle();
		const [retried, refreshed] = script.waiting('mail-replyset-show');
		expect(refreshed).toBeDefined();
		// The refresh's read of revision 4 comes first, Retry's of revision 5 after it.
		refreshed?.answer(ok(three));
		await refreshing;
		retried?.answer(ok(unknownTwo));
		await retrying;
		expect(view.set?.revision).toBe(5);
		expect(view.replies[1]?.locked).toBe(true);
		expect(view.replies[1]?.editable).toBe(false);
		expect(undated(view.replies[1]?.facts[0])).not.toBe('Not sent');
	});
});

describe('V9: a lost Save is never said saved (F7k re-check 14, rewritten in 15)', () => {
	// Rewritten in F7k re-check 15 to the draft rule: no read decides a lost Save, and a sent reply's draft is kept apart.
	it('recheck 101: a reply Mail sent with other text is never said saved, and the draft is kept apart', async () => {
		const sentOther = replysetData(
			1,
			6,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const { view } = await opened({
			'mail-replyset-show': [ok(three), ok(sentOther)],
			'mail-replyset-update': [failed('MOUNT_UNREACHABLE')],
		});
		view.typeReply(1, 'New.');
		expect(await view.saveReply(1)).toBe(false);
		expect(undated(view.outcome)).not.toBe('Reply 1 saved');
		expect(undated(view.notice?.text)).toBe(
			'Reply 1: Loam didn’t get a usable answer from Mail. Whether this was saved is not known. Saving again reports a conflict if it was'
		);
		expect(view.unsent).toEqual([
			{
				label: 'Your text for reply 1 (Mail sent its saved version; compare in Sent)',
				text: 'New.',
			},
		]);
		view.discardUnsent();
		expect(view.unsent).toEqual([]);
	});

	// Was finding 96's saved case: under the draft rule even Mail holding the same words is not a Save's answer.
	it('a lost Save of a reply Mail holds as submitted is still not said saved, and the draft is kept apart', async () => {
		const sentSame = replysetData(
			1,
			6,
			[{ reply: 1, state: 'sent', text: 'New.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const { view } = await opened({
			'mail-replyset-show': [ok(three), ok(sentSame)],
			'mail-replyset-update': [failed('MOUNT_UNREACHABLE')],
		});
		view.typeReply(1, 'New.');
		expect(await view.saveReply(1)).toBe(false);
		expect(undated(view.outcome)).not.toBe('Reply 1 saved');
		expect(view.unsent.map((row) => row.text)).toEqual(['New.']);
	});
});

describe('V9: an off-screen send is not read again for another set (#4353, F7k re-check 14)', () => {
	// Fixed by F7k's re-check 40, which removed the reconciliation that re-read such a send; this pins it.
	for (const [what, answer] of [
		['of unknown outcome', failed('SEND_OUTCOME_UNKNOWN', 'lost')],
		[
			'waiting in the inbox',
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
		],
	] as const)
		it(`recheck 102: a send ${what}, its follow-ups run, is not read while set 2 opens and refreshes four times`, async () => {
			const script = scripted({
				'mail-replyset-show': [
					(input) => (input.replyset === 1 ? ok(three) : ok(replysetData(2, 4, written(3)))),
				],
				'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
				'mail-replyset-part-send': [answer],
			});
			const timers: Array<() => void> = [];
			const view = new ReplySetsView(
				script.client,
				() => {},
				() => 1_000_000,
				(_ms, run) => timers.push(run)
			);
			await view.openSet(1);
			await previewIds(view, [1]);
			await actIds(view, [1]);
			// Its follow-up reads, at 2, 10 and 30 s, run while set 1 is shown: each reads it.
			expect(timers).toHaveLength(3);
			for (const run of timers.splice(0)) run();
			await settle();
			const readsOf = (replyset: number) =>
				script.named('mail-replyset-show').filter((call) => call.input.replyset === replyset)
					.length;
			const ofOne = readsOf(1);
			await view.openSet(2);
			for (let i = 0; i < 4; i++) await view.refresh();
			for (const run of timers.splice(0)) run();
			await settle();
			expect(readsOf(2)).toBe(5);
			expect(readsOf(1)).toBe(ofOne);
		});
});
