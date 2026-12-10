/**
 * V9's reads of Mail's answers (F7k re-check 33, step F7k, #4308): findings 217 to 220, each named `recheck N:` so one
 * `-t` pattern selects it, and the rule that every answer V9 cannot use is a failed read, never thrown. 217 and the rule
 * run through M45's real update loop (`Updates`, as `elements.ts` wires it). Findings 214 to 216 are the kernel's. The
 * rule's answers grew in re-check 34 (findings 222 to 225): another set, nested collections malformed, counts that
 * disagree with the replies, an update at the wrong revision, rows whose counts disagree, and previews it cannot use;
 * and in re-check 35 (findings 230, 231, 233 and 234): a set without its shared text, an update without what it
 * submitted, rows whose state their counts contradict, and previews without a recipient or a body; and in re-check 36
 * (findings 239 and 240): previews that disagree with the set's fresh read, and sets whose state their counts contradict;
 * and in re-check 37 (findings 243 and 246): states Mail does not have, and a Save's answer that lets go only what it
 * submitted; and in re-check 38 (findings 249 and 250): sets with no replies or one reply twice, and previews from
 * another address or naming a recipient sent to that no reply shows sent.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { LOST_AT, LOST_SAVE_AT, undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds } from './replyset-kit.js';
import { type Answer, failed, listReads, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
/** Set `id` as the list reads it: at revision 4, nothing sent, unless `extra` says otherwise. */
const row = (id: number, extra: Record<string, unknown> = {}) => ({
	id,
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
});
const listOf = (rows: unknown[]) => ok({ replysets: rows, nextCursor: null });

