/**
 * V9's sticky sent, its reads' budgets, its event pages and its preview kept (F7k re-check 39, step F7k, #4308):
 * findings 254 to 260, each named `recheck N:` so one `-t` pattern selects it, and the rule that sent is sticky. They
 * keep the contract at the top of `replyset-sending.ts` (1 and 3). 254, 255, 256, 258 and 260 run through M45's real
 * update loop (`Updates`), wired as `elements.ts` wires it.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });
const declined = {
	id: 'ev_declined',
	kind: 'confirmation-answered',
	subject: { kind: 'confirmation', notification: 'n1', scope: 'mail' },
} as unknown as EventV1;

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

/** Mail as the test has it: each read of the set and of the list, its token of reply-set changes. */
interface Mail {
	now: Answer;
	list: Answer;
	token: number;
}

/** V9 on a scripted client and the test's clock, nothing opened yet; `wrap` stands between them. */
function viewOf(answers: Record<string, Answer[]> = {}, wrap?: (client: MailClient) => MailClient) {
	const mail: Mail = { now: ok(three), list: listOf(row(1)), token: 7 };
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [
			(input) => {
				// The change check's read, one row long, gives the token whatever the list's own reads do.
				if (input.limit === 1)
					return ok({ replysets: [], nextCursor: null, changes: `token-${mail.token}` });
				const page = answer(mail.list, input);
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

describe('V9: a failed read of a set, then the list (F7k re-check 39)', () => {
	it('recheck 255: the list’s reads do not look at it: they stop once its row is read', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openSet(1);
		mail.now = failed('MOUNT_TIMEOUT');
		await view.refresh();
		view.close();
		await view.openList();
		const m45 = loop(shown);
		await m45.start();
		const before = named('mail-replyset-list').length;
		for (let turn = 0; turn < 13; turn++) await m45.tick();
		// The token's own reads, one a tick, and at most the list's reads allowed.
		expect(named('mail-replyset-list').length - before).toBeLessThanOrEqual(13 + 3);
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: a page of events with more to read that is not full (F7k re-check 39)', () => {
	it('recheck 258: is a gap: paging stops at once, and a later tick reads once more', async () => {
		const shown = viewOf();
		let pages = 0;
		const short: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				pages++;
				// A bound for the loop before this re-check, which paged on with a new cursor each time.
				if (pages > 100) throw new Error('EVENTS_UNAVAILABLE');
				const event = { id: `ev_${pages}`, kind: 'mount-mutated', command: 'mail-thread-archive' };
				return { events: [event as unknown as EventV1], cursor: `c${pages}`, hasMore: true };
			},
		};
		await shown.view.openSet(1);
		const m45 = loop(shown, short);
		await m45.start();
		await m45.updates.eventsChanged();
		await settle();
		expect(pages).toBe(1);
		await m45.tick();
		expect(pages).toBe(2);
	});
});

describe('V9: a preview kept past a read that failed (F7k re-check 39)', () => {
	it('recheck 259: the next fresh read that disagrees with it lets it go', async () => {
		let reads = 0;
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1), ['person2@example.com']))],
		});
		await view.openSet(1);
		// The read the preview brings times out.
		mail.now = () => (++reads === 1 ? failed('MOUNT_TIMEOUT') : ok(three));
		await previewIds(view, [1]);
		const preview = lastPreview(view);
		expect(preview && 'refused' in preview).toBe(true);
		await view.refresh();
		expect(undated(view.replies[1]?.facts[0])).toBe('Not sent');
		expect(preview && 'refused' in preview ? preview.kind : null).toBe('changed');
	});
});

describe('V9: a cursor that expired, whose head then fails once (F7k re-check 39)', () => {
	it('recheck 260: the head is read again on the next tick, and its decline lets the question go', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox('n1')] });
		const { view } = shown;
		let heads = 0;
		let expired = false;
		const events: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) {
					heads++;
					if (!expired) return { events: [], cursor: 'c0', hasMore: false };
					if (heads === 2) throw new Error('head unavailable');
					return { events: [declined], cursor: 'c9', hasMore: false };
				}
				expired = true;
				throw Object.assign(new Error('expired'), { code: 'EVENT_CURSOR_EXPIRED' });
			},
		};
		await view.openSet(1);
		const m45 = loop(shown, events);
		await m45.start();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await m45.tick();
		expect(view.waiting).toBe(true);
		await m45.updates.eventsChanged();
		expect(heads).toBe(2);
		await m45.tick();
		expect(heads).toBe(3);
		expect(m45.updates.cursor).toBe('c9');
		expect(view.waiting).toBe(false);
	});
});
