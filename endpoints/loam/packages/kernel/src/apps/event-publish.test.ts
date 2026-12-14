/**
 * P7-C2 (phase 7 specification, 13.2 and 18; D230 to D232): `ctx.events.publish` on a handler's call, held until the
 * call succeeds and written to the person's `app_event` stream by `app-event-append`, and `event-ack`'s durable
 * cursor per consumer. The automations that read the stream are step 16's.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { failure, success } from '@lushly-dev/afd-core';
import type { ManifestV1, ManifestV5 } from '@lushly-dev/loam-manifest';
import { type AppCallContextV1, defineApp } from '@lushly-dev/loam-sdk';
import { MemoryAdapter, runBatch } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoamKernelError } from '../errors.js';
import {
	createFixturePorts,
	createSteppingClock,
	createTestKernel,
	PROBE_MANIFEST,
	probeDefinition,
	probeDeployment,
	probeViewManifest,
} from '../testing.js';
import type { HandlerFrame, LoamKernel } from '../types.js';
import { appEventsLocal, commitEvents, lazyAppEvents, refusedAppEvents } from './app-event-port.js';
import {
	APP_EVENT_HEAD_TABLE,
	APP_EVENT_KEY_TABLE,
	APP_EVENT_PAYLOAD_BYTES,
	APP_EVENT_RATE,
	APP_EVENT_RATE_TABLE,
	APP_EVENT_RETENTION,
	APP_EVENT_TABLE,
	APP_EVENT_TOMBSTONE_TABLE,
	type AppEventAppendV1,
	type AppEventRowV1,
	appEventId,
	appendAppEvents,
	createAppEventRates,
	createAppEvents,
	payloadProblem,
	type SyncAppEventRatesV1,
} from './app-events.js';

const TRIGGER = {
	event: 'item-added',
	title: 'Item added',
	schema: {
		type: 'object',
		properties: {
			name: { type: 'string', maxLength: 40 },
			count: { type: 'integer', minimum: 1, maximum: 99 },
			unit: { type: 'string', enum: ['kg', 'each'] },
		},
		required: ['name'],
		additionalProperties: false,
	},
};

/** `probe` at version 5 with the `events` grant and one trigger, `item-added`. */
const withEvents = (manifest: ManifestV1, grant = true): ManifestV5 =>
	({
		...manifest,
		manifest_version: 5,
		grants: [
			...(manifest.grants ?? []),
			...(grant ? [{ name: 'events', reason: 'Tells automations what was added.' }] : []),
		],
		ui: { ...manifest.ui, automations: { triggers: [TRIGGER] } },
	}) as unknown as ManifestV5;

const context = (overrides: Partial<CommandContext> = {}): CommandContext =>
	({
		traceId: 'trace-1',
		scope: { workspace: 'personal' },
		actor: { kind: 'human', id: 'ada' },
		clock: { now: () => 1_000 },
		random: { next: () => 0.5 },
		...overrides,
	}) as unknown as CommandContext;

const RECORD = { instance: 'probe', app: 'probe', source: 'deployment' } as const;

function publisher(options: { local?: boolean; rates?: SyncAppEventRatesV1; id?: string } = {}) {
	const appended: AppEventAppendV1[] = [];
	const events = createAppEvents({
		record: RECORD as never,
		manifest: withEvents({
			...PROBE_MANIFEST,
			plugin: { ...PROBE_MANIFEST.plugin, id: options.id ?? 'probe' },
		}),
		local: options.local ?? true,
		rates: options.rates ?? createAppEventRates(),
		append: async (append) => {
			appended.push(append);
		},
	});
	return { events, appended };
}

const refusedWith = (run: () => unknown): LoamKernelError => {
	try {
		run();
	} catch (cause) {
		expect(cause).toBeInstanceOf(LoamKernelError);
		return cause as LoamKernelError;
	}
	throw new Error('expected a refusal');
};