/** Answers of a set's read, Save or Cancel that V9 cannot use: no set, or one malformed. */
const set = three.replyset;
const first = set.replies[0] as (typeof set.replies)[number];
const withInputs = (answers: unknown) => ({ ...first, inputs: { ...first.inputs, answers } });
/** A preview of reply 1 of set 1 at revision 4 whose reply has `content`. */
const previewWith = (content: Record<string, unknown>) => {
	const preview = partPreview(1, 4, written(1)).replyset;
	return { replyset: { ...preview, replies: [{ ...preview.replies[0], content }] } };
};
const BAD_SETS: Array<[string, CommandResult<unknown>]> = [
	['a success with no set', ok({})],
	['a null set', ok({ replyset: null })],
	['a set with no revision', ok({ replyset: { id: 1 } })],
	['a set with a reply that is no record', ok({ replyset: { ...set, replies: [null] } })],
	['a set whose content is text', ok({ replyset: { ...set, content: 'x' } })],
	['a set whose replies are no list', ok({ replyset: { ...set, replies: 'x' } })],
	// Re-check 34 (findings 222 and 224).
	['another set', ok(replysetData(2, 4, written(3)))],
	['another set at the next revision', ok(replysetData(2, 5, written(3)))],
	['a reply’s answers that are no list', ok({ replyset: { ...set, replies: [withInputs({})] } })],
	[
		'a reply’s answer that is no record',
		ok({ replyset: { ...set, replies: [withInputs([null])] } }),
	],
	[
		'a reply’s inputs that are text',
		ok({ replyset: { ...set, replies: [{ ...first, inputs: 'x' }] } }),
	],
	[
		'a reply’s recipient that is text',
		ok({
			replyset: { ...set, replies: [{ ...first, content: { ...first.content, recipient: 'x' } }] },
		}),
	],
	['a question that is no record', ok({ replyset: { ...set, content: { questions: [null] } } })],
	[
		'counts of two sent beside no replies',
		ok({ replyset: { ...set, totalReplies: 2, readyReplies: 0, sentReplies: 2, replies: [] } }),
	],
	['a total that is not the replies’', ok({ replyset: { ...set, totalReplies: 4 } })],
	['a sent count no reply shows', ok({ replyset: { ...set, sentReplies: 1 } })],
	['a written count the replies do not show', ok({ replyset: { ...set, readyReplies: 1 } })],
	// Re-check 35 (finding 230).
	[
		'a set with no shared text',
		ok({ replyset: { ...set, content: { trust: 'content', questions: [] } } }),
	],
	[
		'a shared text that is no text',
		ok({ replyset: { ...set, content: { ...set.content, sharedText: 5 } } }),
	],
	// Re-check 36 (finding 240): a state its sent count does not allow, as for a list's row.
	[
		'a set open with a reply sent',
		ok({
			replyset: {
				...set,
				state: 'open',
				sentReplies: 1,
				replies: [{ ...first, state: 'sent' }, ...set.replies.slice(1)],
			},
		}),
	],
	['a set sent with no reply sent', ok({ replyset: { ...set, state: 'sent' } })],
	// Re-check 37 (finding 246): a state Mail's engine does not have.
	[
		'a reply pending',
		ok({
			replyset: { ...set, replies: [{ ...first, state: 'pending' }, ...set.replies.slice(1)] },
		}),
	],
	['a set pending', ok({ replyset: { ...set, state: 'pending' } })],
	// Re-check 38 (finding 249): no reply to show, or one reply twice.
	[
		'a set with no replies',
		ok({ replyset: { ...set, totalReplies: 0, readyReplies: 0, sentReplies: 0, replies: [] } }),
	],
	[
		'a set with reply 1 twice',
		ok({ replyset: { ...set, totalReplies: 2, readyReplies: 2, replies: [first, first] } }),
	],
];
/** A Save's or Cancel's success at a revision other than the one after the one asked at (finding 223). */
const BAD_UPDATES: Array<[string, CommandResult<unknown>]> = [
	['the revision asked at', ok(three)],
	['two revisions on', ok(replysetData(1, 6, written(3)))],
	// Re-check 35 (finding 231): the next revision, holding neither the reply's text nor the shared text submitted.
	[
		'the next revision without what was submitted',
		ok(replysetData(1, 5, written(3), { sharedText: 'Other.' })),
	],
];
/** Previews V9 cannot use for reply 1 of set 1 at revision 4 (finding 225). */
const BAD_PREVIEWS: Array<[string, CommandResult<unknown>]> = [
	['a success with nothing in it', ok({})],
	['a preview naming reply 2', ok(partPreview(1, 4, [{ reply: 2 }]))],
	['a preview naming replies 1 and 2', ok(partPreview(1, 4, written(2)))],
	['a preview naming no reply', ok(partPreview(1, 4, []))],
	['a preview of set 2', ok(partPreview(2, 4, written(1)))],
	['a preview at revision 5', ok(partPreview(1, 5, written(1)))],
	[
		'a preview whose replies are no list',
		ok({ replyset: { ...partPreview(1, 4, []).replyset, replies: 'x' } }),
	],
	[
		'a preview whose recipients sent are text',
		ok(partPreview(1, 4, written(1), 'x' as unknown as string[])),
	],
	// Re-check 35 (finding 234): a reply without a recipient's address or a written body.
	['a reply with no content', ok(previewWith({}))],
	['a reply with no address', ok(previewWith({ to: '', subject: 'Re', text: 'Yes.' }))],
	[
		'a reply with a blank body',
		ok(previewWith({ to: 'a@example.com', subject: 'Re', text: '   ' })),
	],
	// Re-check 36 (finding 239): a reply the set's fresh read at the same revision does not show.
	[
		'a preview of reply 1 to Bea with another body',
		ok(partPreview(1, 4, [{ reply: 1, address: 'bea@example.com', text: 'Other.' }])),
	],
	[
		'a preview of reply 1 under another subject',
		ok(partPreview(1, 4, [{ reply: 1, subject: 'Re: Friday' }])),
	],
	// Re-check 38 (finding 250): another sender, or a recipient sent to that the fresh read shows no reply sent to.
	[
		'a preview from another address',
		ok({ replyset: { ...partPreview(1, 4, written(1)).replyset, from: 'other@example.org' } }),
	],
	[
		'a preview naming a recipient already sent to that no reply shows sent',
		ok(partPreview(1, 4, written(1), ['person2@example.com'])),
	],
];
/** Answers of the list that V9 cannot use. */
const BAD_LISTS: Array<[string, CommandResult<unknown>]> = [
	['a success with no rows', ok({})],
	['rows that are no list', ok({ replysets: null, nextCursor: null })],
	['a row with no id', ok({ replysets: [{ ...row(1), id: 'x' }], nextCursor: null })],
	['a cursor that is no text', ok({ replysets: [row(1)], nextCursor: 5 })],
	// Re-check 34 (finding 224).
	[
		'a row with more sent than replies',
		ok({ replysets: [row(1, { sentReplies: 4 })], nextCursor: null }),
	],
	[
		'a row with more written than replies',
		ok({ replysets: [row(1, { readyReplies: 4 })], nextCursor: null }),
	],
	[
		'a row with a count below none',
		ok({ replysets: [row(1, { sentReplies: -1 })], nextCursor: null }),
	],
	// Re-check 35 (finding 233): a state its sent count does not allow.
	['a sent row with none sent', ok({ replysets: [row(1, { state: 'sent' })], nextCursor: null })],
	[
		'a sent row with two of three sent',
		ok({ replysets: [row(1, { state: 'sent', sentReplies: 2 })], nextCursor: null }),
	],
	['an open row with one sent', ok({ replysets: [row(1, { sentReplies: 1 })], nextCursor: null })],
	[
		'a partial row with none sent',
		ok({ replysets: [row(1, { state: 'partial' })], nextCursor: null }),
	],
	[
		'a partial row with all sent',
		ok({ replysets: [row(1, { state: 'partial', sentReplies: 3 })], nextCursor: null }),
	],
];

