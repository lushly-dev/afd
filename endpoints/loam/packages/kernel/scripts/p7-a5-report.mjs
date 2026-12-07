/**
 * What `p7-a5-timing.mjs` accepts of Vitest's JSON report (#4489): exactly one test ran, P7-A5's timing test in
 * `src/builder/check.test.ts` itself, not a test of the same title elsewhere (Vitest's file filter is a substring), and
 * it passed on its uninstrumented branch, which records its three runs in the test's meta. Kept apart from the script
 * so `src/builder/p7-a5-report.test.ts` holds each refusal.
 */

/** The test's title in `src/builder/check.test.ts`. */
export const P7_A5_TITLE = 'P7-A5: a 2 MiB draft is checked within 2 s';
/** Its file, relative to the kernel's package. */
export const P7_A5_FILE = 'src/builder/check.test.ts';

const NOT_RUN = new Set(['skipped', 'pending', 'todo', 'disabled']);

/** A path compared by its parts: separators unified, a Windows drive letter in either case. */
const normal = (path) =>
	String(path)
		.replace(/\\/g, '/')
		.replace(/^[a-z]:/, (drive) => drive.toUpperCase());

/**
 * Judges a Vitest JSON report of the timing run.
 * @param {unknown} report Vitest's JSON report.
 * @param {string} kernel The kernel package's directory.
 * @returns {{ ok: true, runs: number[] } | { ok: false, failure: string }}
 */
export function judgeP7A5Report(report, kernel) {
	const files = Array.isArray(report?.testResults) ? report.testResults : [];
	const expected = `${normal(kernel).replace(/\/+$/, '')}/${P7_A5_FILE}`;
	const ran = files.flatMap((file) =>
		(Array.isArray(file?.assertionResults) ? file.assertionResults : [])
			.filter((test) => !NOT_RUN.has(test?.status))
			.map((test) => ({ ...test, file: normal(file?.name ?? '') }))
	);
	const [only] = ran;
	if (
		ran.length !== 1 ||
		only.title !== P7_A5_TITLE ||
		only.file !== expected ||
		only.status !== 'passed'
	)
		return {
			ok: false,
			failure: `Expected exactly '${P7_A5_TITLE}' in ${P7_A5_FILE} to run and pass; ran: ${
				ran.map((test) => `'${test.title}' in ${test.file} (${test.status})`).join(', ') ||
				'nothing'
			}`,
		};
	const runs = only.meta?.p7A5UninstrumentedRuns;
	if (!Array.isArray(runs) || runs.length !== 3 || !runs.every((run) => typeof run === 'number'))
		return {
			ok: false,
			failure: `'${P7_A5_TITLE}' passed without timing its uninstrumented runs: it held only the coverage backstop`,
		};
	return { ok: true, runs };
}
