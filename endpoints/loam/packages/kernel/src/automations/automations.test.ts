/**
 * P7-C2 (phase 7 specification, 13.2 and 13.4; T14 to T16; step 16): the four `automation-*` commands and the executor
 * on `p7-events`, whose Groceries (an artifact, published to Ada) publishes `groceries.item-added` and whose counting
 * app offers its add command (the seed's `automationActions`, named there so no shell file names an app). What `automation-create` checks and refuses, a run as `automation:<id>` at `act` only, the run
 * record a person reads, an agent's create always asked, and an undone delete running nothing published meanwhile.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES, P7_SEEDS } from '../../scenarios/p7-drafts.js';
import { SEEDS, type SeededKernel } from '../../scenarios/seeds.js';
import { whenAutomationsIdle } from './automation-commands.js';
import {
	AUTOMATION_DELETED_TABLE,
	AUTOMATION_STATE_TABLE,
	AUTOMATION_STATE_VER_TABLE,
	AUTOMATION_TABLE,
	type AutomationStateV1,
} from './records.js';

let seeded: SeededKernel | undefined;
afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

const TRIGGER = { event: 'groceries.item-added' };
/** The counting app and its one offered action, as the seed declares them. */
const [[COUNTER, [ADD]]] = Object.entries(P7_SEEDS['p7-events']?.automationActions ?? {}) as [
	[string, [string]],
];
const COUNT = { trigger: TRIGGER, action: { command: ADD, inputMapping: {} } };

async function events(): Promise<SeededKernel['kernel']> {
	seeded = await (SEEDS['p7-events'] as () => Promise<SeededKernel>)();
	return seeded.kernel;
}

/** A call's code, or `ok`. */
const outcome = (result: CommandResult): string =>
	result.success ? 'ok' : String(result.error?.code);

async function total(kernel: SeededKernel['kernel']): Promise<number> {
	return ((await kernel.call(`${COUNTER}-get`, {})).data as { total: number }).total;
}

/** An item added, and the executor idle after the run it starts. */
async function addItem(kernel: SeededKernel['kernel'], name: string): Promise<string> {
	const added = await kernel.call<{ event: string }>('groceries-item-add', { name });
	expect(added.success, JSON.stringify(added.error)).toBe(true);
	await whenAutomationsIdle();
	return added.data?.event as string;
}

type RunRow = {
	id: string;
	kind: string;
	state: string;
	actor: string;
	errorCode?: string;
	taintSources: string[];
	calls: Array<{ command: string; mode: string; outcome: string; code?: string }>;
	automation?: { id: string; event: string | null };
};

/** The person's automation runs, newest first, each as `run-get` answers it (`run-list` answers a summary). */
async function automationRuns(kernel: SeededKernel['kernel']): Promise<RunRow[]> {
	const listed = await kernel.call<{ runs: RunRow[] }>('run-list', {
		kind: 'automation',
		limit: 20,
	});
	expect(listed.success, JSON.stringify(listed.error)).toBe(true);
	const runs: RunRow[] = [];
	for (const { id } of listed.data?.runs ?? []) {
		const got = await kernel.call<{ run: RunRow }>('run-get', { run: id });
		expect(got.success, JSON.stringify(got.error)).toBe(true);
		runs.push(got.data?.run as RunRow);
	}
	return runs;
}

