#!/usr/bin/env node
import { resolve } from 'node:path';
/**
 * Opens, updates, or closes one tracking issue per watched workflow (#1799, #470).
 *
 * Driven by `.github/workflows/scheduled-failure-issue.yml` when a watched run on main completes:
 * every scheduled workflow's scheduled runs, and the push runs of the workflows in PUSH_WATCHED,
 * which run on every push to main and have no schedule (Release failed silently on 15 pushes
 * before #452, and on 9 more on 2026-12-05).
 *   - a failing conclusion: finds the open issue carrying the workflow's marker and records the
 *     failure on it, or opens one issue if none is open. A scheduled failure appends a comment;
 *     a push failure rewrites the issue body's latest run and count instead, so a run of failures
 *     on busy days leaves one issue and no comment per push.
 *   - conclusion === 'success': posts a recovery comment and closes the open issue. For a push
 *     run, not when it is older than the failure the issue last recorded: runs on main can finish
 *     out of order. The failure count is a lower bound, since an older failure finishing late is
 *     not counted and the workflow's concurrency group can drop a pending event in a burst.
 *     Known limit: an older failure that finishes after the issue closed opens a new one, which
 *     the next passing push closes.
 *
 * Uses only Node's built-in `fetch` and `GITHUB_TOKEN`.
 */
import { pathToFileURL } from 'node:url';

export const ISSUE_LABELS = ['area:ci', 'type:bug'];
export const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
export const BOT_AUTHORS = new Set(['github-actions[bot]', 'app/github-actions']);
/** Workflows whose push runs on main are tracked as well as scheduled ones. */
export const PUSH_WATCHED = ['Release'];

const LAST_RUN = /<!-- last-failure-run: (\d+) -->/;
const COUNT = /<!-- failure-count: (\d+) -->/;
const FIRST = /<!-- first-failure: (\S+) -->/;

export function markerFor(workflowName) {
	return `<!-- scheduled-failure: ${workflowName} -->`;
}

export function issueTitleFor(workflowName, event = 'schedule') {
	return event === 'push'
		? `ci: ${workflowName} workflow failing on main`
		: `ci: scheduled ${workflowName} workflow failed`;
}

function runLines({ runUrl, sha, date }) {
	const shortSha = (sha ?? '').slice(0, 12) || 'unknown';
	return [
		`- **Run:** ${runUrl}`,
		`- **Commit:** \`${shortSha}\``,
		`- **Recorded:** ${date || new Date().toISOString()}`,
	];
}

function runIdMarker(runId) {
	return /^\d+$/.test(String(runId ?? '')) ? [`<!-- last-failure-run: ${runId} -->`] : [];
}

export function buildIssueBody({
	workflowName,
	conclusion = 'failure',
	event = 'schedule',
	runUrl,
	sha,
	date,
	runId,
	count = 1,
	firstDate,
}) {
	const verb = conclusion === 'timed_out' ? 'timed out' : 'failed';
	if (event === 'push') {
		return [
			markerFor(workflowName),
			...runIdMarker(runId),
			`<!-- failure-count: ${count} -->`,
			`<!-- first-failure: ${firstDate || date || new Date().toISOString()} -->`,
			`The **${workflowName}** workflow ${verb} on a push to \`main\` (\`${conclusion}\`).`,
			'',
			...runLines({ runUrl, sha, date }),
			`- **Failing runs since this opened:** at least ${count}${firstDate ? ` (first ${firstDate})` : ''}`,
			'',
			'Later failures update this issue instead of commenting; the next passing run on `main` closes it.',
		].join('\n');
	}
	return [
		markerFor(workflowName),
		`The scheduled **${workflowName}** workflow ${verb} on \`main\` (\`${conclusion}\`).`,
		'',
		...runLines({ runUrl, sha, date }),
		'',
		'Further consecutive failures append to this issue; a passing scheduled run closes it.',
	].join('\n');
}

export function buildUpdateComment({
	workflowName,
	conclusion,
	event = 'schedule',
	runUrl,
	sha,
	date,
}) {
	const label = event === 'push' ? `**${workflowName}**` : `Scheduled **${workflowName}**`;
	const head =
		conclusion === 'success'
			? `${label} workflow recovered and passed.`
			: `${label} workflow failed again (\`${conclusion}\`).`;
	return [head, '', ...runLines({ runUrl, sha, date })].join('\n');
}

/** The first recorded date in a push issue's body, kept across its rewrites. */
function firstDateOf(body) {
	return FIRST.exec(body ?? '')?.[1] ?? /- \*\*Recorded:\*\* (\S+)/.exec(body ?? '')?.[1];
}

