/**
 * P7-C2 on the hosted lane (phase 7 specification, 13.2; T15, T19; step 16): one server kernel and a browser per person
 * (`scenarios/team-harness.ts`). A publish lands in the server's `app_event` stream, no longer
 * `EVENT_STREAM_UNAVAILABLE`; the browser's executor claims and settles there; a run's own publish triggers nothing;
 * and the server answers each person's records, claims and runs from that person's own, whatever the browser says.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { P7_MEMBER, P7_OWNER, P7_SEEDS, type SeededDraftV1 } from '../../scenarios/p7-drafts.js';
import { createTeamHarness, seedDraft, type TeamHarnessV1 } from '../../scenarios/team-harness.js';
import { whenAutomationsIdle } from './automation-commands.js';
import { AUTOMATION_RUN_TABLE, AUTOMATION_TABLE } from './records.js';

const ADA = P7_OWNER;
const BEA = P7_MEMBER;

const harnesses: TeamHarnessV1[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.dispose();
});

/** `p7-events`' Groceries, offering its own `groceries-item-add` as an action (13.2's `ui.automations.actions`). */
function selfActing(): SeededDraftV1 {
	const draft = P7_SEEDS['p7-events']?.drafts[0] as SeededDraftV1;
	return {
		...draft,
		files: {
			...draft.files,
			'loam-app.toml': `${draft.files['loam-app.toml']}\n[ui.automations]\nactions = ["groceries-item-add"]\n`,
		},
	};
}

const outcome = (result: CommandResult): string =>
	result.success ? 'ok' : String(result.error?.code);

