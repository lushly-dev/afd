#!/usr/bin/env node

/**
 * Inspect contradicted and due gate decisions from `gate-outcome-report --by decision`
 * and file sub-issues under the Test effectiveness epic (#1387) for any that do not
 * already have an open tracking issue.
 *
 * Usage:
 *   node scripts/triage-gate-decisions.mjs check [--json] [--days <n>] [--epic <n>] [--report-file <path>]
 *   node scripts/triage-gate-decisions.mjs file  [--json] [--days <n>] [--epic <n>] [--report-file <path>]
 *
 * Modes:
 *   check  Read-only. Reports which contradicted/due decisions need a new issue, which
 *          already have an open tracking issue, and whether any tracking issue is missing
 *          its sub-issue link to `--epic`. Never mutates GitHub.
 *   file   Creates an issue for each untracked contradicted/due decision, attaches it (and
 *          any unattached existing tracking issue) as a real sub-issue under `--epic` via
 *          GraphQL `addSubIssue`, and reads the parent link back to verify attachment.
 *
 * Clean skip:
 *   When no gate-outcome record exists on this machine (`NOT_COLLECTED`) or `botcore` is
 *   unavailable (`ENOENT`), the script prints a skip summary and exits 0 so triage passes
 *   can still run on machines without a local gate-outcome record.
 *
 * Exit codes:
 *   0  Clean (skipped, nothing to file/attach, or all needed issues filed and verified).
 *   1  In `check` mode, one or more decisions need filing/attachment or the report had
 *      coverage warnings (such as omitted older rows).
 *   2  Usage error, unreadable report, incomplete `gh issue list` at limit, failed `gh`
 *      call, or failed sub-issue attachment. Exit 2 always means "unknown / failed",
 *      never "nothing to do".
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_EPIC = 1387;
export const DEFAULT_REPO = 'lushly-dev/afd';
export const DEFAULT_LABELS = ['status:triage', 'type:chore', 'area:ci'];
export const REPORT_LIMIT = 75;
export const ISSUE_LIMIT = 2000;
const EXIT_OK = 0;
const EXIT_ACTION_NEEDED = 1;
const EXIT_ERROR = 2;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Machine-readable marker placed in every filed issue body for exact deduplication. */
export function decisionMarker(decisionId) {
	return `<!-- gate-decision:${decisionId} -->`;
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function asciiCompare(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Unwrap a `gate-outcome-report --by decision --json` payload.
 * Returns `{ status: 'ok', data }`, `{ status: 'skipped', reason, message }`, or throws.
 */
export function parseReportPayload(rawText) {
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		throw new Error(`gate-outcome-report returned invalid JSON: ${err.message}`);
	}
	if (!parsed || typeof parsed !== 'object') {
		throw new Error('gate-outcome-report returned a non-object JSON payload.');
	}
	if (parsed.success === false) {
		const code = parsed.error?.code;
		const message = parsed.error?.message || 'gate-outcome-report failed';
		if (code === 'NOT_COLLECTED') {
			return { status: 'skipped', reason: 'not-collected', message };
		}
		throw new Error(`gate-outcome-report failed (${code || 'ERROR'}): ${message}`);
	}
	const data = parsed.success === true ? parsed.data : parsed;
	if (!data || !Array.isArray(data.rows)) {
		throw new Error('gate-outcome-report payload is missing data.rows.');
	}
	return { status: 'ok', data };
}

/**
 * Select standing decisions that are contradicted and/or due for review.
 * Superseded decisions are excluded even when their historical `look_again` date has passed.
 */
export function selectActionableDecisions(rows) {
	const selected = [];
	const seen = new Set();
	for (const row of rows) {
		if (!row || typeof row !== 'object') continue;
		const id = row.decision;
		if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
		if (row.state === 'superseded' || row.replaced_by != null || row.superseded_by != null) {
			continue;
		}
		const contradicted = row.state === 'contradicted';
		const due = row.due === true;
		if (!contradicted && !due) continue;
		seen.add(id);
		const reasons = [];
		if (contradicted) reasons.push('contradicted');
		if (due) reasons.push('due');
		selected.push({ id, reasons, row });
	}
	selected.sort((a, b) => {
		const aContra = a.reasons.includes('contradicted') ? 0 : 1;
		const bContra = b.reasons.includes('contradicted') ? 0 : 1;
		if (aContra !== bContra) return aContra - bContra;
		return asciiCompare(a.id, b.id);
	});
	return selected;
}

/**
 * Find an existing open issue tracking `decisionId`, or return `null`.
 * Skips the epic issue itself so an epic summary never suppresses filing a sub-issue.
 * Matches exact HTML marker, exact backticked `Gate decision: \`<id>\`` line, or a
 * word-bounded `<id>` in a title mentioning `gate decision(s)`.
 */
export function findExistingIssue(decisionId, openIssues, { epic = DEFAULT_EPIC } = {}) {
	const marker = decisionMarker(decisionId);
	const visibleRef = `Gate decision: \`${decisionId}\``;
	const escaped = escapeRegExp(decisionId);
	const titlePattern = new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`);
	for (const issue of openIssues) {
		if (epic != null && issue.number === epic) continue;
		const body = typeof issue.body === 'string' ? issue.body : '';
		const title = typeof issue.title === 'string' ? issue.title : '';
		if (body.includes(marker) || body.includes(visibleRef)) {
			return issue;
		}
		if (/\bgate decisions?\b/i.test(title) && titlePattern.test(title)) {
			return issue;
		}
	}
	return null;
}

/** Render a human-readable summary of a decision's `target` object. */
export function formatTarget(target) {
	if (!target || typeof target !== 'object') return 'unknown';
	if (typeof target.workflow === 'string') {
		return [target.workflow, target.job, target.check].filter(Boolean).join(' / ');
	}
	if (typeof target.class === 'string' && typeof target.area === 'string') {
		return `${target.class} in ${target.area}`;
	}
	if (target.pull_request != null && target.finding != null) {
		return `PR #${target.pull_request} finding #${target.finding}`;
	}
	if (typeof target.commit === 'string') {
		return `commit ${target.commit.slice(0, 12)}`;
	}
	return JSON.stringify(target);
}

