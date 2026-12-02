/**
 * The live gate's verdict (test/live/verdict.mjs, #3714) on reports shaped as Vitest's JSON
 * reporter writes them, so a change that lets the gate pass by checking less fails here, with
 * no service running.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain ES module with no type declarations
import { judgeRuns } from './live/verdict.mjs';

type Case = { fullName: string; status: string; failureMessages: string[] };
const passed = (fullName: string): Case => ({ fullName, status: 'passed', failureMessages: [] });
const refused = (fullName: string, message: string): Case => ({
	fullName,
	status: 'failed',
	failureMessages: [message],
});

const RUNTIME = 'violet-runtime loads and switches';
const SYNC = 'tokens-sync.yml fetches the export';
const up = { code: 0, cases: [passed(RUNTIME), passed(SYNC)] };
const down = {
	code: 1,
	cases: [
		refused(RUNTIME, 'Error: fetch failed: ECONNREFUSED'),
		refused(SYNC, 'Error: Command failed: bash -e step.sh\ncurl: (7) Failed to connect'),
	],
};

describe('the live gate verdict', () => {
	it('passes when every case passes up and fails on a refused connection down', () => {
		expect(judgeRuns(up, down)).toEqual([]);
	});

	it('fails when the up run found no cases, even if the down run agrees', () => {
		expect(judgeRuns({ code: 0, cases: [] }, { code: 1, cases: [] })).toEqual([
			'the up run found no cases',
		]);
	});

	it('fails when the two runs name different cases', () => {
		const [problem] = judgeRuns(up, { code: 1, cases: [down.cases[0]] });
		expect(problem).toContain('the two runs ran different cases');
	});

	it('fails when a case does not pass with the service up', () => {
		const problems = judgeRuns(
			{ code: 1, cases: [passed(RUNTIME), refused(SYNC, 'curl: (22) 404')] },
			down,
		);
		expect(problems).toEqual([expect.stringContaining(`did not pass: ${SYNC}`)]);
	});

	it('fails when a case passes with the service stopped', () => {
		const problems = judgeRuns(up, { code: 1, cases: [down.cases[0], passed(SYNC)] });
		expect(problems).toEqual([expect.stringContaining(`${SYNC} (passed)`)]);
	});

	it('fails when a case fails down for a reason other than a refused connection', () => {
		const problems = judgeRuns(up, {
			code: 1,
			cases: [refused(RUNTIME, 'Error: fetch failed: bad port'), down.cases[1]],
		});
		expect(problems).toEqual([expect.stringContaining(`${RUNTIME} (failed)`)]);
	});

	it('fails when either Vitest run exits against its cases', () => {
		expect(judgeRuns({ ...up, code: 1 }, down)).toEqual([
			expect.stringContaining('(vitest exited 1)'),
		]);
		expect(judgeRuns(up, { ...down, code: 0 })).toEqual([
			expect.stringContaining('(vitest exited 0)'),
		]);
	});
});
