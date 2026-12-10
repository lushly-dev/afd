/**
 * V9 under revision fencing, Astra's re-check 19 (step F7k, #4308): findings 123 to 127, each named `recheck N:` so one
 * `-t` pattern selects it. The one "uncertain since" mark (re-check 18) reaches every path: Cancel with no clean success
 * marks the questions it meant to fence, the list says no count while a set holds a mark and gives each set's newest
 * data, a confirmation's result is shown before Mail is read, a marked set is read whatever its send record says, and a
 * second send declined while an earlier one is unresolved is said of itself alone. Re-check 29 made the mark one fence
 * raised by each signal and removed V9's lookups of its questions: Loam's answer event is the signal instead.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated, undatedClaims } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
/** Set 1 as the list read it at revision 4, before anything went. */
const listedAt4 = ok({
	replysets: [
		{
			id: 1,
			revision: 4,
			state: 'open',
			account: 1,
			story: null,
			totalReplies: 3,
			readyReplies: 3,
			sentReplies: 0,
			createdAt: 1_764_800_000_000,
			updatedAt: 1_764_800_000_004,
		},
	],
	nextCursor: null,
});

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}, changed: () => void = () => {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listedAt4],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(script.client, changed, () => clock.now);
	await view.openSet(1);
	return { ...script, view, mail, clock };
}

/** Reply 1 previewed and sent. */
async function sendOne(view: ReplySetsView): Promise<void> {
	await previewIds(view, [1]);
	await actIds(view, [1]);
}

/** Refreshes `times` times, a minute apart, as M45 does while `outstanding`. */
async function refreshes(view: ReplySetsView, clock: { now: number }, times: number) {
	for (let tick = 0; tick < times; tick++) {
		clock.now += 60_000;
		await view.refresh();
	}
}

describe('V9: Cancel with no clean success (F7k re-check 19)', () => {
	it('recheck 123: Cancel is said done only when Mail’s answer shows the revision moved', async () => {
		const { view } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [ok(three)],
		});
		await sendOne(view);
		await view.cancelSend();
		expect(undated(view.outcome)).not.toMatch(/^Send cancelled/);
	});
});

describe('V9: the list follows the newest data (F7k re-check 19)', () => {
	it('recheck 124: a set holding a mark awaits a refresh in the list, and a newer read of the set gives its row', async () => {
		// The send's answer, lost, comes after the list was read: no read follows it yet (F7k re-check 21, rule 3).
		let give: (result: CommandResult<unknown>) => void = () => {};
		const answer = new Promise<CommandResult<unknown>>((resolve) => {
			give = resolve;
		}) as unknown as CommandResult<unknown>;
		const { view, mail } = await opened({ 'mail-replyset-part-send': [() => answer] });
		await previewIds(view, [1]);
		mail.now = lost;
		const sending = actIds(view, [1]);
		await settle();
		await view.openList();
		give(lost);
		await sending;
		// The row says what the list's read showed, dated by it (re-check 40).
		expect(undatedClaims(view)).toEqual([]);
		// The set read at revision 5 shows reply 1 sent; the list's read at revision 4 is older.
		mail.now = oneSent;
		await view.openSet(1);
		await view.openList();
		expect(undated(view.rows[0]?.about)).toMatch(
			/^Partly sent: the rest can be sent later · 1 sent · 3 of 3 written · /
		);
		expect(undated(view.rows[0]?.about)).toMatch(/· 1 sent ·/);
	});
});

describe('V9: a confirmation’s result is shown at once (F7k re-check 19)', () => {
	it('recheck 125: the element is told of the fence before Mail’s read is answered', async () => {
		const seen: string[] = [];
		let view: ReplySetsView | null = null;
		const shown = await opened({ 'mail-replyset-part-send': [inbox] }, () => {
			const facts = undated(view?.replies[0]?.facts[0]);
			if (facts) seen.push(facts);
		});
		view = shown.view;
		await sendOne(view);
		await view.refresh();
		let answer: (result: CommandResult<unknown>) => void = () => {};
		shown.mail.now = new Promise<CommandResult<unknown>>((resolve) => {
			answer = resolve;
		}) as unknown as CommandResult<unknown>;
		// Loam's answer event for the question (F7k re-check 29, a signal), then M45 reads V9 again.
		view.answered(['n1']);
		const refreshing = view.refresh();
		await settle();
		answer(oneSent);
		await refreshing;
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: a marked set is read whatever its send says (F7k re-check 19)', () => {
	it('recheck 126: after Cancel lost a race unread, the list’s refreshes read Mail and end the fence', async () => {
		/** The list as Mail has it after the race: reply 1 sent at revision 5. */
		const listedAt5 = ok({
			replysets: [
				{
					id: 1,
					revision: 5,
					state: 'partial',
					account: 1,
					story: null,
					totalReplies: 3,
					readyReplies: 3,
					sentReplies: 1,
					createdAt: 1_764_800_000_000,
					updatedAt: 1_764_800_000_005,
				},
			],
			nextCursor: null,
		});
		const { view, mail, clock, named } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
			'mail-replyset-list': [listedAt5],
		});
		await sendOne(view);
		// Cancel is offered once a read begun after the send shows the revision open (the contract, 6).
		await view.retry();
		mail.now = lost;
		await view.cancelSend();
		mail.now = oneSent;
		const reads = named('mail-replyset-list').length;
		await view.openList();
		await refreshes(view, clock, 2);
		expect(named('mail-replyset-list').length).toBeGreaterThan(reads);
		expect(undated(view.rows[0]?.about)).toMatch(/· 1 sent ·/);
	});
});

describe('V9: a second send declined (F7k re-check 19)', () => {
	it('recheck 127: declined while an earlier send of the reply is unresolved, it is said of this send alone', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-send': [lost, failed('CONFIRMATION_DECLINED')],
		});
		await previewIds(view, [1]);
		mail.now = lost;
		await actIds(view, [1]);
		// A fresh read shows it open; it is sent again, and the person declines.
		mail.now = ok(three);
		await view.refresh();
		await previewIds(view, [1]);
		mail.now = lost;
		await actIds(view, [1]);
		expect(undated(outcomeNoticeText(view))).toMatch(
			/^Loam reported that this send was declined\. Nothing was sent$/
		);
		expect(undated(view.outcome)).not.toMatch(/Not sent: reply 1/);
	});
});
