/**
 * V9 under revision fencing, Astra's re-check 18 (step F7k, #4308): findings 118 to 122, each named `recheck N:` so one
 * `-t` pattern selects it, and the rule they share: one "uncertain since" mark per reply. Any event that may have
 * delivered a reply marks it; while it is marked its row and the count await a refresh and nothing says it did not go;
 * only a successful read of the set begun after the mark clears it. Re-check 29 made that one fence for every set V9
 * holds, raised by each signal, and removed V9's lookups of its questions: Loam's answer event is the signal instead.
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

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [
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
			}),
		],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	await view.openSet(1);
	return { ...script, view, mail, clock };
}

/** Reply 1 previewed and sent. */
async function sendOne(view: ReplySetsView): Promise<void> {
	await previewIds(view, [1]);
	await actIds(view, [1]);
}

describe('V9: a preview refused as work running (F7k re-check 18)', () => {
	it('recheck 120: WORK_RUNNING reads the set again, so a reply being sent shows locked', async () => {
		const { view, mail, named } = await opened({
			'mail-replyset-part-preview': [failed('WORK_RUNNING', 'This is still running')],
		});
		mail.now = ok(
			replysetData(
				1,
				4,
				[
					{ reply: 1, text: 'Yes.' },
					{ reply: 2, state: 'sending', text: 'Yes.' },
					{ reply: 3, text: 'Yes.' },
				],
				{ state: 'sending' }
			)
		);
		const reads = named('mail-replyset-show').length;
		await previewIds(view, [2]);
		expect(named('mail-replyset-show').length).toBe(reads + 1);
		expect(view.replies[1]?.locked).toBe(true);
		expect(view.replies[1]?.editable).toBe(false);
	});
});

describe('V9: a send refusal’s notice (F7k re-check 18)', () => {
	it('recheck 121: once the reread shows the attempt settled, no empty "Not sent:" comes back', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-send': [
				failed('SEND_OUTCOME_UNKNOWN', 'an earlier send', { details: { outbound: 9 } }),
			],
		});
		// The reread after the refusal shows attempt 9, reply 2's, settled as sent.
		mail.now = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, text: 'Yes.' },
					{ reply: 2, state: 'sent', outbound: 9, text: 'Yes.' },
					{ reply: 3, text: 'Yes.' },
				],
				{ state: 'partial' }
			)
		);
		await sendOne(view);
		expect(undated(outcomeNoticeText(view)) ?? '').not.toMatch(/^Not sent: ?$/);
		expect(lastOutcome(view)?.kind).toBe('changed');
	});
});

describe('V9: an unknown attempt replaced by a later one (F7k re-check 18)', () => {
	it('recheck 122: the words to settle attempt 9 retire once its reply shows a later attempt', async () => {
		const attempt = (outbound: number, state: string) =>
			ok(
				replysetData(
					1,
					outbound - 4,
					[
						{ reply: 1, state, outbound, text: 'Yes.' },
						{ reply: 2, text: 'Yes.' },
						{ reply: 3, text: 'Yes.' },
					],
					{ state: state === 'unknown' ? 'unknown' : 'partial' }
				)
			);
		const { view, mail } = await opened({
			'mail-replyset-part-preview': [
				failed('SEND_OUTCOME_UNKNOWN', 'an earlier send', { details: { outbound: 9 } }),
			],
		});
		mail.now = attempt(9, 'unknown');
		await previewIds(view, [2]);
		expect(refusedPreviewText(view)).toMatch(/attempt 9/);
		// Reply 1, settled and sent again, now shows attempt 10.
		mail.now = attempt(10, 'sent');
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(refusedPreviewText(view)).toBeNull();
	});
});

describe('V9: one fence per set (F7k re-check 21, replacing re-check 18’s marks)', () => {
	it('with only a newer read of the list, only its state and counts are shown (F7k re-check 22, rule 6)', async () => {
		/** Reply 1 sent and reply 2 failed at revision 5: an older read of the set with failure and retry words. */
		const failedTwo = ok(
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
		const RETRY = /failed|try again|Not sent|not sent/;
		for (const [state, sent] of [
			['sent', 3],
			['partial', 2],
		] as const) {
			const list = {
				id: 1,
				revision: 6,
				state,
				account: 1,
				story: null,
				totalReplies: 3,
				readyReplies: 3,
				sentReplies: sent,
				createdAt: 1_764_800_000_000,
				updatedAt: 1_764_800_000_006,
			};
			const { view, mail } = await opened({
				'mail-replyset-list': [ok({ replysets: [list], nextCursor: null })],
			});
			mail.now = failedTwo;
			await view.retry();
			expect(undated(view.replies[1]?.facts[0]), state).toMatch(RETRY);
			// A draft keeps the set shown across a read of it that fails.
			view.typeReply(3, 'Draft.');
			await view.openList();
			mail.now = lost;
			await view.openSet(1);
			expect(view.state, state).toBe(state);
			// No difference count from an older read of the set (F7k re-check 24, finding 160).
			expect(undated(view.about[0]), state).toMatch(new RegExp(`· ${sent} sent$`));
			expect(undated(view.outcome), state).toBe(
				`${state === 'sent' ? 'Every reply was sent' : 'Partly sent: the rest can be sent later'}. Couldn’t refresh`
			);
			// A reply's failure or retry is the set's older read's, dated by it (re-check 40).
			expect(undatedClaims(view), state).toEqual([]);
			for (const row of view.replies) {
				if (state === 'sent') {
					expect(undated(row.facts[0]), state).toBe('Sent');
					expect(row.text, state).toMatch(/^Sent: its body is shown once the set is read again/);
					// Which went the list does not say: each reply's state is the set's older read's, dated by it (re-check 40).
				} else expect(row.facts[0], state).toMatch(/^Sent$| · read started at /);
			}
		}
	});

	it('a conflict is shown before a Save replaces the change, wherever the person went (F7k re-check 23, 147)', async () => {
		/** Another writer's change at revision 5. */
		const theirs = ok(
			replysetData(1, 5, [...written(1), { reply: 2, text: 'Theirs.' }, ...written(1, 3)])
		);
		const leaves = {
			list: (view: ReplySetsView) => view.openList(),
			close: async (view: ReplySetsView) => view.close(),
		};
		for (const [where, leave] of Object.entries(leaves))
			for (const during of ['the Save’s answer', 'its read again']) {
				const name = `left for the ${where} during ${during}`;
				let give: (result: CommandResult<unknown>) => void = () => {};
				const pending = new Promise<CommandResult<unknown>>((resolve) => {
					give = resolve;
				}) as unknown as CommandResult<unknown>;
				const saveHeld = during === 'the Save’s answer';
				const { view, mail, named } = await opened({
					'mail-replyset-update': [saveHeld ? () => pending : failed('REPLYSET_CHANGED'), theirs],
				});
				view.typeReply(3, 'Mine.');
				if (!saveHeld) mail.now = pending;
				const saving = view.saveReply(3);
				await settle();
				mail.now = lost;
				await leave(view);
				give(saveHeld ? failed('REPLYSET_CHANGED') : theirs);
				await saving;
				mail.now = theirs;
				await view.openSet(1);
				expect(undated(view.notice?.text), name).toMatch(/changed elsewhere/);
				expect(view.replies[2]?.text, name).toBe('Mine.');
				// Shown: the next Save replaces that change on purpose, at the revision the person sees.
				await view.saveReply(3);
				const revisions = named('mail-replyset-update').map((call) => call.input.revision);
				expect(revisions, name).toEqual([4, 5]);
			}
	});
});
