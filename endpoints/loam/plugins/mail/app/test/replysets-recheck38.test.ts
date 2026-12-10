/**
 * V9's reads within a revision, its answers' checks, its failed reads and its event pages (F7k re-check 38, step F7k,
 * #4308): findings 248 to 253, each named `recheck N:` so one `-t` pattern selects it. They keep the contract at the top
 * of `replyset-sending.ts` (1, 3 and 8). 248, 251, 252 and 253 run through M45's real update loop (`Updates`), wired as
 * `elements.ts` wires it.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const UNUSABLE = 'Loam didn’t get a usable answer from Mail. Try again'; // Dated (309).
const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });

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

/** Mail as the test has it: each read of the set and of the list, its token of reply-set changes. */
interface Mail {
	now: Answer;
	list: Answer;
	token: number;
}

/** V9 on a scripted client and the test's clock, nothing opened yet; `wrap` stands between them. */
function viewOf(answers: Record<string, Answer[]> = {}, wrap?: (client: MailClient) => MailClient) {
	const mail: Mail = {
		now: ok(three),
		list: ok({ replysets: [row(1)], nextCursor: null }),
		token: 7,
	};
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [
			(input) => {
				const page = answer(mail.list, input);
				// The change check's read, one row long, gives the token whatever the list's own reads do.
				if (input.limit === 1)
					return ok({ replysets: [], nextCursor: null, changes: `token-${mail.token}` });
				return page.success
					? ok({ ...(page.data as object), changes: `token-${mail.token}` })
					: page;
			},
		],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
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

/** Loam's events with none but the head, unless the test gives its own. */
const quiet: EventsV1 = {
	async list(options = {}) {
		return { events: [], cursor: options.since ?? 'c0', hasMore: false };
	},
};

/** M45's update loop on V9, wired as `elements.ts` wires it. */
function loop(shown: ReturnType<typeof viewOf>, events: EventsV1 = quiet) {
	const { view, clock } = shown;
	const updates = new Updates({
		client: shown.client,
		events,
		environment: { every: () => () => {}, visible: () => true },
		refresh: () => view.refresh(),
		answered: (notifications) => view.answered(notifications),
		wakes: () => true,
	});
	return {
		updates,
		start: () => updates.start(),
		tick: async () => {
			clock.now += 60_000;
			await updates.tick();
		},
	};
}

describe('V9: a detail read whose replies it cannot show (F7k re-check 38)', () => {
	const set = three.replyset;
	const first = set.replies[0] as (typeof set.replies)[number];
	const bad: Array<[string, unknown]> = [
		['no replies', { ...set, totalReplies: 0, readyReplies: 0, sentReplies: 0, replies: [] }],
		[
			'reply 1 twice, once sent',
			{
				...set,
				state: 'partial',
				totalReplies: 2,
				readyReplies: 2,
				sentReplies: 1,
				replies: [first, { ...first, state: 'sent' }],
			},
		],
	];
	for (const [what, shape] of bad)
		it(`recheck 249: ${what} is a failed read, and the set stays to read`, async () => {
			const { view, mail } = viewOf();
			await view.openSet(1);
			mail.now = ok({ replyset: shape });
			await view.refresh();
			expect(undated(view.notice?.text)).toBe(UNUSABLE);
			expect(view.replies).toHaveLength(3);
		});
});

describe('V9: a preview’s sender and recipients already sent (F7k re-check 38)', () => {
	const previews: Array<[string, CommandResult<unknown>]> = [
		[
			'from another address',
			ok({
				replyset: { ...partPreview(1, 4, written(1)).replyset, from: 'other@example.org' },
			}),
		],
		[
			'naming a recipient sent to that no reply shows sent',
			ok(partPreview(1, 4, written(1), ['person2@example.com'])),
		],
	];
	for (const [what, preview] of previews)
		it(`recheck 250: a preview ${what} leaves Send off`, async () => {
			const { view, named } = viewOf({ 'mail-replyset-part-preview': [preview] });
			await view.openSet(1);
			await previewIds(view, [1]);
			const got = lastPreview(view);
			expect(got && 'refused' in got).toBe(true);
			expect(got && 'refused' in got ? got.kind : null).toBe('changed');
			expect(named('mail-replyset-part-send')).toHaveLength(0);
		});
});

describe('V9: a preview’s whole list of recipients already sent (#4451, F7k re-check 41)', () => {
	// Replies 1 and 2 went to the same address; reply 3 is the one to send.
	const partly = replysetData(1, 4, [
		{ reply: 1, text: 'Yes.', state: 'sent', address: 'same@example.com' },
		{ reply: 2, text: 'Yes.', state: 'sent', address: 'same@example.com' },
		{ reply: 3, text: 'Yes.', differs: true },
	]);
	const cases: Array<[string, string[], boolean]> = [
		[
			'naming every recipient sent to, repeats included',
			['same@example.com', 'same@example.com'],
			true,
		],
		['leaving out a repeat of a recipient sent to', ['same@example.com'], false],
		['leaving out every recipient sent to', [], false],
	];
	for (const [what, alreadySent, agrees] of cases)
		it(`recheck 276: a preview ${what} ${agrees ? 'lets Send on' : 'leaves Send off'}`, async () => {
			const { view, mail } = viewOf({
				'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1, 3), alreadySent))],
			});
			mail.now = ok(partly);
			await view.openSet(1);
			await previewIds(view, [3]);
			const preview = lastPreview(view);
			expect(preview !== null && !('refused' in preview)).toBe(agrees);
		});
});

describe('V9: an empty page of events with more to read (F7k re-check 38)', () => {
	it('recheck 251: is a gap: paging stops at once, and a later tick reads once more', async () => {
		const shown = viewOf();
		const { view } = shown;
		let pages = 0;
		const empty: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				pages++;
				// A bound for the loop before this re-check, which paged on with a new cursor each time.
				if (pages > 100) throw new Error('EVENTS_UNAVAILABLE');
				return { events: [], cursor: `c${pages}`, hasMore: true };
			},
		};
		await view.openSet(1);
		const m45 = loop(shown, empty);
		await m45.start();
		await m45.updates.eventsChanged();
		await settle();
		expect(pages).toBe(1);
		await m45.tick();
		expect(pages).toBe(2);
	});
});