describe('P7-C2: ctx.events.publish (13.2, D230)', () => {
	it('P7-C2: refuses a publish in a query, for an undeclared name, and for an invalid or oversized payload', () => {
		const { events } = publisher();
		expect(
			refusedWith(() => events.call(context(), false).publish('item-added', { name: 'Kale' })).code
		).toBe('EVENT_PUBLISH_IN_QUERY');
		const call = events.call(context(), true);
		expect(refusedWith(() => call.publish('item-removed', { name: 'Kale' })).code).toBe(
			'EVENT_NOT_DECLARED'
		);
		// Published by its own name only: the full name is the shell's.
		expect(refusedWith(() => call.publish('probe.item-added', { name: 'Kale' })).code).toBe(
			'EVENT_NOT_DECLARED'
		);
		for (const payload of [
			{},
			{ name: 'Kale', extra: 1 },
			{ name: 7 },
			{ name: 'x'.repeat(41) },
			{ name: 'Kale', count: 0 },
			{ name: 'Kale', count: 1.5 },
			{ name: 'Kale', unit: 'lb' },
			['Kale'],
			'Kale',
		])
			expect(refusedWith(() => call.publish('item-added', payload)).code).toBe(
				'EVENT_PAYLOAD_INVALID'
			);
		const big = { name: 'Kale', pad: 'x'.repeat(APP_EVENT_PAYLOAD_BYTES) };
		const oversized = refusedWith(() => call.publish('item-added', big));
		expect(oversized.code).toBe('EVENT_PAYLOAD_INVALID');
		expect(oversized.message).toContain('4096 bytes');
		// A property not required may be null or absent.
		expect(call.publish('item-added', { name: 'Kale', count: null }).id).toMatch(/^evt_/);
	});

	it('P7-C2: answers a random id, `evt_` and 20 base-32 characters, drawn from the call’s random source', () => {
		const { events } = publisher();
		const one = events.call(context({ random: { next: () => 0.25 } } as never), true);
		const id = one.publish('item-added', { name: 'Kale' }).id;
		expect(id).toMatch(/^evt_[a-z2-7]{20}$/);
		// The same source draws the same id, so a replay answers the handler what the live call did.
		const again = events.call(context({ random: { next: () => 0.25 } } as never), true);
		expect(again.publish('item-added', { name: 'Kale' }).id).toBe(id);
		let state = 0;
		const next = () => {
			state = (state * 9301 + 49297) % 233280;
			return state / 233280;
		};
		const ids = new Set(Array.from({ length: 10 }, () => appEventId(next)));
		expect(ids.size).toBe(10);
	});

	it('P7-C2: refuses past 20 a second for an instance and 600 a minute for a person, retryable', () => {
		const rates = createAppEventRates();
		let now = 0;
		const at = (time: number) => context({ clock: { now: () => time } } as never);
		const { events } = publisher({ rates });
		const call = () => events.call(at(now), true);
		for (let i = 0; i < APP_EVENT_RATE.instance; i++) call().publish('item-added', { name: 'a' });
		const instance = refusedWith(() => call().publish('item-added', { name: 'a' }));
		expect(instance).toMatchObject({ code: 'EVENT_PUBLISH_RATE', retryable: true });
		now = 1_001;
		expect(call().publish('item-added', { name: 'a' }).id).toMatch(/^evt_/);
		// The person's minute spans instances: another instance of theirs shares it.
		const other = createAppEvents({
			record: { ...RECORD, instance: 'other' } as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates,
			append: async () => {},
		});
		let published = APP_EVENT_RATE.instance + 1;
		for (let second = 2; published < APP_EVENT_RATE.person; second++) {
			now = second * 1_001;
			for (let i = 0; i < APP_EVENT_RATE.instance && published < APP_EVENT_RATE.person; i++) {
				(i % 2 ? other : events).call(at(now), true).publish('item-added', { name: 'a' });
				published++;
			}
		}
		now += 1_001;
		expect(
			refusedWith(() => other.call(at(now), true).publish('item-added', { name: 'a' }))
		).toMatchObject({ code: 'EVENT_PUBLISH_RATE' });
		// Another person's minute is their own.
		expect(
			other
				.call(
					context({ clock: { now: () => now }, actor: { kind: 'human', id: 'bo' } } as never),
					true
				)
				.publish('item-added', { name: 'a' }).id
		).toMatch(/^evt_/);
	});

	it('P7-C2 (#4690): enforces the instance and person rate limits across two tabs sharing a store', async () => {
		const store = new MemoryAdapter();
		let now = 10_000;
		const at = (time: number) => context({ clock: { now: () => time } } as never);
		// Two separate apps runtimes (two tabs) with their own `rates` holders on one shared store.
		const tabA = lazyAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store,
		});
		const tabB = lazyAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store,
		});
		// 15 in tab A + 5 in tab B = 20 in one second; the 21st from tab B is refused.
		for (let i = 0; i < 15; i++)
			await tabA.call(at(now), true).publish('item-added', { name: `a${i}` });
		for (let i = 0; i < 5; i++)
			await tabB.call(at(now), true).publish('item-added', { name: `b${i}` });
		await expect(
			tabB.call(at(now), true).publish('item-added', { name: 'over' })
		).rejects.toMatchObject({ code: 'EVENT_PUBLISH_RATE', retryable: true });

		// Concurrent publishes across both tabs in the next second cannot exceed 20 either.
		now += 1_001;
		const burst = await Promise.allSettled(
			Array.from({ length: 24 }, (_, i) =>
				(i % 2 === 0 ? tabA : tabB).call(at(now), true).publish('item-added', { name: `c${i}` })
			)
		);
		expect(burst.filter((r) => r.status === 'fulfilled')).toHaveLength(APP_EVENT_RATE.instance);
		const rejected = burst.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
		expect(rejected).toHaveLength(4);
		for (const item of rejected) {
			expect(item.reason).toMatchObject({ code: 'EVENT_PUBLISH_RATE', retryable: true });
		}

		// The person's 600/minute cap spans distinct instances, tabs, and workspaces; another person is unaffected.
		const otherStore = new MemoryAdapter();
		let t = 100_000;
		const otherTabA = lazyAppEvents({
			record: { ...RECORD, instance: 'inst-a' } as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store: otherStore,
		});
		const otherTabB = lazyAppEvents({
			record: { ...RECORD, instance: 'inst-b' } as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store: otherStore,
		});
		let admitted = 0;
		for (let second = 0; admitted < APP_EVENT_RATE.person; second++) {
			t = 100_000 + second * 1_001;
			for (let i = 0; i < APP_EVENT_RATE.instance && admitted < APP_EVENT_RATE.person; i++) {
				const target = i % 2 === 0 ? otherTabA : otherTabB;
				const ws = i % 2 === 0 ? 'personal' : 'team-alpha';
				await target
					.call(context({ clock: { now: () => t }, scope: { workspace: ws } } as never), true)
					.publish('item-added', { name: 'p' });
				admitted++;
			}
		}
		t += 1_001;
		await expect(
			otherTabB
				.call(
					context({ clock: { now: () => t }, scope: { workspace: 'team-beta' } } as never),
					true
				)
				.publish('item-added', { name: 'over' })
		).rejects.toMatchObject({ code: 'EVENT_PUBLISH_RATE', retryable: true });
		// Another person on the same store is unaffected.
		await expect(
			otherTabB
				.call(
					context({ clock: { now: () => t }, actor: { kind: 'human', id: 'bo' } } as never),
					true
				)
				.publish('item-added', { name: 'ok' })
		).resolves.toMatchObject({ id: expect.stringMatching(/^evt_/) });
	});

	it('P7-C2 (#4690): survives an ABA stale-reader race on the shared rate window without losing charges or locking', async () => {
		const backing = new MemoryAdapter();
		// Seed rev 1 via tab A.
		const ratesA = createAppEventRates(backing);
		expect(await ratesA.charge('probe', 'ada', 1_000, 'personal')).toBe(true);

		// Wrap `backing` for tab B so its first `batch` pauses after reading rev 1 while tab A commits rev 2 and rev 3.
		let releaseB!: () => void;
		let pausedB!: () => void;
		const bPaused = new Promise<void>((resolve) => {
			pausedB = resolve;
		});
		const bGate = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		let delayedOnce = false;
		const delayedStore: typeof backing = Object.assign(Object.create(backing), {
			get: backing.get.bind(backing),
			list: backing.list.bind(backing),
			create: backing.create.bind(backing),
			update: backing.update.bind(backing),
			remove: backing.remove.bind(backing),
			health: backing.health.bind(backing),
			batch: backing.batch.bind(backing),
			async batchTyped(ops: Parameters<typeof backing.batchTyped>[0]) {
				if (!delayedOnce) {
					delayedOnce = true;
					pausedB();
					await bGate;
				}
				return backing.batchTyped(ops);
			},
		});
		const ratesB = createAppEventRates(delayedStore);
		const chargeB = ratesB.charge('probe', 'ada', 1_000, 'personal');
		await bPaused;
		// Tab A advances the window twice (rev 1 -> 2 -> 3) while Tab B holds its stale rev 1 batch.
		expect(await ratesA.charge('probe', 'ada', 1_000, 'personal')).toBe(true);
		expect(await ratesA.charge('probe', 'ada', 1_000, 'personal')).toBe(true);
		releaseB();
		// Tab B must retry on 404 (not overwrite rev 3 with rev 2), succeed at rev 4, and leave the window usable.
		expect(await chargeB).toBe(true);
		expect(await ratesA.charge('probe', 'ada', 1_000, 'personal')).toBe(true);
		const row = await backing.get<{ times: number[]; rev: number }>(
			APP_EVENT_RATE_TABLE,
			'i\u0000personal\u0000probe'
		);
		expect(row?.rev).toBe(5);
		expect(row?.times).toHaveLength(5);
	});

	it('P7-C2 (#4690): commit waits for in-flight async publish charges before writing held events', async () => {
		const backing = new MemoryAdapter();
		let releaseBatch!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseBatch = resolve;
		});
		const slowStore: typeof backing = Object.assign(Object.create(backing), {
			get: backing.get.bind(backing),
			list: backing.list.bind(backing),
			create: backing.create.bind(backing),
			update: backing.update.bind(backing),
			remove: backing.remove.bind(backing),
			health: backing.health.bind(backing),
			batch: backing.batch.bind(backing),
			async batchTyped(ops: Parameters<typeof backing.batchTyped>[0]) {
				if (ops.some((op) => op.table === APP_EVENT_RATE_TABLE)) await gate;
				return backing.batchTyped(ops);
			},
		});
		const appended: AppEventAppendV1[] = [];
		const events = createAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: createAppEventRates(slowStore),
			append: async (item) => {
				appended.push(item);
			},
		});
		const call = events.call(context(), true);
		const pub = call.publish('item-added', { name: 'Deferred' });
		const committing = call.commit();
		releaseBatch();
		const [published] = await Promise.all([pub, committing]);
		expect(appended).toHaveLength(1);
		expect(appended[0]?.events.map((e) => e.eventId)).toEqual([published.id]);
	});

	it('P7-C2 (#4690): wraps rate contention and store errors in a retryable LoamKernelError', async () => {
		const backing = new MemoryAdapter();
		const alwaysConflict: typeof backing = Object.assign(Object.create(backing), {
			get: backing.get.bind(backing),
			list: backing.list.bind(backing),
			create: backing.create.bind(backing),
			update: backing.update.bind(backing),
			remove: backing.remove.bind(backing),
			health: backing.health.bind(backing),
			batch: backing.batch.bind(backing),
			async batchTyped() {
				return {
					results: [{ status: 409, error: 'conflict' }],
					summary: { total: 1, success: 0, failed: 1 },
				};
			},
		});
		const rates = createAppEventRates(alwaysConflict);
		await expect(rates.charge('probe', 'ada', 1_000, 'personal')).rejects.toMatchObject({
			code: 'APP_RUNTIME_UNAVAILABLE',
			retryable: true,
		});
	});

	it('P7-C2: refuses each publish on a hosted lane with EVENT_STREAM_UNAVAILABLE, naming step 16', () => {
		expect(appEventsLocal('hosted', true)).toBe(false);
		expect(appEventsLocal('hosted', false)).toBe(false);
		expect(appEventsLocal(undefined, true)).toBe(false);
		expect(appEventsLocal('desktop', true)).toBe(true);
		expect(appEventsLocal('static', true)).toBe(true);
		expect(appEventsLocal(undefined, false)).toBe(true);
		const { events, appended } = publisher({ local: false });
		const refused = refusedWith(() =>
			events.call(context(), true).publish('item-added', { name: 'Kale' })
		);
		expect(refused.code).toBe('EVENT_STREAM_UNAVAILABLE');
		expect(refused.suggestion).toContain("phase 7's step 16");
		expect(appended).toEqual([]);
	});

	it('P7-C2: refuses a preview’s publish with APP_PREVIEW_GRANT_REFUSED', async () => {
		const events = refusedAppEvents(
			'APP_PREVIEW_GRANT_REFUSED',
			'A preview cannot publish an event',
			'Publish the draft to yourself'
		);
		const call = events.call(context(), true);
		await expect(call.publish('item-added', { name: 'Kale' })).rejects.toMatchObject({
			code: 'APP_PREVIEW_GRANT_REFUSED',
		});
		await expect(call.commit()).resolves.toBeUndefined();
	});

	it('P7-C2: loads the checks on the first publish, shares the rates, and commits nothing before one', async () => {
		const store = new MemoryAdapter();
		const rates: { current?: ReturnType<typeof createAppEventRates> } = {};
		const events = lazyAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates,
			store,
		});
		await events.call(context(), true).commit();
		expect(rates.current).toBeUndefined();
		const call = events.call(context(), true);
		await expect(call.publish('nope', {})).rejects.toMatchObject({ code: 'EVENT_NOT_DECLARED' });
		expect(rates.current).toBeDefined();
		const { id } = await call.publish('item-added', { name: 'Kale' });
		await call.commit();
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.eventId)).toEqual([id]);
	});

	it('P7-C2: holds two publishes made together before the module loads, and writes both', async () => {
		const store = new MemoryAdapter();
		const events = lazyAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store,
		});
		const call = events.call(context(), true);
		const sent = await Promise.all([
			call.publish('item-added', { name: 'Kale' }),
			call.publish('item-added', { name: 'Leek' }),
		]);
		await call.commit();
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.payload.name).sort()).toEqual(['Kale', 'Leek']);
		expect(new Set(written.map((row) => row.eventId))).toEqual(
			new Set(sent.map((each) => each.id))
		);
	});

	it('P7-C2: refuses a publish whose checks fail to load, retryable, and loads them again on the next', async () => {
		const store = new MemoryAdapter();
		const events = lazyAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: {},
			store,
		});
		const call = events.call(context(), true);
		vi.doMock('./app-events.js', () => {
			throw new Error('The chunk did not load');
		});
		try {
			await expect(call.publish('item-added', { name: 'Kale' })).rejects.toMatchObject({
				code: 'APP_RUNTIME_UNAVAILABLE',
				retryable: true,
				suggestion: expect.stringContaining('Publish again'),
			});
		} finally {
			vi.doUnmock('./app-events.js');
		}
		await call.publish('item-added', { name: 'Leek' });
		await call.commit();
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.payload.name)).toEqual(['Leek']);
	});

	it('P7-C2: checks the payload as it is stored, so a required name the clone drops is refused', () => {
		const { events } = publisher();
		const hidden = Object.defineProperty({}, 'name', { value: 'Kale', enumerable: false });
		expect(refusedWith(() => events.call(context(), true).publish('item-added', hidden)).code).toBe(
			'EVENT_PAYLOAD_INVALID'
		);
	});

	it('P7-C2: publishes a renamed import’s events under its new plugin id', async () => {
		const { events, appended } = publisher({ id: 'probe2' });
		const call = events.call(context(), true);
		call.publish('item-added', { name: 'Kale' });
		await call.commit();
		expect(appended[0]?.app).toBe('probe2');
		expect(appended[0]?.events.map((event) => event.event)).toEqual(['probe2.item-added']);
	});

	it('P7-C2: commits once, names an automation’s run as the cause, and commits nothing when none was published', async () => {
		const { events, appended } = publisher();
		await events.call(context(), true).commit();
		expect(appended).toEqual([]);
		const call = events.call(
			context({ actor: { kind: 'agent', id: 'automation:aut_1' } } as never),
			true
		);
		call.publish('item-added', { name: 'Kale' });
		await call.commit();
		await call.commit();
		expect(appended).toHaveLength(1);
		expect(appended[0]).toMatchObject({ cause: 'automation:aut_1', traceId: 'trace-1' });
		// A store that fails loses the events, and the call that took effect still answers success.
		const failing = createAppEvents({
			record: RECORD as never,
			manifest: withEvents(PROBE_MANIFEST),
			local: true,
			rates: createAppEventRates(),
			append: () => Promise.reject(new Error('disk')),
		});
		const lost = failing.call(context(), true);
		lost.publish('item-added', { name: 'Kale' });
		await expect(commitEvents(lost)).resolves.toBeUndefined();
	});
});

