/**
 * What `pnpm verify --retry-failed` prints about its retries (scripts/affected.mjs; the retries
 * themselves run in `runPlan`, scripts/verify-runs.mjs).
 *
 * `--retry-failed` runs every step (it implies `--keep-going`), then gives each failed step one
 * more run, serially, so a suite that a loaded host pushed past a deadline or a worker start
 * (lushly-dev/afd#2997) does not fail the whole validation. A retry is never a silent pass: a
 * `botcore-factory-retries:` line opens the retries, so the software factory's lane reads failing
 * tests from the final attempts only; the summary names each retried step; and each step that
 * passed only on its retry gets a `botcore-factory-flaky:` line after the summary, which the lane
 * records on the validation (`flaky`) and reports on the pull request. A step that fails its
 * retry still fails verify. When more than `MAX_RETRIED_STEPS` steps failed, none is retried: a
 * failure that broad is more likely real, and retrying it would double the run.
 *
 * The summary's rows keep their shape (`  pass|FAIL  <seconds>s  <name>`, the name as the step's
 * `[verify] <name>` line gives it), since `botcore.failures` matches each row to its step's
 * output; what a retry did follows the rows on lines of its own (lushly-dev/afd#3282).
 */

/** The line the lane reads (botcore_factory.job.flaky) for each step that passed only on retry. */
export const FLAKY_MARKER = 'botcore-factory-flaky: ';
/** The line that opens the retries; the lane reads failures from after it (job.final_attempts). */
export const RETRIES_MARKER = 'botcore-factory-retries: ';
/** The most failed steps `--retry-failed` retries; past it, it retries none. */
export const MAX_RETRIED_STEPS = 2;

/**
 * The summary verify prints last, from results `{ name, ok, seconds, retried? }` (`retried`:
 * `passed`, `failed` or `stopped`): a row per step, then a line per retried step, then one marker
 * line per step that passed only on its retry.
 */
export function summaryLines(results) {
	const note = {
		passed: 'failed, then passed on its one retry',
		failed: 'failed again on its one retry',
		stopped: 'failed, then was stopped on its one retry',
	};
	return [
		'[verify] summary',
		...results.map(
			(result) => `  ${result.ok ? 'pass' : 'FAIL'}  ${result.seconds.toFixed(0)}s  ${result.name}`
		),
		...results
			.filter((result) => note[result.retried])
			.map((result) => `[verify] retried once: ${result.name}: ${note[result.retried]}`),
		...results
			.filter((result) => result.retried === 'passed')
			.map((result) => FLAKY_MARKER + JSON.stringify({ step: result.name })),
	];
}