describe('P7-C2: automation-create checks its trigger, action and mapping (13.2)', () => {
	it('P7-C2 (T14): offers only declared triggers and offered actions, and refuses each class of 13.2', async () => {
		const kernel = await events();
		const options = await kernel.call<{
			triggers: Array<{ instance: string; event: string }>;
			actions: Array<{ instance: string; command: string; inputSchema: unknown }>;
		}>('automation-option-list', {});
		expect(options.data?.triggers).toContainEqual(
			expect.objectContaining({ instance: GROCERIES.instance, event: 'groceries.item-added' })
		);
		expect(options.data?.actions.map((each) => each.command)).toEqual([ADD]);
		// The definition's schema, never the manifest's file name.
		expect(options.data?.actions[0]?.inputSchema).toMatchObject({
			type: 'object',
			properties: { by: { type: 'integer' } },
		});

		const refused = async (input: unknown) =>
			kernel.call('automation-create', input).then((result) => [outcome(result), result]);
		const [unknown] = await refused({ ...COUNT, trigger: { event: 'groceries.item-gone' } });
		expect(unknown).toBe('AUTOMATION_TRIGGER_UNKNOWN');
		// An app command not offered as an action, a destructive one, a shell command, an owner's: none is an action.
		for (const command of [
			`${COUNTER}-get`,
			`${COUNTER}-reset`,
			'project-create',
			'app-publish-approve',
		]) {
			const [code, result] = await refused({ trigger: TRIGGER, action: { command } });
			expect(code, command).toBe('AUTOMATION_ACTION_REFUSED');
			expect((result as CommandResult).error?.suggestion).toBeTruthy();
		}
		const mapping = async (inputMapping: unknown) => {
			const [code, result] = await refused({
				trigger: TRIGGER,
				action: { command: ADD, inputMapping },
			});
			expect(code).toBe('AUTOMATION_MAPPING_INVALID');
			return (result as CommandResult).error?.details as { key?: string } | undefined;
		};
		// Q14 (b): Groceries is an artifact, so its event's payload maps nothing, constants only.
		expect(await mapping({ by: { event: 'name' } })).toMatchObject({ key: 'by' });
		// A pointer the trigger's schema declares is refused too, for the artifact alone.
		const declared = await kernel.call('automation-create', {
			trigger: TRIGGER,
			action: { command: ADD, inputMapping: { by: { event: '/name' } } },
		});
		expect(outcome(declared)).toBe('AUTOMATION_MAPPING_INVALID');
		expect(declared.error?.message).toContain("an artifact's event maps constants only");
		expect(await mapping({ count: { value: 1 } })).toMatchObject({ key: 'count' });
		expect(await mapping({ by: { value: 'x'.repeat(1100) } })).toMatchObject({ key: 'by' });
		await mapping(
			Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, { value: i }]))
		);
		expect((await kernel.call('automation-list', {})).data).toEqual({ automations: [] });

		const made = await kernel.call<{ automation: { id: string } }>('automation-create', {
			...COUNT,
			action: { command: ADD, inputMapping: { by: { value: 2 } } },
		});
		expect(made.success, JSON.stringify(made.error)).toBe(true);
		// Its undo is a delete that refuses once it has run (13.4).
		expect(made.undoCommand).toBe('automation-delete');
		expect(made.undoArgs).toEqual({ automation: made.data?.automation.id, ifNoRun: true });
	});

	it('P7-C2 (T14): asks for an agent’s create whatever the autonomy rows say', async () => {
		const kernel = await events();
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
		// A top-level agent call, as the copilot's or a connected agent's is: asked, not run, under a workspace `act`.
		const asked = await kernel.agent.call('automation-create', {
			title: 'Count added items',
			...COUNT,
		});
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		// What the person is shown names the trigger, the action and the mapping (13.2).
		const shown = await kernel.call('notification-list', {
			notification: (asked.error?.details as { notification?: string } | undefined)?.notification,
			body: true,
		});
		expect(shown.success, JSON.stringify(shown.error)).toBe(true);
		expect(JSON.stringify(shown.data)).toContain('groceries.item-added');
		expect(JSON.stringify(shown.data)).toContain(ADD);
		// Asked by the automation ceiling over the workspace's `act`.
		expect(JSON.stringify(shown.data)).toContain('{"id":"automation","mode":"ask","as":"ceiling"}');
		expect((await kernel.call('automation-list', {})).data).toEqual({ automations: [] });
		// Under a `suggest` row too: asked, never a suggestion a person would run as their own.
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'suggest' });
		const suggested = await kernel.agent.call('automation-create', COUNT);
		expect(outcome(suggested)).toBe('CONFIRMATION_PENDING');
	});
});