describe('P7-C2: app-event-append (13.2)', () => {
	const append = (traceId: string, names: string[], person = 'ada'): AppEventAppendV1 => ({
		traceId,
		workspace: 'personal',
		person,
		scope: { workspace: 'personal' },
		instance: 'probe',
		app: 'probe',
		source: 'deployment',
		events: names.map((name, index) => ({
			eventId: `evt_${traceId}${index}`,
			event: 'probe.item-added',
			payload: { name },
			at: index,
		})),
	});
	const rows = async (store: MemoryAdapter, person = 'ada') =>
		(
			await store.list<AppEventRowV1>(APP_EVENT_TABLE, {
				person,
				sort: 'seq',
				order: 'asc',
				limit: 100,
			})
		).data;

	it('P7-C2: writes each event once by its trace ID and index, so a replayed call publishes nothing again', async () => {
		const store = new MemoryAdapter();
		await appendAppEvents(store, append('t1', ['a', 'b']));
		await appendAppEvents(store, append('t1', ['a', 'b']));
		await appendAppEvents(store, append('t2', ['c']));
		expect((await rows(store)).map((row) => [row.seq, row.payload.name])).toEqual([
			[1, 'a'],
			[2, 'b'],
			[3, 'c'],
		]);
		expect((await store.list(APP_EVENT_KEY_TABLE, { limit: 10 })).data).toHaveLength(3);
		// Each person's stream is their own.
		await appendAppEvents(store, append('t3', ['d'], 'bo'));
		expect((await rows(store, 'bo')).map((row) => row.seq)).toEqual([1]);
	});

	it('P7-C2: two tabs appending at once both land, each at its own seq', async () => {
		const store = new MemoryAdapter();
		await Promise.all([
			appendAppEvents(store, append('ta', ['a'])),
			appendAppEvents(store, append('tb', ['b'])),
			appendAppEvents(store, append('tc', ['c'])),
		]);
		const written = await rows(store);
		expect(written.map((row) => row.seq)).toEqual([1, 2, 3]);
		expect(new Set(written.map((row) => row.payload.name))).toEqual(new Set(['a', 'b', 'c']));
		expect(await store.get(APP_EVENT_HEAD_TABLE, 'personal\u0000ada')).toMatchObject({ head: 3 });
	});

	it('P7-C2 (T19): keys a write by its person’s stream, so another person’s same trace ID writes theirs', async () => {
		const store = new MemoryAdapter();
		await appendAppEvents(store, append('shared', ['ada’s']));
		await appendAppEvents(store, append('shared', ['bea’s'], 'bea'));
		expect((await rows(store)).map((row) => row.payload.name)).toEqual(['ada’s']);
		expect((await rows(store, 'bea')).map((row) => row.payload.name)).toEqual(['bea’s']);
	});

	it('P7-C2: keeps the newest 10,000, pruning the oldest event and its key in the batch that writes', async () => {
		const store = new MemoryAdapter();
		await appendAppEvents(store, append('t0', ['first']));
		const firstKey = 'personal\u0000ada\u0000t0\u00000';
		expect(await store.get(APP_EVENT_KEY_TABLE, firstKey)).not.toBeNull();
		// As if 9,999 more had been written since: the next event is the 10,001st.
		const head = 'personal\u0000ada';
		await runBatch(store, [
			{
				op: 'put',
				table: APP_EVENT_HEAD_TABLE,
				id: head,
				data: {
					id: head,
					workspace: 'personal',
					person: 'ada',
					head: APP_EVENT_RETENTION,
					oldest: 1,
				},
			},
		]);
		await appendAppEvents(store, append('t1', ['next']));
		expect((await rows(store)).map((row) => [row.seq, row.payload.name])).toEqual([
			[APP_EVENT_RETENTION + 1, 'next'],
		]);
		expect(await store.get(APP_EVENT_KEY_TABLE, firstKey)).toBeNull();
		expect(await store.get(APP_EVENT_TOMBSTONE_TABLE, firstKey)).not.toBeNull();
		expect(await store.get(APP_EVENT_HEAD_TABLE, head)).toMatchObject({
			head: APP_EVENT_RETENTION + 1,
			oldest: 2,
		});
	});

	it('P7-C2 (#4690): replaying a call whose events were pruned writes nothing again without dropping unseen traceIds with older clocks', async () => {
		const store = new MemoryAdapter();
		const atEvent = (traceId: string, name: string, at: number): AppEventAppendV1 => ({
			...append(traceId, [name]),
			events: [{ eventId: `evt_${traceId}0`, event: 'probe.item-added', payload: { name }, at }],
		});
		await appendAppEvents(store, atEvent('t0', 'first', 100));
		const head = 'personal\u0000ada';
		await runBatch(store, [
			{
				op: 'put',
				table: APP_EVENT_HEAD_TABLE,
				id: head,
				data: {
					id: head,
					workspace: 'personal',
					person: 'ada',
					head: APP_EVENT_RETENTION,
					oldest: 1,
				},
			},
		]);
		// Writing the 10,001st event prunes `t0` (seq 1) and records its tombstone.
		await appendAppEvents(store, atEvent('t1', 'next', 200));
		// Replaying `t0` after pruning must write nothing at a new seq.
		await appendAppEvents(store, atEvent('t0', 'first', 100));
		expect((await rows(store)).map((row) => [row.seq, row.payload.name])).toEqual([
			[APP_EVENT_RETENTION + 1, 'next'],
		]);
		expect(await store.get(APP_EVENT_HEAD_TABLE, head)).toMatchObject({
			head: APP_EVENT_RETENTION + 1,
			oldest: 2,
		});
		// A brand-new unseen traceId with an older wall clock (e.g. NTP step or multi-device skew) still writes.
		await appendAppEvents(store, atEvent('t2', 'skewed', 50));
		expect((await rows(store)).map((row) => [row.seq, row.payload.name])).toEqual([
			[APP_EVENT_RETENTION + 1, 'next'],
			[APP_EVENT_RETENTION + 2, 'skewed'],
		]);
	});
});

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