describe('P7-C2: automations on the hosted lane (13.2)', () => {
	it('P7-C2 (T15, T19): runs a published event once on the server’s stream, never its own run’s event, and keeps each person’s records apart', async () => {
		const harness = await createTeamHarness([
			{ id: ADA, role: 'owner' },
			{ id: BEA, role: 'member' },
		]);
		harnesses.push(harness);
		const ada = await harness.browser(ADA);
		await seedDraft(ada, selfActing(), true);
		const kernel = ada.parts.kernel;

		// A run is at `act` only (13.2): the workspace's general row, as the server names no installed artifact's command.
		const row = await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
		expect(row.success, JSON.stringify(row.error)).toBe(true);
		const made = await kernel.call<{ automation: { id: string } }>('automation-create', {
			title: 'Add bread with milk',
			trigger: { event: 'groceries.item-added' },
			action: { command: 'groceries-item-add', inputMapping: { name: { value: 'Bread' } } },
		});
		expect(made.success, JSON.stringify(made.error)).toBe(true);
		const id = made.data?.automation.id as string;
		// The record is the server's: the browser keeps none.
		expect((await harness.server.store.list(AUTOMATION_TABLE)).data).toHaveLength(1);
		expect((await ada.store.list(AUTOMATION_TABLE)).data).toHaveLength(0);

		const added = await kernel.call<{ event: string }>('groceries-item-add', { name: 'Milk' });
		expect(added.success, JSON.stringify(added.error)).toBe(true);
		expect(added.data?.event).toMatch(/^evt_/);
		await whenAutomationsIdle();
		// The run's own `item-added` (Bread) carries its cause, so nothing chains: two events, one run.
		const events = (
			await harness.server.store.list<{ payload: unknown; cause?: string }>('app_event')
		).data;
		expect(events.map((each) => [each.payload, each.cause])).toEqual([
			[{ name: 'Milk' }, undefined],
			[{ name: 'Bread' }, `automation:${id}`],
		]);
		expect((await ada.store.list('app_event')).data).toEqual([]);
		const runs = (
			await harness.server.store.list<{ state: string; person: string }>(AUTOMATION_RUN_TABLE)
		).data;
		expect(runs.map((run) => [run.state, run.person])).toEqual([['done', ADA]]);
		const listed = await kernel.call<{ runs: Array<{ actor: string; state: string }> }>(
			'run-list',
			{
				kind: 'automation',
			}
		);
		expect(listed.data?.runs).toMatchObject([{ actor: `automation:${id}`, state: 'done' }]);

		// Bea's are her own, whatever she sends: no record, no claim of Ada's events, no run, no delete.
		expect(outcome(await harness.server.call(BEA, 'automation-list', {}))).toBe('ok');
		expect((await harness.server.call(BEA, 'automation-list', {})).data).toEqual({
			automations: [],
		});
		const claimed = await harness.server.call(BEA, 'automation-claim', {
			executor: 'exe_bea',
			automations: [id],
		});
		expect(claimed.data).toEqual({ claims: [], failing: [] });
		expect((await harness.server.call(BEA, 'automation-run-list', {})).data).toEqual({ runs: [] });
		expect(outcome(await harness.server.call(BEA, 'automation-delete', { automation: id }))).toBe(
			'AUTOMATION_NOT_FOUND'
		);
	});

	it('P7-C2: refuses a settle it cannot read, before it writes a run’s one end', async () => {
		const harness = await createTeamHarness([{ id: ADA, role: 'owner' }]);
		harnesses.push(harness);
		const settle = (input: Record<string, unknown>) =>
			harness.server.call(ADA, 'automation-settle', {
				executor: 'exe_ada',
				run: 'run_0000000000000000',
				...input,
			});
		expect(outcome(await settle({ state: 'running', call: null }))).toBe('VALIDATION_ERROR');
		expect(
			outcome(await settle({ state: 'done', call: { command: 'x', outcome: 'ok', extra: 1 } }))
		).toBe('VALIDATION_ERROR');
		expect(outcome(await settle({ state: 'done', call: null }))).toBe('VALIDATION_ERROR');
		// A contradictory end: a done run with an error, a failed one with no code or an ok call.
		const ok = { command: 'x', mode: 'act', outcome: 'ok' };
		const error = { command: 'x', mode: 'act', outcome: 'error', code: 'COMMAND_FAILED' };
		for (const input of [
			{ state: 'done', call: error },
			{ state: 'done', call: ok, errorCode: 'COMMAND_FAILED' },
			{ state: 'failed', call: null },
			{ state: 'failed', call: ok, errorCode: 'COMMAND_FAILED' },
			{ state: 'failed', call: { ...error, code: undefined }, errorCode: 'COMMAND_FAILED' },
		])
			expect(outcome(await settle(input))).toBe('VALIDATION_ERROR');
	});

	it('P7-C2 (#4711): two browsers on the hosted lane run each event once', async () => {
		const harness = await createTeamHarness([{ id: ADA, role: 'owner' }]);
		harnesses.push(harness);
		const b1 = await harness.browser(ADA);
		await seedDraft(b1, selfActing(), true);
		const k1 = b1.parts.kernel;
		expect((await k1.call('autonomy-set', { level: 'workspace', mode: 'act' })).success).toBe(true);
		const made = await k1.call<{ automation: { id: string } }>('automation-create', {
			trigger: { event: 'groceries.item-added' },
			action: { command: 'groceries-item-add', inputMapping: { name: { value: 'Echo' } } },
		});
		expect(made.success, JSON.stringify(made.error)).toBe(true);
		const id = made.data?.automation.id as string;
		// Start a second browser for Ada on the same hosted lane.
		const b2 = await harness.browser(ADA);
		await seedDraft(b2, selfActing(), true);
		await k1.call('groceries-item-add', { name: 'Bread' });
		await whenAutomationsIdle();
		const listed = await k1.call<{ runs: Array<{ actor: string; state: string }> }>('run-list', {
			kind: 'automation',
		});
		expect(listed.data?.runs).toHaveLength(1);
		expect(listed.data?.runs[0]).toMatchObject({ actor: `automation:${id}`, state: 'done' });
	});
});
