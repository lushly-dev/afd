/**
 * V9 under revision fencing, Astra's re-check 10 (step F7k, #4308): findings 71 to 76, each named `recheck N:` so one
 * `-t` pattern selects it. Each draft keeps the revision it was typed on, and a conflict moves only the draft its Save
 * submitted; a Save with nothing to submit is offered neither as a button nor with its note; every question Loam still
 * asks at the revision shown is kept, each settled by its own answer; a question is never concluded from the clock (F7k
 * re-check 29 removed V9's lookups of it); and a reply Mail shows sent is shown as Mail's newest read has it. Finding 75 (drafts
 * kept across sets) is not here: V2 and V8 replace what is typed when another item opens, so it waits on a decision.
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
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
// Names the replies its question asks about (F7k re-check 17, finding 116).
const SAVE_CANCELS =
	'Saving now cancels the send waiting for your answer in Loam, for replies 1 and 2';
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
	await previewIds(shown.view, replies);
	await actIds(shown.view, replies);
	return shown;
}

describe('V9: each draft keeps its own revision (F7k re-check 10)', () => {
	it('recheck 71: a conflict on one reply moves only that reply’s base, so another draft is still told', async () => {
		// Another writer changed reply 2 at revision 5, after both drafts were typed on 4.
		const five = replysetData(1, 5, [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, text: 'Theirs.' },
			{ reply: 3, text: 'Yes.' },
		]);
		const { view, named } = await opened({
			'mail-replyset-show': [ok(three), ok(five)],
			'mail-replyset-update': [
				failed('REPLYSET_CHANGED'),
				// Holding what the Save submitted, as Mail's answer does (F7k re-check 35, finding 231).
				ok(
					replysetData(1, 6, [
						{ reply: 1, text: 'Mine one.' },
						{ reply: 2, text: 'Theirs.' },
						{ reply: 3, text: 'Yes.' },
					])
				),
				failed('REPLYSET_CHANGED'),
			],
		});
		view.typeReply(1, 'Mine one.');
		view.typeReply(2, 'Mine two.');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.code).toBe('REPLYSET_CHANGED');
		// The person saves reply 1 on purpose; reply 2 was never told of the other writer's change.
		expect(await view.saveReply(1)).toBe(true);
		expect(await view.saveReply(2)).toBe(false);
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, reply: 1, text: 'Mine one.' },
			{ replyset: 1, revision: 5, createdAt: MADE, reply: 1, text: 'Mine one.' },
			{ replyset: 1, revision: 4, createdAt: MADE, reply: 2, text: 'Mine two.' },
		]);
		expect(view.notice?.code).toBe('REPLYSET_CHANGED');
	});
});

describe('V9: a Save with nothing to submit offers nothing (F7k re-check 10)', () => {
	it('recheck 72: each Save and its note show only with an edit to submit; Cancel needs none', async () => {
		const { view } = await sent([1, 2], { 'mail-replyset-part-send': [inbox] });
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.waiting).toBe(true);
		expect(view.saving).toEqual({ answers: false, replies: [], note: SAVE_CANCELS });
		expect(view.canCancel).toBe(true);
		view.typeReply(3, 'Changed.');
		expect(view.saving).toEqual({ answers: false, replies: [3], note: SAVE_CANCELS });
		view.typeShared('Our answer.');
		expect(view.saving).toEqual({ answers: true, replies: [3], note: SAVE_CANCELS });
		// Each button and its note are bound to what that button would submit.
		const source = template();
		const reply = source.slice(source.indexOf('class="save-reply"'));
		expect(reply.slice(0, reply.indexOf('</div>'))).toMatch(
			/\?disabled="\$\{\(r, c\) => c\.parent\.replysetBusy \|\| !c\.parent\.replysetSaving\.replies\.includes\(r\.reply\)\}"[\s\S]*c\.parent\.replysetSaving\.note && c\.parent\.replysetSaving\.replies\.includes\(r\.reply\)/
		);
		const answers = source.slice(source.indexOf('class="save-answers"'));
		expect(answers.slice(0, answers.indexOf('</div>'))).toMatch(
			/\?disabled="\$\{\(x\) => x\.replysetBusy \|\| !x\.replysetSaving\.answers\}"[\s\S]*x\.replysetSaving\.note && x\.replysetSaving\.answers/
		);
	});
});

describe('V9: every question Loam still asks is kept (F7k re-check 10)', () => {
	it('recheck 73: a declined send is said as Mail’s refusal, and an earlier question still waits until Cancel', async () => {
		const { view, named } = await sent([1, 2], {
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(2))),
				ok(partPreview(1, 4, written(1, 3))),
			],
			'mail-replyset-part-send': [inbox, failed('CONFIRMATION_DECLINED')],
			'mail-replyset-update': [ok(replysetData(1, 5, written(3)))],
		});
		await previewIds(view, [3]);
		await actIds(view, [3]);
		expect(named('mail-replyset-part-send').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [1, 2] },
			{ replyset: 1, revision: 4, createdAt: MADE, replies: [3] },
		]);
		// The decline is said as Mail's refusal of this send alone (F7k re-check 29, the contract, 4); the first question
		// can still send replies 1 and 2 at revision 4, so it still waits.
		expect(undated(outcomeNoticeText(view))).toMatch(
			/^Loam reported that this send was declined\. Nothing was sent$/
		);
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		expect(view.waiting).toBe(true);
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.canCancel).toBe(true);
		expect(view.saveNote).toBe(SAVE_CANCELS);
		// Cancel raises the revision, so neither question can send anything now.
		await view.cancelSend();
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 4, createdAt: MADE, sharedText: '' },
		]);
		expect(view.waiting).toBe(false);
		expect(view.saveNote).toBe('');
	});
});

describe('V9: a question closed by the clock is not concluded (F7k re-check 10)', () => {
	it('recheck 74: a question past its time is never looked up or concluded, and stays open to Cancel', async () => {
		const { view, named } = await sent([1, 2], {
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [ok(replysetData(1, 5, written(3)))],
		});
		await view.refresh();
		await view.refresh();
		// It may have been confirmed in time and not sent yet: only Mail's revision or states settle it (F7k re-check 29).
		expect(named('confirmation-get')).toHaveLength(0);
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		expect(undated(view.outcome)).not.toMatch(/expired|closed/);
		expect(view.waiting).toBe(true);
		expect(view.canCancel).toBe(true);
		await view.cancelSend();
		expect(view.waiting).toBe(false);
	});
});

describe('V9: a sent row shows Mail’s newest read (F7k re-check 10)', () => {
	it('recheck 76: a reply Mail shows sent takes its body and author from the newest read, whatever is typed', async () => {
		const delivered = replysetData(
			1,
			5,
			[
				{
					reply: 1,
					state: 'sent',
					text: 'Actual delivered body',
					author: { kind: 'agent', token: 'tok_other', name: 'Drafter' },
				},
				...written(2, 2),
			],
			{ state: 'partial' }
		);
		const { view } = await sent([1], {
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [inbox],
			'mail-replyset-show': [ok(three), ok(three), ok(delivered)],
		});
		view.typeReply(2, 'A draft of two.');
		const before = view.rowsKey;
		await view.refresh();
		const [one, two] = view.replies;
		expect(undated(one?.facts[0])).toBe('Sent');
		expect(one?.editable).toBe(false);
		expect(one?.text).toBe('Actual delivered body');
		expect(one?.facts.join(' ')).toContain('Drafter');
		// The element takes the rows again, and the other draft is kept.
		expect(view.rowsKey).not.toBe(before);
		expect(two?.text).toBe('A draft of two.');
		expect(view.unsaved).toBe(true);
	});
});
