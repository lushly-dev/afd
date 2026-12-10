/**
 * V9 under the dated reads (F7k re-check 41, step F7k, #4308): findings 268 to 274, each named `recheck N:` so one `-t`
 * pattern selects it. None needs Mail or Loam to answer wrongly. They keep the contract at the top of
 * `replyset-sending.ts`: a claim is wrong only if it is false at the time it states.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { WAITING_TEXT } from '../src/replyset-outcome.js';
import { ReplySetsView } from '../src/replysets.js';
import { type ReplySetFields, resetReplysets, syncReplysets } from '../src/replysets-element.js';
import { Updates } from '../src/updates.js';
import { LOST, undated } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import {
	actIds,
	choosableIds,
	lastOutcome,
	outcomeNoticeText,
	previewIds,
} from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const DAY = 24 * 60 * 60_000;
const three = replysetData(1, 4, written(3));

/** Set `id` as the list reads it, at revision 4, nothing sent. */
const row = (id: number) => ({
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
});

/** Reads of `hold` held, each answered by the test in the order they began. */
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

/** V9 on a scripted client and the test's clock; `changed` stands for the element. */
function viewOf(
	answers: Record<string, Answer[]> = {},
	options: { wrap?: (client: MailClient) => MailClient; at?: number; changed?: () => void } = {}
) {
	const mail: { now: Answer; list: Answer } = {
		now: ok(three),
		list: ok({ replysets: [row(1)], nextCursor: null }),
	};
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [(input) => answer(mail.list, input)],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const client = options.wrap ? options.wrap(script.client) : script.client;
	const clock = { now: options.at ?? new Date(2026, 11, 6, 10, 0).getTime() };
	const view = new ReplySetsView(
		client,
		() => options.changed?.(),
		() => clock.now,
		() => {}
	);
	return { ...script, view, mail, clock };
}

/** Reply 1 previewed and sent through the kit path. */
async function sendOne(view: ReplySetsView): Promise<void> {
	await previewIds(view, [1]);
	await actIds(view, [1]);
}

describe('V9: drafts on a set made anew under its id (F7k re-check 41)', () => {
	it('recheck 268: writing typed on the earlier copy is never saved over the new one unless the person chooses', async () => {
		const first = replysetData(1, 5, written(3), { sharedText: 'Thursday works.' });
		const shown = viewOf({
			'mail-replyset-update': [
				(input) => {
					const saved = replysetData(1, 6, written(3), { sharedText: input.sharedText as string });
					saved.replyset.createdAt += DAY;
					return ok(saved);
				},
			],
		});
		const { view, mail, named } = shown;
		mail.now = ok(first);
		await view.openSet(1);
		view.typeShared('Friday instead.');
		// Mail's database restored: set 1 made anew, at the same revision, with another writer's text.
		const anew = replysetData(1, 5, written(3), { sharedText: 'Their text.' });
		anew.replyset.createdAt += DAY;
		mail.now = ok(anew);
		await view.refresh();
		expect(await view.saveSet()).toBe(false);
		expect(named('mail-replyset-update')).toEqual([]);
		expect(view.notice?.text).not.toMatch(/^Saved/);
		// The new copy's text is shown; the writing is kept apart, Save off, until the person chooses.
		expect(view.earlier).toBe(true);
		expect(view.shared).toBe('Their text.');
		expect(view.saving.answers).toBe(false);
		expect(view.unsent.map((each) => each.text)).toEqual(['Friday instead.']);
		// The person uses it on the copy shown: Save sends it, by that copy's revision.
		view.useEarlier();
		expect(view.earlier).toBe(false);
		expect(view.shared).toBe('Friday instead.');
		expect(await view.saveSet()).toBe(true);
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{ replyset: 1, revision: 5, createdAt: MADE + DAY, sharedText: 'Friday instead.' },
		]);
	});
});

describe('V9: a read of the earlier copy that arrives late (F7k re-check 41)', () => {
	it('recheck 269: across copies the read begun later wins, whatever the revisions', async () => {
		const reads = holding();
		const { view, mail } = viewOf({}, { wrap: reads.wrap });
		mail.now = ok(replysetData(1, 3, written(3)));
		await view.openSet(1);
		// A read of the earlier copy begins and is held; then a read of the new copy begins and is answered.
		reads.state.hold = 'mail-replyset-show';
		const late = view.refresh();
		await settle();
		reads.state.hold = null;
		const anew = replysetData(1, 2, written(3));
		anew.replyset.createdAt += DAY;
		mail.now = ok(anew);
		await view.refresh();
		expect(view.replies[0]?.facts[0]).toMatch(/^Not sent · read started at /);
		// The held read, of the earlier copy at a higher revision with reply 1 sent, answers last.
		reads.held[0]?.(
			ok(
				replysetData(1, 6, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
					state: 'partial',
				})
			)
		);
		await late;
		await settle();
		expect(view.replies[0]?.facts[0]).toMatch(/^Not sent · read started at /);
		expect(view.set?.createdAt).toBe(anew.replyset.createdAt);
	});
});

describe('V9: a question Loam expires (F7k re-check 41)', () => {
	it('recheck 270: once the expiry Loam gave passes, it is no longer said to wait, and Cancel goes', async () => {
		const at = new Date(2026, 11, 6, 10, 0).getTime();
		// Loam's question lasts ten minutes from now.
		const expiresAt = at + 10 * 60_000;
		const { view, clock } = viewOf(
			{
				'mail-replyset-part-send': [
					failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1', expiresAt } }),
				],
			},
			{ at }
		);
		await view.openSet(1);
		await sendOne(view);
		expect(view.waiting).toBe(true);
		expect(view.canCancel).toBe(true);
		expect(view.outcome).toContain(WAITING_TEXT);
		// Past it: Loam lists it expired, with no answer event. Check again is enough.
		clock.now = expiresAt + 1;
		await view.recheck();
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(view.outcome).not.toContain(WAITING_TEXT);
	});
});

