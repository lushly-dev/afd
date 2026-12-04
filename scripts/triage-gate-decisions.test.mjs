import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	issueViolations,
	isUntriaged,
	loadDefinitions,
	loadTrustedAuthors,
} from './issue-labels.mjs';
import {
	DEFAULT_EPIC,
	DEFAULT_LABELS,
	decisionMarker,
	findExistingIssue,
	formatDecisionIssue,
	formatTarget,
	ISSUE_LIMIT,
	parseReportPayload,
	run,
	selectActionableDecisions,
} from './triage-gate-decisions.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFINITIONS = loadDefinitions();
const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
const required = process.env.AFD_REQUIRE_TOOLS === '1';
const needsUv = !hasUv && !required ? 'needs uv' : false;

const temporary = [];
after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temporary.push(dir);
	return dir;
}

/** Build a fake `gh` executor that tracks open issues, creates new ones, and records sub-issue links. */
function fakeGh({
	issues = [],
	parents: initialParents = {},
	nextNumber = 4000,
	epicNumber = DEFAULT_EPIC,
	failList = false,
	failReadback = false,
	failAttachCount = 0,
	failCreateOnCall = 0,
} = {}) {
	const calls = [];
	const store = issues.map((issue) => ({ ...issue }));
	const parents = new Map(Object.entries(initialParents).map(([k, v]) => [Number(k), v]));
	let seq = nextNumber;
	let attachFailuresLeft = failAttachCount;
	let createCount = 0;

	const gh = (args) => {
		calls.push(args);
		const key = `${args[0]} ${args[1]}`;
		if (key === 'issue list') {
			if (failList) throw new Error('gh issue list failed: HTTP 502');
			return JSON.stringify(store);
		}
		if (key === 'issue create') {
			createCount += 1;
			if (failCreateOnCall > 0 && createCount === failCreateOnCall) {
				throw new Error('gh issue create failed: HTTP 503');
			}
			const title = args[args.indexOf('--title') + 1];
			const body = args[args.indexOf('--body') + 1];
			const repoFlagIdx = args.indexOf('--repo');
			const repoSlug = repoFlagIdx >= 0 ? args[repoFlagIdx + 1] : 'lushly-dev/afd';
			const labels = [];
			for (let i = 0; i < args.length; i++) {
				if (args[i] === '--label') labels.push({ name: args[i + 1] });
			}
			const number = seq++;
			const url = `https://github.com/${repoSlug}/issues/${number}`;
			store.push({ number, title, body, url, labels });
			return `${url}\n`;
		}
		if (key === 'api graphql') {
			const query = args.find((a) => a.startsWith('query=')) || '';
			if (query.includes('issue(number:$n){id}')) {
				const numArg = args.find((a) => a.startsWith('n='));
				const num = Number(numArg.slice(2));
				return JSON.stringify({
					data: { repository: { issue: { id: `I_node_${num}` } } },
				});
			}
			if (query.includes('addSubIssue')) {
				if (attachFailuresLeft > 0) {
					attachFailuresLeft -= 1;
					throw new Error('gh api graphql failed: HTTP 502');
				}
				const epicId = args.find((a) => a.startsWith('epic=')).slice(5);
				const childId = args.find((a) => a.startsWith('child=')).slice(6);
				const epicNum = Number(epicId.replace('I_node_', ''));
				const childNum = Number(childId.replace('I_node_', ''));
				parents.set(childNum, epicNum);
				return JSON.stringify({ data: { addSubIssue: { issue: { number: epicNum } } } });
			}
			if (query.includes('parent{number}')) {
				const num = Number(args.find((a) => a.startsWith('n=')).slice(2));
				const parent = failReadback ? null : (parents.get(num) ?? null);
				return JSON.stringify({
					data: { repository: { issue: { parent: parent ? { number: parent } : null } } },
				});
			}
		}
		throw new Error(`unexpected gh call: ${args.join(' ')}`);
	};

	return { gh, calls, store, parents, epicNumber };
}

function makeFakeSpawn(responses) {
	const calls = [];
	const queue = [...responses];
	const spawn = (cmd, args, options) => {
		calls.push({ cmd, args, options });
		const next = queue.shift();
		if (!next) throw new Error(`unexpected spawn: ${cmd} ${args.join(' ')}`);
		return next;
	};
	return { spawn, calls };
}

