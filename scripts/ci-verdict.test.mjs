import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	CI_WORKFLOW,
	EVENTS,
	latestRuns,
	mergeGroupWorkflows,
	pushFailures,
	SELF,
	verdict,
	waitForVerdict,
} from './ci-verdict.mjs';

const run = (id, path, status = 'completed', conclusion = 'success') => ({
	id,
	path,
	name: path.replace('.github/workflows/', ''),
	status,
	conclusion: status === 'completed' ? conclusion : null,
	html_url: `https://example.invalid/runs/${id}`,
});
const CI = '.github/workflows/ci.yml';
const RUST = '.github/workflows/rust.yml';

describe('verdict', () => {
	it('passes when every run passed, was skipped or was neutral', () => {
		const result = verdict([
			run(1, CI),
			run(2, RUST, 'completed', 'skipped'),
			run(3, '.github/workflows/cpp.yml', 'completed', 'neutral'),
		]);
		assert.equal(result.state, 'success');
		assert.equal(result.passed.length, 3);
	});

	it('fails on any other conclusion, even while others still run', () => {
		for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale']) {
			const result = verdict([run(1, CI, 'completed', conclusion), run(2, RUST, 'in_progress')]);
			assert.equal(result.state, 'failure', conclusion);
			assert.deepEqual(
				result.failed.map((r) => r.id),
				[1]
			);
		}
	});

	it('waits while a run is queued or in progress', () => {
		assert.equal(verdict([run(1, CI), run(2, RUST, 'queued')]).state, 'pending');
	});

	it('ignores its own workflow and judges only the latest run of each workflow', () => {
		const runs = [
			run(1, CI, 'completed', 'failure'),
			run(5, CI),
			run(6, SELF, 'in_progress'),
			run(7, `${SELF}@refs/pull/1/merge`, 'completed', 'failure'),
		];
		assert.deepEqual(
			latestRuns(runs).map((r) => r.id),
			[5]
		);
		assert.equal(verdict(runs).state, 'success');
	});

	it('passes a pull request no other workflow ran on', () => {
		assert.equal(verdict([run(6, SELF, 'in_progress')]).state, 'success');
	});

	it('waits for an expected workflow that has no run, however the others ended', () => {
		const result = verdict([run(1, CI), run(6, SELF, 'in_progress')], [CI, RUST]);
		assert.equal(result.state, 'pending');
		assert.deepEqual(result.missing, [RUST]);
		// The run's path can carry a ref; an older failed run of an expected workflow still fails.
		assert.equal(
			verdict([run(1, CI), run(2, `${RUST}@refs/heads/x`)], [CI, RUST]).state,
			'success'
		);
		assert.equal(verdict([run(1, CI, 'completed', 'failure')], [CI, RUST]).state, 'failure');
		// Its own workflow is never expected of itself.
		assert.deepEqual(verdict([run(1, CI)], [CI]).missing, []);
	});
});

