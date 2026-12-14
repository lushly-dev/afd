import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ISSUE_LABELS,
	issueTitleFor,
	markerFor,
	planIssueAction,
	run,
} from './scheduled-failure-issue.mjs';

test('opens one issue on first failure, comments on repeat failure, and closes on recovery', () => {
	const base = {
		workflowName: 'Rust',
		runUrl: 'https://github.com/lushly-dev/afd/actions/runs/1',
		sha: 'abcdef1234567890',
		date: '2026-11-23T06:30:00Z',
	};

	const created = planIssueAction({ ...base, existingIssues: [], conclusion: 'failure' });
	assert.equal(created.action, 'create');
	assert.equal(created.title, issueTitleFor('Rust'));
	assert.deepEqual(created.labels, ISSUE_LABELS);
	assert.ok(created.body.includes(markerFor('Rust')));
	assert.ok(created.body.includes('abcdef123456'));

	// Repeat failure (including timed_out and startup_failure) updates the existing open issue.
	const existing = [
		{
			number: 42,
			title: created.title,
			body: created.body,
			user: { login: 'github-actions[bot]' },
		},
	];
	const repeated = planIssueAction({ ...base, existingIssues: existing, conclusion: 'timed_out' });
	assert.equal(repeated.action, 'comment');
	assert.equal(repeated.issueNumber, 42);
	assert.match(repeated.body, /failed again \(`timed_out`\)/);

	// A manually filed issue with the same title or even marker is ignored unless bot-authored.
	const humanIssue = [
		{
			number: 55,
			title: created.title,
			body: `${markerFor('Rust')}\nManual report`,
			user: { login: 'maintainer' },
		},
		{
			number: 56,
			title: created.title,
			body: markerFor('Rust'),
		},
	];
	assert.equal(
		planIssueAction({ ...base, existingIssues: humanIssue, conclusion: 'failure' }).action,
		'create'
	);
	assert.equal(
		planIssueAction({ ...base, existingIssues: humanIssue, conclusion: 'success' }).action,
		'noop'
	);

	// Scheduled issues keep no run-id ordering: their comments, not the body, hold later failures,
	// so any passing scheduled run closes the issue, as before #470.
	const withId = planIssueAction({
		...base,
		existingIssues: [],
		conclusion: 'failure',
		runId: 900,
	});
	assert.doesNotMatch(withId.body, /last-failure-run/);
	const lateIssue = [{ ...existing[0], body: `${withId.body}\n<!-- last-failure-run: 900 -->` }];
	assert.equal(
		planIssueAction({ ...base, existingIssues: lateIssue, conclusion: 'success', runId: 899 })
			.action,
		'close'
	);

	// Passing scheduled run closes the bot-owned open issue.
	const recovered = planIssueAction({ ...base, existingIssues: existing, conclusion: 'success' });
	assert.equal(recovered.action, 'close');
	assert.equal(recovered.issueNumber, 42);
	assert.match(recovered.body, /recovered and passed/);

	// Passing run with no open issue is a no-op.
	assert.equal(
		planIssueAction({ ...base, existingIssues: [], conclusion: 'success' }).action,
		'noop'
	);

	// Pull requests returned by /issues are ignored.
	const prOnly = [{ number: 99, title: created.title, body: created.body, pull_request: {} }];
	assert.equal(
		planIssueAction({ ...base, existingIssues: prOnly, conclusion: 'failure' }).action,
		'create'
	);
});

test('run drives the GitHub API client for create, comment and close transitions', async () => {
	const calls = [];
	const makeApi =
		(existingIssues) =>
		async (_repo, _token, path, options = {}) => {
			calls.push({
				method: options.method ?? 'GET',
				path,
				body: options.body ? JSON.parse(options.body) : null,
			});
			if (path.startsWith('/issues?')) return existingIssues;
			if (path === '/issues' && options.method === 'POST') return { number: 77 };
			return {};
		};
	const env = {
		GITHUB_REPOSITORY: 'lushly-dev/afd',
		GITHUB_TOKEN: 'tok',
		WORKFLOW_NAME: 'Python',
		RUN_CONCLUSION: 'failure',
		RUN_URL: 'https://example.invalid/run/1',
		RUN_SHA: '1234567890abcdef',
		RUN_DATE: '2026-11-23T07:00:00Z',
	};

	const created = await run(env, makeApi([]));
	assert.equal(created.issueNumber, 77);
	assert.equal(calls[1].method, 'POST');
	assert.equal(calls[1].path, '/issues');

	calls.length = 0;
	await run(
		{ ...env, RUN_CONCLUSION: 'success' },
		makeApi([
			{
				number: 77,
				title: issueTitleFor('Python'),
				body: markerFor('Python'),
				user: { login: 'github-actions[bot]' },
			},
		])
	);
	assert.deepEqual(
		calls.map((c) => `${c.method} ${c.path}`),
		[
			'GET /issues?state=open&labels=area%3Aci&per_page=100&page=1',
			'POST /issues/77/comments',
			'PATCH /issues/77',
		]
	);
	assert.equal(calls[2].body.state, 'closed');

	// Pagination: finds a tracking issue on page 2 when page 1 is full (100 issues).
	const pageCalls = [];
	await run({ ...env, RUN_CONCLUSION: 'success' }, async (_repo, _token, path, options = {}) => {
		pageCalls.push(`${options.method ?? 'GET'} ${path}`);
		if (path.endsWith('page=1')) {
			return Array.from({ length: 100 }, (_, index) => ({
				number: index + 1,
				title: 'other',
				body: 'other',
			}));
		}
		if (path.endsWith('page=2')) {
			return [
				{
					number: 205,
					title: issueTitleFor('Python'),
					body: markerFor('Python'),
					user: { login: 'github-actions[bot]' },
				},
			];
		}
		return {};
	});
	assert.ok(pageCalls.includes('GET /issues?state=open&labels=area%3Aci&per_page=100&page=2'));
	assert.ok(pageCalls.includes('PATCH /issues/205'));
});