/** The last `probe-note` call's context, kept past its answer. */
let keptContext: AppCallContextV1 | undefined;

/** `probe`, native, publishing from `probe-note` (and from `probe-list`, a query), and failing when asked. */
function nativeDefinition() {
	const base = probeDefinition('probe');
	return defineApp({
		...base,
		handlers: {
			...base.handlers,
			'probe-note': async (input: { text: string }, ctx: AppCallContextV1) => {
				keptContext = ctx;
				const sent = await ctx.events?.publish('item-added', { name: input.text });
				if (input.text === 'fail')
					return failure({ code: 'NOPE', message: 'Refused', suggestion: 'Try again' });
				return success({ key: 'k', nonce: 0, greeting: null, event: sent?.id ?? null });
			},
			'probe-list': async (_input: unknown, ctx: AppCallContextV1) => {
				try {
					await ctx.events?.publish('item-added', { name: 'q' });
					return success({ items: [], actor: null });
				} catch (cause) {
					return success({ items: [], actor: (cause as { code?: string }).code ?? null });
				}
			},
		},
	});
}

async function bootNative(grant = true, store = new MemoryAdapter(), clock = true) {
	const { kernel } = await createTestKernel({
		store,
		deployment: probeDeployment(),
		ports: createFixturePorts({
			'apps/probe/': {
				manifest: withEvents(PROBE_MANIFEST, grant),
				definition: nativeDefinition(),
			},
		}),
		...(clock ? { clock: createSteppingClock() } : {}),
	});
	kernels.push(kernel);
	return { kernel, store };
}

