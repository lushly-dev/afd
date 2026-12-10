/**
 * V9 under revision fencing, Astra's re-check 21 (step F7k, #4308): findings 135 to 140, each named `recheck N:` so one
 * `-t` pattern selects it. They follow the one-store, one-fence rule at the top of `replyset-sending.ts`: a command on a
 * set fences it, so no delivery fact is said from a read begun before; Cancel is offered only after a read past the
 * fence; a question's answer is recorded whatever the person opened since; and a newer read of the list gives the set's
 * state and counts until the set is read again. Re-check 29 kept that fence, raised by each signal, and replaced V9's
 * lookups of its questions with Loam's answer event.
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
import { actIds, previewIds } from './replyset-kit.js';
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

/** A call's answer held until the test gives it. */
function held() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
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

/** `replies` previewed and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

describe('V9: no count from a read before a refused Save (F7k re-check 21)', () => {
	it('recheck 135: no state or count is said from a read the Save’s answer came after', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [ok({ sent: 1 })],
			'mail-replyset-update': [failed('INVALID_INPUT', 'reply set 1 has already been sent')],
		});
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
				state: 'partial',
			})
		);
		await sendThese(view, [1, 2]);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		view.typeReply(3, 'Changed.');
		mail.now = lost;
		await view.saveReply(3);
		// What is said is the older read's, dated by it, and the failed read after the Save beside it (re-check 40).
		expect(undatedClaims(view)).toEqual([]);
		expect(undated(view.outcome)).toMatch(/Couldn’t refresh$/);
	});
});

describe('V9: a refused send fences every question (F7k re-check 21)', () => {
	it('recheck 136: a send refused as changed leaves no reply said not sent undated', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			'mail-replyset-part-send': [inbox, changed],
		});
		await sendThese(view, [1]);
		await view.retry();
		expect(view.canCancel).toBe(true);
		await previewIds(view, [2]);
		mail.now = lost;
		await actIds(view, [2]);
		// Cancel follows the newest read, which still shows the question's revision; the engine is the guard (re-check 40).
		expect(undatedClaims(view)).toEqual([]);
	});
});

describe('V9: a newer read of the list in the editor (F7k re-check 21)', () => {
	it('recheck 139: reopened with a draft while the set’s read fails, the list’s state and counts are shown', async () => {
		const { view, mail } = await opened({
			'mail-replyset-list': [listed({ revision: 5, state: 'sent', sentReplies: 3 })],
		});
		view.typeReply(3, 'Draft.');
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(view.state).toBe('sent');
		// No difference count from an older read of the set (F7k re-check 24, finding 160).
		expect(undated(view.about[0])).toBe('3 of 3 written · 3 sent');
		expect(undated(view.about[3])).toMatch(/at revision 5$/);
		expect(undated(view.outcome)).toBe('Every reply was sent. Couldn’t refresh');
		expect(view.replies.map((row) => undated(row.facts[0]))).toEqual(['Sent', 'Sent', 'Sent']);
		expect(view.replies[0]?.editable).toBe(false);
	});
});

describe('V9: a Save that succeeds after the person left (F7k re-check 21)', () => {
	it('recheck 140: lets go the draft it saved, so nothing is offered to save again', async () => {
		const update = held();
		const saved = ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Changed.' }]));
		const { view, mail, named } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(3, 'Changed.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		update.give(saved);
		await saving;
		mail.now = saved;
		await view.openSet(1);
		expect(view.unsaved).toBe(false);
		expect(view.saving.replies).toEqual([]);
		expect(view.replies[2]?.text).toBe('Changed.');
		expect(named('mail-replyset-update')).toHaveLength(1);
	});
});
