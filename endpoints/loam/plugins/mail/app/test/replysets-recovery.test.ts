/**
 * V9 after a reload (#4358, F7k re-check 16, finding 109): a V9 that starts anew holds none of the inbox questions its
 * app raised, so it asks Loam once (`confirmation-list`) for those still waiting and keeps each part send's as its own.
 * Then it offers Cancel this send and says beside Save that saving cancels it, as for a question raised before the
 * reload. The engine stays the guard: Cancel only raises the set's revision.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const NOW = 1_000_000;
/** Beside Save until Loam has said which questions still wait (`SAVE_MAY_CANCEL`). */
const SAVE_MAY_CANCEL =
	'Loam hasn’t said yet whether a send of this set waits for your answer. Saving now cancels one that does';
const four = replysetData(1, 4, written(3));

/** A waiting confirmation as `confirmation-list` gives it. */
const waiting = (
	notification: string,
	input: Record<string, unknown>,
	command = 'mail-replyset-part-send'
) => ({ notification, command, input, expiresAt: NOW + 600_000 });

const listed = (...confirmations: unknown[]): CommandResult<unknown> => ok({ confirmations });

/** A V9 started anew, as after a reload, over a scripted client; set 2 reads as its own. */
function fresh(answers: Record<string, Answer[]> = {}) {
	const script = scripted({
		'mail-replyset-show': [
			(input) => (input.replyset === 2 ? ok(replysetData(2, 7, written(2))) : ok(four)),
		],
		'mail-replyset-update': [ok(replysetData(1, 5, written(3)))],
		...answers,
	});
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => NOW,
		() => {}
	);
	return { ...script, view };
}

