/**
 * V9 under revision fencing, Astra's re-check 11 (step F7k, #4308): findings 77 to 84 that V9's code answers, each named
 * `recheck N:` so one `-t` pattern selects it. A locked reply shows Mail's body, with a draft kept on it shown apart;
 * an earlier question is let go only by Loam's answer or Mail's revision (F7k re-check 29); a refusal for an earlier attempt names that attempt's reply; the newest
 * accepted read gives the set's state and counts, and is shown once Save clears the last draft; a refused Cancel reads
 * the set again; and a sent set takes no typing. Finding 80 is the desktop test, and 85 the engine's.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const template = () =>
	readFileSync(fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)), 'utf8');

/** V9 showing set 1 at revision 4. */
async function opened(answers: Record<string, Answer[]>) {
	const script = scripted({ 'mail-replyset-show': [ok(three)], ...answers });
	const view = new ReplySetsView(script.client);
	await view.openSet(1);
	return { ...script, view };
}

/** V9 showing set 1 at revision 4, `replies` chosen, checked and sent. */
async function sent(replies: number[], answers: Record<string, Answer[]>) {
	const shown = await opened({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(replies.length)))],
		...answers,
	});
	for (const reply of replies) shown.view.choose(reply, true);
	await shown.view.review();
	await shown.view.send();
	return shown;
}

describe('V9: a locked reply shows what Mail holds (F7k re-check 11)', () => {
	it('recheck 77: a reply of unknown outcome shows Mail’s body to check in Sent, and the draft apart', async () => {
		const unknown = replysetData(
			1,
			5,
			[...written(2), { reply: 3, state: 'unknown', outbound: 7, text: 'Mail’s body.' }],
			{ state: 'unknown' }
		);
		const { view } = await opened({ 'mail-replyset-show': [ok(three), ok(unknown)] });
		view.typeReply(3, 'Draft.');
		// Away and back: Mail now shows reply 3 of unknown outcome.
		view.close();
		await view.openSet(1);
		const row = view.replies[2];
		expect(row?.locked).toBe(true);
		expect(row?.text).toBe('Mail’s body.');
		expect(row?.kept).toBe('Draft.');
		expect(row?.changed).toBe(false);
		const source = template();
		expect(source).toMatch(
			/\(r\) => r\.hasKept,[\s\S]{0,300}Your text as typed here[\s\S]{0,120}\$\{\(r\) => r\.kept\}/
		);
	});
});

describe('V9: an earlier question keeps its own status (F7k re-check 11)', () => {
	it('recheck 78: a lost answer to an earlier question is never said to wait again after a later send', async () => {
		const { view } = await sent([1], {
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			'mail-replyset-part-send': [inbox, failed('CONFIRMATION_DECLINED')],
		});
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		// Confirmed in the Inbox: Loam's answer event names it, a signal (F7k re-check 29), and its result is lost.
		view.answered(['n1']);
		await view.refresh();
		expect(view.waiting).toBe(false);
		view.choose(2, true);
		await view.review();
		await view.send();
		expect(undated(view.notice?.text)).toMatch(
			/^Loam reported that this send was declined\. Nothing was sent$/
		);
		expect(undated(view.outcome)).not.toContain(WAITING_TEXT);
		expect(view.waiting).toBe(false);
	});
});

describe('V9: a refusal for an earlier attempt names that attempt (F7k re-check 11)', () => {
	it('recheck 79: the reply to settle is the earlier attempt’s, never the one this send named', async () => {
		// Between the preview and the send, another send of reply 2 ended of unknown outcome as attempt 7.
		const earlier = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'unknown', outbound: 7, text: 'Yes.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'unknown' }
		);
		const { view } = await sent([1], {
			'mail-replyset-show': [ok(three), ok(three), ok(earlier)],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [
				failed('SEND_OUTCOME_UNKNOWN', 'a previous send ended with an unknown outcome', {
					details: { outbound: 7 },
				}),
			],
		});
		// Said as Mail's refusal (F7k re-check 29, the contract, 4), naming the earlier attempt's reply, never reply 1.
		expect(undated(view.notice?.text)).toContain(
			'whether an earlier send of reply 2 (attempt 7) went is not known. Check your sent mail for it, then settle reply 2 on the Inbox page'
		);
		expect(undated(view.notice?.text)).not.toMatch(/reply 1/);
		expect(undated(view.replies[0]?.facts[0])).not.toBe('Sent');
		expect(view.replies[1]?.locked).toBe(true);
	});
});

