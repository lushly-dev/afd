/**
 * V9's Send (the app's amendment, 5.3, E2, Q4 (b); A-T7 and A-T11; step F7k / F9b): only the replies chosen are
 * previewed and sent through `loam-batch-review`; the part preview is read before Send and its refusal said before it;
 * a preview past what Loam shows whole is measured against the ceiling (15 short replies fit with none sent, 16 do
 * not); Send passes the previewed `replyset`, `revision` and `replies`; a target changed after the read is shown again
 * with nothing sent; `MOUNT_UNREACHABLE` offers no Retry and is never sent again; and every send names `replies`,
 * never `mail-replyset-send`.
 */

import { describe, expect, it } from 'vitest';
import {
	MOST_NAMED_REPLIES,
	mostNamedReplies,
	PREVIEW_VALUES_MAX,
	partPastCeiling,
	valuesIn,
} from '../src/ceiling.js';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { LOST, undated } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import {
	actIds,
	choosableIds,
	lastOutcome,
	lastPreview,
	outcomeNoticeText,
	previewIds,
	refusedPreviewText,
} from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

/** V9 showing set 1 at revision 4, with the engine answering each command from its queue. */
async function shown(answers: Record<string, Answer[]>) {
	const script = scripted(answers);
	const view = new ReplySetsView(script.client);
	await view.openSet(1);
	return { ...script, view };
}

/** Every send the view made names `replies`, a list of ids, and none is the whole set's send. */
function namesReplies(calls: Array<{ name: string; input: Record<string, unknown> }>) {
	expect(calls.filter((call) => call.name === 'mail-replyset-send')).toEqual([]);
	for (const call of calls.filter((each) => each.name === 'mail-replyset-part-send'))
		expect(Array.isArray(call.input.replies) && call.input.replies.length > 0).toBe(true);
}

const three = replysetData(1, 4, written(3));

describe('Send: only the replies chosen (E2)', () => {
	it('previews and sends the chosen replies alone, with the revision and replies the preview read', async () => {
		const { view, named, calls } = await shown({
			// Opened, then read again after the send (F7k re-check 29 / F9b).
			'mail-replyset-show': [
				ok(three),
				ok(
					replysetData(
						1,
						5,
						[...written(1), { reply: 2, state: 'sent', text: 'Yes.' }, ...written(1, 3)],
						{ state: 'partial' }
					)
				),
			],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1, 2)))],
			'mail-replyset-part-send': [ok({ replyset: 1, revision: 5, state: 'partial', sent: 1 })],
		});
		expect(view.batchPreviews).toEqual([]);
		await previewIds(view, [2]);
		expect(named('mail-replyset-part-preview').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [2] },
		]);
		const preview = lastPreview(view);
		expect(preview && 'raw' in preview ? preview.ids : []).toEqual([2]);
		expect(preview && 'raw' in preview).toBe(true);
		await actIds(view, [2]);
		expect(named('mail-replyset-part-send').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [2] },
		]);
		// The set is partial now, and the rest can be sent later: said from the read after the send (re-check 29).
		expect(view.set?.state).toBe('partial');
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(view.replies[1]?.facts[0])).toBe('Sent');
		expect(lastOutcome(view)?.kind).toBe('done');
		expect(view.replies.filter((row) => row.unsent).map((row) => row.reply)).toEqual([1, 3]);
		expect(choosableIds(view)).toEqual([1, 3]);
		namesReplies(calls);
	});

	it('a choice changed after the preview carries only the previewed ids and needs a new preview for another set', async () => {
		const { view, named } = await shown({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, [...written(1), ...written(1, 3)])),
			],
			'mail-replyset-part-send': [failed('CONFIRMATION_DECLINED')],
		});
		await previewIds(view, [1], { part: 1 });
		const first = lastPreview(view);
		expect(first && 'raw' in first ? first.ids : []).toEqual([1]);
		expect(first && 'raw' in first ? first.revision : -1).toBe(4);
		await previewIds(view, [1, 3], { part: 2 });
		expect(named('mail-replyset-part-preview')).toHaveLength(2);
		expect(named('mail-replyset-part-send')).toEqual([]);
		expect(lastPreview(view)?.ids).toEqual([1, 3]);
	});

	it('a reply already sent cannot be chosen', async () => {
		const { view } = await shown({
			'mail-replyset-show': [
				ok(
					replysetData(1, 4, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(1, 2)], {
						state: 'partial',
					})
				),
			],
		});
		expect(choosableIds(view)).toEqual([2]);
	});
});

