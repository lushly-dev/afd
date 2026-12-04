/**
 * A-T9, updates (the app's amendment, M45): a change made through Loam refreshes an open list through
 * `eventsChanged`; mail brought by sync appears on focus and within 60 seconds while visible; `EVENT_CURSOR_EXPIRED`
 * leads to a full read; a snoozed or archived thread leaves the merged inbox.
 */

import type { EventsListOptionsV1, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { Lists } from '../src/lists.js';
import { fingerprintOf, KINDS, outstandingOn, POLL_MS, Updates, type Why } from '../src/updates.js';
import { failed, listed, ok, scripted, statusOf } from './scripted.js';

/** A fake `event-list`: a stream of events the test appends to, and a cursor it can expire. */
function stream() {
	const events: EventV1[] = [];
	let floor = 0;
	const calls: EventsListOptionsV1[] = [];
	const api: EventsV1 = {
		async list(options = {}) {
			calls.push(options);
			const head = events.length;
			if (options.since === undefined) return { events: [], cursor: `v1.${head}`, hasMore: false };
			const since = Number(options.since.slice(3));
			if (since < floor)
				throw Object.assign(new Error('expired'), { code: 'EVENT_CURSOR_EXPIRED' });
			const after = events.slice(since);
			return { events: after, cursor: `v1.${head}`, hasMore: false };
		},
	};
	const add = (command: string) =>
		events.push({
			id: `ev_${events.length + 1}`,
			seq: events.length + 1,
			cursor: `v1.${events.length + 1}`,
			at: 0,
			kind: 'mount-mutated',
			command,
			actor: 'agent:copilot',
			scope: { workspace: 'w' },
			instance: 'mail',
			subject: { kind: 'app', instance: 'mail', scope: { workspace: 'w' } },
		} as EventV1);
	return { api, calls, add, expire: () => (floor = events.length + 1) };
}

/** A clock the test turns by hand, and whether the page is visible. */
function environment() {
	let run: (() => void) | null = null;
	let visible = true;
	return {
		env: {
			every: (ms: number, fn: () => void) => {
				expect(ms).toBe(POLL_MS);
				run = fn;
				return () => {
					run = null;
				};
			},
			visible: () => visible,
		},
		fire: () => run?.(),
		running: () => run !== null,
		hide: (hidden: boolean) => {
			visible = !hidden;
		},
	};
}

/** The engine's state the scripted client serves, which the test changes as sync or Loam would. */
function engine() {
	const state = {
		listed: 3,
		threads: [listed(3, 300), listed(2, 200), listed(1, 100)],
		stories: [] as unknown[],
		storyReset: false,
	};
	const status = () => {
		const shaped = statusOf([1, 1]);
		const inbox = shaped.accounts[0]?.mailboxes[0];
		if (inbox) inbox.listed = state.listed;
		return shaped;
	};
	const client = scripted({
		'mail-status': [() => ok(status())],
		'mail-account-list': [ok({ accounts: [{ account: 1, address: 'me@example.com' }] })],
		'mail-policy-show': [ok({ policy: {} })],
		'mail-thread-list': [() => ok({ mailbox: 1, threads: state.threads, nextCursor: null })],
		'mail-story-changes': [
			(input) => {
				const changes = input.cursor ? state.stories.splice(0) : [];
				const reset = state.storyReset;
				state.storyReset = false;
				return ok({ changes, nextCursor: '5.1', reset, more: false });
			},
		],
	});
	return { state, ...client };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function opened() {
	const mail = engine();
	const events = stream();
	const time = environment();
	const lists = new Lists(mail.client);
	const why: Why[] = [];
	const updates = new Updates({
		client: mail.client,
		events: events.api,
		environment: time.env,
		refresh: async (reason) => {
			why.push(reason);
			await lists.refresh();
		},
	});
	await lists.open({ view: 'inbox' });
	await updates.start();
	return { mail, events, time, lists, updates, why };
}

describe('A-T9: updates', () => {
	it('records the events head and the status and stories on open, and ticks every 60 seconds', async () => {
		const { events, time, updates, mail } = await opened();
		expect(events.calls).toEqual([{ limit: 1 }]);
		expect(updates.cursor).toBe('v1.0');
		expect(mail.named('mail-story-changes').map((call) => call.input)).toEqual([{}]);
		expect(time.running()).toBe(true);
		updates.stop();
		expect(time.running()).toBe(false);
	});

	it('a change the copilot made through Loam refreshes the open list through eventsChanged, and a snoozed or archived thread leaves the inbox', async () => {
		const { mail, events, lists, updates, why } = await opened();
		expect(lists.rows.map((row) => row.thread)).toEqual([3, 2, 1]);
		// The copilot archives thread 2 through Loam: the engine no longer lists it in the inbox.
		mail.state.threads = [listed(3, 300), listed(1, 100)];
		events.add('mail-archive');
		await updates.eventsChanged();
		expect(events.calls.at(-1)).toEqual({ since: 'v1.0', kinds: KINDS, limit: 200 });
		expect(why).toEqual(['events']);
		expect(lists.rows.map((row) => row.thread)).toEqual([3, 1]);
		expect(updates.cursor).toBe('v1.1');
		// A wakeup with nothing new reads nothing more.
		await updates.eventsChanged();
		expect(why).toEqual(['events']);
	});

	it('mail brought by sync appears within 60 seconds while visible, and on focus, but not while hidden', async () => {
		const { mail, time, lists, updates, why } = await opened();
		// Nothing changed: a tick reads the status and nothing more.
		time.fire();
		await tick();
		await tick();
		expect(why).toEqual([]);
		// Sync brings thread 4.
		mail.state.listed = 4;
		mail.state.threads = [listed(4, 400), ...mail.state.threads];
		time.hide(true);
		const before = mail.named('mail-status').length;
		time.fire();
		await updates.wake();
		expect(mail.named('mail-status')).toHaveLength(before);
		time.hide(false);
		time.fire();
		await tick();
		await tick();
		await tick();
		expect(why).toEqual(['sync']);
		expect(lists.rows[0]?.thread).toBe(4);
		// Sync brings thread 5 while the window is away; regaining focus shows it.
		mail.state.listed = 5;
		mail.state.threads = [listed(5, 500), ...mail.state.threads];
		await updates.wake();
		expect(why).toEqual(['sync', 'sync']);
		expect(lists.rows[0]?.thread).toBe(5);
	});

	it('a change in the stories since the last read, or a reset, reads the view again', async () => {
		const { mail, updates, why } = await opened();
		mail.state.stories.push({ story: 2 });
		await updates.wake();
		expect(mail.named('mail-story-changes').at(-1)?.input).toEqual({ cursor: '5.1' });
		expect(why).toEqual(['sync']);
		mail.state.storyReset = true;
		await updates.wake();
		expect(why).toEqual(['sync', 'sync']);
	});

	it('EVENT_CURSOR_EXPIRED resets the cursor from the head and reads everything again', async () => {
		const { events, updates, why } = await opened();
		events.add('mail-label');
		events.add('mail-label');
		events.expire();
		await updates.eventsChanged();
		expect(why).toEqual(['full']);
		expect(events.calls.at(-1)).toEqual({ limit: 1 });
		expect(updates.cursor).toBe('v1.2');
	});

	it("ignores the times of sync's passes", () => {
		const a = statusOf([1, 1]);
		const b = statusOf([1, 1]);
		(b.accounts[0]?.mailboxes[0] as Record<string, unknown>).lastPassAt = 99;
		expect(fingerprintOf(a)).toBe(fingerprintOf(b));
	});

	it('a status read that failed counts the next one that succeeds as a change, so a view stuck on the failure recovers', async () => {
		let up = false;
		const { client } = scripted({
			'mail-status': [() => (up ? ok(statusOf([1, 1])) : failed('MOUNT_UNREACHABLE'))],
			'mail-story-changes': [ok({ changes: [], nextCursor: '1.1', reset: false })],
		});
		const why: Why[] = [];
		const time = environment();
		const updates = new Updates({
			client,
			environment: time.env,
			refresh: (reason) => void why.push(reason),
		});
		await updates.start();
		up = true;
		await updates.wake();
		expect(why).toEqual(['sync']);
		await updates.wake();
		expect(why).toEqual(['sync']);
	});

	it('loses no request that comes while another read runs: events and a tick asked during the baseline are both done', async () => {
		const mail = engine();
		const events = stream();
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = {
			call: async <T>(name: string, input?: unknown) => {
				if (name === 'mail-status') await held;
				return mail.client.call<T>(name, input);
			},
		};
		const time = environment();
		const seen: Why[] = [];
		const updates = new Updates({
			client: slow,
			events: events.api,
			environment: time.env,
			refresh: (reason) => void seen.push(reason),
		});
		const started = updates.start();
		// Both come while the baseline's status read is held: neither is dropped, and each waits for the baseline.
		events.add('mail-archive');
		const woken = updates.eventsChanged();
		const ticked = updates.tick();
		release?.();
		await Promise.all([started, woken, ticked]);
		expect(seen).toEqual(['events']);
		expect(events.calls).toEqual([{ limit: 1 }, { since: 'v1.0', kinds: KINDS, limit: 200 }]);
		// The baseline's read, then the tick's: two status reads, one after the other.
		expect(mail.named('mail-status')).toHaveLength(2);
		updates.stop();
	});

	it('after stop, a read still in flight changes nothing and reads no view, and later wakeups do nothing', async () => {
		const mail = engine();
		const events = stream();
		let release: (() => void) | undefined;
		let holding = false;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = {
			call: async <T>(name: string, input?: unknown) => {
				if (name === 'mail-status' && holding) await held;
				return mail.client.call<T>(name, input);
			},
		};
		const time = environment();
		const seen: Why[] = [];
		const updates = new Updates({
			client: slow,
			events: events.api,
			environment: time.env,
			refresh: (reason) => void seen.push(reason),
		});
		await updates.start();
		holding = true;
		mail.state.listed = 9;
		const inFlight = updates.wake();
		updates.stop();
		release?.();
		await inFlight;
		expect(seen).toEqual([]);
		expect(time.running()).toBe(false);
		events.add('mail-label');
		await updates.eventsChanged();
		await updates.wake();
		expect(seen).toEqual([]);
		expect(updates.cursor).toBe('v1.0');
	});

	it('while the view holds an outstanding answer, focus and the tick read it again with the status unchanged', async () => {
		const mail = engine();
		const time = environment();
		const why: Why[] = [];
		let outstanding = false;
		const updates = new Updates({
			client: mail.client,
			environment: time.env,
			refresh: (reason) => {
				why.push(reason);
			},
			outstanding: () => outstanding,
		});
		await updates.start();
		// Nothing outstanding and nothing moved: the status alone is read.
		await updates.wake();
		expect(why).toEqual([]);
		// A question asked in the shell waits: focus and the tick read the view again, though the status is the same.
		outstanding = true;
		await updates.wake();
		expect(why).toEqual(['sync']);
		time.fire();
		await tick();
		await tick();
		await tick();
		expect(why).toEqual(['sync', 'sync']);
	});

	it('an open inbox or mailbox is outstanding once a snoozed thread it holds comes back, and not before', () => {
		const lists = new Lists(engine().client);
		const back = 1_000_000;
		lists.noteReturn(back);
		for (const view of ['inbox', 'mailbox']) {
			expect(outstandingOn(view, { lists }, back - 1), view).toBe(false);
			expect(outstandingOn(view, { lists }, back), view).toBe(true);
		}
		// Another view is not read again for it.
		expect(outstandingOn('search', { lists }, back)).toBe(false);
	});

	it('an open inbox is outstanding while a settle answer in V1 is unconfirmed', () => {
		expect(outstandingOn('inbox', { unknown: { outstanding: true } }, 0)).toBe(true);
		expect(outstandingOn('inbox', { unknown: { outstanding: false } }, 0)).toBe(false);
	});

	it("V8's and the reply's views are outstanding while a draft's send waits", () => {
		for (const view of ['drafts', 'draft', 'thread'])
			expect(outstandingOn(view, { sends: { outstanding: true } }, 0), view).toBe(true);
		expect(outstandingOn('inbox', { sends: { outstanding: true } }, 0)).toBe(false);
	});
});