/** Mail as the test has it: each read of the set and the list, and each change, answer with these. */
interface Mail {
	now: Answer;
	list: CommandResult<unknown>;
	update: CommandResult<unknown>;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = { now: ok(three), list: listOf([row(1)]), update: lost };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [() => mail.list],
		'mail-replyset-update': [() => mail.update],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	return { ...script, view, mail, clock };
}

/** M45's update loop on V9, wired as `elements.ts` wires it, with no events but the head. */
function loop(shown: ReturnType<typeof viewOf>) {
	const { view, clock } = shown;
	const api: EventsV1 = {
		async list(options = {}) {
			return { events: [], cursor: options.since ?? 'c0', hasMore: false };
		},
	};
	const updates = new Updates({
		client: shown.client,
		events: api,
		environment: { every: () => () => {}, visible: () => true },
		refresh: () => view.refresh(),
		answered: (notifications) => view.answered(notifications),
		wakes: () => true,
	});
	return {
		start: () => updates.start(),
		tick: async () => {
			clock.now += 60_000;
			await updates.tick();
		},
	};
}

/**
 * Ticks until the loop stops reading `command`, at most `most` times: the reads it made. The list's reads are the
 * view's own, not the loop's reads of Mail's count of reply-set changes (F7k re-check 35).
 */
async function ticksOut(
	m45: ReturnType<typeof loop>,
	named: (command: string) => Array<{ name: string; input: Record<string, unknown> }>,
	command: string,
	most = 8
): Promise<number> {
	const of = () => (command === 'mail-replyset-list' ? listReads(named) : named(command));
	const before = of().length;
	for (let turn = 0; turn < most; turn++) await m45.tick();
	const after = of().length;
	await m45.tick();
	expect(of()).toHaveLength(after);
	return after - before;
}