function execCli(argv, opts = {}) {
	const out = [];
	const err = [];
	const code = run(argv, {
		...opts,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out: out.join('\n'), err: err.join('\n') };
}

function reportJson(rows, { moreRows = 0, repository = 'lushly-dev/afd' } = {}) {
	return JSON.stringify({
		success: true,
		data: {
			repository,
			rows,
			more: { rows: moreRows },
			undecided: [],
			totals: { decisions: rows.length },
		},
	});
}

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((k) => [k, canonical(value[k])])
		);
	}
	return value;
}

function sealDecision(entry) {
	const withoutDigest = Object.fromEntries(Object.entries(entry).filter(([k]) => k !== 'digest'));
	const content = canonical(withoutDigest);
	const digest = createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
	return `${JSON.stringify({ ...content, digest })}\n`;
}

const CONTRADICTED_ROW = {
	decision: 'ci-browser-daily',
	kind: 'moved-to-daily',
	date: '2026-10-01',
	days_since: 60,
	target: { workflow: 'ci.yml', job: 'browser' },
	files: ['.github/workflows/ci.yml'],
	look_again: '2027-01-01',
	due: false,
	state: 'contradicted',
	scheduled_failures: 2,
	contradicted_by: { run: 9012, attempt: 1, created: '2026-11-29T06:00:00Z' },
	since: { runs_skipped: 42, minutes: 210 },
	replay: { days: 30, runs_considered: 50, runs_skipped: 45, minutes: 225 },
	replaces: null,
};

const DUE_ROW = {
	decision: 'docs-narrow-trigger',
	kind: 'trigger-narrowed',
	date: '2026-08-01',
	days_since: 120,
	target: { workflow: 'docs.yml' },
	files: ['.github/workflows/docs.yml'],
	look_again: '2026-11-01',
	due: true,
	state: 'holding',
	since: { runs_skipped: 18, minutes: 36 },
	failures_elsewhere: 0,
	replaces: null,
};

const BOTH_ROW = {
	decision: 'rust-daily-old',
	kind: 'moved-to-daily',
	date: '2026-07-01',
	days_since: 150,
	target: { workflow: 'rust.yml' },
	files: ['.github/workflows/rust.yml'],
	look_again: '2026-10-01',
	due: true,
	state: 'contradicted',
	scheduled_failures: 1,
	contradicted_by: { run: 9099, attempt: 1, created: '2026-11-28T06:00:00Z' },
	replaces: null,
};

describe('selectActionableDecisions', () => {
	it('selects contradicted and due standing decisions, deduplicates both, and skips superseded', () => {
		const rows = [
			{ decision: 'healthy-holding', kind: 'trigger-narrowed', state: 'holding', due: false },
			{ decision: 'healthy-kept', kind: 'kept', state: 'kept', due: false },
			{
				decision: 'old-superseded',
				kind: 'moved-to-daily',
				state: 'superseded',
				due: true,
				replaced_by: 'rust-daily-old',
				superseded_by: 'rust-daily-old',
			},
			DUE_ROW,
			BOTH_ROW,
			CONTRADICTED_ROW,
		];
		const selected = selectActionableDecisions(rows);
		assert.deepEqual(
			selected.map((s) => [s.id, s.reasons]),
			[
				['ci-browser-daily', ['contradicted']],
				['rust-daily-old', ['contradicted', 'due']],
				['docs-narrow-trigger', ['due']],
			]
		);
	});

	it('test_reg_15_deterministic_ascii_sort: sorts IDs by ASCII code point independent of locale', () => {
		const rows = [
			{ decision: 'a-decision', kind: 'kept', state: 'holding', due: true },
			{ decision: 'B-decision', kind: 'kept', state: 'holding', due: true },
		];
		assert.deepEqual(
			selectActionableDecisions(rows).map((s) => s.id),
			['B-decision', 'a-decision']
		);
	});
});

