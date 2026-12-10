/**
 * V9's answers checked against their requests, and its status check and read budget (F7k re-check 34, step F7k,
 * #4308): findings 221 to 226, each named `recheck N:` so one `-t` pattern selects it. They keep the contract at the top
 * of `replyset-sending.ts` (3 and 8). 221 and 226 run through M45's real update loop (`Updates`, as `elements.ts` wires
 * it). The engine's half of 221 is `recheck 221:` in `engine/tests/f7k_status_counts_replyset_changes.rs` and
 * `engine/src/store/replyset_change_tests.rs`.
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
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
const UNUSABLE = 'Loam didn’t get a usable answer from Mail. Try again'; // Dated (309).

/** Mail as the test has it: each read of the set, each change, and the count of reply-set changes its list shows. */
interface Mail {
	now: Answer;
	update: CommandResult<unknown>;
	changes: number;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = { now: ok(three), update: failed('MOUNT_UNREACHABLE'), changes: 7 };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-update': [() => mail.update],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		// Mail's count of reply-set changes, on every page of the list (re-check 35, finding 229).
		'mail-replyset-list': [
			() => ok({ replysets: [], nextCursor: null, changes: `token-${mail.changes}` }),
		],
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

/** The inputs of every call of `command` so far. */
const inputsOf = (shown: ReturnType<typeof viewOf>, command: string) =>
	(shown.named(command) as Array<{ input: Record<string, unknown> }>).map((call) => call.input);

describe('V9: an answer for another set (F7k re-check 34)', () => {
	const other = ok(replysetData(2, 4, written(3)));

	it('recheck 222: a read of set 1 answered with set 2 is a failed read, and Save still names set 1', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeShared('Thursday works.');
		mail.now = other;
		await view.refresh();
		expect(view.set?.id).toBe(1);
		expect(undated(view.notice?.text)).toBe(UNUSABLE);
		mail.update = ok(replysetData(1, 5, written(3), { sharedText: 'Thursday works.' }));
		mail.now = mail.update;
		await view.saveSet();
		expect(inputsOf(shown, 'mail-replyset-update').at(-1)?.replyset).toBe(1);
	});

	it('recheck 222: an action’s read again answered with set 2 is taken for neither set', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		mail.update = ok(replysetData(1, 5, [{ reply: 1, text: 'New.' }, ...written(2, 2)]));
		mail.now = other;
		await view.saveReply(1);
		expect(view.set?.id).toBe(1);
		expect(view.set?.revision).toBe(5);
	});

	it('recheck 222: a Save answered with set 2 is lost: the draft is kept on its base', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		mail.update = ok(replysetData(2, 5, [{ reply: 1, text: 'New.' }, ...written(2, 2)]));
		mail.now = failed('MOUNT_UNREACHABLE');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.set?.id).toBe(1);
		expect(view.replies[0]?.text).toBe('New.');
		// An answer arrived that could not be used: said so, never as one Mail did not give (finding 300).
		expect(view.notice?.text).toMatch(LOST_SAVE_AT);
	});
});

describe('V9: a Save’s or Cancel’s answer at the wrong revision (F7k re-check 34)', () => {
	it('recheck 223: a Save answered at the revision it was asked at is lost, the draft kept', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		// The original revision and body: not the change asked for.
		mail.update = ok(three);
		mail.now = failed('MOUNT_UNREACHABLE');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.replies[0]?.text).toBe('New.');
		expect(view.replies[0]?.changed).toBe(true);
		// An answer arrived that could not be used: said so, never as one Mail did not give (finding 300).
		expect(view.notice?.text).toMatch(LOST_SAVE_AT);
		expect(undated(view.notice?.text)).not.toMatch(/saved\.$/);
		// Saved again, it is still on the revision it was typed on.
		mail.update = failed('REPLYSET_CHANGED');
		await view.saveReply(1);
		expect(inputsOf(shown, 'mail-replyset-update').at(-1)?.revision).toBe(4);
	});

	it('recheck 223: a Cancel answered two revisions on is lost, and the next Save keeps its base', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view, mail } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.canCancel).toBe(true);
		view.typeReply(2, 'Mine.');
		mail.update = ok(replysetData(1, 6, written(3)));
		mail.now = failed('MOUNT_UNREACHABLE');
		await view.cancelSend();
		expect(view.notice?.text).toMatch(LOST_AT); // An answer not read (finding 300).
		mail.update = failed('REPLYSET_CHANGED');
		await view.saveReply(2);
		expect(inputsOf(shown, 'mail-replyset-update').at(-1)?.revision).toBe(4);
	});
});

describe('V9: a detail answer it cannot walk, or whose counts disagree (F7k re-check 34)', () => {
	const reply = three.replyset.replies[0];
	const bad: Array<[string, unknown]> = [
		[
			'an object for a reply’s answers',
			{ ...three.replyset, replies: [{ ...reply, inputs: { ...reply?.inputs, answers: {} } }] },
		],
		[
			'counts of two sent beside no replies',
			{ ...three.replyset, totalReplies: 2, readyReplies: 0, sentReplies: 2, replies: [] },
		],
	];
	for (const [what, set] of bad)
		it(`recheck 224: ${what} is a failed read, never thrown, and leaves the set fenced`, async () => {
			const shown = viewOf();
			const { view, mail } = shown;
			await view.openSet(1);
			mail.now = ok({ replyset: set });
			await expect(view.refresh()).resolves.toBeUndefined();
			expect(() => view.replies).not.toThrow();
			expect(undated(view.notice?.text)).toBe(UNUSABLE);
		});
});

describe('V9: a preview it cannot use, or naming other replies (F7k re-check 34)', () => {
	const previews: Array<[string, CommandResult<unknown>]> = [
		['a success with nothing in it', ok({})],
		['a preview naming reply 2', ok(partPreview(1, 4, [{ reply: 2 }]))],
		['a preview of set 2', ok(partPreview(2, 4, [{ reply: 1 }]))],
	];
	for (const [what, answer] of previews)
		it(`recheck 225: ${what} is let go, Send stays off and the set is read again`, async () => {
			const shown = viewOf({ 'mail-replyset-part-preview': [answer] });
			const { view, named } = shown;
			await view.openSet(1);
			const reads = named('mail-replyset-show').length;
			await previewIds(view, [1]);
			const preview = lastPreview(view);
			expect(preview && 'refused' in preview).toBe(true);
			expect(preview && 'refused' in preview ? preview.kind : null).toBe('changed');
			expect(named('mail-replyset-show')).toHaveLength(reads + 1);
			await expect(view.refresh()).resolves.toBeUndefined();
			expect(named('mail-replyset-part-send')).toHaveLength(0);
		});
});

describe('V9: reads after a signal that cannot advance the set kept (F7k re-check 34)', () => {
	it('recheck 226: each counts against the reads allowed, the newer data kept, then Check again', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		// Save is answered at revision 5; every read after it shows revision 4.
		mail.update = ok(replysetData(1, 5, [{ reply: 1, text: 'New.' }, ...written(2, 2)]));
		await view.saveReply(1);
		const m45 = loop(shown);
		await m45.start();
		const before = named('mail-replyset-show').length;
		for (let turn = 0; turn < 8; turn++) await m45.tick();
		expect(named('mail-replyset-show').length - before).toBeLessThanOrEqual(3);
		expect(view.canRecheck).toBe(true);
		expect(view.set?.revision).toBe(5);
		mail.now = oneSent;
		await view.recheck();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});