/** Build the title, labels, and Markdown body for a newly filed decision follow-up issue. */
export function formatDecisionIssue(item, { epic = DEFAULT_EPIC } = {}) {
	const { id, reasons, row } = item;
	const primary = reasons.includes('contradicted') ? 'contradicted' : 'due';
	const title = `chore(ci): review ${primary} gate decision ${id}`;
	const reasonText =
		reasons.length === 2
			? 'contradicted by a scheduled failure and past its `look_again` date'
			: primary === 'contradicted'
				? 'contradicted by a scheduled failure'
				: 'past its `look_again` date';

	const facts = [
		`- Gate decision: \`${id}\` (\`${row.kind || 'unknown'}\`, dated \`${row.date || 'unknown'}\`, look again \`${row.look_again || 'unknown'}\`)`,
		`- File: \`scripts/policy/gate-decisions/${id}.json\``,
		`- State: \`${row.state || 'unknown'}\` (\`due: ${Boolean(row.due)}\`)`,
		`- Target: \`${formatTarget(row.target)}\``,
	];
	if (row.contradicted_by && typeof row.contradicted_by === 'object') {
		const c = row.contradicted_by;
		facts.push(
			`- Contradicted by: scheduled run \`${c.run}\` attempt \`${c.attempt}\` at \`${c.created}\` (\`scheduled_failures: ${row.scheduled_failures ?? 1}\`)`
		);
	} else if (typeof row.scheduled_failures === 'number' && row.scheduled_failures > 0) {
		facts.push(`- Scheduled failures: ${row.scheduled_failures}`);
	}
	if (row.since && typeof row.since === 'object') {
		const replayNote =
			row.replay && typeof row.replay === 'object'
				? ` (replay estimated ${row.replay.runs_skipped} runs / ${row.replay.minutes} min over ${row.replay.days}d)`
				: '';
		facts.push(
			`- Since decision: ${row.since.runs_skipped} runs skipped, ${row.since.minutes} min saved${replayNote}`
		);
	}
	if (typeof row.failures_elsewhere === 'number') {
		facts.push(`- Failures elsewhere on skipped changes: ${row.failures_elsewhere}`);
	}
	if (row.later && typeof row.later === 'object') {
		const escapes = row.later.escapes === null ? 'unknown (main not collected)' : row.later.escapes;
		facts.push(`- Later outcomes: ${row.later.findings} findings, ${escapes} escapes`);
	}

	const body = [
		decisionMarker(id),
		'',
		`Gate decision \`${id}\` is ${reasonText}. Filed under #${epic} by \`triage-issues\`.`,
		'',
		'## Evidence',
		'',
		...facts,
		'',
		'## Next step',
		'',
		'Inspect `botcore gate-outcome-report --by decision` (and `botcore gate-outcome-replay` for workflow decisions), then record a replacement decision with `node scripts/gate-decisions.mjs add` (`restored`, an updated narrowing/move, or a replacement `kept` entry with a new `look_again` date).',
	].join('\n');

	return {
		title,
		labels: [...DEFAULT_LABELS],
		body,
	};
}