describe('findExistingIssue', () => {
	it('matches exact marker, visible ref, and bounded title without prefix collisions', () => {
		const open = [
			{
				number: 101,
				title: 'chore(ci): review due gate decision ci-node-22',
				body: `${decisionMarker('ci-node-22')}\n\nGate decision: \`ci-node-22\``,
			},
			{
				number: 102,
				title: 'Unrelated mention of docs-narrow-trigger in a feature issue',
				body: 'No marker here',
			},
			{
				number: 103,
				title: 'Follow up on gate decision manual-id',
				body: 'Hand-filed issue',
			},
		];

		// Prefix collision must NOT match `ci-node-22`
		assert.equal(findExistingIssue('ci-node', open), null);
		// Exact marker match works
		assert.equal(findExistingIssue('ci-node-22', open)?.number, 101);
		// Unrelated title without "gate decision" must NOT match
		assert.equal(findExistingIssue('docs-narrow-trigger', open), null);
		// Hand-filed title mentioning "gate decision <id>" matches
		assert.equal(findExistingIssue('manual-id', open)?.number, 103);
	});

	it('test_reg_13_plural_title_and_epic_self_exclusion: matches plural "gate decisions" and ignores epic #1387 itself', () => {
		const open = [
			{
				number: DEFAULT_EPIC,
				title: 'Epic: Test integrity and trends',
				body: 'Roll-up lists Gate decision: `ci-browser-daily` in summary.',
			},
			{
				number: 205,
				title: 'Review gate decisions plural-case',
				body: 'Hand-filed plural title',
			},
		];
		assert.equal(findExistingIssue('ci-browser-daily', open, { epic: DEFAULT_EPIC }), null);
		assert.equal(findExistingIssue('plural-case', open, { epic: DEFAULT_EPIC })?.number, 205);
	});
});

describe('formatDecisionIssue, formatTarget, SKILL.md & labels contract', () => {
	it('produces valid untriaged labels defined in .github/labels.json and valid next-step command', () => {
		assert.deepEqual(
			issueViolations(
				{ labels: DEFAULT_LABELS, assigned: false },
				DEFINITIONS,
				loadTrustedAuthors()
			),
			[]
		);
		assert.equal(isUntriaged(DEFAULT_LABELS), true);

		const spec = formatDecisionIssue(
			{ id: CONTRADICTED_ROW.decision, reasons: ['contradicted'], row: CONTRADICTED_ROW },
			{ epic: DEFAULT_EPIC }
		);
		assert.equal(spec.title, 'chore(ci): review contradicted gate decision ci-browser-daily');
		assert.ok(spec.body.includes(decisionMarker('ci-browser-daily')));
		assert.ok(spec.body.includes('#1387'));
		assert.ok(spec.body.includes('scheduled run `9012`'));
		assert.ok(!spec.body.includes('--by decision --decision'));
	});

	it('test_reg_05_cli_validation_check_clean_and_format_target: validates CLI errors, check exit 0, non-workflow targets, and SKILL.md references', () => {
		// Non-workflow target shapes
		assert.equal(formatTarget({ class: 'logic', area: 'packages/core' }), 'logic in packages/core');
		assert.equal(formatTarget({ pull_request: 123, finding: '4' }), 'PR #123 finding #4');
		assert.equal(formatTarget({ commit: '0123456789abcdef1234' }), 'commit 0123456789ab');
		assert.equal(formatTarget(null), 'unknown');

		// CLI argument validation errors
		for (const badArgv of [
			[],
			['bogus'],
			['check', 'extra'],
			['check', '--epic', '0'],
			['check', '--days', 'abc'],
		]) {
			const res = execCli(badArgv, { gh: fakeGh().gh });
			assert.equal(res.code, 2, `expected exit 2 for ${JSON.stringify(badArgv)}`);
		}

		// `check` returns exit 0 when all actionable decisions are already tracked & attached
		const fake = fakeGh({
			issues: [
				{
					number: 3901,
					title: 'chore(ci): review due gate decision docs-narrow-trigger',
					body: decisionMarker('docs-narrow-trigger'),
					url: 'https://github.com/lushly-dev/afd/issues/3901',
					labels: [],
				},
			],
			parents: { 3901: DEFAULT_EPIC },
		});
		const cleanCheck = execCli(['check', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: reportJson([DUE_ROW]), stderr: '' }]).spawn,
		});
		assert.equal(cleanCheck.code, 0, cleanCheck.err);
		assert.equal(JSON.parse(cleanCheck.out).already_tracked.length, 1);

		// SKILL.md references live outside the uv-gated test so they always run
		const skillText = readFileSync(
			join(REPO_ROOT, '.claude/skills/triage-issues/SKILL.md'),
			'utf8'
		);
		assert.ok(skillText.includes('scripts/triage-gate-decisions.mjs'));
		assert.ok(skillText.includes('gate-outcome-report --by decision'));
	});
});

