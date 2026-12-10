/**
 * V9's dated reads (F7k re-check 40, step F7k, #4308): findings 261 to 264, each named `recheck N:` so one `-t` pattern
 * selects it. They keep the contract at the top of `replyset-sending.ts`: every delivery fact is said from the newest
 * accepted read, by revision then by when it began, and dated by it (1 and 2). Findings 265 to 267 need Mail or Loam to
 * answer wrongly, and the machinery they found (sent kept from any answer, per-read budgets, a catch-up's page replayed
 * into a budget) is gone; the event loop's bounds are tested in `replysets-dated.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { undated, undatedClaims } from './replyset-dates.js';
import { replysetData, written } from './replyset-fixtures.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
/** Reply 1 delivered at revision 5, the rest open. */
const oneSentAt5 = replysetData(
	1,
	5,
	[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
	{ state: 'partial' }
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
const listOf = (...rows: unknown[]) => ok({ replysets: rows, nextCursor: null });

/** Reads of `command` held while `hold` names it, each answered by the test, in the order they began. */
function holding() {
	const held: Array<(result: CommandResult<unknown>) => void> = [];
	const state: { hold: string | null } = { hold: null };
	const wrap = (client: MailClient): MailClient => ({
		call<T>(name: string, input?: unknown) {
			if (state.hold === name)
				return new Promise<CommandResult<T>>((resolve) => {
					held.push((result) => resolve(result as CommandResult<T>));
				});
			return client.call<T>(name, input);
		},
	});
	return { held, state, wrap };
}

/** V9 on a scripted client, the test's clock and a count of the element's change calls, reads held as `reads` says. */
function viewOf(reads: ReturnType<typeof holding>) {
	const mail: { now: Answer; list: Answer } = { now: ok(three), list: listOf(row(1)) };
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [(input) => answer(mail.list, input)],
		'mail-status': [ok(statusOf([1, 10]))],
	});
	const clock = { now: Date.UTC(2026, 11, 6, 10, 0) };
	const told = { count: 0 };
	const view = new ReplySetsView(
		reads.wrap(script.client),
		() => {
			told.count++;
		},
		() => clock.now
	);
	return { ...script, view, mail, clock, told };
}

/** `at` as V9 says the time of a read today: `clockOf` in `replyset-words.ts`. */
const clockAt = (at: number) =>
	new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

describe('V9: a read of the list newer than the set’s own (F7k re-check 40)', () => {
	it('recheck 261: its count is shown, dated by it, never recounted from the set’s older read', async () => {
		const reads = holding();
		const { view, mail, clock } = viewOf(reads);
		await view.openSet(1);
		view.typeReply(3, 'Draft.');
		// The set's read at revision 5 begins, showing nothing sent; the list's, begun later at revision 5, shows one.
		mail.now = ok(replysetData(1, 5, written(3)));
		reads.state.hold = 'mail-replyset-show';
		const refreshing = view.refresh();
		await settle();
		reads.state.hold = null;
		clock.now += 60_000;
		const listedAt = clock.now;
		mail.list = listOf(row(1, { revision: 5, state: 'partial', sentReplies: 1 }));
		await view.openList();
		reads.held[0]?.(ok(replysetData(1, 5, written(3))));
		await refreshing;
		await settle();
		expect(undated(view.rows[0]?.about)).toMatch(
			/^Partly sent: the rest can be sent later · (.* · )?1 sent ·/
		);
		expect(view.rows[0]?.about).toContain(`1 of 3 sent · read started at ${clockAt(listedAt)}`);
		expect(undatedClaims(view)).toEqual([]);
		// Reopened, its read failing, the draft keeping it shown: its count and state are the list's, dated by it.
		mail.now = failed('MOUNT_TIMEOUT');
		await view.openSet(1);
		expect(undated(view.about[0])).toMatch(/· 1 sent( ·|$)/);
		expect(view.about[0]).toContain(`1 of 3 sent · read started at ${clockAt(listedAt)}`);
		expect(undated(view.outcome)).toMatch(/^Partly sent: the rest can be sent later/);
		expect(undatedClaims(view)).toEqual([]);
	});
});

describe('V9: a set reopened while a read of it is pending (F7k re-check 40)', () => {
	it('recheck 262: the pending read, newer by revision, is recorded and shown', async () => {
		const reads = holding();
		const { view } = viewOf(reads);
		await view.openSet(1);
		reads.state.hold = 'mail-replyset-show';
		const refreshing = view.refresh();
		await settle();
		view.close();
		// Reopened: its own read answers first, at revision 4; then the pending one, at revision 5, with reply 1 sent.
		const reopening = view.openSet(1);
		await settle();
		reads.state.hold = null;
		expect(reads.held).toHaveLength(2);
		reads.held[1]?.(ok(three));
		await reopening;
		reads.held[0]?.(ok(oneSentAt5));
		await refreshing;
		await settle();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(view.replies[0]?.choosable).toBe(false);
		expect(undated(view.about[0])).toMatch(/· 1 sent( ·|$)/);
	});
});

describe('V9: a read of the list superseded by a refresh (F7k re-check 40)', () => {
	it('recheck 263: a row it moves on tells the element', async () => {
		const reads = holding();
		const { view, mail, told } = viewOf(reads);
		reads.state.hold = 'mail-replyset-list';
		const opening = view.openList();
		await settle();
		reads.state.hold = null;
		// The refresh shows nothing sent; then the opening read, at revision 5, shows one sent.
		await view.refresh();
		expect(undated(view.rows[0]?.about)).toMatch(/· 0 sent ·/);
		const before = told.count;
		mail.list = listOf(row(1));
		reads.held[0]?.(listOf(row(1, { revision: 5, state: 'partial', sentReplies: 1 })));
		await opening;
		await settle();
		expect(undated(view.rows[0]?.about)).toMatch(/· 1 sent ·/);
		expect(told.count).toBeGreaterThan(before);
	});
});

describe('V9: a set made anew under the same id (F7k re-check 40)', () => {
	it('recheck 264: its read replaces what was kept of the old set, whatever the revision', async () => {
		const reads = holding();
		const { view, mail } = viewOf(reads);
		const allSent = replysetData(
			1,
			5,
			[1, 2, 3].map((reply) => ({ reply, state: 'sent', text: 'Yes.' }))
		);
		mail.now = ok(allSent);
		await view.openSet(1);
		expect(undated(view.outcome)).toBe('Every reply was sent');
		// Mail's database restored: set 1 made again, later, its replies open.
		const anew = replysetData(1, 5, written(3));
		anew.replyset.createdAt += 86_400_000;
		mail.now = ok(anew);
		await view.refresh();
		expect(view.replies.map((reply) => undated(reply.facts[0]))).toEqual([
			'Not sent',
			'Not sent',
			'Not sent',
		]);
		expect(view.replies[0]?.choosable).toBe(true);
		expect(undated(view.outcome)).toBe('Nothing sent yet');
	});
});
