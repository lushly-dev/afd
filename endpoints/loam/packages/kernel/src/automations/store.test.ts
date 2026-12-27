/**
 * P7-C2 (phase 7 specification, 13.2; D217, D231; step 16): the automations' store operations, the same on every lane.
 * A claim is one `createOnly` row per `(automation, seq)`, so two executors on one store run an event once; a lapsed
 * lease ends its run `interrupted` and the event never runs again; a settle by another executor, or after the
 * interruption, is `AUTOMATION_CLAIM_LOST`; events pruned unseen are one `missed` run; revoked versions' events pass
 * with no run and their actions' automations turn off; an automation's own runs never chain; five failures turn it off.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { appendAppEvents } from '../apps/app-events.js';
import {
	AUTOMATION_DELETED_TABLE,
	AUTOMATION_LIMITS,
	AUTOMATION_RUN_END_TABLE,
	AUTOMATION_RUN_TABLE,
	AUTOMATION_STATE_TABLE,
	AUTOMATION_STATE_VER_TABLE,
	type AutomationRunRowV1,
	type AutomationStateV1,
	type AutomationWriteV1,
	projectAutomationRun,
} from './records.js';
import { AutomationRefusal, createAutomationStore } from './store.js';

const ADA = 'ada';
const APP_EVENT_HEAD = 'app_event_head';
const WRITE: AutomationWriteV1 = {
	trigger: { app: 'groceries', event: 'groceries.item-added' },
	action: { instance: 'counter', command: 'counter-add' },
	inputMapping: {},
	taintSources: [],
};

let trace = 0;
/** Publish `count` events of `event` to Ada's stream, as a succeeded call's append writes them. */
async function publish(
	store: MemoryAdapter,
	count = 1,
	more: { event?: string; artifact?: string; version?: number; cause?: string } = {}
) {
	await appendAppEvents(store, {
		traceId: `t${++trace}`,
		workspace: 'personal',
		person: ADA,
		scope: { workspace: 'personal' },
		instance: 'groceries',
		app: 'groceries',
		source: more.artifact ? 'artifact' : 'deployment',
		...(more.artifact ? { artifact: more.artifact, version: more.version ?? 1 } : {}),
		...(more.cause ? { cause: more.cause } : {}),
		events: Array.from({ length: count }, (_, index) => ({
			eventId: `evt_${String(trace).padStart(4, 'a')}${String(index).padStart(16, 'b')}`,
			event: more.event ?? 'groceries.item-added',
			payload: { name: `Item ${index}` },
			at: 1,
		})),
	});
}

const seeded = (seed: number) => {
	let at = seed;
	return () => {
		at = (at * 9301 + 49297) % 233280;
		return at / 233280;
	};
};

