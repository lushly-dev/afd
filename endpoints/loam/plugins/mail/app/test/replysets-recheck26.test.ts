/**
 * V9 under revision fencing, Astra's re-check 26 (step F7k, #4308): findings 167 to 170, each named `recheck N:` so one
 * `-t` pattern selects it. 167 to 169 run through M45's real update loop (`Updates`, as `elements.ts` wires it). Loam's
 * `confirmation-answered` names its question: V9 fences that question's set before any read and reads it on its own
 * through failed reads, within its reads allowed; a reply being sent elsewhere is read again when Mail's status moves or
 * Mail reports the send; a set whose reads are spent starts them again only on a signal or Check again; and a decline
 * is worded from the reason Loam gives. Re-check 29 removed V9's lookups of its questions, so these use Mail's reads.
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
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
/** Reply 2 being sent, by a send this view did not begin. */
const twoSending = ok(
	replysetData(1, 5, [
		...written(1),
		{ reply: 2, state: 'sending', text: 'Yes.' },
		...written(1, 3),
	])
);
/** Reply 2's send failed. */
const twoFailed = ok(
	replysetData(1, 6, [...written(1), { reply: 2, state: 'failed', text: 'Yes.' }, ...written(1, 3)])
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

/**
 * V9 on set 1 at revision 4: each read of the set answers with `mail.now`, and Mail's status with `mail.status`, which
 * never moves unless a test moves it, so M45's loop reads V9 again only while it is outstanding.
 */
async function opened(answers: Record<string, Answer[]> = {}, told: () => void = () => {}) {
	const mail: { now: CommandResult<unknown>; status: CommandResult<unknown> } = {
		now: ok(three),
		status: ok(statusOf([1, 10])),
	};
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		'mail-status': [() => mail.status],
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
		/** Loam's `confirmation-answered`, naming `notification`. */
		answered: async (notification = 'n1') => {
			events.push({
				id: `ev_${events.length + 1}`,
				kind: 'confirmation-answered',
				subject: { kind: 'confirmation', notification, scope: 'mail' },
			} as unknown as EventV1);
			await updates.eventsChanged();
		},
		/** A refresh unrelated to any question: another mount's change. */
		mutated: async () => {
			events.push({ id: `ev_${events.length + 1}`, kind: 'mount-mutated' } as EventV1);
			await updates.eventsChanged();
		},
		/** Mail reporting a part send, begun anywhere: a signal (F7k re-check 29, the contract, 2). */
		sent: async () => {
			events.push({
				id: `ev_${events.length + 1}`,
				kind: 'mount-mutated',
				command: 'mail-replyset-part-send',
			} as EventV1);
			await updates.eventsChanged();
		},
	};
}

/** `replies` previewed and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

const DECLINED = /you declined/i;

describe('V9: a reply a detail read shows being sent, by a send begun elsewhere (F7k re-check 26)', () => {
	it('recheck 168: Mail’s status moving reads the set again, so a reply being sent elsewhere shows how it ended', async () => {
		const shown = await opened();
		const { view, mail } = shown;
		mail.now = twoSending;
		await view.refresh();
		expect(undated(view.replies[1]?.facts[0])).toBe('Being sent');
		expect(view.replies[1]?.locked).toBe(true);
		// Mail's status shows the send under way, then moves as it ends: M45 reads V9 again when it moves.
		mail.status = ok({ ...statusOf([1, 10]), outbound: { sending: 1, unknown: 0 } });
		const m45 = await loop(view, shown);
		mail.now = twoFailed;
		mail.status = ok(statusOf([1, 10]));
		await m45.tick();
		expect(undated(view.replies[1]?.facts[0])).toBe(
			'Not sent: its last try failed. Select this reply to try again'
		);
		expect(view.replies[1]?.locked).toBe(false);
	});

	it('recheck 168: a send Mail reports elsewhere fences the set, and its failed reads, once spent, offer Check again', async () => {
		const shown = await opened();
		const { view, mail, named } = shown;
		mail.now = twoSending;
		await view.refresh();
		const m45 = await loop(view, shown);
		mail.now = lost;
		const before = named('mail-replyset-show').length;
		await m45.sent();
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		const reads = named('mail-replyset-show').length - before;
		expect(reads).toBeGreaterThan(0);
		expect(reads).toBeLessThanOrEqual(3);
		expect(view.canRecheck).toBe(true);
		mail.now = twoFailed;
		await view.recheck();
		expect(undated(view.replies[1]?.facts[0])).toBe(
			'Not sent: its last try failed. Select this reply to try again'
		);
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a set whose automatic reads are spent (F7k re-check 26)', () => {
	it('recheck 169: an unrelated event never starts its reads again; an answer to a confirmation of Mail’s and Check again do', async () => {
		const shown = await opened({ 'mail-replyset-part-send': [inbox] });
		const { view, mail, named } = shown;
		await sendThese(view, [1]);
		const m45 = await loop(view, shown);
		mail.now = lost;
		await m45.sent();
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
		// Another mount's change: no signal, so its reads stay spent.
		for (let turn = 0; turn < 4; turn++) await m45.mutated();
		expect(view.canRecheck).toBe(true);
		// An answer to another question of Mail's is a signal: the send it confirmed may have delivered a reply and failed
		// on the next, which Loam reports by no `mount-mutated` (F7k re-check 30, finding 189).
		await m45.answered('n2');
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
		// The answer to its own question is a signal too: its reads start again.
		await m45.answered('n1');
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
		const reads = named('mail-replyset-show').length;
		await view.recheck();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		expect(named('confirmation-get')).toHaveLength(0);
	});
});

describe('V9: a decline worded from Loam’s reason (F7k re-check 26)', () => {
	it('recheck 170: on the shell’s path, a withdrawn or access decline never credits the person', async () => {
		const withdrawn = failed('CONFIRMATION_DECLINED', 'x', { details: { reason: 'withdrawn' } });
		const access = failed('CONFIRMATION_DECLINED', 'x', { details: { reason: 'access' } });
		const { view } = await opened({
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1))),
			],
			'mail-replyset-part-send': [withdrawn, access, failed('CONFIRMATION_DECLINED')],
		});
		const notice = () => undated(outcomeNoticeText(view)) ?? '';
		await sendThese(view, [1]);
		expect(notice()).not.toMatch(DECLINED);
		expect(notice()).toMatch(
			/^Loam reported: Loam withdrew it before you answered \(CONFIRMATION_DECLINED\)\. Nothing was sent$/
		);
		await sendThese(view, [1]);
		expect(notice()).not.toMatch(DECLINED);
		expect(notice()).toMatch(/access to it changed/);
		await sendThese(view, [1]);
		expect(notice()).toMatch(/^Loam reported that this send was declined\. Nothing was sent$/);
	});

	it('recheck 170: on the Inbox’s path, Loam’s answer is a signal alone, never credited to the person', async () => {
		const { view, mail } = await opened({ 'mail-replyset-part-send': [inbox] });
		await sendThese(view, [1]);
		view.answered(['n1']);
		await view.refresh();
		for (const words of [undated(view.outcome), undated(view.notice?.text) ?? ''])
			expect(words).not.toMatch(DECLINED);
		expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		mail.now = lost;
		view.answered(['n1']);
		await view.refresh();
		expect(undated(view.outcome)).not.toMatch(DECLINED);
	});
});
