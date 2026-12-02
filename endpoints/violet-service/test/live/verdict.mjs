/**
 * The live gate's verdict on its two runs (gate.mjs), kept apart so the default suite can test it
 * (test/live-gate-verdict.test.ts) without a service.
 *
 * Each run is `{ code, cases }`: Vitest's exit code and its JSON report's assertion results
 * (`fullName`, `status`, `failureMessages`). Returns the problems found; none means the gate passes.
 */

/** What a request to a stopped service fails with: Node's fetch, and curl's exit 7. */
export const REFUSED = /ECONNREFUSED|curl: \(7\)/;

export function judgeRuns(up, down) {
	const names = (run) => run.cases.map((test) => test.fullName).sort();
	if (up.cases.length === 0) return ['the up run found no cases'];
	if (JSON.stringify(names(up)) !== JSON.stringify(names(down))) {
		return [
			`the two runs ran different cases:\n  up:   ${names(up).join(' | ')}\n  down: ${names(down).join(' | ')}`,
		];
	}
	const problems = [];
	const notPassed = up.cases.filter((test) => test.status !== 'passed');
	if (up.code !== 0 || notPassed.length > 0) {
		problems.push(
			`with the service up, these did not pass: ${notPassed.map((test) => test.fullName).join(' | ') || `(vitest exited ${up.code})`}`,
		);
	}
	const wrongFailure = down.cases.filter(
		(test) => test.status !== 'failed' || !REFUSED.test(test.failureMessages.join('\n')),
	);
	if (down.code === 0 || wrongFailure.length > 0) {
		problems.push(
			`with the service stopped, these did not fail on a refused connection:${
				wrongFailure.length === 0 ? ` (vitest exited ${down.code})` : ''
			}\n${wrongFailure
				.map(
					(test) =>
						`  ${test.fullName} (${test.status}): ${test.failureMessages.join(' ').slice(0, 300)}`,
				)
				.join('\n')}`,
		);
	}
	return problems;
}
