/**
 * P7-A5's CI timing step (#4489): what `scripts/p7-a5-timing.mjs` accepts of Vitest's JSON report. Each way a run can
 * pass Vitest having held nothing (no test, a same-titled test in another file, the coverage backstop, more than one
 * test) is refused, and the one real pass is accepted.
 */

import { describe, expect, it } from 'vitest';
import { judgeP7A5Report, P7_A5_FILE, P7_A5_TITLE } from '../../scripts/p7-a5-report.mjs';

/** The kernel's directory as `join` writes it on Windows; Vitest reports file names with forward slashes. */
const KERNEL = ['d:', 'work', 'afd', 'endpoints', 'loam', 'packages', 'kernel'].join('\\');
const OWN = 'D:/work/afd/endpoints/loam/packages/kernel/src/builder/check.test.ts';
const timed = { p7A5UninstrumentedRuns: [924, 934, 832] };

const test = (title: string, status: string, meta: object = {}) => ({ title, status, meta });
const report = (...files: Array<{ name: string; tests: ReturnType<typeof test>[] }>) => ({
	testResults: files.map(({ name, tests }) => ({ name, assertionResults: tests })),
});

describe('P7-A5: the CI timing step accepts only its own test, run uninstrumented (#4489)', () => {
	it('P7-A5: the timing test in its own file, passed with its three runs, is accepted', () => {
		expect(P7_A5_FILE).toBe('src/builder/check.test.ts');
		expect(
			judgeP7A5Report(
				report({
					name: OWN,
					tests: [test(P7_A5_TITLE, 'passed', timed), test('other', 'skipped')],
				}),
				KERNEL
			)
		).toEqual({ ok: true, runs: [924, 934, 832] });
	});

	it('P7-A5: a run with no test, a same-titled test in another file, the coverage backstop or two tests is refused', () => {
		const refused = (value: unknown) => {
			const verdict = judgeP7A5Report(value, KERNEL);
			expect(verdict.ok, JSON.stringify(verdict)).toBe(false);
			return verdict.ok ? '' : verdict.failure;
		};
		expect(refused(report({ name: OWN, tests: [test(P7_A5_TITLE, 'skipped')] }))).toContain(
			'ran: nothing'
		);
		expect(refused({})).toContain('ran: nothing');
		// Vitest's file filter is a substring, so a same-titled test elsewhere can run in its place.
		expect(
			refused(
				report(
					{ name: OWN, tests: [test(P7_A5_TITLE, 'skipped')] },
					{
						name: 'D:/work/afd/endpoints/loam/packages/kernel/src/example/src/builder/check.test.ts',
						tests: [test(P7_A5_TITLE, 'passed', timed)],
					}
				)
			)
		).toContain('src/example/src/builder/check.test.ts');
		expect(refused(report({ name: OWN, tests: [test(P7_A5_TITLE, 'passed')] }))).toContain(
			'coverage backstop'
		);
		expect(
			refused(
				report({
					name: OWN,
					tests: [test(P7_A5_TITLE, 'passed', timed), test('another', 'passed')],
				})
			)
		).toContain("'another'");
		expect(refused(report({ name: OWN, tests: [test(P7_A5_TITLE, 'failed', timed)] }))).toContain(
			'(failed)'
		);
	});
});