describe('V9: the list read again after it failed (F7k re-check 41)', () => {
	it('recheck 271: Retry keeps the rows a read accepted, and only a successful empty read says empty', async () => {
		const { view, mail } = viewOf();
		await view.openList();
		expect(view.rows).toHaveLength(1);
		mail.list = failed('MOUNT_TIMEOUT');
		await view.refresh();
		expect(view.rows).toHaveLength(1);
		await view.retry();
		expect(view.rows).toHaveLength(1);
		expect(view.empty).toBe(false);
		mail.list = ok({ replysets: [], nextCursor: null });
		await view.retry();
		expect(view.rows).toHaveLength(0);
		expect(view.empty).toBe(true);
	});
});

describe('V9: a read dated past midnight (F7k re-check 41)', () => {
	it('recheck 272: the status tick says the date once the read is no longer from today, without reading Mail', async () => {
		const host = {} as ReplySetFields;
		resetReplysets(host);
		let shape = '';
		let view: ReplySetsView | null = null;
		const shown = viewOf(
			{},
			{
				at: new Date(2026, 11, 6, 23, 58).getTime(),
				changed: () => {
					if (view) shape = syncReplysets(host, view, shape);
				},
			}
		);
		view = shown.view;
		await view.openSet(1);
		expect(host.replysetReplies[0]?.facts[0]).toMatch(/^Not sent · read started at \d{1,2}:58/);
		const updates = new Updates({
			client: shown.client,
			environment: { every: () => () => {}, visible: () => true },
			refresh: () => shown.view.refresh(),
			wakes: () => true,
			ticked: () => {
				shape = syncReplysets(host, shown.view, shape);
			},
		});
		await updates.start();
		const reads = shown.named('mail-replyset-show').length;
		shown.clock.now = new Date(2026, 11, 7, 0, 1).getTime();
		await updates.tick();
		expect(shown.named('mail-replyset-show')).toHaveLength(reads);
		expect(host.replysetReplies[0]?.facts[0]).toMatch(
			/^Not sent · read started at .*2026, \d{1,2}:58/
		);
		expect(host.replysetAbout[0]).toMatch(/sent · read started at .*2026, /);
	});
});

describe('V9: who said a send went nowhere (F7k re-check 41)', () => {
	it('recheck 273: a decline is the person’s in Loam, and a timeout is Mail not answering', async () => {
		const declined = viewOf({
			'mail-replyset-part-send': [failed('CONFIRMATION_DECLINED', 'declined')],
		});
		await declined.view.openSet(1);
		await sendOne(declined.view);
		const said = outcomeNoticeText(declined.view) ?? '';
		expect(said).not.toMatch(/^Mail (refused|reported)/);
		expect(said).toMatch(/^Loam reported at .+ that this send was declined\. Nothing was sent$/);

		// Said as Mail not answering until the read again after it settles the set (the contract, 6).
		const reads = holding();
		const timedOut = viewOf(
			{ 'mail-replyset-part-send': [failed('MOUNT_TIMEOUT', 'deadline')] },
			{ wrap: reads.wrap }
		);
		await timedOut.view.openSet(1);
		await previewIds(timedOut.view, [1]);
		reads.state.hold = 'mail-replyset-show';
		const sending = actIds(timedOut.view, [1]);
		await settle();
		expect(outcomeNoticeText(timedOut.view)).not.toMatch(/^(Mail|Loam) (refused|reported)/);
		expect(undated(outcomeNoticeText(timedOut.view) ?? '')).toBe(LOST);
		expect(lastOutcome(timedOut.view)?.notice?.tone).toBe('info');
		reads.state.hold = null;
		for (const each of reads.held) each(ok(three));
		await sending;

		const gate = viewOf({ 'mail-replyset-part-send': [failed('HUMAN_REQUIRED', 'no person')] });
		await gate.view.openSet(1);
		await sendOne(gate.view);
		expect(outcomeNoticeText(gate.view)).toMatch(/^Loam refused at /);
	});
});

describe('V9: a reply Mail counts written (F7k re-check 41)', () => {
	it('recheck 274: text JavaScript trims away but Mail keeps is written, chosen and saved as Mail counts it', async () => {
		const odd = replysetData(1, 4, [{ reply: 1, text: '﻿' }, ...written(2, 2)]);
		odd.replyset.readyReplies = 3;
		const shown = viewOf({
			'mail-replyset-update': [
				(input) => {
					const saved = replysetData(1, 5, [{ reply: 1, text: '﻿' }, ...written(2, 2)]);
					saved.replyset.readyReplies = 3;
					const two = saved.replyset.replies[1];
					if (two) two.content.text = input.text as string;
					return ok(saved);
				},
			],
		});
		const { view, mail, named } = shown;
		mail.now = ok(odd);
		await view.openSet(1);
		expect(view.notice).toBeNull();
		expect(view.replies[0]?.facts).not.toContain('No text yet');
		expect(view.replies[0]?.written).toBe(true);
		expect(choosableIds(view)).toContain(1);
		view.typeReply(2, '﻿');
		expect(await view.saveReply(2)).toBe(true);
		expect(named('mail-replyset-update')).toHaveLength(1);
	});
});
