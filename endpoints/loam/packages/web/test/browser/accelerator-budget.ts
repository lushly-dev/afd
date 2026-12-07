/**
 * The accelerator budgets A1 to A4 (phase 0 specification, 8.2: "Budget, Chromium in CI", on `ubuntu-latest`). Asserted
 * at the spec's figure on that runner (`CI=true`), in `loam.yml`'s Chromium shard that takes `budget.test.ts`, as first
 * contentful paint's ceiling (`first-paint-budget.ts`) and P6-H1's cold start (`../hosted/budget.ts`) are. Elsewhere
 * the figure is recorded with its margin and held only to `OFF_CI_FACTOR` times the budget, which still catches a hang
 * or a regression of that size: an older or loaded developer's machine is not the runner the budgets were set on. An
 * idle i7-4930K took A2 2,031 ms against 2,000 (#4570), and a host at a load of 35 took A4 1,241 ms against 1,000
 * (#4596), where four `loam.yml` runs on the runner (one merge group and three pull requests) took A2 827 to 1,261 ms
 * and A4 499 to 699 ms (runs `47897554036`, `47898958818`, `47907691503` and `47907807848`).
 */

/** 8.2's budgets, in milliseconds. A4 was 500 ms until Chromium 159 (Playwright 1.65.1, #901), whose IndexedDB took it
 * from about 160 ms to about 680 ms; the owner raised it on 2026-11-29 while #3371 finds out why. */
export const ACCELERATOR_BUDGETS = {
	a1P95: 8,
	a2Total: 2_000,
	a3Total: 500,
	a4Total: 1_000,
} as const;

/** Off CI, the bound is this many times the budget. */
export const OFF_CI_FACTOR = 4;

/** Whether this run asserts 8.2's budgets themselves: the CI runner they are set for. */
export const assertsAcceleratorBudgets = (
	env: Record<string, string | undefined> = process.env
): boolean => env.CI === 'true';

/** The bound a run holds a figure to: the budget on CI, `OFF_CI_FACTOR` times it elsewhere. */
export const acceleratorBound = (
	budget: number,
	env: Record<string, string | undefined> = process.env
): number => (assertsAcceleratorBudgets(env) ? budget : budget * OFF_CI_FACTOR);

/** A figure against its budget and the bound held, with how far it is from each, for the log and a failure. */
export const acceleratorMargin = (
	name: string,
	measuredMs: number,
	budget: number,
	env: Record<string, string | undefined> = process.env
): string => {
	const from = (limit: number) => {
		const gap = measuredMs - limit;
		const percent = Math.abs((gap / limit) * 100).toFixed(1);
		return `${Math.abs(gap).toFixed(gap === Math.trunc(gap) ? 0 : 2)} ms (${percent}%) ${gap > 0 ? 'over' : 'under'}`;
	};
	const measured = measuredMs.toFixed(measuredMs === Math.trunc(measuredMs) ? 0 : 2);
	if (assertsAcceleratorBudgets(env))
		return `${name} ${measured} ms, ${from(budget)} its ${budget} ms budget (asserted)`;
	const bound = acceleratorBound(budget, env);
	return `${name} ${measured} ms, ${from(budget)} its ${budget} ms budget (recorded, not asserted off CI) and ${from(bound)} the ${bound} ms bound held here`;
};