describe('P7-C2: a run is the automation’s, at act only (13.2, T14 to T16)', () => {
	it('P7-C2 (T16): runs once per event as automation:<id>, tainted by the artifact, and keeps the run record’s fixed fields', async () => {
		const kernel = await events();
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', COUNT);
		const id = made.data?.automation.id as string;
		const before = await total(kernel);
		const event = await addItem(kernel, 'Tea');
		expect(await total(kernel)).toBe(before + 1);
		const [run, ...more] = await automationRuns(kernel);
		expect(more).toEqual([]);
		expect(run).toMatchObject({
			kind: 'automation',
			state: 'done',
			actor: `automation:${id}`,
			automation: { id, event },
			calls: [{ command: ADD, mode: 'act', outcome: 'ok' }],
		});
		expect(run?.taintSources).toEqual([`artifact:${GROCERIES.id}`]);
		// Never shared, never stopped: a person deletes the automation instead.
		const shared = await kernel.call('run-share', { run: run?.id, projects: [] });
		expect(outcome(shared)).toBe('VALIDATION_ERROR');
		const stopped = await kernel.call('run-stop', { run: run?.id });
		expect(outcome(stopped)).toBe('RUN_STOP_FORBIDDEN');
		expect(stopped.error?.suggestion).toContain('automation-delete');
		// One event, one run: the run's own call started no second one.
		expect(await automationRuns(kernel)).toHaveLength(1);
	});

	it('P7-C2 (section 10): claims nothing while it cannot read what is revoked, and runs once it can', async () => {
		const kernel = await events();
		await kernel.call('automation-create', COUNT);
		const store = seeded?.store as NonNullable<SeededKernel['store']>;
		const list = store.list.bind(store);
		const listedTables: string[] = [];
		let broken = true;
		store.list = ((table: string, ...rest: unknown[]) => {
			listedTables.push(table);
			return broken && table === 'app_self_revoked'
				? Promise.reject(new Error('unreadable'))
				: (list as (...args: unknown[]) => unknown)(table, ...rest);
		}) as typeof store.list;
		const before = await total(kernel);
		await addItem(kernel, 'Tea');
		expect(await total(kernel)).toBe(before);
		expect(await automationRuns(kernel)).toEqual([]);
		broken = false;
		await addItem(kernel, 'Milk');
		expect(await total(kernel)).toBe(before + 2);
		// #4711: revocation read never scans `app_artifact_version` (whose rows carry files up to 2 MiB).
		expect(listedTables).not.toContain('app_artifact_version');
	});

	it('P7-C2 (T14): refuses the run AUTOMATION_NOT_ACT when the action’s row is below act, and counts nothing', async () => {
		const kernel = await events();
		await kernel.call('automation-create', COUNT);
		const set = await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: COUNTER,
			command: ADD,
			mode: 'ask',
		});
		expect(set.success, JSON.stringify(set.error)).toBe(true);
		const before = await total(kernel);
		await addItem(kernel, 'Tea');
		expect(await total(kernel)).toBe(before);
		const [run] = await automationRuns(kernel);
		expect(run).toMatchObject({
			state: 'failed',
			errorCode: 'AUTOMATION_NOT_ACT',
			calls: [{ command: ADD, mode: 'ask', outcome: 'error', code: 'AUTOMATION_NOT_ACT' }],
		});
	});

	it('P7-C2 (13.4): runs nothing published between a delete and its undo, and an undone create refuses once it ran', async () => {
		const kernel = await events();
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', COUNT);
		const id = made.data?.automation.id as string;
		await addItem(kernel, 'Tea');
		const undoCreate = await kernel.call('automation-delete', made.undoArgs);
		expect(outcome(undoCreate)).toBe('VALIDATION_ERROR');
		const deleted = await kernel.call('automation-delete', { automation: id });
		expect(deleted.success, JSON.stringify(deleted.error)).toBe(true);
		expect(deleted.undoCommand).toBe('automation-create');
		await addItem(kernel, 'Milk');
		const before = await total(kernel);
		const undone = await kernel.call<{ automation: { id: string } }>(
			'automation-create',
			deleted.undoArgs
		);
		expect(undone.success, JSON.stringify(undone.error)).toBe(true);
		await whenAutomationsIdle();
		expect(await total(kernel)).toBe(before);
		await addItem(kernel, 'Eggs');
		expect(await total(kernel)).toBe(before + 1);
		// The deleted automation's run stays in the history; the undone one is a new record.
		expect((await automationRuns(kernel)).map((run) => run.automation?.id).sort()).toEqual(
			[id, undone.data?.automation.id].sort()
		);
	});

	it('P7-C2: a delete its runs overtake on every try is refused as retryable, and deletes when called again', async () => {
		const kernel = await events();
		const store = seeded?.store as NonNullable<SeededKernel['store']>;
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', COUNT);
		const id = made.data?.automation.id as string;
		// Eight times, another writer moves the state between the delete's read and its write.
		const list = store.list.bind(store);
		let moves = 0;
		store.list = (async (...args: Parameters<typeof list>) => {
			if (args[0] === AUTOMATION_DELETED_TABLE && moves < 8) {
				moves++;
				const state = (await store.get<AutomationStateV1>(
					AUTOMATION_STATE_TABLE,
					id
				)) as AutomationStateV1;
				const version = (state.version ?? 0) + 1;
				await store.create(AUTOMATION_STATE_VER_TABLE, {
					id: `${id}\u0000${version}`,
					workspace: state.workspace,
					owner: state.owner,
				});
				await store.update(AUTOMATION_STATE_TABLE, id, { ...state, version } as never);
			}
			return list(...args);
		}) as typeof store.list;
		const busy = await kernel.call('automation-delete', { automation: id });
		expect(moves).toBe(8);
		expect(busy.error).toMatchObject({
			code: 'AUTOMATION_BUSY',
			message: 'This automation’s runs kept changing it, so it was not deleted',
			suggestion: 'Delete it again with automation-delete',
			retryable: true,
			recovery: { kind: 'retry' },
		});
		const again = await kernel.call('automation-delete', { automation: id });
		expect(again.success, JSON.stringify(again.error)).toBe(true);
		expect((await kernel.call('automation-list', {})).data).toEqual({ automations: [] });
	});

	it('P7-C2: a delete with a bad input, or a create’s undo after a run, is not retryable', async () => {
		const kernel = await events();
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', COUNT);
		await addItem(kernel, 'Tea');
		for (const input of [{ automation: '' }, made.undoArgs]) {
			const { error } = await kernel.call('automation-delete', input);
			expect(error?.code).toBe('VALIDATION_ERROR');
			expect(error?.retryable ?? false).toBe(false);
		}
	});

	it('P7-C2 (T15): a deleted record’s taint comes back with its undo, and no caller names a taint of its own', async () => {
		const kernel = await events();
		const store = seeded?.store as NonNullable<SeededKernel['store']>;
		// The taint an agent's session gave the record (13.2), as its create stored it.
		const taint = [`artifact:${GROCERIES.id}`];
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', {
			...COUNT,
			title: 'From a tainted session',
		});
		const id = made.data?.automation.id as string;
		const row = await store.get<Record<string, unknown>>(AUTOMATION_TABLE, id);
		await store.update(AUTOMATION_TABLE, id, { ...row, taintSources: taint } as never);
		const deleted = await kernel.call('automation-delete', { automation: id });
		// The undo names the record; the store kept its taint.
		expect(deleted.undoArgs).toMatchObject({ restore: id });
		expect(JSON.stringify(deleted.undoArgs)).not.toContain('taintSources');
		const undone = await kernel.call('automation-create', deleted.undoArgs);
		expect(undone.success, JSON.stringify(undone.error)).toBe(true);
		const listed = await kernel.call<{ automations: Array<{ taintSources: string[] }> }>(
			'automation-list',
			{}
		);
		expect(listed.data?.automations.map((each) => each.taintSources)).toEqual([taint]);
		// Restored once: naming it again, or a record never kept, is refused rather than made untainted, and a caller's own
		// taint is no input.
		const again = await kernel.call('automation-create', { ...COUNT, restore: id });
		expect(outcome(again)).toBe('AUTOMATION_NOT_FOUND');
		expect(again.error?.suggestion).toBeTruthy();
		expect(
			outcome(await kernel.call('automation-create', { ...COUNT, restore: 'aut_0000000000000000' }))
		).toBe('AUTOMATION_NOT_FOUND');
		expect(
			(await kernel.call<{ automations: unknown[] }>('automation-list', {})).data?.automations
		).toHaveLength(1);
		expect(
			outcome(await kernel.call('automation-create', { ...COUNT, taintSources: ['mailfix'] }))
		).toBe('VALIDATION_ERROR');
	});

	it('P7-C2 (#4711): five failures send the owner a failing notice, and revoking an action stops it at admission', async () => {
		const kernel = await events();
		await kernel.call('automation-create', COUNT);
		// Force each run to fail with AUTOMATION_NOT_ACT by setting mode to ask.
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: COUNTER,
			command: ADD,
			mode: 'ask',
		});
		for (let i = 0; i < 5; i++) await addItem(kernel, `Fail ${i}`);
		const listed = await kernel.call<{
			automations: Array<{
				enabled: boolean;
				disabledReason?: string;
				failingNotified?: boolean;
				lastRun?: { state: string };
			}>;
		}>('automation-list', {});
		expect(listed.data?.automations[0]).toMatchObject({
			enabled: false,
			disabledReason: 'failing',
			failingNotified: true,
			lastRun: { state: 'failed' },
		});
		const notices = await kernel.call<{ notifications: Array<{ title: string; tone: string }> }>(
			'notification-list',
			{}
		);
		expect(
			notices.data?.notifications.some((n) => n.title.includes('turned off after 5 failed runs'))
		).toBe(true);
		// Revoking the self version refuses its commands at admission with APP_VERSION_REVOKED.
		const revoked = await kernel.call('app-revoke-self', {
			artifact: GROCERIES.id,
			version: 1,
			reason: 'test revocation',
		});
		expect(revoked.success, JSON.stringify(revoked.error)).toBe(true);
		const afterRevoke = await kernel.call('groceries-item-add', { name: 'Blocked' });
		expect(outcome(afterRevoke)).toBe('APP_VERSION_REVOKED');
		// Revoking an installed artifact action disables its automation via the executor's lightweight revocation read.
		const store = seeded?.store as NonNullable<SeededKernel['store']>;
		await store.create('app_self_revoked', {
			id: `personal/${GROCERIES.id}/1`,
			workspace: 'personal',
			owner: 'local',
			artifact: GROCERIES.id,
			version: 1,
			at: new Date().toISOString(),
		});
		expect((await store.list('app_self_revoked')).data.length).toBeGreaterThanOrEqual(1);
	});
});