describe('Send: a refusal is said before Send (A-T11)', () => {
	it.each([
		[
			'REPLYSET_INCOMPLETE',
			/^Mail said: Some replies you chose have no text yet: write them here, or ask the copilot/,
		],
		[
			'PREVIEW_TOO_LARGE',
			/^Mail said: These replies are too long to send as one: send fewer at a time \(PREVIEW_TOO_LARGE\)$/,
		],
		['INVALID_INPUT', /^Mail said: refused \(INVALID_INPUT\)$/],
		[
			'RECIPIENT_CHANGED',
			/^Mail said: Reply 2 is no longer addressed to its message's sender: leave it out here, and make it again in a new set/,
			{ replyset: 1, replies: [2] },
		],
		[
			'RECIPIENT_CHANGED',
			/^Mail said: Replies 1 and 2 are no longer addressed to their messages' senders: leave them out here, and make them/,
			{ replyset: 1, replies: [1, 2] },
		],
	])('%s: said from the preview, Send refused with no call', async (code, words, details?) => {
		const { view, named } = await shown({
			'mail-replyset-show': [ok(three), ok(three)],
			'mail-replyset-part-preview': [
				failed(code, 'refused', {
					suggestion: 'Run mail-replyset-show.',
					...(details && { details }),
				}),
			],
		});
		// Two chosen: one reply too large alone is told to be shortened instead (replysets-review, finding 7).
		await previewIds(view, [1, 2]);
		const preview = lastPreview(view);
		expect(undated(refusedPreviewText(view))).toMatch(words);
		expect(refusedPreviewText(view)).not.toContain('mail-replyset-show');
		expect(preview && 'refused' in preview).toBe(true);
		expect(named('mail-replyset-part-send')).toEqual([]);
		expect(preview && 'refused' in preview && preview.kind).toBe('refused');
	});

	it('PREVIEW_CHANGED: the set is read again and shown, and its new revision previewed next', async () => {
		const { view, named } = await shown({
			'mail-replyset-show': [ok(three), ok(replysetData(1, 6, written(3)))],
			'mail-replyset-part-preview': [failed('PREVIEW_CHANGED'), ok(partPreview(1, 6, written(1)))],
		});
		await previewIds(view, [1]);
		expect(undated(refusedPreviewText(view))).toBe(
			'Mail said: This changed since you looked (PREVIEW_CHANGED)'
		);
		expect(view.set?.revision).toBe(6);
		expect(choosableIds(view)).toContain(1);
		await previewIds(view, [1]);
		expect(named('mail-replyset-part-preview')[1]?.input).toEqual({
			replyset: 1,
			revision: 6,
			createdAt: MADE,
			replies: [1],
		});
		const second = lastPreview(view);
		expect(second && 'raw' in second).toBe(true);
	});

	it('typing not saved blocks batch review, so what goes is what the person sees', async () => {
		const { view, named } = await shown({ 'mail-replyset-show': [ok(three)] });
		view.typeReply(1, 'Changed');
		expect(named('mail-replyset-part-preview')).toEqual([]);
		expect(view.batchBlocked).toBe('Save or discard your changes first');
	});
});

