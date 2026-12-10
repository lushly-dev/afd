/**
 * V9's change check and its answers' checks (F7k re-check 36, step F7k, #4308): findings 236 to 241, each named
 * `recheck N:` so one `-t` pattern selects it. They keep the contract at the top of `replyset-sending.ts` (3 and 8).
 * 236, 237 and 241 run through M45's real update loop (`Updates`, as `elements.ts` wires it). Mail's list gives its
 * count of reply-set changes as one number (finding 238), whose engine half is `recheck 238:` in
 * `engine/tests/f7k_list_counts_replyset_changes.rs` and `engine/src/store/replyset_change_tests.rs`.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated, undatedAll } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
const UNUSABLE = 'Loam didn’t get a usable answer from Mail. Try again'; // Dated (309).

/** Mail as the test has it: each read of the set, its count of reply-set changes, and the count's read. */
interface Mail {
	now: Answer;
	changes: number;
	count: CommandResult<unknown> | null;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}, wrap?: (client: MailClient) => MailClient) {
	const mail: Mail = { now: ok(three), changes: 7, count: null };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [
			() => mail.count ?? ok({ replysets: [], nextCursor: null, changes: `token-${mail.changes}` }),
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

/**
 * A client that holds the loop's first read of the count until `release`, as a slow baseline: the view's own read
 * runs meanwhile, and Mail delivers reply 1 before the count answers.
 */
function heldBaseline() {
	let release: () => void = () => {};
	const go = new Promise<void>((resolve) => {
		release = resolve;
	});
	let held = false;
	const wrap = (client: MailClient): MailClient => ({
		async call<T>(name: string, input?: unknown) {
			const asked = (input ?? {}) as Record<string, unknown>;
			if (!held && name === 'mail-replyset-list' && asked.limit === 1) {
				held = true;
				await go;
			}
			return client.call<T>(name, input);
		},
	});
	return { wrap, release: () => release() };
}

/** Loam's events whose every read fails, the head's included. */
const failing: EventsV1 = {
	async list() {
		throw new Error('EVENTS_UNAVAILABLE');
	},
};

describe('V9: a delivery while the count’s baseline is read (F7k re-check 36)', () => {
	/** The loop started, the view read while the baseline waits, then the delivery, then the baseline's answer. */
	async function deliveredDuringBaseline(events: EventsV1, first: Answer = oneSent) {
		const baseline = heldBaseline();
		const shown = viewOf({}, baseline.wrap);
		const { view, mail } = shown;
		await view.openSet(1);
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		const m45 = loop(shown, events);
		const started = m45.start();
		await settle();
		// The view's own read, begun after the loop's fences, shows reply 1 not sent.
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		// Mail delivers reply 1, then the count answers, the delivery in it.
		let reads = 0;
		mail.now = () => (++reads === 1 ? (typeof first === 'function' ? first({}) : first) : oneSent);
		mail.changes += 2;
		baseline.release();
		await started;
		return { shown, m45 };
	}

	it('recheck 236: with the events’ head failed, the baseline fences every set and reads the view', async () => {
		const { shown, m45 } = await deliveredDuringBaseline(failing);
		for (let turn = 0; turn < 5; turn++) await m45.tick();
		expect(undated(shown.view.replies[0]?.facts[0])).toBe('Sent');
	});

	it('recheck 236: a read in flight as the baseline answers never lifts its fence', async () => {
		const baseline = heldBaseline();
		let release: (() => void) | null = null;
		let holding = false;
		const shown = viewOf({}, (client) =>
			baseline.wrap({
				async call<T>(name: string, input?: unknown) {
					if (holding && name === 'mail-replyset-show') {
						holding = false;
						const answer = client.call<T>(name, input);
						await new Promise<void>((resolve) => {
							release = resolve;
						});
						return answer;
					}
					return client.call<T>(name, input);
				},
			})
		);
		const { view, mail } = shown;
		await view.openSet(1);
		// The events' head fails, so the baseline's fence alone keeps the set to be read.
		const m45 = loop(shown, failing);
		const started = m45.start();
		await settle();
		// The view's read is answered as Mail stood, not sent, and held until the baseline came.
		holding = true;
		const reading = view.refresh();
		await settle();
		// Mail delivers reply 1; the next read times out, and every read after it answers.
		let reads = 0;
		mail.now = () => (++reads === 1 ? failed('MOUNT_TIMEOUT') : oneSent);
		mail.changes += 2;
		baseline.release();
		await settle();
		(release as (() => void) | null)?.();
		await reading;
		await started;
		for (let turn = 0; turn < 5; turn++) await m45.tick();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: a preview its set’s fresh read disagrees with (F7k re-check 36)', () => {
	it('recheck 239: a preview of Ada’s reply naming Bea with another body leaves Send off', async () => {
		const shown = viewOf({
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, [{ reply: 1, address: 'bea@example.com', text: 'Other.' }])),
			],
		});
		const { view, named } = shown;
		await view.openSet(1);
		const reads = named('mail-replyset-show').length;
		await previewIds(view, [1]);
		// The set is read again at the preview's revision, and still shows reply 1 to its own recipient.
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(view.set?.revision).toBe(4);
		const refused = lastPreview(view);
		expect(refused && 'refused' in refused).toBe(true);
		expect(refused && 'refused' in refused ? refused.kind : null).toBe('changed');
		// Said as an answer that could not be used, as a preview Mail answered wrongly is.
		expect(refusedPreviewText(view)).not.toBeNull();
		expect(named('mail-replyset-part-send')).toHaveLength(0);
		// A preview the fresh read agrees with delivers a raw preview for the kit to send.
		const agreeing = viewOf();
		await agreeing.view.openSet(1);
		await previewIds(agreeing.view, [1]);
		const agreed = lastPreview(agreeing.view);
		expect(agreed && 'raw' in agreed).toBe(true);
	});
});

describe('V9: a detail read whose state its counts contradict (F7k re-check 36)', () => {
	const openButSent = ok(
		replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
			state: 'open',
		})
	);

	it('recheck 240: a set open with a reply sent is a failed read, never “Nothing sent yet”', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		mail.now = openButSent;
		await view.refresh();
		expect(undated(view.notice?.text)).toBe(UNUSABLE);
		expect(view.set?.revision).toBe(4);
		expect(undatedAll(view.about).join(' ')).not.toMatch(/1 sent/);
	});

	it('recheck 240: opened so, nothing of it is shown', async () => {
		const { view } = viewOf({ 'mail-replyset-show': [openButSent] });
		await view.openSet(1);
		expect(view.set).toBeNull();
		expect(undated(view.notice?.text)).toBe(UNUSABLE);
	});
});

describe('V9: a page of events whose cursor does not move (F7k re-check 36)', () => {
	it('recheck 241: is a gap: paging stops, the view is read again, and a later tick reads the events once more', async () => {
		const shown = viewOf();
		const { view, named } = shown;
		let pages = 0;
		const stuck: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				pages++;
				// A bound for the loop before this re-check, which paged on at once.
				if (pages > 50) throw new Error('EVENTS_UNAVAILABLE');
				return { events: [], cursor: options.since, hasMore: true };
			},
		};
		await view.openSet(1);
		const m45 = loop(shown, stuck);
		await m45.start();
		const reads = named('mail-replyset-show').length;
		await m45.updates.eventsChanged();
		expect(pages).toBe(1);
		// A gap: every set fenced and read again.
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		// Nothing more at once; the next tick tries the cursor once more, and stops again.
		await settle();
		expect(pages).toBe(1);
		await m45.tick();
		expect(pages).toBe(2);
		await m45.tick();
		expect(pages).toBe(3);
	});
});
