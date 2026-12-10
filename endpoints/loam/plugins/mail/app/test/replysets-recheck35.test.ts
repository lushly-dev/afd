/**
 * V9's count of reply-set changes, its reads budget and its answers' checks (F7k re-check 35, step F7k, #4308):
 * findings 227 to 235, each named `recheck N:` so one `-t` pattern selects it. They keep the contract at the top of
 * `replyset-sending.ts` (3 and 8). 227, 228 and 232 run through M45's real update loop (`Updates`, as `elements.ts`
 * wires it). Mail's status carries the count too, as it did at re-check 34, so the loop before this re-check reads it
 * where it did; the loop now reads it from the list (finding 229, whose engine half is `recheck 229:` in
 * `engine/tests/f7k_list_counts_replyset_changes.rs` and `engine/src/store/replyset_change_tests.rs`).
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { partPastCeiling } from '../src/ceiling.js';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { LOST_SAVE_AT, undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds } from './replyset-kit.js';
import { type Answer, failed, listReads, ok, scripted, statusOf } from './scripted.js';

const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });
const three = replysetData(1, 4, written(3));
const UNUSABLE = 'Loam didn’t get a usable answer from Mail. Try again'; // Dated (309).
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

/** Mail as the test has it: each read of the set and the list, each change, and its count of reply-set changes. */
interface Mail {
	now: Answer;
	rows: unknown[];
	list: CommandResult<unknown> | null;
	update: CommandResult<unknown>;
	changes: number;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}, wrap?: (client: MailClient) => MailClient) {
	const mail: Mail = {
		now: ok(three),
		rows: [row(1)],
		list: null,
		update: failed('MOUNT_UNREACHABLE'),
		changes: 7,
	};
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [
			() =>
				mail.list ??
				ok({ replysets: mail.rows, nextCursor: null, changes: `token-${mail.changes}` }),
		],
		'mail-replyset-update': [() => mail.update],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [() => ok({ ...statusOf([1, 10]), replysets: { changes: mail.changes } })],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const client = wrap ? wrap(script.client) : script.client;
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(
		client,
		() => {},
		() => clock.now
	);
	return { ...script, client, view, mail, clock };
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

describe('V9: a Cancel after a read without the shared text (F7k re-check 35)', () => {
	it('recheck 230: the read is a failed read, and Cancel submits the accepted read’s shared text', async () => {
		const shared = replysetData(1, 4, written(3), { sharedText: 'Thursday works.' });
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view, mail } = shown;
		mail.now = ok(shared);
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.canCancel).toBe(true);
		// After a signal, Mail's read at the same revision carries no shared text.
		mail.now = ok({
			replyset: { ...shared.replyset, content: { trust: 'content', questions: [] } },
		});
		await view.refresh();
		expect(undated(view.notice?.text)).toBe(UNUSABLE);
		// The unusable read is not taken: Cancel submits the newest accepted read's shared text (re-check 40).
		await view.cancelSend();
		expect(JSON.stringify(inputsOf(shown, 'mail-replyset-update'))).toContain('Thursday works.');
	});
});

describe('V9: a Save answered at the next revision without what it saved (F7k re-check 35)', () => {
	it('recheck 231: is lost: the draft is kept on its base, never cleared', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'New.');
		mail.update = ok(replysetData(1, 5, written(3)));
		mail.now = failed('MOUNT_UNREACHABLE');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.replies[0]?.changed).toBe(true);
		expect(view.replies[0]?.text).toBe('New.');
		// An answer arrived that could not be used: said so, never as one Mail did not give (finding 300).
		expect(view.notice?.text).toMatch(LOST_SAVE_AT);
	});

	it('recheck 231: a Save of the shared text answered without it is lost too', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeShared('Thursday works.');
		mail.update = ok(replysetData(1, 5, written(3), { sharedText: 'Friday.' }));
		mail.now = failed('MOUNT_UNREACHABLE');
		expect(await view.saveSet()).toBe(false);
		expect(view.sharedChanged).toBe(true);
		expect(view.shared).toBe('Thursday works.');
	});
});

describe('V9: a read the other kind of read outruns (F7k re-check 35)', () => {
	it('recheck 232: list rows below the set’s own revision count against the reads allowed, then Check again', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		mail.now = ok(replysetData(1, 5, written(3)));
		await view.openSet(1);
		mail.rows = [row(1)];
		await view.openList();
		const m45 = loop(shown);
		await m45.start();
		const before = listReads(named).length;
		for (let turn = 0; turn < 8; turn++) await m45.tick();
		expect(listReads(named).length - before).toBeLessThanOrEqual(3);
		expect(view.canRecheck).toBe(true);
	});

	it('recheck 232: set reads below the list’s revision count against the reads allowed, then Check again', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		mail.rows = [row(1, { revision: 5 })];
		await view.openList();
		mail.now = ok(three);
		await view.openSet(1);
		const m45 = loop(shown);
		await m45.start();
		const before = named('mail-replyset-show').length;
		for (let turn = 0; turn < 8; turn++) await m45.tick();
		expect(named('mail-replyset-show').length - before).toBeLessThanOrEqual(3);
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a list row whose state its counts contradict (F7k re-check 35)', () => {
	const contradictions: Array<[string, Record<string, unknown>]> = [
		['a sent row with none of three sent', { state: 'sent', sentReplies: 0 }],
		['an open row with one sent', { state: 'open', sentReplies: 1 }],
	];
	for (const [what, extra] of contradictions)
		it(`recheck 233: ${what} is a failed read, and no reply says how it went`, async () => {
			const shown = viewOf();
			const { view, mail } = shown;
			mail.rows = [row(1, extra)];
			await view.openList();
			expect(undated(view.notice?.text)).toBe(UNUSABLE);
			mail.now = failed('MOUNT_UNREACHABLE');
			await view.openSet(1);
			expect(view.replies.map((reply) => undated(reply.facts[0]))).not.toContain('Sent');
			expect(view.rows.map((each) => undated(each.about)).join(' ')).not.toMatch(
				/Nothing sent yet/
			);
		});
});

describe('V9: a preview without a recipient or a body (F7k re-check 35)', () => {
	const empty = (content: Record<string, unknown>) => {
		const preview = partPreview(1, 4, written(1));
		const reply = preview.replyset.replies[0];
		return ok({ replyset: { ...preview.replyset, replies: [{ ...reply, content }] } });
	};
	const previews: Array<[string, CommandResult<unknown>]> = [
		['no content', empty({})],
		['no address', empty({ trust: 'content', to: '', subject: 'Re: Thursday', text: 'Yes.' })],
		['a blank body', empty({ trust: 'content', to: 'a@example.com', subject: 'Re', text: '  ' })],
	];
	for (const [what, answer] of previews)
		it(`recheck 234: a preview with ${what} leaves Send off`, async () => {
			const shown = viewOf({ 'mail-replyset-part-preview': [answer] });
			const { view } = shown;
			await view.openSet(1);
			await previewIds(view, [1]);
			const preview = lastPreview(view);
			expect(preview && 'refused' in preview).toBe(true);
			expect(preview && 'refused' in preview ? preview.kind : null).toBe('changed');
		});
});

describe('V9: the preview-size warning (F7k re-check 35)', () => {
	it('recheck 235: says the limit, never a count of replies already sent', () => {
		const sent = Array.from({ length: 10 }, (_, i) => `sent${i}@example.com`);
		const words = partPastCeiling(partPreview(1, 1, written(15), sent))?.text ?? '';
		expect(words).toMatch(/at most 14 replies/);
		expect(words).not.toMatch(/already sent/);
	});
});