describe('V9: a failed read with nothing else to read it again (F7k re-check 38)', () => {
	it('recheck 252: reopened with a question waiting, a failed read leaves Check again, and Cancel comes back', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view, mail } = shown;
		await view.openSet(1);
		const m45 = loop(shown);
		await m45.start();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await m45.tick();
		expect(view.canCancel).toBe(true);
		view.close();
		// Reopened: its read fails once, the older read kept.
		let reads = 0;
		mail.now = () => (++reads === 1 ? failed('MOUNT_TIMEOUT') : ok(three));
		await view.openSet(1);
		expect(view.canCancel).toBe(false);
		// Check again is offered, and its read brings Cancel back (re-check 40).
		expect(view.canRecheck).toBe(true);
		await view.recheck();
		expect(view.canCancel).toBe(true);
	});
});

describe('V9: a page of events that fails once (F7k re-check 38)', () => {
	it('recheck 253: the cursor is kept and read again on the next tick, and the decline lets the question go', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view } = shown;
		let pages = 0;
		const declined = {
			id: 'ev_1',
			kind: 'confirmation-answered',
			subject: { kind: 'confirmation', notification: 'n1', scope: 'mail' },
		} as unknown as EventV1;
		const events: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				pages++;
				if (pages === 1) throw new Error('connection reset');
				return { events: [declined], cursor: 'c1', hasMore: false };
			},
		};
		await view.openSet(1);
		const m45 = loop(shown, events);
		await m45.start();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await m45.tick();
		expect(view.waiting).toBe(true);
		// Loam's wakeup for the decline: its page fails.
		await m45.updates.eventsChanged();
		expect(pages).toBe(1);
		await m45.tick();
		expect(pages).toBe(2);
		expect(m45.updates.cursor).toBe('c1');
		expect(view.waiting).toBe(false);
	});
});