describe('P7-C2: publishing from a native handler', () => {
	it('P7-C2: writes a succeeded mutation’s event to the person’s stream, and a failed call’s nothing', async () => {
		const { kernel, store } = await bootNative();
		const noted = await kernel.call<{ event: string }>('probe-note', { text: 'Kale' });
		expect(noted.success).toBe(true);
		expect(noted.data?.event).toMatch(/^evt_[a-z2-7]{20}$/);
		const failed = await kernel.call('probe-note', { text: 'fail' });
		expect(failed.error?.code).toBe('NOPE');
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({
			eventId: noted.data?.event,
			event: 'probe.item-added',
			payload: { name: 'Kale' },
			instance: 'probe',
			app: 'probe',
			scope: { workspace: 'personal' },
		});
		// A query's publish is refused to its handler.
		const listed = await kernel.call<{ actor: string | null }>('probe-list');
		expect(listed.data?.actor).toBe('EVENT_PUBLISH_IN_QUERY');
	});

	it('P7-C2: refuses a publish once the call has answered, as the handler frame does, and writes nothing of it', async () => {
		const { kernel, store } = await bootNative();
		expect((await kernel.call('probe-note', { text: 'Kale' })).success).toBe(true);
		await expect(
			keptContext?.events?.publish('item-added', { name: 'Late' })
		).rejects.toMatchObject({
			code: 'HANDLER_NO_CALL',
		});
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.payload.name)).toEqual(['Kale']);
	});

	it('P7-C2: two kernels on one store that boot in the same millisecond write each one’s events', async () => {
		const store = new MemoryAdapter();
		// The host's own time, as a page's is: no clock option, and both boots read the same millisecond.
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_767_225_600_000);
		const first = await bootNative(true, store, false);
		const second = await bootNative(true, store, false);
		now.mockRestore();
		const kale = await first.kernel.call('probe-note', { text: 'Kale' });
		const leek = await second.kernel.call('probe-note', { text: 'Leek' });
		expect([kale.success, leek.success]).toEqual([true, true]);
		// Their trace IDs, which key the events, share no prefix, whatever each call's number.
		const prefix = (result: CommandResult) =>
			String((result.metadata as { traceId?: string } | undefined)?.traceId).replace(/-\d+$/, '');
		expect(prefix(kale)).not.toBe(prefix(leek));
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.payload.name).sort()).toEqual(['Kale', 'Leek']);
	});

	it('P7-C2: gives no ctx.events to an app without the events grant, so it publishes nothing', async () => {
		const { kernel, store } = await bootNative(false);
		const noted = await kernel.call<{ event: string | null }>('probe-note', { text: 'Kale' });
		expect(noted.data?.event).toBeNull();
		expect((await store.list(APP_EVENT_TABLE, { limit: 10 })).data).toEqual([]);
	});
});

