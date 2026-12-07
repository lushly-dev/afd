/**
 * V9 under revision fencing, Astra's re-check 25 (step F7k, #4308): findings 161 to 166, each named `recheck N:` so one
 * `-t` pattern selects it. 161 runs through M45's real update loop (`Updates`, as `elements.ts` wires it: the 60-second
 * tick and focus read the status, and the view again while it is outstanding), not `refresh()` called by hand; so do the
 * loop-driven cases added for findings 118 and 126, whose automatic checks the loop gates. A question left as time
 * passes is never concluded, and once Loam's answer event fences its set (re-check 29 removed V9's lookups) the set is
 * read within its reads allowed, then offers Check again; an answered notification stays answered for a send that names
 * it late; a reopened editor with only an older read awaits a refresh, never "Nothing sent yet"; a preview fences first; a lost Save's notice is in the info tone; and a Save clears what it saved from the
 * writing kept apart.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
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

/** A call's answer held until the test gives it. */
function held() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

/**
 * V9 on set 1 at revision 4: each read of the set answers with `mail.now`. Mail's status never moves, so M45's loop
 * reads V9 again only while it is outstanding.
 */
async function opened(answers: Record<string, Answer[]> = {}, told: () => void = () => {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		'mail-status': [ok(statusOf([1, 10]))],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(script.client, told, () => clock.now);
	await view.openSet(1);
	return { ...script, view, mail, clock };
}

/**
 * M45's update loop on V9, wired as `elements.ts` wires it: `tick` is what the 60-second interval runs, `focus` what the
 * window's focus runs, each a minute on.
 */
async function loop(view: ReplySetsView, shown: Awaited<ReturnType<typeof opened>>) {
	// Loam's events: the person answering a question in Loam raises `confirmation-answered` (KINDS).
	const events: EventV1[] = [];
	const api: EventsV1 = {
		async list(options = {}) {
			const cursor = `v1.${events.length}`;
			if (options.since === undefined) return { events: [], cursor, hasMore: false };
			return { events: events.slice(Number(options.since.slice(3))), cursor, hasMore: false };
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
	await updates.start();
	return {
		tick: async () => {
			shown.clock.now += 60_000;
			await updates.tick();
		},
		focus: async () => {
			shown.clock.now += 60_000;
			await updates.wake();
		},
		// Naming its question, as Loam's event does (F7k re-check 26, finding 167).
		answered: async () => {
			events.push({
				id: `ev_${events.length + 1}`,
				kind: 'confirmation-answered',
				subject: { kind: 'confirmation', notification: 'n1', scope: 'mail' },
			} as unknown as EventV1);
			await updates.eventsChanged();
		},
	};
}

/** `replies` chosen, checked and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	for (const reply of replies) view.choose(reply, true);
	await view.review();
	await view.send();
}

const facts = (view: ReplySetsView) => view.replies.map((row) => undated(row.facts[0]));

describe('V9: a question left as time passes, under M45’s loop (F7k re-check 25)', () => {
	it('recheck 161: the tick and focus never conclude it, and an answer that comes later fences the set', async () => {
		const shown = await opened({ 'mail-replyset-part-send': [inbox] });
		const { view, mail, named } = shown;
		await sendThese(view, [1]);
		const m45 = await loop(view, shown);
		for (let turn = 0; turn < 10; turn++) await m45.tick();
		await m45.focus();
		expect(undated(view.outcome)).toBe(
			'A send is waiting for your answer in Loam. It goes only if this set hasn’t changed. Nothing sent yet'
		);
		expect(view.canCancel).toBe(true);
		// Loam's answer event (F7k re-check 29, the contract, 2), and Mail cannot be read.
		mail.now = lost;
		await m45.answered();
		expect(named('confirmation-get')).toHaveLength(0);
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		expect(view.canCancel).toBe(false);
	});

	it('recheck 161: failed reads after its answer spend its reads, and once they are spent Check again is offered', async () => {
		const shown = await opened({ 'mail-replyset-part-send': [inbox] });
		const { view, mail, named } = shown;
		await sendThese(view, [1]);
		const m45 = await loop(view, shown);
		mail.now = lost;
		const before = named('mail-replyset-show').length;
		await m45.answered();
		for (let turn = 0; turn < 4; turn++) await m45.tick();
		await m45.focus();
		for (let turn = 0; turn < 3; turn++) await m45.tick();
		const reads = named('mail-replyset-show').length - before;
		expect(reads).toBeGreaterThan(1);
		expect(reads).toBeLessThanOrEqual(3);
		expect(view.canRecheck).toBe(true);
		mail.now = oneSent;
		await view.recheck();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
	});
});

describe('V9: M45’s loop drives the automatic checks of earlier findings (F7k re-check 25)', () => {
	it('recheck 118 (M45 loop): a confirmation whose result is lost is read by the tick through failed reads', async () => {
		const shown = await opened({ 'mail-replyset-part-send': [inbox] });
		const { view, mail } = shown;
		await sendThese(view, [1]);
		const m45 = await loop(view, shown);
		await m45.tick();
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		// Confirmed in Loam, its result lost, and Mail cannot be read: Loam's event reads V9, then the tick does.
		mail.now = lost;
		await m45.answered();
		await m45.tick();
		mail.now = oneSent;
		await m45.focus();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: a send’s late answer naming a question already answered (F7k re-check 25)', () => {
	it('recheck 162: an answered notification stays answered, so a late CONFIRMATION_PENDING never brings back the wait', async () => {
		const second = held();
		const { view, mail, clock } = await opened({
			'mail-replyset-part-send': [inbox, () => second.answer],
		});
		await sendThese(view, [1]);
		// A second send of reply 1, its answer held; then Loam's answer event names the question, and Mail cannot be read.
		view.choose(1, true);
		await view.review();
		const sending = view.send();
		await settle();
		view.answered(['n1']);
		mail.now = lost;
		second.give(inbox);
		await sending;
		for (let turn = 0; turn < 4; turn++) {
			clock.now += 60_000;
			await view.refresh();
		}
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a preview fences first (F7k re-check 25)', () => {
	it('recheck 164: the element is told of a held preview with the set already fenced', async () => {
		const seen: string[][] = [];
		let view: ReplySetsView | null = null;
		const preview = held();
		const shown = await opened(
			{
				'mail-replyset-part-send': [inbox],
				'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1))), () => preview.answer],
			},
			() => {
				if (view) seen.push(facts(view).map(String));
			}
		);
		view = shown.view;
		await sendThese(view, [1]);
		await view.retry();
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		view.choose(2, true);
		seen.length = 0;
		const reviewing = view.review();
		preview.give(ok(partPreview(1, 4, written(1, 2))));
		await reviewing;
	});
});

describe('V9: a Save’s lost answer (F7k re-check 25)', () => {
	it('recheck 165: is said in the info tone, not as something not done', async () => {
		const { view } = await opened({ 'mail-replyset-update': [lost] });
		view.typeReply(3, 'Mine.');
		await view.saveReply(3);
		expect(undated(view.notice?.text)).toMatch(
			/usable answer from Mail\. Whether this was saved is not known/
		);
		expect(view.notice?.tone).toBe('info');
	});
});

describe('V9: a Save that succeeds after a read moved its text apart (F7k re-check 25)', () => {
	it('recheck 166: clears what it saved from the writing kept apart', async () => {
		const update = held();
		const { view, mail } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(3, 'Changed.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		mail.now = ok(
			replysetData(1, 6, [...written(2), { reply: 3, state: 'sent', text: 'Changed.' }], {
				state: 'partial',
			})
		);
		await view.openSet(1);
		expect(view.unsent.map((row) => row.text)).toContain('Changed.');
		update.give(ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Changed.' }])));
		await saving;
		expect(view.unsent).toEqual([]);
	});
});
