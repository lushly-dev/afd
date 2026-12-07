/**
 * V9 under revision fencing, Astra's re-check 23 (step F7k, #4308): findings 147 to 154, each named `recheck N:` so one
 * `-t` pattern selects it. They follow the contract at the top of `replyset-sending.ts` and the draft store in
 * `replyset-drafts.ts`: a conflict a Save met is kept against its draft until the person is shown it, whatever they
 * opened meanwhile; a question is its notification, ended by Loam's answer event (re-check 29 removed V9's lookups, and
 * with them 148's test); a list's read
 * retires a question its revision moved past and proves no body; a delivered send's wait is no longer said; and the
 * element is told of a send only once it is recorded and fenced.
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
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
/** Another writer's change at revision 5: reply 2's text. */
const theirs = ok(
	replysetData(1, 5, [...written(1), { reply: 2, text: 'Theirs.' }, ...written(1, 3)])
);
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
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
const allSent = listed({ revision: 5, state: 'sent', sentReplies: 3 });
const CONFLICT = /changed elsewhere/;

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

/** `replies` chosen, checked and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	for (const reply of replies) view.choose(reply, true);
	await view.review();
	await view.send();
}

const facts = (view: ReplySetsView) => view.replies.map((row) => undated(row.facts[0]));
const revisions = (named: (name: string) => Array<{ input: Record<string, unknown> }>) =>
	named('mail-replyset-update').map((call) => call.input.revision);

describe('V9: a Save’s conflict across navigation (F7k re-check 23)', () => {
	it('recheck 147: left while its read was pending, reopening shows the conflict before any Save replaces the change', async () => {
		const reading = held();
		const { view, mail, named } = await opened({
			'mail-replyset-update': [failed('REPLYSET_CHANGED'), theirs],
		});
		view.typeReply(3, 'Mine.');
		mail.now = theirs;
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		mail.now = reading.answer;
		const saving = view.saveReply(3);
		await settle();
		// Only the conflict's own read is held: the list's reads fail meanwhile.
		mail.now = lost;
		await view.openList();
		reading.give(theirs);
		await saving;
		mail.now = theirs;
		await view.openSet(1);
		expect(undated(view.notice?.text)).toMatch(CONFLICT);
		expect(view.replies[2]?.text).toBe('Mine.');
		expect(revisions(named)).toEqual([4]);
	});

	it('recheck 147: a conflict answered while the person was away is shown on reopening', async () => {
		const update = held();
		const { view, mail, named } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(3, 'Mine.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		mail.now = theirs;
		update.give(failed('REPLYSET_CHANGED'));
		await saving;
		await view.openSet(1);
		expect(undated(view.notice?.text)).toMatch(CONFLICT);
		expect(revisions(named)).toEqual([4]);
	});
});

describe('V9: two sends with one notification (F7k re-check 23)', () => {
	it('recheck 149: are one question, so its answer ends both and Cancel is not offered', async () => {
		const { view } = await opened({ 'mail-replyset-part-send': [inbox, inbox] });
		await sendThese(view, [1]);
		await sendThese(view, [1]);
		expect(view.waiting).toBe(true);
		// Loam's answer event names the notification once (F7k re-check 29).
		view.answered(['n1']);
		await view.refresh();
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a Save that succeeds after the person left, with another draft (F7k re-check 23)', () => {
	it('recheck 150: the reopened editor shows the saved reply, the other draft kept', async () => {
		const update = held();
		const saved = ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Changed.' }]));
		const { view } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(2, 'Other.');
		view.typeReply(3, 'Changed.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		await view.openSet(1);
		expect(view.set?.revision).toBe(4);
		update.give(saved);
		await saving;
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('Changed.');
		expect(view.replies[2]?.changed).toBe(false);
		expect(view.replies[1]?.text).toBe('Other.');
		expect(view.replies[1]?.changed).toBe(true);
	});
});

describe('V9: a list’s read past a question’s revision (F7k re-check 23)', () => {
	it('recheck 151: the row no longer says the question waits', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-list': [allSent],
		});
		await sendThese(view, [1]);
		mail.now = lost;
		await view.refresh();
		await view.openList();
		const row = view.rows[0];
		expect(undated(row?.about)).toMatch(/^Every reply was sent · 3 sent · 3 of 3 written · /);
		expect(row?.note ?? '').not.toMatch(/Waiting for your answer/);
	});
});

describe('V9: a waiting send a read showed delivered (F7k re-check 23)', () => {
	it('recheck 152: checking another reply never brings back the question', async () => {
		const { view, mail } = await opened({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 5, written(1, 2))),
			],
		});
		await sendThese(view, [1]);
		mail.now = oneSent;
		await view.refresh();
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(view.waiting).toBe(false);
		view.choose(2, true);
		await view.review();
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		expect(view.waiting).toBe(false);
		// The preview fences the set; the read after it (F7k re-check 29) shows it as Mail has it.
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
	});
});

describe('V9: a send being dispatched (F7k re-check 23)', () => {
	it('recheck 153: the element is told of it with the set already fenced', async () => {
		const seen: string[][] = [];
		let view: ReplySetsView | null = null;
		const answer = held();
		const shown = await opened({ 'mail-replyset-part-send': [() => answer.answer] }, () => {
			if (view) seen.push(facts(view).map(String));
		});
		view = shown.view;
		view.choose(1, true);
		await view.review();
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		seen.length = 0;
		const sending = view.send();
		answer.give(inbox);
		await sending;
	});
});

describe('V9: replies only a list’s read shows sent (F7k re-check 23)', () => {
	it('recheck 154: say nothing their body would, as its writer or "No text yet"', async () => {
		const { view, mail } = await opened({ 'mail-replyset-list': [allSent] });
		mail.now = ok(replysetData(1, 4, [...written(2), { reply: 3, text: null }]));
		await view.retry();
		expect(view.replies[2]?.facts).toContain('No text yet');
		view.typeReply(3, 'Draft.');
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		for (const row of view.replies) expect(row.facts).toEqual(['Sent']);
	});
});
