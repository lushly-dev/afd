/**
 * #5991 (phase 7 specification, 13.2): an idle executor asks whether anything waits and reads no revocation, over the
 * real store operations, a person's browser store and a server's apart, as on the hosted lane. A claim still reads
 * revocations fresh, and an idle automation is still turned off for one: told of it, shown again, or with no channel.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAppEvents } from '../apps/app-events.js';
import type { AutomationDeps } from './automation-commands.js';
import { type AutomationExecutorOptions, createAutomationExecutor } from './automation-executor.js';
import {
	AUTOMATION_LIMITS,
	AUTOMATION_RUN_TABLE,
	AUTOMATION_STATE_TABLE,
	type AutomationClaimInputV1,
	type AutomationStateV1,
} from './records.js';
import { createAutomationStore } from './store.js';

const ADA = 'ada';
const WORKSPACE = 'personal';
const APPS = ['art_aaaaaaaaaaaaaaaaaaaa', 'art_bbbbbbbbbbbbbbbbbbbb', 'art_cccccccccccccccccccc'];
const [ACTION, TRIGGER] = APPS as [string, string];

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/** Ada's executor on the hosted lane, idle after its first pass, with three 500 KB apps installed. */
async function idleExecutor(
	over: (
		options: AutomationExecutorOptions,
		browser: MemoryAdapter
	) => Partial<AutomationExecutorOptions> = () => ({})
) {
	vi.useFakeTimers({ now: 1_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	const browser = new MemoryAdapter();
	const server = new MemoryAdapter();
	for (const artifact of APPS) {
		const row = { workspace: WORKSPACE, artifact, version: 1 };
		await browser.create('app_artifact_version', {
			id: `${artifact}/v1`,
			...row,
			files: { 'src/main.js': 'x'.repeat(500_000) },
		});
		await browser.create('app_artifact_install', {
			id: `${WORKSPACE}/${artifact}/${ADA}`,
			...row,
			person: ADA,
		});
	}
	const store = createAutomationStore(server, WORKSPACE);
	/** An automation of Ada's, whose action is `artifact`'s, or with none another app's, which always runs here. */
	const create = async (artifact?: string) => {
		const action = {
			instance: artifact ? 'counter' : 'ledger',
			command: 'counter-add',
			...(artifact ? { artifact } : {}),
		};
		const trigger = { app: 'groceries', event: 'groceries.item-added' };
		const write = { trigger, action, inputMapping: {}, taintSources: [] };
		return (await store.create(ADA, write, Date.now())).id;
	};
	const id = await create(ACTION);
	/** The action's app as this tab holds it: `refused` once it has stopped here. */
	const app = { instance: 'counter', state: 'ready' };
	const read = { calls: 0, bytes: 0 };
	const seen = <T>(value: T): T => {
		read.calls += 1;
		read.bytes += JSON.stringify(value)?.length ?? 0;
		return value;
	};
	const { get, list } = browser;
	browser.get = (async (table: string, key: string) =>
		seen(await get.call(browser, table, key))) as never;
	browser.list = (async (table: string, filter: never) =>
		seen(await list.call(browser, table, filter))) as never;
	const run = vi.fn(async () => ({ success: true, data: {} }) as CommandResult);
	const deps = {
		store: browser,
		workspace: WORKSPACE,
		person: () => ADA,
		now: () => Date.now(),
		replaying: () => false,
		apps: () => ({
			summaries: () => [app, { instance: 'ledger', state: 'ready' }],
			port: () => ({ manifest: { ui: { automations: { actions: ['counter-add'] } } } }),
		}),
		allows: () => true,
		run,
		sanitizeCode: (_: string, code?: string) => code,
	} as unknown as AutomationDeps;
	const claimed: AutomationClaimInputV1[] = [];
	const base: AutomationExecutorOptions = {
		deps,
		list: (person) => store.list(person),
		claim: (person, input) => {
			claimed.push(input);
			return store.claimRound(person, input, Date.now());
		},
		check: async (person, input) => {
			const { pending, retryAt } = await store.claimRound(person, input, Date.now());
			return { pending, ...(retryAt === undefined ? {} : { retryAt }) };
		},
		settle: (person, input) => store.settle(person, input, Date.now()),
		hosted: () => true,
		assemble: () => ({}),
		actionRefusal: () => undefined,
		expect: () => {},
		release: () => true,
	};
	const executor = createAutomationExecutor({ ...base, ...over(base, browser) });
	stops.push(executor.stop);
	executor.wake();
	await executor.idle();
	read.calls = 0;
	read.bytes = 0;
	claimed.length = 0;
	let trace = 0;
	return {
		browser,
		server,
		run,
		read,
		claimed,
		executor,
		app,
		create,
		/** `count` hosted polls, 30 seconds apart. */
		async polls(count: number) {
			for (let i = 0; i < count; i++) {
				await vi.advanceTimersByTimeAsync(AUTOMATION_LIMITS.pollMs);
				await executor.idle();
			}
		},
		/** A revocation another tab saved in the profile's store, whose message, if any, never came. */
		revoke: (artifact: string) =>
			browser.create('app_self_revoked', {
				id: `${WORKSPACE}/${artifact}/1`,
				workspace: WORKSPACE,
				artifact,
				version: 1,
			}),
		publish: (artifact?: string) =>
			appendAppEvents(server, {
				traceId: `t${++trace}`,
				workspace: WORKSPACE,
				person: ADA,
				scope: { workspace: WORKSPACE },
				instance: 'groceries',
				app: 'groceries',
				source: artifact ? 'artifact' : 'deployment',
				...(artifact ? { artifact, version: 1 } : {}),
				events: [
					{
						eventId: `evt_${String(trace).padStart(20, 'a')}`,
						event: 'groceries.item-added',
						payload: {},
						at: 1,
					},
				],
			}),
		state: async (of = id) =>
			(await server.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, of)) as AutomationStateV1,
		runs: async () => (await server.list<{ state: string }>(AUTOMATION_RUN_TABLE)).data,
	};
}

/** A page whose `document` an executor made after this hears shown and hidden. */
function page() {
	const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
	vi.stubGlobal('document', document);
	return (visibilityState: 'visible' | 'hidden') => {
		document.visibilityState = visibilityState;
		document.dispatchEvent(new Event('visibilitychange'));
	};
}

describe('P7-C2 (#5991): an idle executor reads no revocation', () => {
	it('reads nothing of three 500 KB apps over 20 idle polls, and claims nothing', async () => {
		const idle = await idleExecutor();
		await idle.polls(20);
		expect(idle.read).toEqual({ calls: 0, bytes: 0 });
		expect(idle.claimed).toEqual([]);
	});

	it('never runs an automation whose action’s app was revoked while idle, though no message came', async () => {
		const idle = await idleExecutor();
		await idle.revoke(ACTION);
		await idle.publish();
		await idle.polls(1);
		expect(idle.run).not.toHaveBeenCalled();
		expect(await idle.runs()).toEqual([]);
		expect((await idle.state()).disabledReason).toBe('revoked');
	});

	it('passes over an event of a version revoked while idle, though no message came', async () => {
		const idle = await idleExecutor();
		await idle.revoke(TRIGGER);
		await idle.publish(TRIGGER);
		await idle.polls(1);
		expect(idle.run).not.toHaveBeenCalled();
		expect(await idle.state()).toMatchObject({ cursor: 1 });
		// Another app's event still runs it.
		await idle.publish();
		await idle.polls(1);
		expect(idle.run).toHaveBeenCalledOnce();
	});

	it('reads again before each claim: a version revoked during one run stops the next event', async () => {
		const idle = await idleExecutor();
		idle.run.mockImplementationOnce(async () => {
			await idle.revoke(ACTION);
			return { success: true, data: {} } as CommandResult;
		});
		await idle.publish();
		await idle.publish();
		await idle.polls(1);
		expect(idle.run).toHaveBeenCalledOnce();
		expect((await idle.state()).disabledReason).toBe('revoked');
	});

	it('with no BroadcastChannel to be told on, reads each poll and turns a revoked automation off', async () => {
		vi.stubGlobal('BroadcastChannel', undefined);
		const idle = await idleExecutor();
		await idle.revoke(ACTION);
		await idle.polls(1);
		expect((await idle.state()).disabledReason).toBe('revoked');
	});

	it('a lost message is corrected once a tab is shown, not while it is hidden', async () => {
		const show = page();
		const idle = await idleExecutor();
		await idle.revoke(ACTION);
		await idle.polls(2);
		show('hidden');
		await idle.executor.idle();
		expect((await idle.state()).disabledReason).toBeUndefined();
		show('visible');
		// The refresh a shown tab makes stops the app before the executor has read.
		idle.app.state = 'refused';
		await idle.executor.idle();
		expect((await idle.state()).disabledReason).toBe('revoked');
	});

	it('an automation made since the last read is read for, though no message came', async () => {
		const idle = await idleExecutor();
		await idle.revoke(ACTION);
		await idle.polls(1);
		expect((await idle.state()).disabledReason).toBeUndefined();
		const made = await idle.create(ACTION);
		await idle.polls(1);
		expect((await idle.state(made)).disabledReason).toBe('revoked');
	});

	it('leaves on the automations of a revoked app that had stopped here before, which another device may run at a good version', async () => {
		const show = page();
		const idle = await idleExecutor();
		idle.app.state = 'refused';
		await idle.revoke(ACTION);
		show('visible');
		await idle.executor.idle();
		const made = await idle.create(ACTION);
		await idle.polls(2);
		for (const each of [undefined, made])
			expect((await idle.state(each)).disabledReason).toBeUndefined();
	});

	it('leaves on the automations of an app revoked and stopped after the tab was shown, though the list failed then', async () => {
		const show = page();
		let offline = false;
		const idle = await idleExecutor((base) => ({
			list: async (person) => (offline ? undefined : base.list(person)),
		}));
		offline = true;
		show('visible');
		await idle.executor.idle();
		// Back online, the refresh brings the revocation and stops the app, then tells the executor.
		offline = false;
		await idle.revoke(ACTION);
		idle.app.state = 'refused';
		idle.executor.announce(true);
		await idle.executor.idle();
		await idle.polls(2);
		expect((await idle.state()).disabledReason).toBeUndefined();
	});

	it('leaves on an automation made since the tab was shown, whose app was revoked and stopped here first', async () => {
		const show = page();
		let made: string | undefined;
		const idle = await idleExecutor((base) => ({
			// Ada holds none until the other device makes one.
			list: async (person) => (await base.list(person))?.filter((each) => each.id === made),
		}));
		show('visible');
		await idle.executor.idle();
		await idle.revoke(ACTION);
		idle.app.state = 'refused';
		idle.executor.announce(true);
		await idle.executor.idle();
		made = await idle.create(ACTION);
		idle.executor.wake();
		await idle.executor.idle();
		await idle.polls(2);
		expect((await idle.state(made)).disabledReason).toBeUndefined();
	});

	it.each([
		['is told of it', true],
		['is not told', false],
	])(
		'leaves on the automations of an app revoked and stopped during the check, when it %s',
		async (_, told) => {
			let during: (() => Promise<void>) | undefined;
			const idle = await idleExecutor((base) => ({
				check: async (person, input) => {
					await during?.();
					during = undefined;
					return base.check(person, input);
				},
			}));
			during = async () => {
				await idle.revoke(ACTION);
				idle.app.state = 'refused';
				if (told) idle.executor.announce(true);
			};
			await idle.publish();
			await idle.polls(2);
			expect(during).toBeUndefined();
			expect((await idle.state()).disabledReason).toBeUndefined();
			expect(idle.run).not.toHaveBeenCalled();
		}
	);

	it('reads again before claiming when told of a revocation during the read', async () => {
		let during: (() => Promise<unknown>) | undefined;
		const idle = await idleExecutor((_, browser) => {
			const { list } = browser;
			browser.list = (async (table: string, filter: never) => {
				const rows = await list.call(browser, table, filter);
				if (table === 'app_self_revoked') {
					const saved = during?.();
					during = undefined;
					await saved;
				}
				return rows;
			}) as never;
			return {};
		});
		during = async () => {
			await idle.revoke(ACTION);
			idle.executor.announce(true);
		};
		await idle.publish();
		await idle.polls(1);
		expect(idle.claimed[0]).toMatchObject({ automations: [] });
		expect(idle.run).not.toHaveBeenCalled();
		expect((await idle.state()).disabledReason).toBe('revoked');
	});

	it('a mark that does not save is tried at each poll until it does, then the polls are idle again', async () => {
		const show = page();
		let lost = 0;
		const idle = await idleExecutor((base) => ({
			claim: async (person, input) => {
				if (input.disable && lost++ < 3) return { claims: [], failing: [] };
				return base.claim(person, input);
			},
		}));
		await idle.create();
		await idle.polls(1);
		await idle.revoke(ACTION);
		show('visible');
		idle.app.state = 'refused';
		await idle.executor.idle();
		await idle.polls(1);
		// Shown again before it saves, with the app stopped: still tried.
		show('visible');
		await idle.executor.idle();
		expect(lost).toBe(3);
		expect((await idle.state()).disabledReason).toBeUndefined();
		await idle.polls(1);
		expect((await idle.state()).disabledReason).toBe('revoked');
		// The other automation's app runs on, and its polls read nothing once the mark is seen saved.
		await idle.polls(1);
		idle.read.calls = 0;
		await idle.polls(5);
		expect(idle.read.calls).toBe(0);
	});

	it('claims nothing past a revocation it could not read, and reads again', async () => {
		let broken = false;
		const idle = await idleExecutor((_, browser) => {
			const { list } = browser;
			browser.list = (async (table: string, filter: never) => {
				if (broken && table === 'app_self_revoked') throw new Error('The store is closed');
				return list.call(browser, table, filter);
			}) as never;
			return {};
		});
		broken = true;
		await idle.revoke(ACTION);
		await idle.publish();
		await idle.polls(2);
		expect(idle.claimed).toEqual([]);
		broken = false;
		await idle.polls(1);
		expect(idle.run).not.toHaveBeenCalled();
		expect((await idle.state()).disabledReason).toBe('revoked');
	});
});