describe('Send: the ceiling (5.3, Q4 (b); A-T11)', () => {
	it("measures the engine's part preview: 11 values, 12 for each named reply, 1 for each sent", () => {
		expect(valuesIn(partPreview(1, 1, []), 10_000)).toBe(11);
		expect(valuesIn(partPreview(1, 1, written(15)), 10_000)).toBe(191);
		expect(valuesIn(partPreview(1, 1, written(16)), 10_000)).toBe(203);
		expect(valuesIn(partPreview(1, 1, written(1), ['a@example.com']), 10_000)).toBe(24);
		expect(MOST_NAMED_REPLIES).toBe(15);
		expect(mostNamedReplies(3)).toBe(15);
		expect(mostNamedReplies(10)).toBe(14);
		expect(partPastCeiling(partPreview(1, 1, written(15)))).toBeNull();
		expect(valuesIn(partPreview(1, 1, written(16)))).toBeGreaterThan(PREVIEW_VALUES_MAX);
	});

	it('15 short replies with none sent fit and send once on confirm', async () => {
		const { view, named, calls } = await shown({
			'mail-replyset-show': [
				ok(replysetData(1, 4, written(20))),
				ok(replysetData(1, 5, written(20))),
			],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(15)))],
			'mail-replyset-part-send': [ok({ replyset: 1, revision: 5, sent: 15, state: 'partial' })],
		});
		const fifteen = choosableIds(view).slice(0, 15);
		expect(fifteen).toEqual(written(15).map((reply) => reply.reply));
		await previewIds(view, fifteen);
		const preview = lastPreview(view);
		expect(preview && 'raw' in preview ? partPastCeiling(preview.raw) : 'refused').toBeNull();
		await actIds(view, fifteen);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
		expect(named('mail-replyset-part-send')[0]?.input.replies).toHaveLength(15);
		namesReplies(calls);
	});

	it('16 do not: the preview measures past the ceiling, saying to send fewer at a time, with no send called', async () => {
		const { view, named } = await shown({
			'mail-replyset-show': [ok(replysetData(1, 4, written(20)))],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(16)))],
		});
		const sixteen = written(16).map((reply) => reply.reply);
		await previewIds(view, sixteen);
		const words =
			'Loam can show at most 15 replies of this set at once to confirm them, and you chose 16. Send fewer at a time: choose at most 15, then send the rest after';
		const preview = lastPreview(view);
		const past = preview && 'raw' in preview ? partPastCeiling(preview.raw) : null;
		expect(past?.text).toBe(words);
		expect(preview && 'raw' in preview ? valuesIn(preview.raw) : 0).toBeGreaterThan(
			PREVIEW_VALUES_MAX
		);
		expect(named('mail-replyset-part-send')).toEqual([]);
		expect(past?.offer).toBe('shorten');
	});

	it('fewer fit as more are sent, and the words say the limit alone (F7k re-check 35, finding 235)', () => {
		const sent = Array.from({ length: 10 }, (_, i) => `sent${i}@example.com`);
		expect(partPastCeiling(partPreview(1, 1, written(14), sent))).toBeNull();
		expect(partPastCeiling(partPreview(1, 1, written(15), sent))?.text).toBe(
			'Loam can show at most 14 replies of this set at once to confirm them, and you chose 15. Send fewer at a time: choose at most 14, then send the rest after'
		);
	});

	it('replies too long for 64 KB are refused in the view, however few', () => {
		const long = written(2).map((reply) => ({ ...reply, text: 'x'.repeat(40_000) }));
		expect(partPastCeiling(partPreview(1, 1, long))?.text).toMatch(
			/^These replies are too long for Loam to show whole to confirm them \(\d+ KB, of at most 64 KB\)\. Send fewer at a time, then send the rest after$/
		);
	});
});