function defaultSpawn(command, args, options = {}) {
	return spawnSync(command, args, {
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
		...options,
	});
}

function defaultGh(args, spawn = defaultSpawn, cwd = REPO_ROOT) {
	const result = spawn('gh', args, { cwd });
	if (result.error) {
		throw new Error(`gh ${args[0]} failed: ${result.error.message}`);
	}
	if (result.status !== 0) {
		const detail = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`;
		throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${detail}`);
	}
	return result.stdout || '';
}

function invokeBotcoreReport(
	extraArgs,
	{ spawn = defaultSpawn, cwd = REPO_ROOT, botcoreProject } = {}
) {
	const projectDir = botcoreProject || resolve(REPO_ROOT, 'endpoints/botcore');
	const useUv = existsSync(resolve(projectDir, 'pyproject.toml'));
	const attempts = useUv
		? [
				[
					'uv',
					[
						'--project',
						projectDir,
						'run',
						'botcore',
						'gate-outcome-report',
						'--by',
						'decision',
						'--limit',
						String(REPORT_LIMIT),
						'--json',
						...extraArgs,
					],
				],
				[
					'botcore',
					[
						'gate-outcome-report',
						'--by',
						'decision',
						'--limit',
						String(REPORT_LIMIT),
						'--json',
						...extraArgs,
					],
				],
			]
		: [
				[
					'botcore',
					[
						'gate-outcome-report',
						'--by',
						'decision',
						'--limit',
						String(REPORT_LIMIT),
						'--json',
						...extraArgs,
					],
				],
			];

	let lastMissing = null;
	for (const [cmd, args] of attempts) {
		const res = spawn(cmd, args, { cwd });
		if (res.error) {
			if (res.error.code === 'ENOENT') {
				lastMissing = `${cmd} not found on PATH`;
				continue;
			}
			throw new Error(`${cmd} failed to start: ${res.error.message}`);
		}
		const stdout = (res.stdout || '').trim();
		if (stdout) {
			return parseReportPayload(stdout);
		}
		const stderr = (res.stderr || '').trim();
		throw new Error(
			`${cmd} gate-outcome-report exited ${res.status} with no JSON output${stderr ? `: ${stderr}` : ''}`
		);
	}
	return {
		status: 'skipped',
		reason: 'tool-unavailable',
		message: lastMissing || 'botcore is not installed on this machine',
	};
}

/**
 * Load decisions from `--report-file` or by invoking `botcore gate-outcome-report --by decision`.
 * When `more.rows > 0`, makes a second `--due` call so older due decisions beyond the 75-row cap
 * are still evaluated, and warns that older non-due contradicted decisions may be omitted.
 */
export function loadDecisionReport({
	reportFile,
	days,
	spawn = defaultSpawn,
	cwd = REPO_ROOT,
	botcoreProject,
} = {}) {
	if (reportFile !== undefined) {
		const raw = reportFile === '-' ? readFileSync(0, 'utf8') : readFileSync(reportFile, 'utf8');
		const parsed = parseReportPayload(raw);
		if (parsed.status !== 'ok') return parsed;
		const warnings = [];
		if ((parsed.data.more?.rows ?? 0) > 0) {
			warnings.push(
				`gate-outcome-report omitted ${parsed.data.more.rows} older decision row(s); pass --due to inspect all due decisions`
			);
		}
		return {
			status: 'ok',
			repository: parsed.data.repository || DEFAULT_REPO,
			rows: parsed.data.rows,
			warnings,
		};
	}

	const baseArgs = days ? ['--days', String(days)] : [];
	const first = invokeBotcoreReport(baseArgs, { spawn, cwd, botcoreProject });
	if (first.status !== 'ok') return first;

	const rows = [...first.data.rows];
	const warnings = [];
	if ((first.data.more?.rows ?? 0) > 0) {
		warnings.push(
			`gate-outcome-report omitted ${first.data.more.rows} older decision row(s) beyond the ${REPORT_LIMIT}-row cap; fetched --due separately, but older non-due contradicted decisions may not be included`
		);
		const dueOnly = invokeBotcoreReport([...baseArgs, '--due'], { spawn, cwd, botcoreProject });
		if (dueOnly.status === 'ok') {
			const seen = new Set(rows.map((r) => r?.decision).filter(Boolean));
			for (const row of dueOnly.data.rows) {
				if (row?.decision && !seen.has(row.decision)) {
					rows.push(row);
					seen.add(row.decision);
				}
			}
			if ((dueOnly.data.more?.rows ?? 0) > 0) {
				warnings.push(
					`gate-outcome-report --due still omitted ${dueOnly.data.more.rows} due decision(s) beyond the ${REPORT_LIMIT}-row cap`
				);
			}
		}
	}

	return {
		status: 'ok',
		repository: first.data.repository || DEFAULT_REPO,
		rows,
		warnings,
	};
}

