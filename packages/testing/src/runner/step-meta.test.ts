/**
 * A step's `meta`: the `_meta` values sent with its call (#3198), such as an idempotency key.
 */

import type { CommandContext, CommandResult, Recovery } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import type { Scenario, Step } from '../types/scenario.js';
import {
	type CommandHandler,
	InProcessExecutor,
	ScenarioExecutor,
	validateScenario,
} from './executor.js';
import { evaluateStep, runScenario } from './scenario-runner.js';

const KEY = 'dev.afd/idempotencyKey';

interface Call {
	command: string;
	meta: Record<string, unknown> | undefined;
	key: unknown;
}

function scenarioOf(steps: Step[]): Scenario {
	return { name: 'Meta', description: 'Step meta', job: 'step-meta', tags: [], steps };
}

/** Records each call's `meta` argument and `context.idempotencyKey`; `answer` decides results. */
function recording(
	answer: (command: string, index: number) => CommandResult<unknown> = () => ({
		success: true,
		data: { key: 'from-data' },
	})
) {
	const calls: Call[] = [];
	const handler: CommandHandler = async (command, _input, context?: CommandContext, meta?) => {
		calls.push({ command, meta, key: context?.idempotencyKey });
		return answer(command, calls.length - 1);
	};
	return { handler, calls };
}

describe('step meta', () => {
	it('hands a step its meta and the idempotency key on the context, and no other step', async () => {
		const { handler, calls } = recording();
		const result = await new InProcessExecutor({ handler }).execute(
			scenarioOf([
				{
					command: 'todo-create',
					meta: { [KEY]: 'k1', 'x.test/other': 2 },
					expect: { success: true },
				},
				{ command: 'todo-list', expect: { success: true } },
			])
		);
		expect(result.outcome).toBe('pass');
		expect(calls).toEqual([
			{ command: 'todo-create', meta: { [KEY]: 'k1', 'x.test/other': 2 }, key: 'k1' },
			{ command: 'todo-list', meta: undefined, key: undefined },
		]);
	});

	it('resolves step references in meta', async () => {
		const { handler, calls } = recording();
		const result = await new InProcessExecutor({ handler }).execute(
			scenarioOf([
				{ command: 'key-make', expect: { success: true } },
				{
					command: 'todo-create',
					meta: { [KEY]: '${{ steps[0].data.key }}' },
					expect: { success: true },
				},
			])
		);
		expect(result.outcome).toBe('pass');
		expect(calls[1]).toEqual({
			command: 'todo-create',
			meta: { [KEY]: 'from-data' },
			key: 'from-data',
		});
	});

	it('copies meta per call, so a handler that changes it cannot change the next call', async () => {
		const seen: unknown[] = [];
		const handler: CommandHandler = async (_command, _input, _context, meta) => {
			seen.push(structuredClone(meta));
			if (meta) meta[KEY] = 'changed';
			return { success: true, data: {} };
		};
		const step: Step = { command: 'todo-create', meta: { [KEY]: 'k1' }, expect: { success: true } };
		await new InProcessExecutor({ handler }).execute(scenarioOf([step, step]));
		expect(seen).toEqual([{ [KEY]: 'k1' }, { [KEY]: 'k1' }]);
		expect(step.meta).toEqual({ [KEY]: 'k1' });
	});

	it('repeats a refused call with its meta, but sends none to a different call', async () => {
		const meta = { [KEY]: 'k1', 'x.test/trace': 't1' };
		const refusal = (recovery: Recovery): CommandResult<unknown> => ({
			success: false,
			error: { code: 'BUSY', message: 'Busy', suggestion: 'Follow the recovery', recovery },
		});
		const follow = async (recovery: Recovery) => {
			const { handler, calls } = recording((_command, index) =>
				index === 0 ? refusal(recovery) : { success: true, data: {} }
			);
			const result = await new InProcessExecutor({ handler }).execute(
				scenarioOf([
					{
						command: 'todo-create',
						input: { title: 'Thin the carrots' },
						meta,
						expect: { success: false, error: { code: 'BUSY' } },
						follow: {},
					},
				])
			);
			expect(result.outcome).toBe('pass');
			return calls.map(({ command, meta: sent, key }) => [command, sent, key]);
		};
		expect(await follow({ kind: 'retry' })).toEqual([
			['todo-create', meta, 'k1'],
			['todo-create', meta, 'k1'],
		]);
		expect(await follow({ kind: 'call', command: 'todo-list', thenRetry: true })).toEqual([
			['todo-create', meta, 'k1'],
			['todo-list', undefined, undefined],
			['todo-create', meta, 'k1'],
		]);
		// A fix-input repeat changes the input, so the key would not match it
		expect(await follow({ kind: 'fix-input', input: { title: 'Thin the parsnips' } })).toEqual([
			['todo-create', meta, 'k1'],
			['todo-create', undefined, undefined],
		]);
	});

	it('is refused by ScenarioExecutor, whose subprocess CLI cannot send it', async () => {
		const result = await new ScenarioExecutor({ cliPath: '/nonexistent/afd' }).execute(
			scenarioOf([{ command: 'todo-create', meta: { [KEY]: 'k1' }, expect: { success: true } }])
		);
		expect(result.outcome).toBe('error');
		expect(result.error?.message).toContain(
			"Step 1 declares 'meta', which this transport cannot send"
		);
	});

	it('fails closed where the transport cannot send meta', async () => {
		let ran = false;
		const result = await runScenario(
			scenarioOf([{ command: 'todo-create', meta: { [KEY]: 'k1' }, expect: { success: true } }]),
			{
				stopOnFailure: true,
				supportsMeta: false,
				runStep: async (step, stepId) => {
					ran = true;
					return evaluateStep(step, stepId, { success: true, data: {} }, 0);
				},
			}
		);
		expect(ran).toBe(false);
		expect(result.outcome).toBe('error');
		expect(result.error?.message).toContain(
			"Step 1 declares 'meta', which this transport cannot send"
		);
	});

	it('is checked by validateScenario', async () => {
		const invalid = await validateScenario(
			scenarioOf([
				{
					command: 'todo-create',
					meta: 'k1' as unknown as Record<string, unknown>,
					expect: { success: true },
				},
			])
		);
		expect(invalid.errors).toContain("Step 1: 'meta' must be an object");
		const valid = await validateScenario(
			scenarioOf([{ command: 'todo-create', meta: { [KEY]: 'k1' }, expect: { success: true } }])
		);
		expect(valid.valid).toBe(true);
		const forward = await validateScenario(
			scenarioOf([
				{
					command: 'todo-create',
					meta: { [KEY]: '${{ steps[1].data.key }}' },
					expect: { success: true },
				},
				{ command: 'todo-list', expect: { success: true } },
			])
		);
		expect(forward.errors).toContain(
			'Step 1: Invalid reference to step 1 (can only reference earlier steps)'
		);
	});
});
