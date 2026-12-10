/**
 * V9 under revision fencing, Astra's re-check 20 (step F7k, #4308): findings 128 to 134, each named `recheck N:` so one
 * `-t` pattern selects it. They follow the contract at the top of `replyset-sending.ts`: anything but a clean success of
 * a write marks the outstanding questions' replies, every result is recorded against its own set and revision first
 * whatever the person opened since, and the element is told before any read again. Re-check 29 replaced that contract
 * with one fence raised by each signal and removed V9's lookups of its questions; the tests keep their harms.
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
import {
	actIds,
	lastOutcome,
	outcomeNoticeText,
	previewIds,
	refusedPreviewText,
} from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const alreadySent = failed('INVALID_INPUT', 'reply set 1 has already been sent');
/** Set 1 as the list reads it: at revision 4, nothing sent, unless `extra` says otherwise. */
const listed = (extra: Record<string, unknown> = {}) =>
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
				...extra,
			},
		],
		nextCursor: null,
	});
/** What may not be said of a reply while it is marked uncertain. */
const NOT_GONE = /Not sent|0 sent|did not go|Nothing sent yet|Nothing was sent/;

/** A call's answer held until the test gives it. */
function held() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}, changed: () => void = () => {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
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

describe('V9: Cancel after a passing failure (F7k re-check 20)', () => {
	it('recheck 130: a store failure leaves Cancel offered, and a fresh read of the same revision brings it back', async () => {
		const { view, named } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('STORE_FAILED'), alreadySent, ok(three)],
		});
		await sendOne(view);
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		await view.cancelSend();
		expect(view.canCancel).toBe(true);
		await view.cancelSend();
		expect(named('mail-replyset-update')).toHaveLength(2);
		// Refused for the set's state, then the read again shows revision 4 still open: Cancel is offered again.
		expect(view.set?.revision).toBe(4);
		expect(view.canCancel).toBe(true);
	});
});

describe('V9: the list read is ordered after reconciling (F7k re-check 20)', () => {
	it('recheck 131: the list’s count is not replaced by a read of the set made while opening it', async () => {
		const { view } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-list': [listed({ state: 'partial', sentReplies: 1 })],
		});
		await sendOne(view);
		await view.openList();
		expect(undated(view.rows[0]?.about)).toMatch(
			/^Partly sent: the rest can be sent later · 1 sent · 3 of 3 written · /
		);
		expect(undated(view.rows[0]?.about)).toMatch(/· 1 sent ·/);
	});
});

describe('V9: the list’s heading (F7k re-check 20)', () => {
	it('recheck 132: carries no outcome of the set edited before', async () => {
		const { view } = await opened({
			'mail-replyset-part-send': [failed('CONFIRMATION_DECLINED')],
			'mail-replyset-list': [listed({ revision: 5, state: 'sent', sentReplies: 3 })],
		});
		await sendOne(view);
		expect(undated(outcomeNoticeText(view))).toBe(
			'Loam reported that this send was declined. Nothing was sent'
		);
		await view.openList();
		expect(undated(view.outcome)).toBe('');
		expect(view.notice).toBeNull();
		expect(undated(view.rows[0]?.about)).toMatch(
			/^Every reply was sent · 3 sent · 3 of 3 written · /
		);
	});
});

describe('V9: a send’s result is shown at once (F7k re-check 20)', () => {
	it('recheck 133: the element is told of the shell’s answer before Mail’s read again is answered', async () => {
		const seen: string[] = [];
		let view: ReplySetsView | null = null;
		const shown = await opened({ 'mail-replyset-part-send': [ok({ sent: 1 })] }, () => {
			if (view)
				seen.push(
					`${undated(view.about[0])} | ${undated(view.outcome)} | ${lastOutcome(view)?.kind ?? ''}`
				);
		});
		view = shown.view;
		const reread = held();
		await previewIds(view, [1]);
		shown.mail.now = reread.answer;
		const sending = actIds(view, [1]);
		await settle();
		// Outcome delivered to the kit at once, never a count before Mail's read (F7k re-check 29 / F9b).
		expect(seen.at(-1)).toMatch(/\| done$/);
		expect(seen.at(-1)).not.toMatch(/\b1 sent\b/);
		reread.give(
			ok(
				replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
					state: 'partial',
				})
			)
		);
		await sending;
		expect(undated(view.about[0])).toMatch(/· 1 sent ·/);
	});
});

describe('V9: a failed preview (F7k re-check 20)', () => {
	it('recheck 134: says the preview could not be read, never that nothing was sent', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-send': [lost],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1))), lost],
		});
		await previewIds(view, [1]);
		mail.now = lost;
		await actIds(view, [1]);
		expect(undatedClaims(view)).toEqual([]);
		// A fresh read lets reply 1 be previewed again (F7k re-check 29, the contract, 7); its preview's answer is lost.
		mail.now = ok(three);
		await view.refresh();
		await previewIds(view, [1]);
		expect(undated(refusedPreviewText(view))).toBe(
			'Loam didn’t get a usable answer from Mail. Try checking again'
		);
		for (const words of [refusedPreviewText(view) ?? '', undated(view.notice?.text) ?? ''])
			expect(words).not.toMatch(NOT_GONE);
	});
});