describe('mergeGroupWorkflows', () => {
	const repository = (files) => {
		const root = mkdtempSync(join(tmpdir(), 'ci-verdict-'));
		mkdirSync(join(root, '.github/workflows'), { recursive: true });
		for (const [name, text] of Object.entries(files))
			writeFileSync(join(root, '.github/workflows', name), text);
		return root;
	};
	const on = (...triggers) =>
		`on:\n${triggers.map((name) => `  ${name}:\n`).join('')}jobs:\n  job:\n    runs-on: x\n`;

	it('lists every workflow with the trigger but its own', (t) => {
		const root = repository({
			'ci-ok.yml': on('pull_request', 'merge_group'),
			'ci.yml': on('push', 'merge_group'),
			'rust.yaml': on('merge_group'),
			'release.yml': on('push'),
			// A job of that name is not a trigger.
			'odd.yml': 'on:\n  push:\njobs:\n  merge_group:\n    runs-on: x\n',
			'notes.txt': on('merge_group'),
		});
		t.after(() => rmSync(root, { recursive: true, force: true }));
		assert.deepEqual(mergeGroupWorkflows(root), [
			'.github/workflows/ci.yml',
			'.github/workflows/rust.yaml',
		]);
	});

	it('refuses a checkout where its own workflow lacks the trigger, or with no workflows', (t) => {
		const root = repository({ 'ci-ok.yml': on('pull_request'), 'ci.yml': on('merge_group') });
		t.after(() => rmSync(root, { recursive: true, force: true }));
		assert.throws(() => mergeGroupWorkflows(root), /ci-ok\.yml has no merge_group trigger/);
		assert.throws(() => mergeGroupWorkflows(join(root, 'absent')), /ENOENT/);
		// Its own workflow alone: the checkout left the others out, and nothing would be expected.
		const alone = repository({
			'ci-ok.yml': on('pull_request', 'merge_group'),
			'ci.yaml': on('push'),
		});
		t.after(() => rmSync(alone, { recursive: true, force: true }));
		assert.throws(
			() => mergeGroupWorkflows(alone),
			/no workflow but .*ci-ok\.yml has the merge_group trigger/
		);
	});

	it("reads this repository's workflows: CI and the path-filtered ones", () => {
		const found = mergeGroupWorkflows(join(import.meta.dirname, '..'));
		assert.ok(found.includes(CI) && found.includes(RUST), found.join(', '));
		assert.ok(!found.includes(SELF));
		assert.ok(found.length >= 15, `${found.length} workflows`);
	});
});

/**
 * A fake GitHub's answer for an `Error` in the reads: `new Error('503')` answers that status, with
 * the error's `headers` and `body`; `new TypeError(...)` is a fetch that failed; and
 * `new SyntaxError(...)` is a `200` whose body is not JSON.
 */
function failedAnswer(error) {
	if (error instanceof TypeError) throw error;
	if (error instanceof SyntaxError)
		return { ok: true, status: 200, json: async () => Promise.reject(error) };
	return {
		ok: false,
		status: Number(error.message),
		headers: new Headers(error.headers ?? {}),
		text: async () => error.body ?? '',
		json: async () => ({}),
	};
}
const answer = (status, fields = {}) => Object.assign(new Error(status), fields);

/** A fake GitHub whose answers change with each read, and a clock that sleeping advances. */
function harness(reads, { pushReads = [[]], jobs = {} } = {}) {
	let clock = 0;
	const urls = [];
	let index = 0;
	let pushIndex = 0;
	return {
		urls,
		options: {
			repository: 'example/repo',
			sha: 'a'.repeat(40),
			token: 'token',
			pollMs: 30,
			settleMs: 60,
			timeoutMs: 1_000,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
			log: () => {},
			fetchImpl: async (url) => {
				urls.push(url);
				const jobMatch = /\/actions\/runs\/(\d+)\/jobs\b/.exec(url);
				if (jobMatch) {
					const answer = jobs[Number(jobMatch[1])] ?? { total_count: 0, jobs: [] };
					if (answer instanceof Error) return failedAnswer(answer);
					return { ok: true, json: async () => answer };
				}
				const isPush = /[?&]event=push(&|$)/.test(url);
				const list = isPush ? pushReads : reads;
				const answer = list[Math.min(isPush ? pushIndex++ : index++, list.length - 1)];
				if (answer instanceof Error) return failedAnswer(answer);
				return { ok: true, json: async () => ({ workflow_runs: answer }) };
			},
		},
	};
}

