/**
 * V9 under revision fencing, Astra's re-check 27 (step F7k, #4308): findings 171 to 175, each named `recheck N:` so one
 * `-t` pattern selects it, and one rule test. Re-check 29 replaced their rule of outstanding questions with the
 * contract in `replyset-sending.ts`: V9 no longer looks a question up; it holds each one it raised, the last send's or
 * an earlier one, until Loam's answer event names it or a read shows its set moved past it, and a new send never drops
 * one; each signal, Mail's reply-set send event and Loam's answer event among them, fences the set, which M45's loop
 * reads on one schedule, failures spending its reads, then offers Check again. 171 to 173 and the rule test run through
 * M45's real update loop (`Updates`, as `elements.ts` wires it).
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { LOST, undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const inbox2 = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n2' } });
/** Set 1 as the list reads it: at revision 4, nothing sent. */
const listed = () =>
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
	});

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
		/** Mail's `mount-mutated` for a reply-set send, as a send confirmed in the shell raises. */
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

/** Two sends, of reply 1 then reply 2, each asked in Loam's inbox: n1 then n2. */
const twoSends = (): Record<string, Answer[]> => ({
	'mail-replyset-part-preview': [
		ok(partPreview(1, 4, written(1))),
		ok(partPreview(1, 4, written(1, 2))),
	],
	'mail-replyset-part-send': [inbox, inbox2],
});

describe('V9: an earlier question named by Loam’s event, Mail’s reads failing (F7k re-check 27)', () => {
	it('recheck 173: once its reads are spent offers Check again, which reads Mail', async () => {
		const shown = await opened(twoSends());
		const { view, mail } = shown;
		await sendThese(view, [1]);
		await sendThese(view, [2]);
		const m45 = await loop(view, shown);
		mail.now = lost;
		await m45.answered('n1');
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
		mail.now = ok(three);
		await view.recheck();
		expect(view.canRecheck).toBe(true);
		// Only the second question still waits.
		expect(view.cancelText).toBe('Cancel the send waiting for reply 2');
		expect(view.cancelText).not.toMatch(/replies 1|reply 1\b/);
	});
});

describe('V9: both questions answered (F7k re-check 27)', () => {
	it('recheck 174: answered, they wait no more: no Cancel, no "Checking with Mail"', async () => {
		const { view } = await opened(twoSends());
		await sendThese(view, [1]);
		await sendThese(view, [2]);
		view.answered(['n1', 'n2']);
		await view.refresh();
		expect(undated(view.outcome)).not.toMatch(/Checking with Mail|waiting for your answer/);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a Cancel whose answer was lost (F7k re-check 27)', () => {
	it('recheck 175: is said in the info tone as Mail not answering, and Cancel follows the read after it', async () => {
		const moved = ok(replysetData(1, 5, written(3)));
		for (const [after, cancel, notice] of [
			// The set moved past the question: confirming it sends nothing, so Cancel is not offered.
			[moved, false, null],
			// Unchanged: the question can still send, so Cancel is offered again (the contract, 6).
			[ok(three), true, null],
			// Unread: the newest read still shows the question's revision, so offered, and the notice stays (re-check 40).
			[lost, true, LOST],
		] as const) {
			const { view, mail } = await opened({
				'mail-replyset-part-send': [inbox],
				'mail-replyset-update': [lost],
			});
			await sendThese(view, [1]);
			await view.retry();
			expect(view.canCancel).toBe(true);
			mail.now = after;
			await view.cancelSend();
			expect(undated(view.notice?.text) ?? null).toBe(notice);
			if (notice) expect(view.notice?.tone).toBe('info');
			expect(undated(view.notice?.text) ?? '').not.toMatch(/Cancel again/);
			expect(view.canCancel).toBe(cancel);
		}
	});
});