function splitRepo(repository) {
	const value =
		typeof repository === 'string' && repository.includes('/') ? repository : DEFAULT_REPO;
	const [owner, name] = value.split('/', 2);
	return { owner, name, slug: `${owner}/${name}` };
}

function listOpenIssues(gh, repo) {
	const raw = gh([
		'issue',
		'list',
		'--repo',
		repo.slug,
		'--state',
		'open',
		'--limit',
		String(ISSUE_LIMIT),
		'--json',
		'number,title,body,url,labels',
	]);
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed)) {
		throw new Error('gh issue list returned a non-array response.');
	}
	if (parsed.length >= ISSUE_LIMIT) {
		throw new Error(
			`gh issue list returned ${parsed.length} open issues (limit ${ISSUE_LIMIT}); refusing to proceed with an incomplete duplicate check.`
		);
	}
	return parsed;
}

function parseIssueNumberFromUrl(output) {
	const match = /\/issues\/(\d+)\b/.exec(output.trim());
	if (!match) {
		throw new Error(`Could not read created issue number from gh output: ${output.trim()}`);
	}
	return Number(match[1]);
}

function fetchIssueNodeId(gh, { owner, name }, number) {
	const raw = gh([
		'api',
		'graphql',
		'-f',
		`owner=${owner}`,
		'-f',
		`name=${name}`,
		'-F',
		`n=${number}`,
		'-f',
		'query=query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){id}}}',
	]);
	const id = JSON.parse(raw)?.data?.repository?.issue?.id;
	if (typeof id !== 'string' || id === '') {
		throw new Error(`Could not resolve GraphQL node id for issue #${number}.`);
	}
	return id;
}

function fetchIssueParentNumber(gh, { owner, name }, number) {
	const raw = gh([
		'api',
		'graphql',
		'-f',
		`owner=${owner}`,
		'-f',
		`name=${name}`,
		'-F',
		`n=${number}`,
		'-f',
		'query=query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){parent{number}}}}',
	]);
	const parsed = JSON.parse(raw);
	if (!parsed?.data?.repository?.issue) {
		throw new Error(`Could not read parent link for issue #${number}.`);
	}
	return parsed.data.repository.issue.parent?.number ?? null;
}

function attachSubIssueAndVerify(gh, repo, epicNumber, epicNodeId, childNumber) {
	const childNodeId = fetchIssueNodeId(gh, repo, childNumber);
	gh([
		'api',
		'graphql',
		'-f',
		`epic=${epicNodeId}`,
		'-f',
		`child=${childNodeId}`,
		'-f',
		'query=mutation($epic:ID!,$child:ID!){addSubIssue(input:{issueId:$epic,subIssueId:$child}){issue{number}}}',
	]);
	const parentNumber = fetchIssueParentNumber(gh, repo, childNumber);
	if (parentNumber !== epicNumber) {
		throw new Error(
			`Sub-issue readback failed for #${childNumber}: expected parent #${epicNumber}, got ${parentNumber ?? 'none'}.`
		);
	}
}

function createDecisionIssue(gh, repo, epicNumber, epicNodeId, item) {
	const spec = formatDecisionIssue(item, { epic: epicNumber });
	const args = ['issue', 'create', '--repo', repo.slug, '--title', spec.title, '--body', spec.body];
	for (const label of spec.labels) {
		args.push('--label', label);
	}
	const createdUrl = gh(args).trim();
	const number = parseIssueNumberFromUrl(createdUrl);
	try {
		attachSubIssueAndVerify(gh, repo, epicNumber, epicNodeId, number);
	} catch (err) {
		throw new Error(
			`created issue #${number} (${createdUrl}) for ${item.id} but failed to attach to epic #${epicNumber}: ${err.message}`
		);
	}
	return {
		decision: item.id,
		reasons: item.reasons,
		number,
		url: createdUrl,
		title: spec.title,
		epic: epicNumber,
	};
}