/** Decide the exact GitHub API action from existing open issues and the run conclusion. */
export function planIssueAction({
	existingIssues,
	workflowName,
	conclusion,
	event = 'schedule',
	runUrl,
	sha,
	date,
	runId,
}) {
	const marker = markerFor(workflowName);
	const run = { workflowName, conclusion, event, runUrl, sha, date, runId };
	// Match strictly by marker + GitHub Actions bot author so manually filed issues are never hijacked.
	const match = existingIssues.find(
		(issue) =>
			!issue.pull_request && issue.body?.includes(marker) && BOT_AUTHORS.has(issue.user?.login)
	);
	const lastFailure = Number(LAST_RUN.exec(match?.body ?? '')?.[1] ?? 0);
	// Only a push issue's body keeps its latest failure's run id; a scheduled one's comments do.
	const older =
		event === 'push' &&
		lastFailure > 0 &&
		/^\d+$/.test(String(runId ?? '')) &&
		Number(runId) < lastFailure;

	if (FAILURE_CONCLUSIONS.has(conclusion)) {
		if (match && event === 'push') {
			// An older failure finishing late is already covered by the newer one the body shows.
			if (older) return { action: 'noop', issueNumber: match.number, reason: 'older-run' };
			const count = Number(COUNT.exec(match.body)?.[1] ?? 1) + 1;
			return {
				action: 'update',
				issueNumber: match.number,
				body: buildIssueBody({ ...run, count, firstDate: firstDateOf(match.body) }),
			};
		}
		if (match) {
			return { action: 'comment', issueNumber: match.number, body: buildUpdateComment(run) };
		}
		return {
			action: 'create',
			title: issueTitleFor(workflowName, event),
			labels: ISSUE_LABELS,
			body: buildIssueBody(run),
		};
	}

	if (conclusion === 'success' && match) {
		if (older) return { action: 'noop', issueNumber: match.number, reason: 'older-run' };
		return { action: 'close', issueNumber: match.number, body: buildUpdateComment(run) };
	}

	return { action: 'noop' };
}

async function githubApi(repository, token, path, options = {}) {
	const url = `https://api.github.com/repos/${repository}${path}`;
	const response = await fetch(url, {
		...options,
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${token}`,
			'X-GitHub-Api-Version': '2022-11-28',
			...(options.body ? { 'Content-Type': 'application/json' } : {}),
			...options.headers,
		},
	});
	if (!response.ok) {
		const text = await response.text();
		throw new Error(
			`GitHub API ${options.method ?? 'GET'} ${path} failed (${response.status}): ${text}`
		);
	}
	return response.json();
}

export async function run(env = process.env, api = githubApi) {
	const repository = env.GITHUB_REPOSITORY;
	const token = env.GITHUB_TOKEN;
	const workflowName = env.WORKFLOW_NAME;
	const conclusion = env.RUN_CONCLUSION;
	const event = env.RUN_EVENT || 'schedule';
	const runUrl = env.RUN_URL ?? '';
	const sha = env.RUN_SHA ?? '';
	const date = env.RUN_DATE ?? new Date().toISOString();
	const runId = env.RUN_ID ?? '';

	if (!repository || !token || !workflowName || !conclusion) {
		throw new Error(
			'Missing required environment variables: GITHUB_REPOSITORY, GITHUB_TOKEN, WORKFLOW_NAME, RUN_CONCLUSION'
		);
	}
	// The workflow's own filter keeps other runs out; this keeps a widened filter from opening
	// an issue for every pull request's push.
	if (event !== 'schedule' && !(event === 'push' && PUSH_WATCHED.includes(workflowName))) {
		console.log(`Not tracking ${event} runs of ${workflowName}`);
		return { action: 'noop', reason: 'untracked' };
	}

	const existingIssues = [];
	for (let page = 1; ; page++) {
		const batch = await api(
			repository,
			token,
			`/issues?state=open&labels=${encodeURIComponent('area:ci')}&per_page=100&page=${page}`
		);
		existingIssues.push(...batch);
		if (batch.length < 100) break;
	}
	const plan = planIssueAction({
		existingIssues,
		workflowName,
		conclusion,
		event,
		runUrl,
		sha,
		date,
		runId,
	});

	if (plan.action === 'create') {
		const created = await api(repository, token, '/issues', {
			method: 'POST',
			body: JSON.stringify({ title: plan.title, body: plan.body, labels: plan.labels }),
		});
		console.log(`Opened failure issue #${created.number} for ${workflowName}`);
		return { ...plan, issueNumber: created.number };
	}

	if (plan.action === 'comment') {
		await api(repository, token, `/issues/${plan.issueNumber}/comments`, {
			method: 'POST',
			body: JSON.stringify({ body: plan.body }),
		});
		console.log(`Updated failure issue #${plan.issueNumber} for ${workflowName}`);
		return plan;
	}

	if (plan.action === 'update') {
		await api(repository, token, `/issues/${plan.issueNumber}`, {
			method: 'PATCH',
			body: JSON.stringify({ body: plan.body }),
		});
		console.log(`Recorded another failure on issue #${plan.issueNumber} for ${workflowName}`);
		return plan;
	}

	if (plan.action === 'close') {
		await api(repository, token, `/issues/${plan.issueNumber}/comments`, {
			method: 'POST',
			body: JSON.stringify({ body: plan.body }),
		});
		await api(repository, token, `/issues/${plan.issueNumber}`, {
			method: 'PATCH',
			body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
		});
		console.log(`Closed recovered failure issue #${plan.issueNumber} for ${workflowName}`);
		return plan;
	}

	console.log(`No failure issue action needed for ${workflowName} (${conclusion})`);
	return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	run().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