test('a burst of failing Release pushes keeps one issue, updated in place, and only a newer pass closes it (#470)', async () => {
	// One fake repository: open issues, comments and every write, as GitHub would hold them.
	const issues = new Map();
	const writes = [];
	let next = 300;
	const api = async (_repo, _token, path, options = {}) => {
		const method = options.method ?? 'GET';
		const body = options.body ? JSON.parse(options.body) : null;
		if (method !== 'GET') writes.push(`${method} ${path}`);
		if (path.startsWith('/issues?')) return [...issues.values()].filter((i) => i.state === 'open');
		if (path === '/issues' && method === 'POST') {
			const issue = {
				number: next++,
				state: 'open',
				user: { login: 'github-actions[bot]' },
				...body,
			};
			issues.set(issue.number, issue);
			return issue;
		}
		const match = /^\/issues\/(\d+)$/.exec(path);
		if (match && method === 'PATCH') return Object.assign(issues.get(Number(match[1])), body);
		return {};
	};
	const release = (runId, conclusion, event = 'push') =>
		run(
			{
				GITHUB_REPOSITORY: 'lushly-dev/afd',
				GITHUB_TOKEN: 'tok',
				WORKFLOW_NAME: 'Release',
				RUN_CONCLUSION: conclusion,
				RUN_EVENT: event,
				RUN_ID: String(runId),
				RUN_URL: `https://github.com/lushly-dev/afd/actions/runs/${runId}`,
				RUN_SHA: `${runId}abcdef1234567890`,
				RUN_DATE: `2026-12-05T0${runId % 10}:00:00Z`,
			},
			api
		);

	// Nine failing pushes, as on 2026-12-05: one issue, no comments.
	for (let id = 101; id <= 109; id++) await release(id, 'failure');
	assert.equal(issues.size, 1);
	const issue = issues.get(300);
	assert.equal(issue.title, issueTitleFor('Release', 'push'));
	assert.deepEqual(issue.labels, ISSUE_LABELS);
	assert.ok(!writes.some((w) => w.endsWith('/comments')), 'a push failure never comments');
	assert.match(
		issue.body,
		/Failing runs since this opened:\*\* at least 9 \(first 2026-12-05T01:00:00Z\)/
	);
	assert.match(issue.body, /actions\/runs\/109/);

	// A slower, older run finishing late neither counts again nor closes the issue.
	assert.equal((await release(105, 'failure')).reason, 'older-run');
	assert.equal((await release(104, 'success')).reason, 'older-run');
	assert.equal(issue.state, 'open');
	assert.match(issue.body, /at least 9 /);

	// A recovery dispatch is the operator's own run; it is not tracked.
	assert.equal((await release(110, 'failure', 'workflow_dispatch')).reason, 'untracked');

	// A rerun of the latest failing run keeps its id; when it passes, it closes the issue.
	writes.length = 0;
	await release(109, 'success');
	assert.equal(issue.state, 'closed');
	assert.deepEqual(writes, ['POST /issues/300/comments', 'PATCH /issues/300']);

	// Push runs of a workflow outside PUSH_WATCHED are never tracked.
	const other = await run(
		{
			GITHUB_REPOSITORY: 'lushly-dev/afd',
			GITHUB_TOKEN: 'tok',
			WORKFLOW_NAME: 'Rust',
			RUN_CONCLUSION: 'failure',
			RUN_EVENT: 'push',
		},
		api
	);
	assert.equal(other.reason, 'untracked');
	assert.equal(issues.size, 1);
});

test('a person editing a push issue cannot move its first failure date (#470)', () => {
	const failure = {
		workflowName: 'Release',
		conclusion: 'failure',
		event: 'push',
		runUrl: 'https://github.com/lushly-dev/afd/actions/runs/201',
		sha: 'abcdef1234567890',
	};
	const opened = planIssueAction({
		...failure,
		existingIssues: [],
		date: '2026-12-05T01:00:00Z',
		runId: 201,
	});
	const edited = opened.body.replace('Later failures', 'Later failures (first seen in a deploy)');
	const issue = { number: 7, body: edited, user: { login: 'github-actions[bot]' } };
	const next = planIssueAction({
		...failure,
		existingIssues: [issue],
		date: '2026-12-05T02:00:00Z',
		runId: 202,
	});
	assert.equal(next.action, 'update');
	assert.match(next.body, /\(first 2026-12-05T01:00:00Z\)/);
});
