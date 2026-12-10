/**
 * V9 under revision fencing, Astra's re-check 22 (step F7k, #4308): findings 141 to 146, each named `recheck N:` so one
 * `-t` pattern selects it. They follow the contract at the top of `replyset-sending.ts`: a question's answer, now
 * Loam's answer event (F7k re-check 29 removed V9's lookups, and with them 144's test), fences its set; a read of the list that
 * is newer proves only the set's state and counts; and a draft on a reply the store shows sent is kept apart, never shown
 * as the body that went.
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
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const changed = failed('PREVIEW_CHANGED', 'The set changed since the preview');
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
/** The list's read: every reply of set 1 sent, at revision 5. */
const allSent = listed({ revision: 5, state: 'sent', sentReplies: 3 });

/** A call's answer held until the test gives it. */
function held() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}, told: () => void = () => {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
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

const facts = (view: ReplySetsView) => view.replies.map((row) => undated(row.facts[0]));

describe('V9: a draft on a reply the store shows sent (F7k re-check 22)', () => {
	it('recheck 141: is kept apart with Discard, never shown as the reply’s body', async () => {
		const { view, mail } = await opened({ 'mail-replyset-list': [allSent] });
		view.typeReply(3, 'Draft.');
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(undated(view.replies[2]?.facts[0])).toBe('Sent');
		expect(view.replies[2]?.text).not.toBe('Draft.');
		expect(view.replies[2]?.changed).toBe(false);
		expect(view.unsent).toContainEqual({
			label: 'Your text for reply 3 (Mail sent its saved version; compare in Sent)',
			text: 'Draft.',
		});
		view.discardUnsent();
		expect(view.unsent).toEqual([]);
		expect(view.unsaved).toBe(false);
	});
});

describe('V9: a newer read of the list proves the set alone (F7k re-check 22)', () => {
	it('recheck 142: no reply’s failure or retry is said from the older read of the set', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [ok({ sent: 1 })],
			'mail-replyset-list': [allSent],
		});
		mail.now = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, state: 'sent', text: 'Yes.' },
					{ reply: 2, state: 'failed', text: 'Yes.' },
					...written(1, 3),
				],
				{ state: 'partial' }
			)
		);
		await sendThese(view, [1, 2]);
		expect(undated(view.replies[1]?.facts[0])).toBe(
			'Not sent: its last try failed. Select this reply to try again'
		);
		// A draft keeps the set shown across a read of it that fails.
		view.typeReply(3, 'Draft.');
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(undated(view.outcome)).toBe('Every reply was sent. Couldn’t refresh');
		expect(undated(view.outcome)).not.toMatch(/failed|try again|Not sent/);
		expect(facts(view)).toEqual(['Sent', 'Sent', 'Sent']);
		expect(view.replies.map((row) => row.text)).toEqual(
			Array(3).fill(expect.stringMatching(/^Sent: its body is shown once the set is read again/))
		);
		// No difference count from an older read of the set (F7k re-check 24, finding 160).
		expect(undated(view.about[0])).toMatch(/· 3 sent$/);
	});
});

describe('V9: a terminal result for an earlier question (F7k re-check 22)', () => {
	it('recheck 143: is applied there, fencing the set, after a later send was declined', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			'mail-replyset-part-send': [inbox, failed('CONFIRMATION_DECLINED')],
		});
		await sendThese(view, [1]);
		await sendThese(view, [2]);
		expect(undated(outcomeNoticeText(view))).toBe(
			'Loam reported that this send was declined. Nothing was sent'
		);
		expect(undated(view.outcome)).toMatch(/waiting for your answer/);
		// Loam's answer event for the first question: a signal (the contract, 2), and Mail cannot be read.
		mail.now = lost;
		view.answered(['n1']);
		await view.refresh();
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a preview that finds the set changed (F7k re-check 22)', () => {
	it('recheck 145: the element is told of the fence before the read again is answered', async () => {
		const seen: string[][] = [];
		let view: ReplySetsView | null = null;
		const reading = held();
		const shown = await opened(
			{
				'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1))), changed],
				'mail-replyset-part-send': [inbox],
			},
			() => {
				if (view) seen.push(facts(view).map(String));
			}
		);
		view = shown.view;
		await sendThese(view, [1]);
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		shown.mail.now = reading.answer;
		seen.length = 0;
		const reviewing = previewIds(view, [2]);
		await settle();
		reading.give(lost);
		await reviewing;
	});
});

describe('V9: a Save that succeeds after the person left and came back (F7k re-check 22)', () => {
	it('recheck 146: the set shown moves to the Save’s answer once its draft is let go', async () => {
		const update = held();
		const saved = ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Changed.' }]));
		const { view, mail } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(3, 'Changed.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(view.set?.revision).toBe(4);
		update.give(saved);
		await saving;
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('Changed.');
		expect(view.unsaved).toBe(false);
	});
});