describe('V9 after a reload: the questions it raised, found again (#4358)', () => {
	it('recheck 109: a waiting part send of the set shown offers Cancel and the Save warning, and Cancel fences it', async () => {
		const { view, named } = fresh({
			'confirmation-list': [
				listed(waiting('n1', { replyset: 1, revision: 4, createdAt: MADE, replies: [1, 2] })),
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(true);
		expect(view.cancelText).toBe('Cancel the send waiting for replies 1 and 2');
		expect(view.saveNote).toBe(
			'Saving now cancels the send waiting for your answer in Loam, for replies 1 and 2'
		);
		await view.cancelSend();
		// Cancel saves the shared text unchanged at the question's revision: the engine refuses the held send.
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			sharedText: '',
		});
	});

	it('recheck 109: keeps no part send Loam lists for another copy of the set, made anew under its id (#4453)', async () => {
		const { view } = fresh({
			'confirmation-list': [
				listed(waiting('n1', { replyset: 1, revision: 4, createdAt: MADE - 1, replies: [1, 2] })),
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(false);
		expect(view.saveNote).not.toMatch(/waiting for your answer/);
	});

	it('recheck 109: keeps only part sends of this set at the revision shown', async () => {
		const { view } = fresh({
			'confirmation-list': [
				listed(
					// Another set's, an older revision's, another command's and one V9 cannot read.
					waiting('n2', { replyset: 2, revision: 7, replies: [1] }),
					waiting('n3', { replyset: 1, revision: 3, replies: [1] }),
					waiting('n4', { replyset: 1, revision: 4, replies: [1] }, 'mail-draft-send'),
					waiting('n5', { replyset: 1, revision: 4, replies: 'all' }),
					{ notification: 7, command: 'mail-replyset-part-send', input: {} }
				),
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(false);
		expect(view.saveNote).not.toMatch(/cancels/);
		// Set 2's is its own once it is shown.
		await view.openSet(2);
		await settle();
		expect(view.canCancel).toBe(true);
		expect(view.cancelText).toBe('Cancel the send waiting for reply 1');
	});

	it('recheck 109: asks once, and again on the next opening only after an answer it could not use', async () => {
		const { view, named } = fresh({
			'confirmation-list': [
				failed('MOUNT_TIMEOUT'),
				ok({ nothing: true }),
				listed(waiting('n1', { replyset: 1, revision: 4, replies: [3] })),
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(false);
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(false);
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(true);
		await view.openSet(2);
		await view.openSet(1);
		await settle();
		expect(named('confirmation-list')).toHaveLength(3);
	});

	it('recheck 109: a client that throws recovers nothing, still shows the set, and warns beside Save', async () => {
		const { view } = fresh({
			'confirmation-list': [
				() => {
					throw new Error('unreachable');
				},
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.set?.revision).toBe(4);
		expect(view.canCancel).toBe(false);
		expect(view.saveNote).toBe(SAVE_MAY_CANCEL);
	});

	it('recheck 109: one Loam has answered since is not taken again', async () => {
		const { view } = fresh({
			'confirmation-list': [listed(waiting('n1', { replyset: 1, revision: 4, replies: [1] }))],
		});
		view.answered(['n1']);
		await view.openSet(1);
		await settle();
		expect(view.canCancel).toBe(false);
	});

	it('recheck 109: until Loam answers, Save warns that it may cancel a send; then names it, or says nothing', async () => {
		for (const [answer, note] of [
			[
				listed(waiting('n1', { replyset: 1, revision: 4, replies: [1] })),
				'Saving now cancels the send waiting for your answer in Loam, for reply 1',
			],
			[listed(), ''],
		] as const) {
			const script = deferred();
			const view = new ReplySetsView(
				script.client,
				() => {},
				() => NOW,
				() => {}
			);
			const opening = view.openSet(1);
			await settle();
			// The set's read answers first; Loam's list is still out.
			script.waiting('mail-replyset-show')[0]?.answer(ok(four));
			await opening;
			view.typeReply(1, 'Changed.');
			expect(view.saving.replies).toEqual([1]);
			expect(view.saveNote).toBe(SAVE_MAY_CANCEL);
			script.waiting('confirmation-list')[0]?.answer(answer);
			await settle();
			expect(view.saveNote).toBe(note);
		}
	});

	it('recheck 109: an unusable answer is asked again on Check again, the warning kept until then', async () => {
		const { view, named } = fresh({
			'confirmation-list': [
				failed('MOUNT_TIMEOUT'),
				listed(waiting('n1', { replyset: 1, revision: 4, replies: [2] })),
			],
		});
		await view.openSet(1);
		await settle();
		expect(view.saveNote).toBe(SAVE_MAY_CANCEL);
		await view.recheck();
		await settle();
		expect(named('confirmation-list')).toHaveLength(2);
		expect(view.canCancel).toBe(true);
	});

	it('recheck 109: a question for a revision a read already passed is not taken back, whichever answers first', async () => {
		const five = replysetData(1, 5, written(3));
		const stale = listed(waiting('n1', { replyset: 1, revision: 4, replies: [1] }));
		for (const listFirst of [true, false]) {
			const script = deferred();
			const view = new ReplySetsView(
				script.client,
				() => {},
				() => NOW,
				() => {}
			);
			const opening = view.openSet(1);
			await settle();
			const list = script.waiting('confirmation-list')[0];
			const read = script.waiting('mail-replyset-show')[0];
			if (listFirst) list?.answer(stale);
			await settle();
			read?.answer(ok(five));
			await opening;
			if (!listFirst) list?.answer(stale);
			await settle();
			expect(view.waiting, `list first: ${listFirst}`).toBe(false);
			expect(view.canCancel, `list first: ${listFirst}`).toBe(false);
			expect(view.saveNote, `list first: ${listFirst}`).toBe('');
		}
	});

	it('recheck 109: a send asked again after recovery is one question, as Loam gives the same notification', async () => {
		const { view } = fresh({
			'confirmation-list': [listed(waiting('n1', { replyset: 1, revision: 4, replies: [1] }))],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		await view.openSet(1);
		await settle();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await view.refresh();
		expect(view.cancelText).toBe('Cancel the send waiting for reply 1');
	});
});
