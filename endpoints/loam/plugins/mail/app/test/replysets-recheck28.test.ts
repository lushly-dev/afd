/**
 * V9 under revision fencing, Astra's re-check 28 (step F7k, #4308): findings 176 to 181, each named `recheck N:` so one
 * `-t` pattern selects it, and one test of Rule A. Re-check 29 replaced Rules A and B with the contract in
 * `replyset-sending.ts`: delivery comes only from a fresh read of Mail, a command's own result is said only as what Mail
 * reported (one on the zero-delivery list, `provesNoneSent`, may say the send did not run), and every signal fences the
 * set. V9 no longer looks its questions up, so 179's receipt and copies in Sent went with it. 177 and 178 run through
 * M45's real update loop (`Updates`, as `elements.ts` wires it).
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
/** Set 1 as the list reads it: at revision 4, nothing sent. */
const listed = () =>
	ok({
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

/**
 * V9 on set 1 at revision 4: each read of the set answers with `mail.now`, the list's with `mail.list` and Mail's status
 * with `mail.status`, which never moves unless a test moves it, so M45's loop reads V9 again only while it is
 * outstanding.
 */
async function opened(answers: Record<string, Answer[]> = {}, told: () => void = () => {}) {
	const mail: {
		now: CommandResult<unknown>;
		list: CommandResult<unknown>;
		status: CommandResult<unknown>;
	} = {
		now: ok(three),
		list: listed() as CommandResult<unknown>,
		status: ok(statusOf([1, 10])),
	};
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [() => mail.list],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		'mail-status': [() => mail.status],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(script.client, told, () => clock.now);
	await view.openSet(1);
	return { ...script, view, mail, clock };
}

/** `replies` previewed and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

/** `replies` previewed, then Mail unreadable, then sent. */
async function sendUnread(
	view: ReplySetsView,
	mail: { now: CommandResult<unknown> },
	replies: number[]
): Promise<void> {
	await previewIds(view, replies);
	mail.now = lost;
	await actIds(view, replies);
}

describe('V9: a refusal of the last send (F7k re-check 28)', () => {
	it('recheck 180: is said at once and after its reads are spent, its set fenced until a read', async () => {
		const { view, mail, clock } = await opened({
			'mail-replyset-part-send': [failed('PROVIDER_UNAVAILABLE', 'down')],
		});
		await sendUnread(view, mail, [1]);
		expect(undated(outcomeNoticeText(view))).toMatch(/provider can.t be reached/);
		for (let turn = 0; turn < 6; turn++) {
			clock.now += 60_000;
			await view.refresh();
		}
		expect(view.canRecheck).toBe(true);
		expect(undated(outcomeNoticeText(view))).toMatch(/provider can.t be reached/);
	});
});

describe('V9: a lost Cancel’s notice (F7k re-check 28)', () => {
	it('recheck 181: follows each newer read, and goes once Mail shows the set moved past the question', async () => {
		const { view, mail, clock } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [lost],
		});
		await sendThese(view, [1]);
		await view.retry();
		mail.now = lost;
		await view.cancelSend();
		// Said in the info tone and nothing more (F7k re-check 29, the contract, 6).
		expect(view.notice?.tone).toBe('info');
		// Read again, unchanged: the question may still send, so Cancel is offered again and the notice goes.
		mail.now = ok(three);
		await view.retry();
		expect(view.canCancel).toBe(true);
		expect(undated(view.notice?.text) ?? '').not.toMatch(/Cancel again/);
		// Then Mail shows reply 1 sent at the next revision: Cancel is no longer offered.
		mail.now = oneSent;
		clock.now += 60_000;
		await view.refresh();
		expect(undated(view.notice?.text) ?? '').not.toMatch(/Cancel again/);
		expect(view.canCancel).toBe(false);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});