describe('P7-C2: publishing from a handler frame (dev.loam/event)', () => {
	const SANDBOX = 'https://sandbox.loam.test';
	const entry = { instance: 'probev', app: 'probev', package: 'apps/probev/' };

	async function bootFrame(
		grant: boolean,
		answer: (
			ask: (method: string, params: unknown) => Promise<unknown>,
			callId: string
		) => Promise<CommandResult>
	) {
		const store = new MemoryAdapter();
		const frame = {
			ready: Promise.resolve((probeViewManifest().commands ?? []).map((command) => command.name)),
			call: ({ callId }: { callId: string }, _signal: unknown, onRequest: unknown) =>
				answer(onRequest as (method: string, params: unknown) => Promise<unknown>, callId),
			onRequest() {},
			close() {},
		} as unknown as HandlerFrame;
		const ports = createFixturePorts({
			'apps/probev/': {
				manifest: withEvents(probeViewManifest(), grant),
				definition: probeDefinition('probev'),
				files: { 'handlers.html': '<!doctype html>', 'main.html': '<!doctype html>' },
			},
		});
		const { kernel } = await createTestKernel({
			store,
			deployment: probeDeployment([entry], SANDBOX),
			ports: { ...ports, openHandlerFrame: () => Promise.resolve(frame) },
			clock: createSteppingClock(),
		});
		kernels.push(kernel);
		return { kernel, store };
	}

	it('P7-C2: publishes on the call’s own channel, written when the call succeeds', async () => {
		let answered: unknown;
		const { kernel, store } = await bootFrame(true, async (ask, callId) => {
			answered = await ask('dev.loam/event', {
				callId,
				event: 'item-added',
				payload: { name: 'Kale' },
			});
			return { success: true, data: {} } as CommandResult;
		});
		expect((await kernel.call('probev-note', { text: 'x' })).success).toBe(true);
		expect(answered).toMatchObject({ id: expect.stringMatching(/^evt_/) });
		const written = (await store.list<AppEventRowV1>(APP_EVENT_TABLE, { limit: 10 })).data;
		expect(written.map((row) => row.event)).toEqual(['probev.item-added']);
	});

	it('P7-C2: refuses each refusal as a request error, and a failed call writes nothing', async () => {
		const asked: Array<Promise<unknown>> = [];
		const { kernel, store } = await bootFrame(true, async (ask, callId) => {
			asked.push(
				ask('dev.loam/event', { callId, event: 'nope', payload: {} }),
				ask('dev.loam/event', { callId, event: 'item-added', payload: { name: 1 } }),
				ask('dev.loam/event', { callId, event: 'item-added', payload: { name: 'Kale' } })
			);
			await Promise.allSettled(asked);
			return failure({
				code: 'NOPE',
				message: 'Refused',
				suggestion: 'Try again',
			}) as CommandResult;
		});
		await kernel.call('probev-note', { text: 'x' });
		await expect(asked[0]).rejects.toMatchObject({ code: 'EVENT_NOT_DECLARED' });
		await expect(asked[1]).rejects.toMatchObject({ code: 'EVENT_PAYLOAD_INVALID' });
		await expect(asked[2]).resolves.toMatchObject({ id: expect.stringMatching(/^evt_/) });
		expect((await store.list(APP_EVENT_TABLE, { limit: 10 })).data).toEqual([]);
	});

	it('P7-C2: refuses dev.loam/event without the events grant with GRANT_REQUIRED', async () => {
		let refused: Promise<unknown> | undefined;
		const { kernel } = await bootFrame(false, async (ask, callId) => {
			refused = ask('dev.loam/event', { callId, event: 'item-added', payload: { name: 'Kale' } });
			await refused.catch(() => {});
			return { success: true, data: {} } as CommandResult;
		});
		await kernel.call('probev-note', { text: 'x' });
		await expect(refused).rejects.toMatchObject({ code: 'GRANT_REQUIRED' });
	});
});