describe('waitForVerdict', () => {
	it('reads pull-request runs and checks push runs for workflow-file issues on pull requests', async () => {
		const h = harness([[run(1, CI)]]);
		await waitForVerdict(h.options);
		assert.match(
			h.urls[0],
			/repos\/example\/repo\/actions\/runs\?head_sha=a{40}&event=pull_request/
		);
		assert.match(h.urls[1], /repos\/example\/repo\/actions\/runs\?head_sha=a{40}&event=push/);
		for (const url of h.urls) assert.match(url, /event=(pull_request|push)&/);
	});

	it("reads a merge group's runs under its own event, and no other event's", async () => {
		const h = harness([[run(1, CI)]]);
		await waitForVerdict({ ...h.options, event: 'merge_group' });
		assert.ok(h.urls.length > 0);
		for (const url of h.urls) assert.match(url, /head_sha=a{40}&event=merge_group&/);
		assert.deepEqual(EVENTS, ['pull_request', 'merge_group']);
		await assert.rejects(
			waitForVerdict({ ...harness([[run(1, CI)]]).options, event: 'push' }),
			/unknown event push/
		);
	});

	it('does not pass a merge group while an expected workflow has not started', async () => {
		// Everything that started has passed, and stays passed for longer than the settle time.
		const h = harness([[run(1, CI)], [run(1, CI)], [run(1, CI)], [run(1, CI), run(2, RUST)]]);
		const { code, result } = await waitForVerdict({
			...h.options,
			event: 'merge_group',
			expected: [CI, RUST],
		});
		assert.equal(code, 0);
		assert.ok(h.urls.length >= 5, 'the late workflow is waited for, then success is confirmed');
		assert.deepEqual(result.missing, []);
	});

	it('fails a merge group whose expected workflow never starts, and names it', async () => {
		const h = harness([[run(1, CI)]]);
		const lines = [];
		const { code, result } = await waitForVerdict({
			...h.options,
			event: 'merge_group',
			expected: [CI, RUST],
			startMs: 300,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 1);
		assert.deepEqual(result.missing, [RUST]);
		assert.ok(lines.includes(`NOT STARTED ${RUST}: no merge_group run on ${'a'.repeat(40)}`));
		assert.ok(lines.includes(`waiting for ${RUST}`));
	});

	it('expects ci.yml on a pull request while path filters decide the remaining workflows', async () => {
		const h = harness([[run(1, CI)]]);
		assert.equal((await waitForVerdict(h.options)).code, 0);
	});

	it('passes once success holds for the settle time', async () => {
		const h = harness([[run(1, CI, 'in_progress')], [run(1, CI)], [run(1, CI)], [run(1, CI)]]);
		const { code } = await waitForVerdict(h.options);
		assert.equal(code, 0);
		assert.ok(h.urls.length >= 3, 'success is confirmed by a later read');
	});

	it('waits for a workflow that registers after an early success', async () => {
		const h = harness([
			[run(1, CI)],
			[run(1, CI), run(2, RUST, 'queued')],
			[run(1, CI), run(2, RUST, 'completed', 'failure')],
		]);
		const { code, result } = await waitForVerdict(h.options);
		assert.equal(code, 1);
		assert.deepEqual(
			result.failed.map((r) => r.id),
			[2]
		);
	});

	it('fails at the first failed run without waiting for the rest', async () => {
		const h = harness([[run(1, CI, 'completed', 'failure'), run(2, RUST, 'in_progress')]]);
		const { code } = await waitForVerdict(h.options);
		assert.equal(code, 1);
		assert.equal(h.urls.length, 1);
	});

	it('times out rather than passing while runs never finish', async () => {
		const h = harness([[run(1, CI, 'in_progress')]]);
		assert.equal((await waitForVerdict(h.options)).code, 1);
	});

	it('fails at once on an answer that will not change, never a verdict', async () => {
		const forbidden = answer('403', {
			headers: { 'x-ratelimit-remaining': '7' },
			body: '{"message":"Resource not accessible by integration"}',
		});
		for (const failed of [answer('401'), forbidden, answer('404')]) {
			const h = harness([failed, [run(1, CI)]]);
			await assert.rejects(
				waitForVerdict(h.options),
				/GitHub returned 40[134] for the workflow runs/
			);
			assert.equal(h.urls.length, 1);
		}
	});

	it('reads again after a 503, then passes on two good reads settleMs apart (#3987)', async () => {
		const lines = [];
		const h = harness([answer('503'), [run(1, CI)], [run(1, CI)], [run(1, CI)]]);
		const { code } = await waitForVerdict({ ...h.options, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.ok(lines.includes('GitHub returned 503 for the workflow runs; reading again'));
		// The failed read at t60 is not a good read: the pass needs reads at t90 and t150.
		assert.equal(h.urls.filter((url) => /event=pull_request/.test(url)).length, 4);
	});

	it('does not count a failed read toward success', async () => {
		// One good read, then failures that span far beyond settleMs, then one good read: a pass
		// still needs a second good read settleMs after the first.
		const passed = [run(1, CI)];
		const reads = [passed, new Error('500'), new Error('429'), new Error('503'), passed, passed];
		const h = harness(reads);
		const { code } = await waitForVerdict(h.options);
		assert.equal(code, 0);
		const pullRequestReads = h.urls.filter((url) => /event=pull_request/.test(url)).length;
		assert.equal(pullRequestReads, 5, 'passes on the first good read settleMs after the first');
	});

	it('reads again after a rate-limited 403, a failed fetch or a body that is not JSON', async () => {
		const h = harness([
			answer('403', { headers: { 'x-ratelimit-remaining': '0' } }),
			answer('403', { headers: { 'retry-after': '60' } }),
			answer('403', { body: '{"message":"You have exceeded a secondary rate limit."}' }),
			new TypeError('fetch failed'),
			new SyntaxError('Unexpected end of JSON input'),
			[run(1, CI)],
		]);
		assert.equal((await waitForVerdict(h.options)).code, 0);
	});

	it('reads again after a 503 on the push runs or the jobs of a pull request', async () => {
		const failedPush = run(10, '.github/workflows/umbel.yml', 'completed', 'failure');
		for (const extra of [
			{ pushReads: [answer('503'), []] },
			{ pushReads: [[failedPush]], jobs: { 10: answer('503') } },
		]) {
			const lines = [];
			const h = harness([[run(1, CI)]], extra);
			const { code } = await waitForVerdict({ ...h.options, log: (l) => lines.push(l) });
			assert.ok(lines.some((l) => /^GitHub returned 503 for the .+; reading again$/.test(l)));
			// The jobs read keeps answering 503, so that run never counts and the poll times out.
			assert.equal(code, extra.jobs ? 1 : 0);
		}
	});

	it('does not keep an earlier success when a read after a new pending run fails', async () => {
		// t60 passes; t90 shows a new pending run and its push read fails; t120 passes. A pass
		// needs a fresh settle window from t120, not from t60.
		const h = harness(
			[[run(1, CI)], [run(1, CI), run(2, RUST, 'queued')], [run(1, CI), run(2, RUST)]],
			{ pushReads: [[], answer('503'), []] }
		);
		assert.equal((await waitForVerdict(h.options)).code, 0);
		assert.equal(h.urls.filter((url) => /event=pull_request/.test(url)).length, 5);
	});

	it('times out when a 503 lasts to the deadline', async () => {
		const lines = [];
		const h = harness([new Error('503')]);
		const { code, result } = await waitForVerdict({ ...h.options, log: (l) => lines.push(l) });
		assert.equal(code, 1);
		assert.equal(result, null);
		assert.equal(lines.at(-1), `Timed out waiting for the workflows on ${'a'.repeat(40)}.`);
	});

	it('fails a pull request when a push run on the same commit failed with 0 jobs (#3330)', async () => {
		const broken = {
			id: 46305889118,
			path: '.github/workflows/umbel.yml',
			name: '.github/workflows/umbel.yml',
			status: 'completed',
			conclusion: 'failure',
			html_url: 'https://example.invalid/runs/46305889118',
		};
		const lines = [];
		const h = harness([[run(1, CI)]], {
			pushReads: [[broken]],
			jobs: { 46305889118: { total_count: 0, jobs: [] } },
		});
		const { code, result } = await waitForVerdict({
			...h.options,
			log: (entry) => lines.push(entry),
		});
		assert.equal(code, 1);
		assert.equal(result.state, 'failure');
		assert.deepEqual(
			result.failed.map((r) => r.id),
			[46305889118]
		);
		assert.ok(
			lines.some((entry) =>
				entry.includes(
					'FAILED WORKFLOW FILE .github/workflows/umbel.yml: failure https://example.invalid/runs/46305889118 (push run failed with 0 jobs)'
				)
			),
			lines.join('\n')
		);
	});

	it('fails a pull request (including a fork PR) when ci.yml never starts', async () => {
		const lines = [];
		const h = harness([[run(6, SELF, 'in_progress')]], { pushReads: [[]] });
		const { code, result } = await waitForVerdict({
			...h.options,
			startMs: 300,
			log: (entry) => lines.push(entry),
		});
		assert.equal(code, 1);
		assert.deepEqual(result.missing, [CI_WORKFLOW]);
		assert.ok(
			lines.includes(`NOT STARTED ${CI_WORKFLOW}: no pull_request run on ${'a'.repeat(40)}`),
			lines.join('\n')
		);
	});

	it('ignores a failed push run that ran real jobs, and re-checks when run_attempt advances', async () => {
		const attempt1 = {
			...run(99, '.github/workflows/deploy-pages.yml', 'completed', 'failure'),
			run_attempt: 1,
		};
		const attempt2 = { ...attempt1, run_attempt: 2 };
		const h = harness([[run(1, CI)], [run(1, CI)], [run(1, CI)]], {
			pushReads: [[attempt1], [attempt1], [attempt2]],
			jobs: { 99: { total_count: 1, jobs: [{ id: 1001 }] } },
		});
		const { code } = await waitForVerdict(h.options);
		assert.equal(code, 0);
		const jobChecks = h.urls.filter((url) => url.includes('/actions/runs/99/jobs'));
		assert.equal(jobChecks.length, 2, 'cached for attempt 1, re-checked when attempt 2 appears');
	});

	it('does not let a newer failed push run with jobs mask an earlier 0-job failure on the same commit', async () => {
		const zeroJobFailure = run(10, '.github/workflows/umbel.yml', 'completed', 'failure');
		const newerJobFailure = run(20, '.github/workflows/umbel.yml', 'completed', 'failure');
		const h = harness([[run(1, CI)]], {
			pushReads: [[zeroJobFailure, newerJobFailure]],
			jobs: {
				10: { total_count: 0, jobs: [] },
				20: { total_count: 1, jobs: [{ id: 2001 }] },
			},
		});
		const { code, result } = await waitForVerdict(h.options);
		assert.equal(code, 1);
		assert.deepEqual(
			result.failed.map((r) => r.id),
			[10]
		);
	});

	it('collects failure and startup_failure push runs and fails on lasting push/jobs API errors', async () => {
		const olderFailed = run(10, '.github/workflows/umbel.yml', 'completed', 'failure');
		const newerPassed = run(20, '.github/workflows/umbel.yml', 'completed', 'success');
		assert.deepEqual(
			pushFailures([olderFailed, newerPassed]).map((r) => r.id),
			[10]
		);
		assert.deepEqual(
			pushFailures([
				run(30, SELF, 'completed', 'failure'),
				run(31, '.github/workflows/rust.yml', 'completed', 'startup_failure'),
			]).map((r) => r.id),
			[30, 31]
		);

		const pushErr = harness([[run(1, CI)]], { pushReads: [new Error('404')] });
		await assert.rejects(waitForVerdict(pushErr.options), /GitHub returned 404/);

		const jobsErr = harness([[run(1, CI)]], {
			pushReads: [[olderFailed]],
			jobs: { 10: new Error('404') },
		});
		await assert.rejects(
			waitForVerdict(jobsErr.options),
			/GitHub returned 404 for the jobs of workflow run 10/
		);
	});
});
