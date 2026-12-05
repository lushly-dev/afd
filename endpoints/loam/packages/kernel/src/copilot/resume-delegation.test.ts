/**
 * @fileoverview The lazy half of a waiting delegation's resumption (phase 5 specification, 9.5): what its turn does when
 * it holds none, is stopped while the chunk loads, or cannot load it. The resumption itself is `delegations.test.ts`'s.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resumeWaitingDelegationForTurn } from './delegate-command.js';
import type { ResumeDelegationParams } from './resume-delegation.js';

const resumeDelegation = vi.hoisted(() => vi.fn());
vi.mock('./resume-delegation.js', () => ({
	get resumeDelegation() {
		return resumeDelegation;
	},
}));

function paramsOf(turns: readonly number[]) {
	const controller = new AbortController();
	const finish = vi.fn(async () => undefined);
	const params = {
		delegations: { waitingListOf: () => turns.map((turn) => ({ record: { turn } })) },
		session: { id: 'cps_1' },
		seq: 2,
		signal: controller.signal,
		finish,
	} as unknown as ResumeDelegationParams;
	return { params, controller, finish };
}

afterEach(() => {
	resumeDelegation.mockReset();
});

describe("a waiting delegation's lazy resumption", () => {
	it('loads nothing for a turn that holds no delegation', async () => {
		const { params, finish } = paramsOf([1]);
		expect(await resumeWaitingDelegationForTurn(params)).toEqual({
			done: false,
			extraContinuation: '',
		});
		expect(resumeDelegation).not.toHaveBeenCalled();
		expect(finish).not.toHaveBeenCalled();
	});

	it('resumes the one its turn holds', async () => {
		resumeDelegation.mockResolvedValue({ done: false, extraContinuation: 'said' });
		const { params } = paramsOf([2]);
		expect(await resumeWaitingDelegationForTurn(params)).toEqual({
			done: false,
			extraContinuation: 'said',
		});
		expect(resumeDelegation).toHaveBeenCalledWith(params);
	});

	it('starts nothing once the turn is stopped while it loads', async () => {
		const { params, controller, finish } = paramsOf([2]);
		const resumed = resumeWaitingDelegationForTurn(params);
		controller.abort();
		expect(await resumed).toEqual({ done: true });
		expect(resumeDelegation).not.toHaveBeenCalled();
		expect(finish).not.toHaveBeenCalled();
	});

	it('ends the turn as failed when the chunk cannot load', async () => {
		vi.resetModules();
		vi.doMock('./resume-delegation.js', () => {
			throw new Error('offline');
		});
		const fresh = await import('./delegate-command.js');
		const { params, finish } = paramsOf([2]);
		expect(await fresh.resumeWaitingDelegationForTurn(params)).toEqual({ done: true });
		expect(finish).toHaveBeenCalledWith({
			state: 'failed',
			failure: { code: 'COPILOT_RUNTIME_FAILED' },
		});
	});
});
