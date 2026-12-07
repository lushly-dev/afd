/**
 * The accelerator budgets A1 to A4 (phase 0 specification, 8.2): asserted at the spec's figure on the CI runner they are
 * set for, held to a backstop elsewhere, and every figure reported with how far it is from both (#4570, #4596).
 */
import { describe, expect, it } from 'vitest';
import {
	ACCELERATOR_BUDGETS,
	acceleratorBound,
	acceleratorMargin,
	assertsAcceleratorBudgets,
	OFF_CI_FACTOR,
} from '../browser/accelerator-budget';

const CI = { CI: 'true' };

describe('P2-E13: E9: the accelerator budgets on and off CI (#4570, #4596)', () => {
	it("holds 8.2's figures, asserted only where CI is exactly 'true'", () => {
		expect(ACCELERATOR_BUDGETS).toEqual({ a1P95: 8, a2Total: 2_000, a3Total: 500, a4Total: 1_000 });
		expect(assertsAcceleratorBudgets(CI)).toBe(true);
		expect(assertsAcceleratorBudgets({})).toBe(false);
		expect(assertsAcceleratorBudgets({ CI: '1' })).toBe(false);
	});

	it('bounds a run by the budget on CI and by a backstop above it elsewhere', () => {
		expect(acceleratorBound(2_000, CI)).toBe(2_000);
		expect(OFF_CI_FACTOR).toBeGreaterThan(1);
		expect(acceleratorBound(2_000, {})).toBe(2_000 * OFF_CI_FACTOR);
	});

	it('says how far a figure is from its budget, and off CI from the bound held', () => {
		expect(acceleratorMargin('A2', 2_031, 2_000, CI)).toBe(
			'A2 2031 ms, 31 ms (1.6%) over its 2000 ms budget (asserted)'
		);
		expect(acceleratorMargin('A4', 699, 1_000, CI)).toBe(
			'A4 699 ms, 301 ms (30.1%) under its 1000 ms budget (asserted)'
		);
		expect(acceleratorMargin('A4', 1_241, 1_000, {})).toBe(
			'A4 1241 ms, 241 ms (24.1%) over its 1000 ms budget (recorded, not asserted off CI) and 2759 ms (69.0%) under the 4000 ms bound held here'
		);
		expect(acceleratorMargin('A1 p95', 7.25, 8, CI)).toBe(
			'A1 p95 7.25 ms, 0.75 ms (9.4%) under its 8 ms budget (asserted)'
		);
	});
});