describe('Send: 5.3, outcome by outcome (A-T7)', () => {
	async function asked(sendAnswer: Answer, after: Answer[] = [ok(three)]) {
		const script = await shown({
			// Opened, then read again after the send (F7k re-check 29 / F9b).
			'mail-replyset-show': [ok(three), ...after],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [sendAnswer],
			'mail-status': [ok({ outbound: { sending: 0, unknown: 0 } })],
		});
		await previewIds(script.view, [1, 2]);
		await actIds(script.view, [1, 2]);
		return script;
	}

	it('declined: nothing was sent, and the view says so', async () => {
		const { view, named } = await asked(failed('CONFIRMATION_DECLINED'));
		// Its own result, said once: a refusal before anything ran (re-check 29).
		expect(undated(outcomeNoticeText(view))).toMatch(
			/^Loam reported that this send was declined\. Nothing was sent$/
		);
		expect(undated(view.outcome)).toBe('Nothing sent yet');
		expect(named('mail-replyset-part-send')).toHaveLength(1);
		expect(view.waiting).toBe(false);
	});

	it('a target changed after the read is shown again, and nothing is sent', async () => {
		for (const code of ['PREVIEW_CHANGED', 'MOUNT_PREVIEW_CHANGED']) {
			const { view, named } = await asked(failed(code), [ok(replysetData(1, 7, written(3)))]);
			expect(undated(outcomeNoticeText(view))).toBe(
				`${code.startsWith('MOUNT_') ? 'Loam' : 'Mail'} refused: This changed since you looked (${code}). This send did not run`
			);
			expect(view.set?.revision).toBe(7);
			expect(lastOutcome(view)?.kind).toBe('changed');
			expect(view.batch?.revision).toBe(7);
			expect(named('mail-replyset-part-send')).toHaveLength(1);
		}
	});

	it("MOUNT_APPROVAL_UNAVAILABLE: Loam couldn't show it, and the way forward is to send fewer", async () => {
		const { view } = await asked(failed('MOUNT_APPROVAL_UNAVAILABLE'));
		expect(undated(outcomeNoticeText(view))).toBe(
			"Loam refused: Loam can't show all of this to confirm it: send fewer at a time (MOUNT_APPROVAL_UNAVAILABLE). This send did not run"
		);
		expect(lastOutcome(view)?.kind).toBe('changed');
	});

	it('MOUNT_UNREACHABLE: whether it went is not known, no Retry is offered, and it is never sent again', async () => {
		// The read after the lost answer fails too: nothing of how it went is said until Mail is read (re-check 29).
		const { view, named, calls } = await asked(
			failed('MOUNT_UNREACHABLE', 'gone', { retryable: true }),
			[failed('MOUNT_UNREACHABLE'), ok(three)]
		);
		expect(undated(outcomeNoticeText(view))).toBe(LOST);
		expect(lastOutcome(view)?.kind).toBe('lost');
		// No question is known to wait, so none is said and Cancel is not offered.
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		await view.refresh();
		// A fresh read says how it stands.
		expect(undated(view.outcome)).toBe('Nothing sent yet');
		expect(view.notice).toBeNull();
		expect(named('mail-replyset-part-send')).toHaveLength(1);
		namesReplies(calls);
	});

	it('MOUNT_UNREACHABLE, then the set read again: sent replies say they went', async () => {
		const sent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sent', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const { view } = await asked(failed('MOUNT_UNREACHABLE'), [ok(sent)]);
		await view.refresh();
		expect(view.waiting).toBe(false);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(view.replies.map((row) => undated(row.facts[0]))).toEqual(['Sent', 'Sent', 'Not sent']);
	});

	it('waiting in the inbox: its outcome is read from Mail once Loam answers, never sent again', async () => {
		const script = await shown({
			// Open; read again after the send while the question waits; both sent once it is answered.
			'mail-replyset-show': [
				ok(three),
				ok(three),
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
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		const { view, named } = script;
		await previewIds(view, [1, 2]);
		await actIds(view, [1, 2]);
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Nothing sent yet`);
		expect(view.canCancel).toBe(true);
		// Loam's answer event names the question: a signal, so how it went awaits a read (re-check 29).
		view.answered(['n1']);
		expect(view.waiting).toBe(false);
		await view.refresh();
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		// Its state is never looked up: Mail's read says how it went (the contract, 5).
		expect(named('confirmation-get')).toEqual([]);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
	});

	it('asked in the shell: Loam asks there, and the set read again says how it stands', async () => {
		const { view } = await asked(failed('CONFIRMATION_PENDING', 'asked'), [ok(three)]);
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Nothing sent yet`);
		await view.refresh();
		// An unchanged set is no answer: the question still waits, holding nothing (F7k re-check 9).
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Nothing sent yet`);
		expect(view.waiting).toBe(true);
		expect(view.canCancel).toBe(true);
	});

	it('SEND_OUTCOME_UNKNOWN: said, and settled on the Inbox page, never sent again', async () => {
		const unknown = replysetData(
			1,
			5,
			[{ reply: 1, state: 'unknown', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'unknown' }
		);
		// A handover of this send of unknown outcome names its reply and the count sent (finding 79).
		const { view } = await asked(
			failed('SEND_OUTCOME_UNKNOWN', 'unknown', { details: { reply: 1, sent: 0 } }),
			[ok(unknown)]
		);
		// Said reply by reply from the set read after it (F7k re-check, finding 12; re-check 29); its own result keeps
		// its reason, never a count.
		expect(view.replies.map((row) => undated(row.facts[0]))).toEqual([
			'Whether it went is not known: settle it on the Inbox page',
			'Not sent',
			'Not sent',
		]);
		expect(undated(view.outcome)).toBe(
			'A send of it has an outcome not known: settle it on the Inbox page'
		);
		// Awaiting a refresh while the reply it named is of unknown outcome (re-check 32, finding 212).
		expect(view.set?.state).toBe('unknown');
	});
});