function parsePositiveInt(value, flagName) {
	if (!/^\d+$/.test(String(value))) {
		throw new Error(`${flagName} must be a positive integer, got ${JSON.stringify(value)}.`);
	}
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new Error(`${flagName} must be a positive integer, got ${JSON.stringify(value)}.`);
	}
	return parsed;
}

function formatTextSummary(result) {
	if (result.status === 'skipped') {
		return `Gate decisions: skipped (${result.reason}: ${result.message})`;
	}
	const lines = [
		`Gate decisions (${result.mode}, epic #${result.epic}): ${result.actionable} actionable (${result.contradicted} contradicted, ${result.due} due)`,
	];
	if (result.mode === 'check') {
		if (result.to_file.length > 0) {
			lines.push(
				`  To file (${result.to_file.length}): ${result.to_file.map((i) => `${i.decision} [${i.reasons.join('+')}]`).join(', ')}`
			);
		}
		if (result.unattached.length > 0) {
			lines.push(
				`  Unattached (${result.unattached.length}): ${result.unattached.map((i) => `${i.decision} (#${i.issue})`).join(', ')}`
			);
		}
	} else {
		if (result.filed.length > 0) {
			lines.push(
				`  Filed (${result.filed.length}): ${result.filed.map((i) => `#${i.number} ${i.decision} [${i.reasons.join('+')}]`).join(', ')}`
			);
		}
		if (result.attached.length > 0) {
			lines.push(
				`  Attached (${result.attached.length}): ${result.attached.map((i) => `#${i.issue} ${i.decision}`).join(', ')}`
			);
		}
	}
	if (result.already_tracked.length > 0) {
		lines.push(
			`  Already tracked (${result.already_tracked.length}): ${result.already_tracked.map((i) => `${i.decision} (#${i.issue})`).join(', ')}`
		);
	}
	if (
		result.to_file.length === 0 &&
		result.filed.length === 0 &&
		result.attached.length === 0 &&
		result.unattached.length === 0 &&
		result.already_tracked.length === 0
	) {
		lines.push('  None contradicted or due.');
	}
	for (const warning of result.warnings) {
		lines.push(`  Warning: ${warning}`);
	}
	return lines.join('\n');
}

/** Run the CLI with injectable I/O for deterministic unit tests. */
export function run(
	argv,
	{
		gh,
		spawn = defaultSpawn,
		log = console.log,
		error = console.error,
		cwd = REPO_ROOT,
		botcoreProject,
	} = {}
) {
	let parsed;
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				json: { type: 'boolean', default: false },
				days: { type: 'string' },
				epic: { type: 'string' },
				'report-file': { type: 'string' },
				help: { type: 'boolean', short: 'h', default: false },
			},
		});
	} catch (err) {
		error(`triage-gate-decisions: ${err.message}`);
		return EXIT_ERROR;
	}

	const [mode, ...rest] = parsed.positionals;
	if (parsed.values.help || !mode) {
		log(
			'Usage: node scripts/triage-gate-decisions.mjs <check|file> [--json] [--days <n>] [--epic <n>] [--report-file <path>]'
		);
		return parsed.values.help ? EXIT_OK : EXIT_ERROR;
	}
	if ((mode !== 'check' && mode !== 'file') || rest.length > 0) {
		error(
			`triage-gate-decisions: expected "check" or "file", got ${JSON.stringify(parsed.positionals.join(' '))}`
		);
		return EXIT_ERROR;
	}
	if (parsed.values['report-file'] !== undefined && parsed.values['report-file'].trim() === '') {
		error('triage-gate-decisions: --report-file must be a non-empty path or "-".');
		return EXIT_ERROR;
	}

	let epic = DEFAULT_EPIC;
	let days;
	try {
		if (parsed.values.epic !== undefined) {
			epic = parsePositiveInt(parsed.values.epic, '--epic');
		}
		if (parsed.values.days !== undefined) {
			days = parsePositiveInt(parsed.values.days, '--days');
		}
	} catch (err) {
		error(`triage-gate-decisions: ${err.message}`);
		return EXIT_ERROR;
	}

	const ghExec = gh || ((args) => defaultGh(args, spawn, cwd));

	let report;
	try {
		report = loadDecisionReport({
			reportFile: parsed.values['report-file'],
			days,
			spawn,
			cwd,
			botcoreProject,
		});
	} catch (err) {
		error(`triage-gate-decisions: ${err.message}`);
		return EXIT_ERROR;
	}

	if (report.status === 'skipped') {
		const skippedResult = {
			status: 'skipped',
			mode,
			epic,
			reason: report.reason,
			message: report.message,
			actionable: 0,
			contradicted: 0,
			due: 0,
			to_file: [],
			filed: [],
			attached: [],
			unattached: [],
			already_tracked: [],
			warnings: [],
		};
		log(
			parsed.values.json ? JSON.stringify(skippedResult, null, 2) : formatTextSummary(skippedResult)
		);
		return EXIT_OK;
	}

	const actionable = selectActionableDecisions(report.rows);
	const warnings = [...report.warnings];
	const repo = splitRepo(report.repository);

	let openIssues = [];
	if (actionable.length > 0) {
		try {
			openIssues = listOpenIssues(ghExec, repo);
		} catch (err) {
			error(`triage-gate-decisions: ${err.message}`);
			return EXIT_ERROR;
		}
	}

	const toFile = [];
	const alreadyTracked = [];
	const unattached = [];
	for (const item of actionable) {
		const existing = findExistingIssue(item.id, openIssues, { epic });
		if (!existing) {
			toFile.push(item);
			continue;
		}
		let parentNumber = null;
		try {
			parentNumber = fetchIssueParentNumber(ghExec, repo, existing.number);
		} catch (err) {
			error(`triage-gate-decisions: ${err.message}`);
			return EXIT_ERROR;
		}
		const entry = {
			decision: item.id,
			reasons: item.reasons,
			issue: existing.number,
			url: existing.url || null,
			parent: parentNumber,
		};
		if (parentNumber === null) {
			unattached.push(entry);
		} else {
			if (parentNumber !== epic) {
				warnings.push(
					`existing issue #${existing.number} for ${item.id} is attached to parent #${parentNumber} instead of #${epic}`
				);
			}
			alreadyTracked.push(entry);
		}
	}

	const filed = [];
	const attached = [];
	if (mode === 'file' && (toFile.length > 0 || unattached.length > 0)) {
		try {
			const epicNodeId = fetchIssueNodeId(ghExec, repo, epic);
			for (const entry of unattached) {
				attachSubIssueAndVerify(ghExec, repo, epic, epicNodeId, entry.issue);
				attached.push({ ...entry, parent: epic });
				alreadyTracked.push({ ...entry, parent: epic });
			}
			for (const item of toFile) {
				filed.push(createDecisionIssue(ghExec, repo, epic, epicNodeId, item));
			}
		} catch (err) {
			const partial = [];
			if (filed.length > 0) {
				partial.push(
					`already filed: ${filed.map((f) => `#${f.number} (${f.decision})`).join(', ')}`
				);
			}
			if (attached.length > 0) {
				partial.push(
					`already attached: ${attached.map((a) => `#${a.issue} (${a.decision})`).join(', ')}`
				);
			}
			const suffix = partial.length > 0 ? ` [${partial.join('; ')}]` : '';
			error(`triage-gate-decisions: ${err.message}${suffix}`);
			return EXIT_ERROR;
		}
	}

	const result = {
		status: 'ok',
		mode,
		epic,
		actionable: actionable.length,
		contradicted: actionable.filter((i) => i.reasons.includes('contradicted')).length,
		due: actionable.filter((i) => i.reasons.includes('due')).length,
		to_file:
			mode === 'check'
				? toFile.map((item) => {
						const spec = formatDecisionIssue(item, { epic });
						return {
							decision: item.id,
							reasons: item.reasons,
							title: spec.title,
							labels: spec.labels,
							epic,
						};
					})
				: [],
		filed,
		attached,
		unattached: mode === 'check' ? unattached : [],
		already_tracked: alreadyTracked,
		warnings,
	};

	log(parsed.values.json ? JSON.stringify(result, null, 2) : formatTextSummary(result));
	if (
		mode === 'check' &&
		(result.to_file.length > 0 || result.unattached.length > 0 || result.warnings.length > 0)
	) {
		return EXIT_ACTION_NEEDED;
	}
	return EXIT_OK;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exit(run(process.argv.slice(2)));
}
