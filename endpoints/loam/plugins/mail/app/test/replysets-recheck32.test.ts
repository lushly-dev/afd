/**
 * V9's delivery model, wired further (F7k re-check 32, step F7k, #4308): findings 209 to 213, each named `recheck N:`
 * so one `-t` pattern selects it. They keep the contract at the top of `replyset-sending.ts`. 209 and 210 run through
 * M45's real update loop (`Updates`, as `elements.ts` wires it). Finding 208 is the kernel's: `recheck 208:` in the
 * kernel's `src/late/events.test.ts`.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { LOST, undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastOutcome, lastPreview, outcomeNoticeText, previewIds } from './replyset-kit.js';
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

/** Mail as the test has it: each read of the set and the list answer with these. */
interface Mail {
	now: Answer;
	list: CommandResult<unknown>;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = { now: ok(three), list: listOf([row(1)]) };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [() => mail.list],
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

/**
 * M45's update loop on V9, wired as `elements.ts` wires it. Loam's events have no page queued; a read of the stream's
 * head, as a connection or a reconnect makes it, throws while `headFails`.
 */
function loop(shown: ReturnType<typeof viewOf>) {
	const { view, clock } = shown;
	const at = { headFails: false };
	const api: EventsV1 = {
		async list(options = {}) {
			if (options.since === undefined && at.headFails) throw { code: 'EVENTS_UNAVAILABLE' };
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
		at,
		start: () => updates.start(),
		stop: () => updates.stop(),
		tick: async () => {
			clock.now += 60_000;
			await updates.tick();
		},
	};
}

/** `replies` previewed and sent through the kit path. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

describe('V9: a list row showing a send under way (F7k re-check 32)', () => {
	it('recheck 210: a row that stays under way is read three times, failures counting, then Check again', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		mail.list = listOf([row(1, { state: 'sending' })]);
		await view.openList();
		const m45 = loop(shown);
		await m45.start();
		await m45.tick();
		mail.list = failed('STORE_FAILED');
		for (let turn = 0; turn < 6; turn++) await m45.tick();
		const reads = listReads(named).length;
		for (let turn = 0; turn < 3; turn++) await m45.tick();
		expect(listReads(named)).toHaveLength(reads);
		expect(view.canRecheck).toBe(true);
		mail.list = listOf([row(1, { state: 'partial', revision: 5, sentReplies: 1 })]);
		await view.recheck();
		expect(listReads(named)).toHaveLength(reads + 1);
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a Cancel whose answer is lost after it was sent (F7k re-check 32)', () => {
	it('recheck 211: MOUNT_TIMEOUT is said as lost, and goes once a fresh read shows the set moved on', async () => {
		const shown = viewOf({
			'mail-replyset-part-send': [inbox('n1')],
			'mail-replyset-update': [failed('MOUNT_TIMEOUT')],
		});
		const { view, mail } = shown;
		await view.openSet(1);
		await sendThese(view, [1]);
		expect(view.canCancel).toBe(true);
		// Mail took the Cancel, and Loam's deadline passed before its answer came; the read after it fails too.
		mail.now = lost;
		await view.cancelSend();
		expect(undated(view.notice?.text)).toBe(LOST);
		mail.now = ok(replysetData(1, 5, written(3)));
		await view.refresh();
		expect(view.notice).toBeNull();
	});
});

describe('V9: a lost send whose reply reads as of unknown outcome (F7k re-check 32)', () => {
	it('recheck 212: keeps the send’s notice while the reply it named is unknown, and lets it go once sent', async () => {
		const unknown = ok(
			replysetData(1, 5, [{ reply: 1, state: 'unknown', text: 'Yes.' }, ...written(2, 2)], {
				state: 'unknown',
			})
		);
		const shown = viewOf({ 'mail-replyset-part-send': [lost] });
		const { view, mail } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		// Mail's answer is lost, and the read after it shows reply 1 of unknown outcome.
		mail.now = unknown;
		await actIds(view, [1]);
		expect(undated(view.replies[0]?.facts[0])).toMatch(/not known/);
		expect(lastOutcome(view)?.kind).toBe('lost');
		expect(undated(outcomeNoticeText(view))).toBe(LOST);
		await view.refresh();
		expect(undated(outcomeNoticeText(view))).toBe(LOST);
		mail.now = oneSent;
		await view.refresh();
		expect(view.notice).toBeNull();
		expect(view.batch?.items[0]?.state).toBe('done');
	});
});

describe('V9: the preview of a set awaiting a fresh read (F7k re-check 32)', () => {
	it('recheck 213: lists the recipients already sent to only from a read at the preview’s revision', async () => {
		const partial = ok(
			replysetData(1, 4, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
				state: 'partial',
			})
		);
		const shown = viewOf({
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, [{ reply: 2 }], ['person1@example.com'])),
			],
		});
		const { view, mail } = shown;
		mail.now = partial;
		await view.openSet(1);
		await previewIds(view, [2]);
		const previewSentOf = () => {
			const current = lastPreview(view);
			if (!current || !('raw' in current)) return null;
			return (current.raw as { replyset: { content: { alreadySent: string[] } } }).replyset.content
				.alreadySent;
		};
		expect(previewSentOf()).toEqual(['person1@example.com']);
		// A failed read leaves the newest read, at the preview's revision, standing (re-check 40).
		mail.now = lost;
		await view.refresh();
		expect(previewSentOf()).toEqual(['person1@example.com']);
		// A fresh read at the preview's revision shows it again.
		mail.now = partial;
		await view.refresh();
		await previewIds(view, [2]);
		expect(previewSentOf()).toEqual(['person1@example.com']);
	});
});