describe('P7-C2: payloadProblem', () => {
	it('P7-C2: holds a payload to its trigger’s flat schema', () => {
		expect(payloadProblem(TRIGGER.schema, { name: 'Kale', count: 2, unit: 'kg' })).toBeUndefined();
		expect(payloadProblem(TRIGGER.schema, { count: 2 })).toContain('`name` is required');
		expect(payloadProblem(TRIGGER.schema, { name: 'Kale', __proto__x: 1 })).toContain(
			'not a property'
		);
	});

	it('P7-C2: reads a required name as the payload’s own, refuses what JSON would not store, and counts code points', () => {
		const constructorRequired = {
			properties: { constructor: { type: 'string' } },
			required: ['constructor'],
		};
		expect(payloadProblem(constructorRequired, {})).toContain('`constructor` is required');
		const optional = { properties: { name: { type: 'string' } } };
		for (const value of [new Date(0), new Map(), [], 'Kale', null])
			expect(payloadProblem(optional, value)).toBe('a payload is an object');
		expect(payloadProblem(optional, Object.create(null))).toBeUndefined();
		const one = { properties: { fruit: { type: 'string', maxLength: 1 } } };
		expect(payloadProblem(one, { fruit: '🍎' })).toBeUndefined();
		expect(payloadProblem(one, { fruit: 'ab' })).toContain('`fruit`');
	});

	it('P7-C2 (#4711): recognises #4702’s earlier (traceId, index) key only when workspace and person match', async () => {
		const store = new MemoryAdapter();
		const base = {
			traceId: 'trace-legacy-1',
			workspace: 'personal',
			person: 'ada',
			scope: { workspace: 'personal' },
			instance: 'groceries',
			app: 'groceries',
			source: 'artifact' as const,
			events: [
				{
					eventId: 'evt_aaaaaaaaaaaaaaaaaaaa',
					event: 'groceries.item-added',
					payload: { name: 'Kale' },
					at: 1,
				},
			],
		};
		// Seed a legacy key belonging to another person: must NOT block Ada's append.
		await store.create(APP_EVENT_KEY_TABLE, {
			id: 'trace-legacy-1\u00000',
			workspace: 'personal',
			person: 'bea',
			seq: 1,
		});
		await appendAppEvents(store, base);
		expect((await store.list(APP_EVENT_TABLE)).data).toHaveLength(1);
		// Seed a legacy key belonging to Ada on the same workspace: must skip re-appending.
		await store.create(APP_EVENT_KEY_TABLE, {
			id: 'trace-legacy-2\u00000',
			workspace: 'personal',
			person: 'ada',
			seq: 1,
		});
		await appendAppEvents(store, { ...base, traceId: 'trace-legacy-2' });
		expect((await store.list(APP_EVENT_TABLE)).data).toHaveLength(1);
	});
});
