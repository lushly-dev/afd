/**
 * P7-C2 (phase 7 specification, 13.2's run record): an automation's run is its owner's alone. A scoped agent member
 * (`agt_*`) acting for the owner never reads it, in `run-list` or `run-get`, as it never reads the owner's other runs.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import {
	ADA,
	AGT_ID,
	createHarness,
	makeAgentMember,
	providerIdentity,
} from '../copilot/fixtures/runs-hardening.js';
import {
	AUTOMATION_RUN_TABLE,
	AUTOMATION_RUNS_HEAD_TABLE,
	type AutomationRunRowV1,
} from './records.js';

const RUN = 'run_00000000000000a1';

describe('P7-C2: who reads an automation’s run', () => {
	it('lists and gets it for its owner, never for a scoped agent member acting for them', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'ada@example.com',
			agents: [makeAgentMember(['prj_shared'], { name: 'Shared Auditor' })],
			scripts: {},
		});
		const scope = { workspace: 'personal', project: 'prj_shared' };
		const row: AutomationRunRowV1 = {
			id: RUN,
			workspace: 'personal',
			person: ADA,
			automation: 'aut_00000000000000a1',
			seq: 1,
			event: 'evt_00000000000000a1',
			executor: 'exe_00000000000000a1',
			state: 'done',
			leaseUntil: 2,
			scope,
			command: 'counter-increment',
			taintSources: [],
			startedAt: 1,
			updatedAt: 2,
			finishedAt: 2,
		};
		await h.store.create(AUTOMATION_RUN_TABLE, row as never);
		await h.store.create(AUTOMATION_RUNS_HEAD_TABLE, {
			id: `personal\u0000${ADA}`,
			workspace: 'personal',
			person: ADA,
			runs: [RUN],
		} as never);
		const ids = (result: CommandResult) =>
			((result.data as { runs?: Array<{ id: string }> } | undefined)?.runs ?? []).map(
				(each) => each.id
			);
		expect(ids(await h.kernel.call('run-list', { kind: 'automation' }, { scope }))).toEqual([RUN]);
		const agent = {
			actor: { kind: 'agent' as const, id: AGT_ID, onBehalfOf: ADA },
			scope,
		};
		const listed = await h.parts.registries.agent.execute('run-list', {}, agent);
		expect(listed.success).toBe(true);
		expect(ids(listed)).not.toContain(RUN);
		expect(
			(await h.parts.registries.agent.execute('run-get', { run: RUN }, agent)).error?.code
		).toBe('RUN_NOT_FOUND');
	});
});
