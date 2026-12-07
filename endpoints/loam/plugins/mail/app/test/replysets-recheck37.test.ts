/**
 * V9's change check, drafts and answers' checks (F7k re-check 37, step F7k, #4308): findings 242 to 246, each named
 * `recheck N:` so one `-t` pattern selects it. They keep the contract at the top of `replyset-sending.ts` (3 and 8).
 * 242, 244 and 245 run through M45's real update loop (`Updates`), wired as `elements.ts` wires it, the change check's
 * outage included. Mail's list gives its token of reply-set changes as a string (finding 247), whose engine half is
 * `recheck 247:` in `engine/tests/f7k_list_counts_replyset_changes.rs` and `engine/src/store/replyset_change_tests.rs`.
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
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const UNUSABLE = 'Loam didn’t get a usable answer from Mail. Try again'; // Dated (309).

/** Mail as the test has it: each read of the set, each Save, its token of reply-set changes, and the token's read. */
interface Mail {
	now: Answer;
	update: CommandResult<unknown>;
	token: number;
	count: CommandResult<unknown> | null;
	status: CommandResult<unknown> | null;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = {
		now: ok(three),
		update: failed('MOUNT_UNREACHABLE'),
		token: 7,
		count: null,
		status: null,
	};
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-update': [() => mail.update],
		'mail-replyset-list': [
			() => mail.count ?? ok({ replysets: [], nextCursor: null, changes: `token-${mail.token}` }),
		],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [() => mail.status ?? ok(statusOf([1, 10]))],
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

/** Loam's events with none but the head, unless the test gives its own. */
const quiet: EventsV1 = {
	async list(options = {}) {
		return { events: [], cursor: options.since ?? 'c0', hasMore: false };
	},
};

/** M45's update loop on V9, wired as `elements.ts` wires it: the change check's outage reaches the view. */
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

/** The set opened and the loop started and settled: reply 1 not sent, nothing to read. */
async function settled(shown: ReturnType<typeof viewOf>, events?: EventsV1) {
	await shown.view.openSet(1);
	const m45 = loop(shown, events);
	await m45.start();
	await m45.tick();
	expect(undated(shown.view.replies[0]?.facts[0])).toBe('Not sent');
	return m45;
}

describe('V9: a Save of the shared text beside an answer it did not submit (F7k re-check 37)', () => {
	it('recheck 243: the typed answer stays a draft after the Save’s answer', async () => {
		const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Tuesday.' };
		const asked = replysetData(1, 4, written(3), { questions: [question] });
		const shown = viewOf();
		const { view, mail, named } = shown;
		mail.now = ok(asked);
		await view.openSet(1);
		view.typeAnswer(9, 'Wednesday.');
		// A read at the same revision omits the question; the person then saves the shared text alone.
		mail.now = ok(replysetData(1, 4, written(3)));
		await view.refresh();
		view.typeShared('Thursday works.');
		const saved = ok(
			replysetData(1, 5, written(3), { questions: [question], sharedText: 'Thursday works.' })
		);
		mail.update = saved;
		mail.now = saved;
		expect(await view.saveSet()).toBe(true);
		const input = (named('mail-replyset-update').at(-1) as { input: Record<string, unknown> })
			.input;
		expect(input.answers).toBeUndefined();
		// The answer comes back as Mail saved it; what was typed and never submitted is kept.
		expect(view.questions[0]?.answer).toBe('Wednesday.');
		expect(view.questions[0]?.changed).toBe(true);
	});
});

describe('V9: events whose cursors go round (F7k re-check 37)', () => {
	/**
	 * Events whose `hasMore` pages go round `length` cursors, a bound for the loop before this re-check. Each page is full
	 * of events that are no signal, since an empty or short one is a gap of its own (re-checks 38 and 39, 251 and 258).
	 */
	function round(length: number) {
		const asked: string[] = [];
		const events: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				asked.push(options.since);
				if (asked.length > 200) throw new Error('EVENTS_UNAVAILABLE');
				const next = (Number(options.since.slice(1)) + 1) % length;
				// Full, as Loam fills a page with more after it (re-check 39, finding 258).
				const events = Array.from(
					{ length: 200 },
					(_, n) =>
						({
							id: `ev_${asked.length}_${n}`,
							kind: 'mount-mutated',
							command: 'mail-draft-update',
						}) as unknown as EventV1
				);
				return { events, cursor: `c${next}`, hasMore: true };
			},
		};
		return { events, asked };
	}

	it('recheck 245: two cursors in turn are a gap: paging stops, and a later tick reads once more', async () => {
		const shown = viewOf();
		const { events, asked } = round(2);
		const m45 = await settled(shown, events);
		const reads = shown.named('mail-replyset-show').length;
		await m45.updates.eventsChanged();
		await settle();
		expect(asked).toEqual(['c0', 'c1']);
		expect(shown.named('mail-replyset-show').length).toBeGreaterThan(reads);
		await m45.tick();
		expect(asked).toHaveLength(4);
	});
});

describe('V9: a reply in a state Mail does not have (F7k re-check 37)', () => {
	it('recheck 246: is a failed read: the draft stays editable, and the set is read on, then Check again', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		const m45 = await settled(shown);
		view.typeReply(1, 'Draft.');
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'pending', text: 'Yes.' }, ...written(2, 2)])
		);
		await view.refresh();
		expect(undated(view.notice?.text)).toBe(UNUSABLE);
		expect(view.set?.revision).toBe(4);
		expect(view.replies[0]?.editable).toBe(true);
		expect(view.replies[0]?.text).toBe('Draft.');
		for (let turn = 0; turn < 4; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
	});
});