describe('triage-gate-decisions CLI modes', () => {
	it('check mode is strictly read-only and reports missing vs tracked decisions', () => {
		const { gh, calls } = fakeGh({
			issues: [
				{
					number: 3901,
					title: 'chore(ci): review due gate decision docs-narrow-trigger',
					body: decisionMarker('docs-narrow-trigger'),
					url: 'https://github.com/lushly-dev/afd/issues/3901',
					labels: [],
				},
			],
			parents: { 3901: DEFAULT_EPIC },
		});
		const { spawn } = makeFakeSpawn([
			{ status: 0, stdout: reportJson([CONTRADICTED_ROW, DUE_ROW]), stderr: '' },
		]);

		const res = execCli(['check', '--json'], { gh, spawn });
		assert.equal(res.code, 1);
		const parsed = JSON.parse(res.out);
		assert.equal(parsed.status, 'ok');
		assert.equal(parsed.actionable, 2);
		assert.equal(parsed.to_file.length, 1);
		assert.equal(parsed.to_file[0].decision, 'ci-browser-daily');
		assert.equal(parsed.already_tracked.length, 1);
		assert.equal(parsed.already_tracked[0].issue, 3901);
		// Strictly read-only: only issue list + parent readback query, zero mutations
		assert.ok(!calls.some((c) => c[0] === 'issue' && c[1] === 'create'));
		assert.ok(!calls.some((c) => c.some((a) => a.includes('addSubIssue'))));
	});

	it('file mode creates issues, attaches sub-issues under #1387 with readback, and does not duplicate on re-run', () => {
		const fake = fakeGh({ nextNumber: 4100 });
		const report = reportJson([CONTRADICTED_ROW, DUE_ROW]);

		// First pass: files both decisions and attaches both under #1387
		const first = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(first.code, 0, first.err);
		const firstData = JSON.parse(first.out);
		assert.equal(firstData.filed.length, 2);
		assert.deepEqual(
			firstData.filed.map((f) => [f.decision, f.number, f.epic]),
			[
				['ci-browser-daily', 4100, 1387],
				['docs-narrow-trigger', 4101, 1387],
			]
		);
		assert.equal(fake.parents.get(4100), 1387);
		assert.equal(fake.parents.get(4101), 1387);

		// Second pass against the same fake GitHub store: zero duplicates created!
		const callsBeforeSecond = fake.calls.length;
		const second = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(second.code, 0, second.err);
		const secondData = JSON.parse(second.out);
		assert.equal(secondData.filed.length, 0);
		assert.equal(secondData.attached.length, 0);
		assert.equal(secondData.already_tracked.length, 2);
		const secondCalls = fake.calls.slice(callsBeforeSecond);
		assert.ok(!secondCalls.some((c) => c[0] === 'issue' && c[1] === 'create'));
		assert.ok(!secondCalls.some((c) => c.some((a) => a.includes('addSubIssue'))));
	});

	it('test_reg_01_repo_and_cwd_propagated_to_gh: passes --repo from report.repository and cwd to gh', () => {
		const customCwd = makeTempDir('triage-cwd-');
		const report = reportJson([CONTRADICTED_ROW], { repository: 'other-org/other-repo' });
		const { spawn, calls } = makeFakeSpawn([
			{ status: 0, stdout: report, stderr: '' },
			{ status: 0, stdout: '[]', stderr: '' },
			{
				status: 0,
				stdout: JSON.stringify({ data: { repository: { issue: { id: 'I_epic' } } } }),
				stderr: '',
			},
			{ status: 0, stdout: 'https://github.com/other-org/other-repo/issues/55\n', stderr: '' },
			{
				status: 0,
				stdout: JSON.stringify({ data: { repository: { issue: { id: 'I_55' } } } }),
				stderr: '',
			},
			{
				status: 0,
				stdout: JSON.stringify({ data: { addSubIssue: { issue: { number: 1387 } } } }),
				stderr: '',
			},
			{
				status: 0,
				stdout: JSON.stringify({
					data: { repository: { issue: { parent: { number: 1387 } } } },
				}),
				stderr: '',
			},
		]);

		const res = execCli(['file', '--json'], { spawn, cwd: customCwd });
		assert.equal(res.code, 0, res.err);
		const ghCalls = calls.filter((c) => c.cmd === 'gh');
		assert.ok(ghCalls.length >= 2);
		for (const call of ghCalls) {
			assert.equal(call.options?.cwd, customCwd);
		}
		const listCall = ghCalls.find((c) => c.args[0] === 'issue' && c.args[1] === 'list');
		const createCall = ghCalls.find((c) => c.args[0] === 'issue' && c.args[1] === 'create');
		assert.equal(listCall.args[listCall.args.indexOf('--repo') + 1], 'other-org/other-repo');
		assert.equal(createCall.args[createCall.args.indexOf('--repo') + 1], 'other-org/other-repo');
	});

	it('test_reg_02_interrupted_attach_recovers_on_retry: reports orphaned issue on attach failure and attaches it on next run', () => {
		const fake = fakeGh({ nextNumber: 5000, failAttachCount: 1 });
		const report = reportJson([CONTRADICTED_ROW, DUE_ROW]);

		// Run 1: creates #5000, fails on addSubIssue -> exits 2 naming #5000 and its URL
		const run1 = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(run1.code, 2);
		assert.match(run1.err, /#5000/);
		assert.match(run1.err, /issues\/5000/);
		assert.equal(fake.parents.has(5000), false);

		// Check mode flags #5000 as unattached (exit 1)
		const checkBetween = execCli(['check', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(checkBetween.code, 1);
		const checkData = JSON.parse(checkBetween.out);
		assert.equal(checkData.unattached.length, 1);
		assert.equal(checkData.unattached[0].issue, 5000);

		// Run 2: self-heals by attaching #5000 under #1387 AND creating+attaching #5001
		const run2 = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(run2.code, 0, run2.err);
		const run2Data = JSON.parse(run2.out);
		assert.equal(run2Data.attached.length, 1);
		assert.equal(run2Data.attached[0].issue, 5000);
		assert.equal(run2Data.filed.length, 1);
		assert.equal(run2Data.filed[0].number, 5001);
		assert.equal(fake.parents.get(5000), 1387);
		assert.equal(fake.parents.get(5001), 1387);
	});

	it('test_reg_03_issue_limit_fails_closed: refuses to proceed when gh issue list hits ISSUE_LIMIT', () => {
		const manyIssues = Array.from({ length: ISSUE_LIMIT }, (_, i) => ({
			number: i + 1,
			title: `Issue ${i + 1}`,
			body: '',
			url: `https://github.com/lushly-dev/afd/issues/${i + 1}`,
			labels: [],
		}));
		const fake = fakeGh({ issues: manyIssues });
		const res = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: reportJson([CONTRADICTED_ROW]), stderr: '' }])
				.spawn,
		});
		assert.equal(res.code, 2);
		assert.match(res.err, /limit 2000/i);
		assert.ok(!fake.calls.some((c) => c[0] === 'issue' && c[1] === 'create'));
	});

	it('test_reg_04_empty_report_file_rejected: rejects --report-file "" without invoking botcore', () => {
		const { spawn, calls } = makeFakeSpawn([]);
		const res = execCli(['check', '--report-file', ''], { gh: fakeGh().gh, spawn });
		assert.equal(res.code, 2);
		assert.match(res.err, /--report-file/);
		assert.equal(calls.length, 0);
	});

	it('test_reg_09_partial_file_failure_reports_created_issues: names already-filed issues in stderr when a later create fails', () => {
		const fake = fakeGh({ nextNumber: 4300, failCreateOnCall: 2 });
		const report = reportJson([CONTRADICTED_ROW, DUE_ROW]);
		const res = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(res.code, 2);
		assert.match(res.err, /already filed: #4300 \(ci-browser-daily\)/);
	});

	it('skips cleanly (exit 0) when gate-outcome-report returns NOT_COLLECTED or botcore is absent', () => {
		const fake = fakeGh();
		const notCollected = JSON.stringify({
			success: false,
			error: { code: 'NOT_COLLECTED', message: 'No record on this machine' },
		});
		const res1 = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ status: 1, stdout: notCollected, stderr: '' }]).spawn,
		});
		assert.equal(res1.code, 0);
		const data1 = JSON.parse(res1.out);
		assert.equal(data1.status, 'skipped');
		assert.equal(data1.reason, 'not-collected');
		assert.equal(fake.calls.length, 0);

		// Tool missing (ENOENT for both uv and botcore)
		const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
		const res2 = execCli(['check', '--json'], {
			gh: fake.gh,
			spawn: makeFakeSpawn([{ error: enoent }, { error: enoent }]).spawn,
		});
		assert.equal(res2.code, 0);
		const data2 = JSON.parse(res2.out);
		assert.equal(data2.status, 'skipped');
		assert.equal(data2.reason, 'tool-unavailable');
	});

	it('fails closed with exit 2 on gh failure, non-NOT_COLLECTED report error, or failed parent readback', () => {
		const report = reportJson([CONTRADICTED_ROW]);

		const ghFailed = execCli(['check'], {
			gh: fakeGh({ failList: true }).gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(ghFailed.code, 2);
		assert.match(ghFailed.err, /HTTP 502/);

		const badReport = JSON.stringify({
			success: false,
			error: { code: 'SETTINGS_REFUSED', message: 'Invalid settings' },
		});
		const reportFailed = execCli(['check'], {
			gh: fakeGh().gh,
			spawn: makeFakeSpawn([{ status: 1, stdout: badReport, stderr: '' }]).spawn,
		});
		assert.equal(reportFailed.code, 2);
		assert.match(reportFailed.err, /SETTINGS_REFUSED/);

		const readbackFailed = execCli(['file'], {
			gh: fakeGh({ failReadback: true }).gh,
			spawn: makeFakeSpawn([{ status: 0, stdout: report, stderr: '' }]).spawn,
		});
		assert.equal(readbackFailed.code, 2);
		assert.match(readbackFailed.err, /readback failed/i);

		assert.throws(() => parseReportPayload('not json'), /invalid JSON/);
	});

	it('test_reg_10_more_rows_omitted_fails_check_mode: fetches --due separately and exits 1 in check mode even when visible rows are clean', () => {
		const fake = fakeGh();
		const { spawn, calls } = makeFakeSpawn([
			{ status: 0, stdout: reportJson([], { moreRows: 5 }), stderr: '' },
			{ status: 0, stdout: reportJson([], { moreRows: 0 }), stderr: '' },
		]);
		const res = execCli(['check', '--json'], { gh: fake.gh, spawn });
		assert.equal(res.code, 1);
		const data = JSON.parse(res.out);
		assert.equal(calls.length, 2);
		assert.ok(calls[1].args.includes('--due'));
		assert.equal(data.warnings.length, 1);
		assert.match(data.warnings[0], /omitted 5 older decision/);
	});

	it('end-to-end: invokes real botcore gate-outcome-report directly (NOT_COLLECTED skip + planted contradicted/due decisions without duplicates)', {
		skip: needsUv,
	}, () => {
		assert.ok(hasUv, 'uv is required when AFD_REQUIRE_TOOLS=1');
		const work = makeTempDir('triage-gate-e2e-');
		const repoDir = join(work, 'repo');
		const emptyStateDir = join(work, 'empty-state');
		const stateDir = join(work, 'state');
		mkdirSync(join(repoDir, '.github/workflows'), { recursive: true });
		mkdirSync(join(repoDir, 'scripts/policy/gate-decisions'), { recursive: true });
		mkdirSync(emptyStateDir, { recursive: true });
		mkdirSync(join(stateDir, 'lushly-dev/afd'), { recursive: true });

		const git = (args) =>
			execFileSync(
				'git',
				[
					'-C',
					repoDir,
					'-c',
					'user.name=Test',
					'-c',
					'user.email=test@example.invalid',
					'-c',
					'commit.gpgsign=false',
					...args,
				],
				{ encoding: 'utf8' }
			);
		git(['init', '-q', '-b', 'main']);
		git(['remote', 'add', 'origin', 'https://github.com/lushly-dev/afd.git']);

		writeFileSync(
			join(repoDir, '.github/workflows/shed.yml'),
			[
				'name: Shed',
				'on:',
				'  pull_request:',
				'  schedule:',
				"    - cron: '0 6 * * *'",
				'jobs:',
				'  browser:',
				'    runs-on: ubuntu-latest',
				'    steps:',
				'      - run: pnpm test:browser',
				'',
			].join('\n')
		);
		git(['add', '-A']);
		git(['commit', '-q', '-m', 'seed workflow without decisions']);
		git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

		const botcoreProject = join(REPO_ROOT, 'endpoints/botcore');
		// Botcore's machine settings are this test's own, whatever the machine running it says: no
		// shared skill-usage folder (it would bring other machines' records into the test's state,
		// #3672), a fixed machine name, and no away list or user skill folders, so the machine's
		// settings file is never read.
		const spawnWithState =
			(dir, parent = process.env) =>
			(cmd, args, opts) =>
				spawnSync(cmd, args, {
					encoding: 'utf8',
					maxBuffer: 16 * 1024 * 1024,
					...opts,
					env: {
						...parent,
						BOTCORE_GATE_OUTCOME_STATE: dir,
						BOTCORE_SKILL_USAGE_SHARED: '',
						BOTCORE_SKILL_USAGE_MACHINE: 'triage-gate-test',
						BOTCORE_SKILL_USAGE_AWAY: '',
						BOTCORE_SKILL_USAGE_USER_DIRS: '',
					},
				});

		const recentDay = new Date(Date.now() - 2 * 86_400_000).toISOString();
		const recPath = join(stateDir, 'lushly-dev/afd/record.jsonl');
		const wfPath = '.github/workflows/shed.yml';
		const shapeJobs = [['browser', ['Run pnpm test:browser']]];
		const shapeDigest = createHash('sha256')
			.update(JSON.stringify([wfPath, shapeJobs]), 'utf8')
			.digest('hex')
			.slice(0, 24);
		const shapeLine = {
			id: `shape:${shapeDigest}`,
			kind: 'shape',
			v: 3,
			at: recentDay,
			workflow: wfPath,
			jobs: shapeJobs,
		};
		const runLine = {
			id: 'run:8801:1',
			kind: 'run',
			v: 3,
			at: recentDay,
			run: 8801,
			attempt: 1,
			workflow: wfPath,
			name: 'Shed',
			event: 'schedule',
			status: 'completed',
			conclusion: 'failure',
			created: recentDay,
			started: recentDay,
			updated: recentDay,
			head: 'a'.repeat(40),
			base: null,
			pr: null,
		};
		const stepsLine = {
			id: 'steps:8801:1',
			kind: 'steps',
			v: 3,
			at: recentDay,
			run: 8801,
			attempt: 1,
			shape: shapeDigest,
			seconds: [[45.0, [45.0]]],
			conclusions: [['failure', ['failure']]],
		};

		// 1. Live invokeBotcoreReport against empty state & zero decisions -> NOT_COLLECTED clean skip
		const emptyFake = fakeGh();
		const skippedRes = execCli(['check', '--json'], {
			gh: emptyFake.gh,
			spawn: spawnWithState(emptyStateDir),
			cwd: repoDir,
			botcoreProject,
		});
		assert.equal(skippedRes.code, 0, skippedRes.err);
		const skippedData = JSON.parse(skippedRes.out);
		assert.equal(skippedData.status, 'skipped');
		assert.equal(skippedData.reason, 'not-collected');
		assert.equal(emptyFake.calls.length, 0);

		// 1b. Another machine's record, in a shared folder the parent environment
		//     names, never reaches a state of the test's own (#3672): the empty state still reads
		//     as nothing collected.
		const sharedDir = join(work, 'shared');
		const theirs = join(sharedDir, 'another-machine', 'gate-outcome', 'lushly-dev', 'afd');
		mkdirSync(theirs, { recursive: true });
		writeFileSync(
			join(theirs, 'record.jsonl'),
			`${[shapeLine, runLine, stepsLine].map((l) => JSON.stringify(l)).join('\n')}\n`
		);
		const sharedFake = fakeGh();
		const sharedRes = execCli(['check', '--json'], {
			gh: sharedFake.gh,
			spawn: spawnWithState(emptyStateDir, {
				...process.env,
				BOTCORE_SKILL_USAGE_SHARED: sharedDir,
				BOTCORE_SKILL_USAGE_MACHINE: 'this-machine',
			}),
			cwd: repoDir,
			botcoreProject,
		});
		assert.equal(sharedRes.code, 0, sharedRes.err);
		const sharedData = JSON.parse(sharedRes.out);
		assert.equal(sharedData.status, 'skipped', sharedRes.out);
		assert.equal(sharedData.reason, 'not-collected', sharedRes.out);
		assert.equal(sharedFake.calls.length, 0);

		// 2. Plant contradicted + due decisions and a v3 record.jsonl scheduled failure
		//    (mirrors endpoints/botcore/src/botcore/commands/gate_outcome/record.py: RULES=3, shape_digest)
		const contradictedDec = sealDecision({
			format: 2,
			id: 'shed-browser-daily',
			kind: 'moved-to-daily',
			date: '2026-10-01',
			target: { workflow: 'shed.yml', job: 'browser' },
			schedule: '0 6 * * *',
			approved: { by: 'owner', at: '2026-10-01', how: 'direct' },
			replay: null,
			files: ['.github/workflows/shed.yml'],
			evidence: ['Planted contradicted decision'],
			expected: 'Zero schedule failures',
			look_again: '2099-01-01',
			replaces: null,
		});
		const dueDec = sealDecision({
			format: 2,
			id: 'shed-old-kept',
			kind: 'kept',
			date: '2025-01-01',
			target: { workflow: 'shed.yml' },
			replay: null,
			files: ['.github/workflows/shed.yml'],
			evidence: ['Planted due decision'],
			expected: 'Review after look_again',
			look_again: '2025-06-01',
			replaces: null,
		});
		writeFileSync(
			join(repoDir, 'scripts/policy/gate-decisions/shed-browser-daily.json'),
			contradictedDec
		);
		writeFileSync(join(repoDir, 'scripts/policy/gate-decisions/shed-old-kept.json'), dueDec);
		git(['add', '-A']);
		git(['commit', '-q', '-m', 'seed decisions']);
		git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

		writeFileSync(
			recPath,
			`${[shapeLine, runLine, stepsLine].map((l) => JSON.stringify(l)).join('\n')}\n`
		);

		// 3. Run check -> file -> second file directly through invokeBotcoreReport (no --report-file)
		const fake = fakeGh({ nextNumber: 4200 });
		const liveSpawn = spawnWithState(stateDir);
		const checkRes = execCli(['check', '--json'], {
			gh: fake.gh,
			spawn: liveSpawn,
			cwd: repoDir,
			botcoreProject,
		});
		assert.equal(checkRes.code, 1, checkRes.err);
		const checkData = JSON.parse(checkRes.out);
		assert.deepEqual(
			checkData.to_file.map((i) => [i.decision, i.reasons]),
			[
				['shed-browser-daily', ['contradicted']],
				['shed-old-kept', ['due']],
			]
		);

		const fileRes = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: liveSpawn,
			cwd: repoDir,
			botcoreProject,
		});
		assert.equal(fileRes.code, 0, fileRes.err);
		const fileData = JSON.parse(fileRes.out);
		assert.equal(fileData.filed.length, 2);
		assert.equal(fake.parents.get(4200), 1387);
		assert.equal(fake.parents.get(4201), 1387);

		// Re-running file produces zero duplicates
		const rerunRes = execCli(['file', '--json'], {
			gh: fake.gh,
			spawn: liveSpawn,
			cwd: repoDir,
			botcoreProject,
		});
		assert.equal(rerunRes.code, 0, rerunRes.err);
		const rerunData = JSON.parse(rerunRes.out);
		assert.equal(rerunData.filed.length, 0);
		assert.equal(rerunData.attached.length, 0);
		assert.equal(rerunData.already_tracked.length, 2);
	});
});