describe('V9: the newest read gives the set’s state (F7k re-check 11)', () => {
	it('recheck 81: once Save clears the last draft, the newest accepted read is shown', async () => {
		const saved = replysetData(1, 5, [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, text: 'Yes.' },
			{ reply: 3, text: 'New.' },
		]);
		const script = deferred();
		const view = new ReplySetsView(script.client);
		const opening = view.openSet(1);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opening;
		view.choose(1, true);
		const reviewed = view.review();
		await settle();
		script.waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(1))));
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await reviewed;
		const sending = view.send();
		await settle();
		script.waiting('mail-replyset-part-send')[0]?.answer(inbox);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await sending;
		view.typeReply(3, 'New.');
		// Save is pressed, and a refresh reads the set meanwhile.
		const saving = view.saveReply(3);
		await settle();
		const refreshing = view.refresh();
		await settle();
		// The refresh's read, begun after the save, comes first; the engine's answer to the save comes last.
		script.waiting('mail-replyset-show')[0]?.answer(ok(saved));
		await refreshing;
		script.waiting('mail-replyset-update')[0]?.answer(ok(saved));
		await settle();
		// The read after the Save (F7k re-check 29) is answered at the old revision: dropped whole.
		for (const call of script.waiting('mail-replyset-show')) call.answer(ok(three));
		expect(await saving).toBe(true);
		expect(undated(view.outcome)).toBe('Reply 3 saved');
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('New.');
	});

	it('recheck 82: with a draft kept, the set’s state and counts come from the newest read', async () => {
		const oneSent = replysetData(
			1,
			5,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const { view, named } = await opened({
			'mail-replyset-show': [ok(three), ok(oneSent)],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		view.typeReply(2, 'Draft.');
		view.close();
		await view.openSet(1);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(view.state).toBe('partial');
		expect(undated(view.about[0])).toBe(
			'3 of 3 written · 1 sent · 2 differ from your shared answer'
		);
		expect(undated(view.about[3])).toMatch(/at revision 5$/);
		// The draft keeps its value and the revision it was typed on.
		expect(view.replies[1]?.text).toBe('Draft.');
		await view.saveReply(2);
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			reply: 2,
			text: 'Draft.',
		});
	});
});

describe('V9: a refused Cancel and a sent set (F7k re-check 11)', () => {
	it('recheck 83: Cancel refused as the set was sent meanwhile reads it again, and offers no Cancel', async () => {
		const allSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'sent', text: 'Yes.' },
				{ reply: 3, state: 'sent', text: 'Yes.' },
			],
			{ state: 'sent' }
		);
		const { view, named } = await sent([1, 2], {
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(three), ok(allSent)],
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [
				failed('INVALID_INPUT', 'reply set 1 has already been sent', {
					suggestion: 'Create a new reply set with mail-replyset-create.',
				}),
			],
		});
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.canCancel).toBe(true);
		const reads = named('mail-replyset-show').length;
		await view.cancelSend();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		expect(view.state).toBe('sent');
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(view.replies.map((row) => undated(row.facts[0]))).toEqual(['Sent', 'Sent', 'Sent']);
	});

	it('recheck 84: once Mail shows the set sent, its shared text and answers take no typing', async () => {
		const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Thursday.' };
		const asked = replysetData(1, 4, written(1), { questions: [question] });
		const sentSet = replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }], {
			state: 'sent',
			questions: [question],
		});
		const { view } = await opened({ 'mail-replyset-show': [ok(asked), ok(sentSet)] });
		// A draft typed before Mail showed the set sent: no save can change a sent set, so the field shows what was saved
		// and the draft is kept apart, to copy or discard (F7k re-check 12, finding 88).
		view.typeAnswer(9, 'Friday.');
		view.close();
		await view.openSet(1);
		expect(view.questions[0]?.answer).toBe('Thursday.');
		view.typeShared('Our answer.');
		view.typeAnswer(9, 'Sunday.');
		expect(view.shared).toBe('');
		expect(view.questions[0]?.answer).toBe('Thursday.');
		expect(view.saving.answers).toBe(false);
		expect(view.state).toBe('sent');
		expect(view.unsent).toEqual([
			{ label: 'Your answer to question 9, as typed here', text: 'Friday.' },
		]);
		const source = template();
		expect(source).toMatch(
			/class="replyset-answer"[\s\S]{0,120}\?readonly="\$\{\(_, c\) =>\s+c\.parent\.replysetBusy \|\| c\.parent\.replysetState === 'sent' \|\| c\.parent\.replysetEarlier\}"/
		);
		expect(source).toMatch(
			/class="replyset-shared"[\s\S]{0,220}\?readonly="\$\{\(x\) => x\.replysetBusy \|\| x\.replysetState === 'sent' \|\| x\.replysetEarlier\}"/
		);
	});
});