/** `replies` previewed and sent through the kit path. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

describe('V9: a read answered with no set it can use (F7k re-check 33)', () => {
	it('recheck 217: a list answered with no rows it can use is a failed read, then Check again', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		mail.list = listOf([row(1, { state: 'sending' })]);
		await view.openList();
		const m45 = loop(shown);
		mail.list = ok({});
		await m45.start();
		await ticksOut(m45, named, 'mail-replyset-list');
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a Cancel answered with no set (F7k re-check 33)', () => {
	it('recheck 218: is said as lost, and Mail is read again at once', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view, mail, named } = shown;
		await view.openSet(1);
		await sendThese(view, [1]);
		expect(view.canCancel).toBe(true);
		mail.update = ok({});
		mail.now = lost;
		const reads = named('mail-replyset-show').length;
		await view.cancelSend();
		// An answer arrived that could not be used: said so, never as one Mail did not give (finding 300).
		expect(view.notice?.text).toMatch(LOST_AT);
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		mail.now = ok(replysetData(1, 5, written(3)));
		await view.refresh();
		expect(view.notice).toBeNull();
	});
});

describe('V9: a Save whose answer timed out (F7k re-check 33)', () => {
	it('recheck 219: keeps the draft and its base, said as lost in the info tone', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		mail.update = failed('MOUNT_TIMEOUT');
		// Mail saved it before Loam's deadline passed: the read after it shows the text at the revision moved on.
		mail.now = ok(replysetData(1, 5, [{ reply: 1, text: 'New.' }, ...written(2, 2)]));
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.tone).toBe('info');
		expect(undated(view.notice?.text)).toBe(
			'Reply 1: Loam didn’t get a usable answer from Mail. Whether this was saved is not known. Saving again reports a conflict if it was'
		);
		expect(view.notice?.offer).not.toBe('retry');
		expect(view.replies[0]?.text).toBe('New.');
		// Saved again, it is still on the revision it was typed on, so Mail reports the conflict if the first was saved.
		mail.update = failed('REPLYSET_CHANGED');
		await view.saveReply(1);
		const updates = named('mail-replyset-update') as Array<{ input: { revision?: number } }>;
		expect(updates.at(-1)?.input.revision).toBe(4);
	});
});

describe('V9: writing kept apart, and a list read that names no reply (F7k re-check 33)', () => {
	it('recheck 220: stays neutral until a fresh detail read, or the list shows every reply sent', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'Draft.');
		mail.now = oneSent;
		await view.refresh();
		expect(view.unsent[0]?.label).toMatch(/Mail sent its saved version/);
		// A send is signalled; the list then shows two of three sent, naming neither, and the set's read fails.
		mail.list = listOf([row(1, { state: 'partial', revision: 6, sentReplies: 2 })]);
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(view.unsentNote).not.toMatch(/Mail sent/);
		// The list shows the whole set sent: every reply went.
		mail.list = listOf([row(1, { state: 'sent', revision: 7, sentReplies: 3 })]);
		await view.openList();
		await view.openSet(1);
		expect(view.unsent[0]?.label).toMatch(/Mail sent its saved version/);
	});
});

describe('V9: every answer it cannot use is a failed read, never thrown (F7k re-check 33, the rule)', () => {
	it('a set’s read, a Cancel’s and a Save’s answer, and the list’s, each end at Check again', async () => {
		for (const [what, bad] of BAD_SETS) {
			// The set's read, through the loop.
			const reading = viewOf();
			await reading.view.openSet(1);
			const m45 = loop(reading);
			reading.mail.now = bad;
			await m45.start();
			await ticksOut(m45, reading.named, 'mail-replyset-show');
			expect(reading.view.canRecheck, `read: ${what}`).toBe(true);

			// Cancel's answer, and every read after it.
			const cancelling = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
			await cancelling.view.openSet(1);
			await sendThese(cancelling.view, [1]);
			expect(cancelling.view.canCancel, `cancel: ${what}`).toBe(true);
			cancelling.mail.update = bad;
			cancelling.mail.now = bad;
			await cancelling.view.cancelSend();
			expect(cancelling.view.notice?.text, `cancel: ${what}`).toMatch(LOST_AT);
			const afterCancel = loop(cancelling);
			await afterCancel.start();
			await ticksOut(afterCancel, cancelling.named, 'mail-replyset-show');
			expect(cancelling.view.canRecheck, `cancel: ${what}`).toBe(true);

			// Save's answer, and every read after it.
			const saving = viewOf();
			await saving.view.openSet(1);
			saving.view.typeReply(1, 'New.');
			saving.mail.update = bad;
			saving.mail.now = bad;
			expect(await saving.view.saveReply(1), `save: ${what}`).toBe(false);
			expect(saving.view.replies[0]?.text, `save: ${what}`).toBe('New.');
			const afterSave = loop(saving);
			await afterSave.start();
			await ticksOut(afterSave, saving.named, 'mail-replyset-show');
			expect(saving.view.canRecheck, `save: ${what}`).toBe(true);
		}
		for (const [what, bad] of BAD_LISTS) {
			const listing = viewOf();
			await listing.view.openList();
			const m45 = loop(listing);
			listing.mail.list = bad;
			await listing.view.recheck();
			await m45.start();
			await ticksOut(m45, listing.named, 'mail-replyset-list');
			expect(listing.view.canRecheck, `list: ${what}`).toBe(true);
			expect(undated(listing.view.notice?.text), `list: ${what}`).toBe(
				'Loam didn’t get a usable answer from Mail. Try again'
			);
		}
		for (const [what, bad] of BAD_UPDATES) {
			// Save's answer: lost, the draft kept on its base, Mail read again.
			const saving = viewOf();
			await saving.view.openSet(1);
			saving.view.typeReply(1, 'New.');
			saving.mail.update = bad;
			expect(await saving.view.saveReply(1), `save: ${what}`).toBe(false);
			expect(saving.view.replies[0]?.text, `save: ${what}`).toBe('New.');
			// An answer arrived that could not be used: said so, never as one Mail did not give (finding 300).
			expect(saving.view.notice?.text, `save: ${what}`).toMatch(LOST_SAVE_AT);
			saving.mail.update = failed('REPLYSET_CHANGED');
			await saving.view.saveReply(1);
			const saves = saving.named('mail-replyset-update') as Array<{ input: { revision?: number } }>;
			expect(saves.at(-1)?.input.revision, `save: ${what}`).toBe(4);

			// Cancel's answer: lost, a signal, said as such while the read after it fails.
			const cancelling = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
			await cancelling.view.openSet(1);
			await sendThese(cancelling.view, [1]);
			cancelling.mail.update = bad;
			cancelling.mail.now = failed('MOUNT_UNREACHABLE');
			await cancelling.view.cancelSend();
			expect(cancelling.view.notice?.text, `cancel: ${what}`).toMatch(LOST_AT);
		}
		// Re-check 37 (finding 243): a Save's answer it can use lets go only what the Save submitted.
		{
			const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Tuesday.' };
			const saving = viewOf();
			saving.mail.now = ok(replysetData(1, 4, written(3), { questions: [question] }));
			await saving.view.openSet(1);
			saving.view.typeAnswer(9, 'Wednesday.');
			saving.mail.now = ok(three);
			await saving.view.refresh();
			saving.view.typeShared('Thursday works.');
			saving.mail.update = ok(
				replysetData(1, 5, written(3), { questions: [question], sharedText: 'Thursday works.' })
			);
			saving.mail.now = saving.mail.update;
			expect(await saving.view.saveSet(), 'save: an answer not submitted').toBe(true);
			expect(saving.view.questions[0]?.answer, 'save: an answer not submitted').toBe('Wednesday.');
		}
		for (const [what, bad] of BAD_PREVIEWS) {
			const previewing = viewOf({ 'mail-replyset-part-preview': [bad] });
			await previewing.view.openSet(1);
			const reads = previewing.named('mail-replyset-show').length;
			await previewIds(previewing.view, [1]);
			const preview = lastPreview(previewing.view);
			expect(preview && 'refused' in preview, `preview: ${what}`).toBe(true);
			expect(preview && 'refused' in preview ? preview.kind : null, `preview: ${what}`).toBe(
				'changed'
			);
			expect(previewing.named('mail-replyset-show'), `preview: ${what}`).toHaveLength(reads + 1);
			await previewing.view.refresh();
			expect(() => previewing.view.batchPreviews, `preview: ${what}`).not.toThrow();
		}
	});
});