describe('P7-C2: automations claim, settle and runs (13.2)', () => {
	it('P7-C2: runs each event once across two executors on one store, in order, the cursor only forward', async () => {
		const store = new MemoryAdapter();
		const one = createAutomationStore(store, 'personal', seeded(1));
		const two = createAutomationStore(store, 'personal', seeded(2));
		await publish(store); // Before the automation: never runs it.
		const automation = await one.create(ADA, WRITE, 10);
		expect(automation).toMatchObject({ enabled: true, owner: ADA, taintSources: [] });
		await publish(store, 2);
		const [first, second] = await Promise.all([
			one.claim(ADA, { executor: 'exe_one', automations: [automation.id] }, 20),
			two.claim(ADA, { executor: 'exe_two', automations: [automation.id] }, 20),
		]);
		const claims = [...(first ?? []), ...(second ?? [])];
		expect(claims).toHaveLength(1);
		expect(claims[0]?.event.payload).toEqual({ name: 'Item 0' });
		// One at a time: while the lease is live, the next event waits.
		expect(await two.claim(ADA, { executor: 'exe_two', automations: [automation.id] }, 21)).toEqual(
			[]
		);
		const executor = first?.length ? 'exe_one' : 'exe_two';
		const run = claims[0]?.run as string;
		await expect(
			one.settle(ADA, { executor: 'exe_other', run, state: 'done', call: null }, 22)
		).rejects.toMatchObject({ code: 'AUTOMATION_CLAIM_LOST' });
		expect(
			await one.settle(
				ADA,
				{
					executor,
					run,
					state: 'done',
					call: { command: 'counter-add', mode: 'act', outcome: 'ok' },
				},
				23
			)
		).toEqual({ state: 'done' });
		const next = await two.claim(ADA, { executor: 'exe_two', automations: [automation.id] }, 24);
		expect(next.map((each) => each.event.payload)).toEqual([{ name: 'Item 1' }]);
		const runs = await one.runs(ADA);
		expect(runs.map((each) => each.state).sort()).toEqual(['claimed', 'done']);
		// The record a person reads never shows `seq` or the cursor.
		expect(JSON.stringify(await one.list(ADA))).not.toMatch(/cursor|"seq"/);
		expect(JSON.stringify(runs.map(projectAutomationRun))).not.toMatch(/"seq"/);
	});

	it('P7-C2: ends a lapsed claim interrupted, never runs its event again, and refuses its late settle', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(3));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 2);
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		// Lease not yet lapsed: skipped. Lapsed: interrupted, and the next event is claimed instead.
		const later = 1 + AUTOMATION_LIMITS.leaseMs + 1;
		expect(
			await automations.claim(ADA, { executor: 'exe_b', automations: [id] }, later - 2)
		).toEqual([]);
		const [next] = await automations.claim(ADA, { executor: 'exe_b', automations: [id] }, later);
		expect(next?.event.payload).toEqual({ name: 'Item 1' });
		await expect(
			automations.settle(
				ADA,
				{ executor: 'exe_a', run: claim?.run as string, state: 'done', call: null },
				later + 1
			)
		).rejects.toBeInstanceOf(AutomationRefusal);
		const interrupted = await store.get<AutomationRunRowV1>(
			AUTOMATION_RUN_TABLE,
			claim?.run as string
		);
		expect(interrupted?.state).toBe('interrupted');
		expect(projectAutomationRun(interrupted as AutomationRunRowV1)).toMatchObject({
			kind: 'automation',
			state: 'failed',
			errorCode: 'AUTOMATION_INTERRUPTED',
			calls: [],
		});
	});

	it('P7-C2: records events pruned unseen as one missed run, and moves on to the oldest kept', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(4));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 5);
		// As retention leaves it: the oldest kept is 4, so 1 to 3 went unseen.
		for (const seq of [1, 2, 3])
			await store.remove('app_event', `personal\u0000${ADA}\u0000${String(seq).padStart(15, '0')}`);
		await store.update('app_event_head', `personal\u0000${ADA}`, { oldest: 4 } as never);
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		expect(claim?.event.payload).toEqual({ name: 'Item 3' });
		const missed = (await automations.runs(ADA)).find((run) => run.state === 'missed');
		expect(projectAutomationRun(missed as AutomationRunRowV1)).toMatchObject({
			state: 'failed',
			errorCode: 'AUTOMATION_MISSED',
			automation: { id, event: null, missed: 3 },
			calls: [],
		});
	});

	it('P7-C2: passes over a revoked version’s events and an automation’s own, and turns off a revoked action', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(5));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 1, { artifact: 'art_aaaaaaaaaaaaaaaaaaaa', version: 1 });
		await publish(store, 1, { cause: `automation:${id}` });
		await publish(store, 1, { event: 'groceries.item-removed' });
		await publish(store, 1, { artifact: 'art_aaaaaaaaaaaaaaaaaaaa', version: 2 });
		const [claim] = await automations.claim(
			ADA,
			{
				executor: 'exe_a',
				automations: [id],
				revoked: [{ artifact: 'art_aaaaaaaaaaaaaaaaaaaa', version: 1 }],
			},
			1
		);
		expect(claim?.event).toMatchObject({
			source: 'artifact',
			artifact: 'art_aaaaaaaaaaaaaaaaaaaa',
		});
		await automations.settle(
			ADA,
			{ executor: 'exe_a', run: claim?.run as string, state: 'done', call: null },
			2
		);
		expect(
			await automations.claim(ADA, { executor: 'exe_a', automations: [], disable: [id] }, 3)
		).toEqual([]);
		expect((await automations.list(ADA))[0]).toMatchObject({
			enabled: false,
			disabledReason: 'revoked',
		});
		await publish(store);
		expect(await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 4)).toEqual([]);
	});

	it('P7-C2: turns an automation off after five failures in a row, a success resetting the count', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(6));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 7);
		const settled: unknown[] = [];
		for (const state of [
			'failed',
			'done',
			'failed',
			'failed',
			'failed',
			'failed',
			'failed',
		] as const) {
			const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
			settled.push(
				await automations.settle(
					ADA,
					{
						executor: 'exe_a',
						run: claim?.run as string,
						state,
						call: {
							command: 'counter-add',
							mode: 'act',
							outcome: state === 'done' ? 'ok' : 'error',
						},
						...(state === 'failed' ? { errorCode: 'COMMAND_FAILED' } : {}),
					},
					2
				)
			);
		}
		expect(settled.at(-1)).toEqual({ state: 'failed', disabled: 'failing' });
		expect(settled.slice(0, -1)).not.toContainEqual(
			expect.objectContaining({ disabled: 'failing' })
		);
		const state = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect(state).toMatchObject({ failures: 5, disabledReason: 'failing', cursor: 7 });
	});

	it('P7-C2: says when a scan stopped at its bound, and when a live lease will lapse, so the executor wakes again', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(9));
		const { id } = await automations.create(ADA, WRITE, 0);
		// More unrelated events than one scan reads, then the one it waits for.
		await publish(store, AUTOMATION_LIMITS.scan + 1, { event: 'groceries.list-cleared' });
		await publish(store);
		const input = { executor: 'exe_a', automations: [id] };
		expect(await automations.claimRound(ADA, input, 1)).toEqual({
			claims: [],
			failing: [],
			more: true,
		});
		const [claim] = (await automations.claimRound(ADA, input, 2)).claims;
		expect(claim?.event.payload).toEqual({ name: 'Item 0' });
		// Another executor meets the live lease: nothing to claim until it lapses.
		await publish(store);
		expect(await automations.claimRound(ADA, { ...input, executor: 'exe_b' }, 3)).toEqual({
			claims: [],
			failing: [],
			retryAt: 2 + AUTOMATION_LIMITS.leaseMs,
		});
	});

	it('P7-C2 (#5991): a check says whether a claim has anything to do, and writes nothing', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(41));
		const { id } = await automations.create(ADA, WRITE, 0);
		const ask = async (now: number, person = ADA) => {
			const before = JSON.stringify(await store.list(AUTOMATION_STATE_TABLE));
			const runs = (await store.list(AUTOMATION_RUN_TABLE)).data.length;
			const { pending, retryAt, claims } = await automations.claimRound(
				person,
				{ executor: 'exe_a', automations: [], check: [id] },
				now
			);
			expect(claims).toEqual([]);
			expect(JSON.stringify(await store.list(AUTOMATION_STATE_TABLE))).toBe(before);
			expect((await store.list(AUTOMATION_RUN_TABLE)).data).toHaveLength(runs);
			return { pending, retryAt };
		};
		const claim = (now: number) =>
			automations.claimRound(ADA, { executor: 'exe_a', automations: [id] }, now);
		expect(await ask(1)).toEqual({ pending: false, retryAt: undefined });
		await publish(store);
		expect(await ask(1)).toEqual({ pending: true, retryAt: undefined });
		// Another person's question about it says nothing.
		expect(await ask(1, 'bea')).toEqual({ pending: false, retryAt: undefined });
		// A live lease is asked about again once it lapses, and then a claim ends its run, though no event is new.
		expect((await claim(1)).claims).toHaveLength(1);
		const lapse = 1 + AUTOMATION_LIMITS.leaseMs;
		expect(await ask(2)).toEqual({ pending: false, retryAt: lapse });
		expect(await ask(lapse)).toEqual({ pending: true, retryAt: undefined });
		await claim(lapse);
		expect(await ask(lapse)).toEqual({ pending: false, retryAt: undefined });
		// A run ended but still marked open, as a store from before #5990 holds.
		const state = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		const [run] = await automations.runs(ADA);
		const open = { run: run?.id as string, seq: 1, leaseUntil: lapse * 9 };
		await store.update(AUTOMATION_STATE_TABLE, id, { ...state, open });
		expect(await ask(lapse)).toEqual({ pending: true, retryAt: undefined });
		await claim(lapse);
		// Events pruned unseen are a claim's to report.
		await store.update(APP_EVENT_HEAD, `personal\u0000${ADA}`, { oldest: 5 });
		expect(await ask(lapse)).toEqual({ pending: true, retryAt: undefined });
		// Turned off, nothing of it waits.
		await automations.claimRound(ADA, { executor: 'exe_a', automations: [], disable: [id] }, lapse);
		await publish(store);
		expect(await ask(lapse)).toEqual({ pending: false, retryAt: undefined });
	});

	it('P7-C2: names an automation its claim turned off, when a lapsed run is the fifth failure', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(8));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 6);
		let now = 1;
		const rounds = [];
		// Each claim's executor ends without settling, so the next claim, past its lease, interrupts it.
		for (let i = 0; i <= AUTOMATION_LIMITS.failures; i++) {
			rounds.push(await automations.claimRound(ADA, { executor: 'exe_a', automations: [id] }, now));
			now += AUTOMATION_LIMITS.leaseMs + 1;
		}
		expect(rounds.slice(0, -1).map((round) => round.failing)).toEqual(
			Array.from({ length: AUTOMATION_LIMITS.failures }, () => [])
		);
		expect(rounds.at(-1)).toEqual({ claims: [], failing: [id] });
		const state = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect(state).toMatchObject({ failures: 5, disabledReason: 'failing' });
		// Once off, a later claim names it no more.
		expect(
			await automations.claimRound(ADA, { executor: 'exe_a', automations: [id] }, now)
		).toEqual({
			claims: [],
			failing: [],
		});
	});

	it('P7-C2: holds at most 50 a person, deletes only the owner’s, and keeps a run’s history after a delete', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(7));
		const made = [];
		for (let i = 0; i < AUTOMATION_LIMITS.perPerson; i++)
			made.push(await automations.create(ADA, WRITE, i));
		await expect(automations.create(ADA, WRITE, 99)).rejects.toMatchObject({
			code: 'AUTOMATION_LIMIT',
		});
		// Another person holds their own fifty.
		await expect(automations.create('bea', WRITE, 99)).resolves.toMatchObject({ owner: 'bea' });
		const id = made[0]?.id as string;
		await expect(automations.remove('bea', id)).rejects.toMatchObject({
			code: 'AUTOMATION_NOT_FOUND',
		});
		await publish(store);
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		await expect(automations.remove(ADA, id, true)).rejects.toMatchObject({
			code: 'VALIDATION_ERROR',
		});
		await automations.remove(ADA, id);
		expect((await automations.list(ADA)).some((each) => each.id === id)).toBe(false);
		expect((await automations.runs(ADA)).map((run) => run.id)).toEqual([claim?.run]);
		expect(await automations.runs('bea')).toEqual([]);
	});

	/** An automation with `events` due, whose next `times` deletes each meet `move` between their read and their write. */
	async function overtaken(
		events: number,
		times: number,
		move: (automations: ReturnType<typeof createAutomationStore>, id: string) => Promise<unknown>
	) {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(14));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, events);
		const list = store.list.bind(store);
		const met = { count: 0 };
		store.list = (async (...args: Parameters<typeof list>) => {
			if (args[0] === AUTOMATION_DELETED_TABLE && met.count < times) {
				met.count++;
				await move(automations, id);
			}
			return list(...args);
		}) as typeof store.list;
		return { automations, id, met };
	}
	const claimOne = async (automations: ReturnType<typeof createAutomationStore>, id: string) => {
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		expect(claim).toBeDefined();
		return claim?.run as string;
	};

	it.each([false, true])(
		'P7-C2: a delete removes the automation, a run settling at once: %s',
		async (atOnce) => {
			const store = new MemoryAdapter();
			const automations = createAutomationStore(store, 'personal', seeded(15));
			const { id } = await automations.create(ADA, WRITE, 0);
			await publish(store);
			const run = await claimOne(automations, id);
			const settling = automations.settle(
				ADA,
				{ executor: 'exe_a', run, state: 'done', call: null },
				2
			);
			if (!atOnce) await settling;
			expect((await automations.remove(ADA, id, undefined, 3)).id).toBe(id);
			await settling;
			expect(await automations.list(ADA)).toEqual([]);
		}
	);

	it('P7-C2: a delete a claim overtakes still removes the automation, unless it is a create’s undo', async () => {
		const plain = await overtaken(1, 1, claimOne);
		expect((await plain.automations.remove(ADA, plain.id)).id).toBe(plain.id);
		expect(plain.met.count).toBe(1);
		expect(await plain.automations.list(ADA)).toEqual([]);

		const undo = await overtaken(1, 1, claimOne);
		await expect(undo.automations.remove(ADA, undo.id, true)).rejects.toMatchObject({
			code: 'VALIDATION_ERROR',
			message: 'This automation has run, so creating it is not undone',
		});
		expect(await undo.automations.list(ADA)).toHaveLength(1);
	});

	it('P7-C2: a delete overtaken on every try is refused, never answered as done', async () => {
		const { automations, id, met } = await overtaken(20, 20, async (store, automation) => {
			const run = await claimOne(store, automation);
			await store.settle(ADA, { executor: 'exe_a', run, state: 'done', call: null }, 2);
		});
		await expect(automations.remove(ADA, id)).rejects.toMatchObject({
			code: 'AUTOMATION_BUSY',
			message: 'This automation’s runs kept changing it, so it was not deleted',
			suggestion: 'Delete it again with automation-delete',
		});
		expect(met.count).toBe(8);
		expect(await automations.list(ADA)).toHaveLength(1);
	});

	/** `store`, whose next `times` batches lose to another writer: each conflicts and changes nothing. */
	function contended(store: MemoryAdapter, times: number) {
		const batch = store.batchTyped.bind(store);
		const met = { count: 0 };
		store.batchTyped = (async (...args: Parameters<typeof batch>) => {
			if (met.count >= times) return batch(...args);
			met.count++;
			throw Object.assign(new Error('Another write came first'), { status: 409 });
		}) as typeof store.batchTyped;
		return met;
	}

	it('P7-C2: a settle that loses every try is busy, not a lost claim, and settles when sent again', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(16));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store);
		const run = await claimOne(automations, id);
		const settle = () =>
			automations.settle(ADA, { executor: 'exe_a', run, state: 'done', call: null }, 2);
		const met = contended(store, 8);
		await expect(settle()).rejects.toMatchObject({ code: 'AUTOMATION_BUSY' });
		expect(met.count).toBe(8);
		await expect(settle()).resolves.toEqual({ state: 'done' });
		await expect(settle()).rejects.toMatchObject({ code: 'AUTOMATION_CLAIM_LOST' });
	});

	it('P7-C2: a create that loses every slot is busy, not at the limit, and creates when sent again', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(17));
		await automations.create(ADA, WRITE, 0);
		const met = contended(store, AUTOMATION_LIMITS.perPerson);
		await expect(automations.create(ADA, WRITE, 1)).rejects.toMatchObject({
			code: 'AUTOMATION_BUSY',
		});
		expect(met.count).toBe(AUTOMATION_LIMITS.perPerson - 1);
		met.count = AUTOMATION_LIMITS.perPerson;
		await expect(automations.create(ADA, WRITE, 2)).resolves.toMatchObject({ owner: ADA });
	});

	it('P7-C2: a failing notice that loses every try is busy, and is recorded when sent again', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(18));
		const { id } = await automations.create(ADA, WRITE, 0);
		const state = (await store.get<AutomationStateV1>(
			AUTOMATION_STATE_TABLE,
			id
		)) as AutomationStateV1;
		await store.update(AUTOMATION_STATE_TABLE, id, {
			...state,
			disabledReason: 'failing',
		} as never);
		const notify = () =>
			automations.claimRound(ADA, { executor: 'exe_a', automations: [], notified: [id] }, 1);
		const met = contended(store, 4);
		await expect(notify()).rejects.toMatchObject({ code: 'AUTOMATION_BUSY' });
		expect(met.count).toBe(4);
		await expect(notify()).resolves.toEqual({ claims: [], failing: [] });
		expect((await automations.list(ADA))[0]?.failingNotified).toBe(true);
	});

	it('P7-C2: refuses a settle whose call is not the command its claim named', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(10));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store);
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		const end = (command: string) =>
			automations.settle(
				ADA,
				{
					executor: 'exe_a',
					run: claim?.run as string,
					state: 'done',
					call: { command, mode: 'act', outcome: 'ok' },
				},
				2
			);
		await expect(end('counter-remove')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
		await expect(end('counter-add')).resolves.toMatchObject({ state: 'done' });
	});

	it('P7-C2: restores a deleted record’s taint once, however many tabs undo its delete at once', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(13));
		const { id } = await automations.create(ADA, { ...WRITE, taintSources: ['artifact:a'] }, 0);
		await automations.remove(ADA, id, false, 1);
		const tabs = await Promise.allSettled([
			automations.create(ADA, { ...WRITE, restore: id }, 2),
			automations.create(ADA, { ...WRITE, restore: id }, 2),
		]);
		expect(tabs.filter((tab) => tab.status === 'fulfilled')).toHaveLength(1);
		expect(tabs.find((tab) => tab.status === 'rejected')).toMatchObject({
			reason: { code: 'AUTOMATION_NOT_FOUND' },
		});
		expect((await automations.list(ADA)).map((each) => each.taintSources)).toEqual([
			['artifact:a'],
		]);
	});

	it('P7-C2: makes a replayed create’s id from the call’s own random, the one it first made', async () => {
		const first = await createAutomationStore(new MemoryAdapter(), 'personal', seeded(11)).create(
			ADA,
			WRITE,
			0,
			seeded(40)
		);
		const replayed = await createAutomationStore(
			new MemoryAdapter(),
			'personal',
			seeded(12)
		).create(ADA, WRITE, 0, seeded(40));
		expect(replayed.id).toBe(first.id);
	});

	it('P7-C2: projects a run as RunV1 with the fixed values of its kind', () => {
		const run = projectAutomationRun({
			id: 'run_0123456789abcdef',
			workspace: 'personal',
			person: ADA,
			automation: 'aut_aaaaaaaaaaaaaaaaaaaa',
			seq: 4,
			event: 'evt_aaaaaaaaaaaaaaaaaaaa',
			executor: 'exe_a',
			state: 'done',
			leaseUntil: 9,
			scope: { workspace: 'personal', project: 'prj_1' },
			command: 'counter-add',
			call: { command: 'counter-add', mode: 'act', outcome: 'ok' },
			taintSources: ['artifact:art_aaaaaaaaaaaaaaaaaaaa'],
			startedAt: 1,
			updatedAt: 2,
			finishedAt: 2,
		});
		expect(run).toEqual({
			id: 'run_0123456789abcdef',
			kind: 'automation',
			state: 'done',
			actor: 'automation:aut_aaaaaaaaaaaaaaaaaaaa',
			person: ADA,
			session: '',
			turn: 0,
			scope: { workspace: 'personal', project: 'prj_1' },
			sharedProjects: [],
			budget: { calls: 1, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
			spent: { calls: 1, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
			calls: [{ command: 'counter-add', mode: 'act', outcome: 'ok' }],
			taintSources: ['artifact:art_aaaaaaaaaaaaaaaaaaaa'],
			startedAt: 1,
			updatedAt: 2,
			finishedAt: 2,
			automation: { id: 'aut_aaaaaaaaaaaaaaaaaaaa', event: 'evt_aaaaaaaaaaaaaaaaaaaa' },
		});
	});

	it('P7-C2 (#4711): enforces the 50-automation limit atomically across concurrent creates', async () => {
		const store = new MemoryAdapter();
		const a = createAutomationStore(store, 'personal', seeded(101));
		const b = createAutomationStore(store, 'personal', seeded(202));
		for (let i = 0; i < AUTOMATION_LIMITS.perPerson - 1; i++) await a.create(ADA, WRITE, i);
		const results = await Promise.allSettled([
			a.create(ADA, WRITE, 50),
			b.create(ADA, WRITE, 51),
			a.create(ADA, WRITE, 52),
		]);
		const ok = results.filter((r) => r.status === 'fulfilled');
		const rejected = results.filter((r) => r.status === 'rejected');
		expect(ok).toHaveLength(1);
		expect(rejected).toHaveLength(2);
		for (const r of rejected)
			expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'AUTOMATION_LIMIT' });
		expect(await a.list(ADA)).toHaveLength(AUTOMATION_LIMITS.perPerson);
	});

	it('P7-C2 (#4711): versions automation_state writes, records lastRun, and persists failingNotified', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(303));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 6);
		let now = 10;
		for (let i = 0; i < AUTOMATION_LIMITS.failures; i++) {
			const [claim] = (
				await automations.claimRound(ADA, { executor: 'exe_a', automations: [id] }, now)
			).claims;
			expect(claim).toBeDefined();
			const settled = await automations.settle(
				ADA,
				{
					executor: 'exe_a',
					run: claim?.run as string,
					state: 'failed',
					call: { command: 'counter-add', mode: 'act', outcome: 'error', code: 'COMMAND_FAILED' },
					errorCode: 'COMMAND_FAILED',
				},
				now + 5
			);
			if (i === AUTOMATION_LIMITS.failures - 1) expect(settled.disabled).toBe('failing');
			now += 10;
		}
		const [beforeNotify] = await automations.list(ADA);
		expect(beforeNotify?.disabledReason).toBe('failing');
		expect(beforeNotify?.failingNotified).toBeUndefined();
		expect(beforeNotify?.lastRun).toEqual({ state: 'failed', at: now - 5 });
		await automations.claimRound(
			ADA,
			{ executor: 'exe_a', automations: [], notified: [id] },
			now + 1
		);
		const [afterNotify] = await automations.list(ADA);
		expect(afterNotify?.failingNotified).toBe(true);
		const state = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect((state?.version ?? 0) > 0).toBe(true);
	});

	it('P7-C2 (#4711): rejects stale-version claim writes and retries settle after a concurrent state bump', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(404));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 2);
		// Pre-create the next version key so a stale-version claim conflicts and writes nothing.
		await store.create(AUTOMATION_STATE_VER_TABLE, {
			id: `${id}\u00001`,
			workspace: 'personal',
			owner: ADA,
		});
		const conflicted = await automations.claimRound(
			ADA,
			{ executor: 'exe_a', automations: [id] },
			10
		);
		expect(conflicted.claims).toEqual([]);
		expect((await store.list(AUTOMATION_RUN_TABLE)).data).toHaveLength(0);
		// Advance state.version to match the pre-created key, claim, then simulate a concurrent state bump before settle.
		const st0 = (await store.get<AutomationStateV1>(
			AUTOMATION_STATE_TABLE,
			id
		)) as AutomationStateV1;
		await store.update(AUTOMATION_STATE_TABLE, id, { ...st0, version: 1 } as never);
		const [claim] = (
			await automations.claimRound(ADA, { executor: 'exe_a', automations: [id] }, 20)
		).claims;
		expect(claim).toBeDefined();
		const st1 = (await store.get<AutomationStateV1>(
			AUTOMATION_STATE_TABLE,
			id
		)) as AutomationStateV1;
		// Concurrent writer bumps version by 1 (and moves cursor forward) while settle is about to write.
		await store.create(AUTOMATION_STATE_VER_TABLE, {
			id: `${id}\u0000${(st1.version ?? 0) + 1}`,
			workspace: 'personal',
			owner: ADA,
		});
		await store.update(AUTOMATION_STATE_TABLE, id, {
			...st1,
			version: (st1.version ?? 0) + 1,
			cursor: st1.cursor + 1,
		} as never);
		// Settle sees the updated version (or retries on conflict) and preserves the concurrent cursor advance.
		const settled = await automations.settle(
			ADA,
			{
				executor: 'exe_a',
				run: claim?.run as string,
				state: 'done',
				call: { command: 'counter-add', mode: 'act', outcome: 'ok' },
			},
			25
		);
		expect(settled.state).toBe('done');
		const after = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect(after?.cursor).toBe(st1.cursor + 1);
		expect(after?.lastRun).toEqual({ state: 'done', at: 25 });
	});

	it('P7-C2 (#5990): skips state writes on idle claim rounds, reads event head once per round, and still bumps version on real changes', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(5990));
		const ids: string[] = [];
		for (let i = 0; i < 5; i++) ids.push((await automations.create(ADA, WRITE, i)).id);

		let writes = 0;
		let headReads = 0;
		const origBatchTyped = store.batchTyped.bind(store);
		store.batchTyped = (async (...args: Parameters<typeof origBatchTyped>) => {
			writes++;
			return origBatchTyped(...args);
		}) as typeof store.batchTyped;
		const origGet = store.get.bind(store);
		store.get = (async (...args: Parameters<typeof origGet>) => {
			if (args[0] === 'app_event_head') headReads++;
			return origGet(...args);
		}) as typeof store.get;

		// 20 idle polls across 5 automations: 0 writes, 1 head read per round, versions untouched.
		for (let round = 0; round < 20; round++) {
			expect(
				await automations.claimRound(
					ADA,
					{ executor: 'exe_idle', automations: ids },
					1_000 + round * AUTOMATION_LIMITS.pollMs
				)
			).toEqual({ claims: [], failing: [] });
		}
		expect(writes).toBe(0);
		expect(headReads).toBe(20);
		expect((await store.list(AUTOMATION_STATE_VER_TABLE)).data).toHaveLength(0);
		for (const id of ids) {
			const state = await origGet<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
			expect(state?.version).toBe(0);
		}

		// Publishing an unrelated event advances every automation's cursor once, then subsequent polls are idle again.
		await publish(store, 1, { event: 'groceries.list-cleared' });
		writes = 0;
		headReads = 0;
		expect(
			await automations.claimRound(ADA, { executor: 'exe_idle', automations: ids }, 700_000)
		).toEqual({ claims: [], failing: [] });
		expect(writes).toBe(5);
		expect(headReads).toBe(1);
		writes = 0;
		headReads = 0;
		expect(
			await automations.claimRound(ADA, { executor: 'exe_idle', automations: ids }, 730_000)
		).toEqual({ claims: [], failing: [] });
		expect(writes).toBe(0);
		expect(headReads).toBe(1);

		// A matching event still claims and bumps state version so a concurrent create-undo delete notices it.
		const target = ids[0] as string;
		await publish(store, 1);
		let claimedRun: string | undefined;
		const origList = store.list.bind(store);
		let raced = false;
		store.list = (async (...args: Parameters<typeof origList>) => {
			if (args[0] === AUTOMATION_DELETED_TABLE && !raced) {
				raced = true;
				const round = await automations.claimRound(
					ADA,
					{ executor: 'exe_race', automations: [target] },
					760_000
				);
				expect(round.claims).toHaveLength(1);
				claimedRun = round.claims[0]?.run;
			}
			return origList(...args);
		}) as typeof store.list;
		await expect(automations.remove(ADA, target, true, 760_001)).rejects.toMatchObject({
			code: 'VALIDATION_ERROR',
		});
		store.list = origList;

		// After settling that run, `open` is cleared and subsequent idle polls perform 0 writes.
		await automations.settle(
			ADA,
			{ executor: 'exe_race', run: claimedRun as string, state: 'done', call: null },
			760_002
		);
		const settledState = await origGet<AutomationStateV1>(AUTOMATION_STATE_TABLE, target);
		expect(settledState?.open).toBeUndefined();
		writes = 0;
		headReads = 0;
		expect(
			await automations.claimRound(ADA, { executor: 'exe_idle', automations: [target] }, 760_003)
		).toEqual({ claims: [], failing: [] });
		expect(writes).toBe(0);
		expect(headReads).toBe(1);

		// Clearing a stale open pointer whose run already ended persists even with no newer events.
		await store.create(AUTOMATION_RUN_END_TABLE, {
			id: 'run_0000000000000001',
			person: ADA,
			state: 'done',
		});
		await store.update(AUTOMATION_STATE_TABLE, target, {
			...settledState,
			open: { run: 'run_0000000000000001', seq: settledState?.cursor ?? 0, leaseUntil: 999_999 },
		} as never);
		writes = 0;
		await automations.claimRound(ADA, { executor: 'exe_idle', automations: [target] }, 760_004);
		expect(writes).toBe(1);
		const cleared = await origGet<AutomationStateV1>(AUTOMATION_STATE_TABLE, target);
		expect(cleared?.open).toBeUndefined();
	});

	it('P7-C2 (#5990): does not perform a second state write after interrupting a lapsed run when no newer events exist', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(5991));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 1);
		const [claim] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		expect(claim).toBeDefined();
		const versionBefore =
			(await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id))?.version ?? 0;

		let writes = 0;
		const origBatchTyped = store.batchTyped.bind(store);
		store.batchTyped = (async (...args: Parameters<typeof origBatchTyped>) => {
			writes++;
			return origBatchTyped(...args);
		}) as typeof store.batchTyped;

		const later = 1 + AUTOMATION_LIMITS.leaseMs + 1;
		expect(
			await automations.claimRound(ADA, { executor: 'exe_b', automations: [id] }, later)
		).toEqual({ claims: [], failing: [] });
		expect(writes).toBe(1);
		const after = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect(after?.version).toBe(versionBefore + 1);
		expect(after?.open).toBeUndefined();
		expect(after?.failures).toBe(1);
	});

	it('P7-C2 (#5990): clears a stale open pointer whose run and end rows were pruned without counting a failure', async () => {
		const store = new MemoryAdapter();
		const automations = createAutomationStore(store, 'personal', seeded(5992));
		const { id } = await automations.create(ADA, WRITE, 0);
		await publish(store, 1);
		const [first] = await automations.claim(ADA, { executor: 'exe_a', automations: [id] }, 1);
		await automations.settle(
			ADA,
			{ executor: 'exe_a', run: first?.run as string, state: 'done', call: null },
			2
		);
		// Simulate an existing pre-fix store whose merging `put` left `open` on state after retention pruned both run rows.
		const st = (await store.get<AutomationStateV1>(
			AUTOMATION_STATE_TABLE,
			id
		)) as AutomationStateV1;
		await store.remove(AUTOMATION_RUN_TABLE, first?.run as string);
		await store.remove(AUTOMATION_RUN_END_TABLE, first?.run as string);
		await store.update(AUTOMATION_STATE_TABLE, id, {
			...st,
			open: { run: first?.run as string, seq: 1, leaseUntil: 1 + AUTOMATION_LIMITS.leaseMs },
		} as never);

		const later = 1 + AUTOMATION_LIMITS.leaseMs + 1;
		await publish(store, 1);
		const round = await automations.claimRound(
			ADA,
			{ executor: 'exe_b', automations: [id] },
			later
		);
		expect(round.failing).toEqual([]);
		expect(round.claims).toHaveLength(1);
		const after = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, id);
		expect(after?.failures).toBe(0);
		expect(after?.disabledReason).toBeUndefined();
		expect(after?.open?.run).toBe(round.claims[0]?.run);
	});
});
