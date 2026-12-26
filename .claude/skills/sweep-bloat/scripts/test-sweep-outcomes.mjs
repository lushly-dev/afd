/**
 * Per-test-file cost, catches, and costly-and-quiet analysis for `sweep.mjs tests`
 * (lushly-dev/afd#5971 items 1 and 2).
 *
 * Reads Botcore's gate-outcome `record.jsonl` (`test-files` and `pair` lines) or a JSON report
 * from `botcore gate-outcome-report --by test-file --json`. Report only: suggests a later run
 * (daily or before a release), never deletion, and reports missing records as `unknown`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_COSTLY_MINUTES_PER_WEEK = 5.0;
export const DEFAULT_QUIET_MIN_RUNS = 20;
export const MERGE_QUEUE_NOTE =
	"In the merge queue, a catch is counted only on strict proof, so 'no catch on record' undercounts real catches there; never having failed is shown separately.";
export const LATER_RUN_SUGGESTION =
	'Consider moving to a later run (daily or before a release). Report only; never delete automatically.';
export const EDIT_ONLY_SUGGESTION =
	'Every recorded failure was fixed by editing the test rather than source; review for brittleness or consider moving to a later run (report only; never deletes automatically).';
export const LOCAL_RECORD_NOTE =
	"Reads this machine's local record only; for the shared-folder merged view pass --outcome from `botcore gate-outcome-report --by test-file --json`.";

const CATCH_LABELS = new Set(['confirmed-catch', 'likely-catch']);
const TEST_FILE_OUTCOMES = new Set(['passed', 'failed', 'skipped', 'unknown']);
const ALLOWED_WHERE = new Set([
	'pull_request',
	'merge_group',
	'schedule',
	'push',
	'workflow_dispatch',
	'local',
]);
const GITHUB_REMOTE =
	/^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|[^@:/\s]+@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu;
const FILE_PATTERNS = [
	/^\[[^\]]+\]\s+›\s+([^\s:]+\.[cm]?[jt]sx?):\d+:\d+\s+›/u,
	/^([^\s:]+\.py)(?:::|$)/u,
	/^([^\s:]+\.[cm]?js):\d+:\d+:/u,
	/^([^\s>]+\.[cm]?[jt]sx?)\b/u,
	/^\S+\s+([^\s:]+\.rs):/u,
];

export function normalizeRepoPath(path) {
	let norm = String(path ?? '').replaceAll('\\', '/');
	while (norm.startsWith('./')) norm = norm.slice(2);
	return norm;
}

export function extractTestFile(testName) {
	if (typeof testName !== 'string') return null;
	for (const pattern of FILE_PATTERNS) {
		const match = pattern.exec(testName);
		if (match) return normalizeRepoPath(match[1]);
	}
	return null;
}

const nullMap = (keys) => Object.fromEntries(keys.map((k) => [k, null]));
const zeroMap = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));
const NULL_KEYS = [
	'minutesPerWeek',
	'secondsPerWeek',
	'runs',
	'passed',
	'failed',
	'skipped',
	'realCatches',
	'catches',
	'lastRealCatch',
	'failures',
	'neverFailed',
];

export const unknownFileOutcome = (status = 'unknown') => ({
	status,
	...nullMap(NULL_KEYS),
	labels: {},
	catchStatus: status,
	onlyFailsWhenEdited: false,
	costStatus: status,
	runsStatus: status,
	mergeQueueRuns: 0,
	costlyAndQuiet: false,
});

const makeObservedOutcome = (fields, rawMinutesPerWeek, settings) => ({
	...unknownFileOutcome(),
	status: 'observed',
	...fields,
	costlyAndQuiet:
		rawMinutesPerWeek !== null &&
		rawMinutesPerWeek >= settings.costlyMinutesPerWeek &&
		fields.runs !== null &&
		fields.runs >= settings.quietMinRuns &&
		fields.realCatches === 0,
});

function repoFromOrigin(root) {
	try {
		const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
			cwd: root,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		const match = GITHUB_REMOTE.exec(url);
		return match ? [match[1].toLowerCase(), match[2].toLowerCase()] : null;
	} catch {
		return null;
	}
}

export function defaultGateOutcomeRecordPath(
	root,
	{ env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const parts = repoFromOrigin(root);
	if (!parts) return null;
	const override = env.BOTCORE_GATE_OUTCOME_STATE?.trim();
	const base =
		override ||
		(platform === 'win32'
			? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'botcore', 'gate-outcome')
			: join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'botcore', 'gate-outcome'));
	return join(base, parts[0], parts[1], 'record.jsonl');
}

const parseTimeMs = (v) =>
	typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;

const compareTuples = (a, b) => {
	for (let i = 0; i < Math.max(a.length, b.length); i += 1)
		if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	return 0;
};

const pairQuality = (line) => [
	line.label === 'unresolved' ? 0 : line.label === 'superseded' ? 1 : 3,
	line.diff_status === 'same' || line.diff_status === 'read'
		? 2
		: line.diff_status === 'unavailable'
			? 1
			: 0,
	Array.isArray(line.tests_failed) ? line.tests_failed.length : 0,
	line.attempts ?? 1,
];

const testFilesQuality = (line) => {
	const files = Array.isArray(line.files) ? line.files : [];
	const timed = files.filter((e) => Array.isArray(e) && typeof e[1] === 'number').length;
	return [timed, files.length];
};

function dedupePairs(pairsById) {
	const kept = [];
	const byPass = new Map();
	const rankOf = (line) => [
		line.attempts ?? 1,
		-(parseTimeMs(line.failed_at) ?? 0),
		...pairQuality(line),
		line.id ?? '',
	];
	for (const line of pairsById.values()) {
		if (line.passed_run == null) {
			kept.push(line);
			continue;
		}
		const key = JSON.stringify([
			line.source,
			line.check,
			line.where,
			line.passed_run,
			line.passed_attempt ?? null,
		]);
		const prev = byPass.get(key);
		if (!prev || compareTuples(rankOf(line), rankOf(prev)) > 0) byPass.set(key, line);
	}
	return [...kept, ...byPass.values()];
}

export function parseGateOutcomeInput(text) {
	const trimmed = text.trim();
	if (!trimmed) return { kind: 'jsonl', testFiles: [], pairs: [], unreadable: 0 };
	if (trimmed.startsWith('{')) {
		try {
			const obj = JSON.parse(trimmed);
			const payload = obj?.data && Array.isArray(obj.data.rows) ? obj.data : obj;
			if (payload && Array.isArray(payload.rows) && Array.isArray(payload.costly_and_quiet)) {
				return { kind: 'report', report: payload };
			}
		} catch {
			// Fall through to JSONL parsing.
		}
	}
	const tfById = new Map();
	const pairsById = new Map();
	let unreadable = 0;
	const keepHigher = (map, line, qualityFn) => {
		const prev = map.get(line.id);
		const rank = (entry) => [entry.v ?? 0, ...qualityFn(entry), String(entry.at ?? '')];
		if (!prev || compareTuples(rank(line), rank(prev)) >= 0) map.set(line.id, line);
	};
	for (const raw of trimmed.split(/\r?\n/u)) {
		if (!raw.trim()) continue;
		let line;
		try {
			line = JSON.parse(raw);
		} catch {
			unreadable += 1;
			continue;
		}
		if (!line || typeof line !== 'object' || typeof line.id !== 'string') unreadable += 1;
		else if (line.kind === 'test-files' && Array.isArray(line.files))
			keepHigher(tfById, line, testFilesQuality);
		else if (line.kind === 'pair' && typeof line.label === 'string')
			keepHigher(pairsById, line, pairQuality);
	}
	return {
		kind: 'jsonl',
		testFiles: [...tfById.values()],
		pairs: dedupePairs(pairsById),
		unreadable,
	};
}

function buildSuffixIndex(knownFiles) {
	const index = new Map();
	for (const full of [...knownFiles].sort()) {
		const parts = full.split('/');
		for (let start = 1; start < parts.length; start += 1) {
			const suffix = parts.slice(start).join('/');
			index.set(suffix, !index.has(suffix) ? full : index.get(suffix) === full ? full : null);
		}
	}
	return index;
}

const resolveFile = (raw, knownFiles, suffixIndex) => {
	const norm = normalizeRepoPath(raw);
	return knownFiles.has(norm) ? norm : (suffixIndex.get(norm) ?? norm);
};

function finalizeSummary(byPath, trackedPaths, meta) {
	const {
		days,
		costlyMinutesPerWeek,
		quietMinRuns,
		areaOf,
		why,
		runRecords = 0,
		pairRecords = 0,
		samplesByFile = new Map(),
		reportTruncated = false,
		reportOmittedRows = 0,
		reportOmittedCostlyAndQuiet = 0,
		reportOmittedOnlyFailsWhenEdited = 0,
		savedWhenItRuns = null,
		savedPerMergeBudget = null,
		sourceNote = null,
	} = meta;
	const counts = zeroMap([
		'observedFiles',
		'unknownFiles',
		'omittedFiles',
		'neverFailedFiles',
		'noCatchWithFailuresFiles',
		'filesWithRealCatch',
	]);
	const costlyAndQuiet = [];
	const onlyFailsWhenEdited = [];
	for (const path of trackedPaths) {
		const out = byPath.get(path) ?? unknownFileOutcome();
		if (out.status === 'unknown') {
			counts.unknownFiles += 1;
			continue;
		}
		if (out.status === 'omitted-from-report') {
			counts.omittedFiles += 1;
			counts.unknownFiles += 1;
			continue;
		}
		counts.observedFiles += 1;
		if (out.neverFailed === true) counts.neverFailedFiles += 1;
		else if (out.realCatches === 0 && out.neverFailed === false)
			counts.noCatchWithFailuresFiles += 1;
		else if ((out.realCatches ?? 0) > 0) counts.filesWithRealCatch += 1;
		if (out.onlyFailsWhenEdited) {
			onlyFailsWhenEdited.push({
				path,
				area: areaOf(path),
				testsChangedFailures: out.labels?.['tests-changed'] ?? 0,
				minutesPerWeek: out.minutesPerWeek,
				runs: out.runs,
				suggestedAction: 'review-for-brittleness',
				suggestion: EDIT_ONLY_SUGGESTION,
			});
		}
		if (out.costlyAndQuiet) {
			costlyAndQuiet.push({
				path,
				area: areaOf(path),
				minutesPerWeek: out.minutesPerWeek,
				secondsPerWeek: out.secondsPerWeek,
				runs: out.runs,
				realCatches: 0,
				lastRealCatch: out.lastRealCatch,
				failures: out.failures,
				labels: out.labels,
				neverFailed: out.neverFailed,
				catchStatus: out.catchStatus,
				mergeQueueRuns: out.mergeQueueRuns,
				suggestedAction: 'move-to-later-run',
				suggestion: LATER_RUN_SUGGESTION,
			});
		}
	}
	costlyAndQuiet.sort(
		(a, b) =>
			(b.minutesPerWeek ?? 0) - (a.minutesPerWeek ?? 0) ||
			Number(b.neverFailed === true) - Number(a.neverFailed === true) ||
			(b.runs ?? 0) - (a.runs ?? 0) ||
			a.path.localeCompare(b.path)
	);
	onlyFailsWhenEdited.sort(
		(a, b) =>
			b.testsChangedFailures - a.testsChangedFailures ||
			(b.minutesPerWeek ?? 0) - (a.minutesPerWeek ?? 0) ||
			a.path.localeCompare(b.path)
	);
	const status =
		counts.observedFiles === 0 ? 'unknown' : counts.unknownFiles === 0 ? 'observed' : 'partial';
	return {
		status,
		why:
			status === 'unknown'
				? (why ?? 'no per-test-file run records in the window (missing records are unknown)')
				: null,
		days,
		settings: { costlyMinutesPerWeek, quietMinRuns },
		runRecords,
		costlyAndQuietStatus: runRecords > 0 ? 'evaluated' : 'unknown',
		onlyFailsWhenEditedStatus: runRecords > 0 || pairRecords > 0 ? 'evaluated' : 'unknown',
		reportTruncated,
		reportOmittedRows,
		reportOmittedCostlyAndQuiet,
		reportOmittedOnlyFailsWhenEdited,
		savedWhenItRuns,
		savedPerMergeBudget,
		sourceNote,
		...counts,
		mergeQueueNote: MERGE_QUEUE_NOTE,
		byPath,
		costlyAndQuiet,
		onlyFailsWhenEdited,
		samplesByFile,
	};
}

function outcomeFromAccumulator(row, weeks, settings) {
	const runs = row.hasRuns ? row.passed + row.failed + row.unknown : null;
	const realCatches = row.confirmed + row.likely;
	const rawMinutes = !row.hasRuns
		? null
		: runs === 0
			? 0
			: row.timed > 0
				? row.seconds / 60 / weeks
				: null;
	const minutesPerWeek = rawMinutes === null ? null : Math.round(rawMinutes * 100) / 100;
	const secondsPerWeek = rawMinutes === null ? null : Math.round((row.seconds / weeks) * 10) / 10;
	const costStatus =
		rawMinutes === null ? 'unknown' : runs === 0 || row.untimed === 0 ? 'measured' : 'partial';
	const hasFailed = row.everFailed || row.failed > 0 || row.pairFailures > 0;
	const [neverFailed, catchStatus] =
		realCatches > 0
			? [false, 'caught']
			: hasFailed
				? [false, 'no-catch-on-record']
				: !row.hasRuns || row.unknown > 0
					? [null, 'unknown']
					: runs === 0
						? [null, 'not-run']
						: [true, 'never-failed'];
	return makeObservedOutcome(
		{
			minutesPerWeek,
			secondsPerWeek,
			runs,
			passed: row.hasRuns ? row.passed : null,
			failed: row.hasRuns ? row.failed : null,
			skipped: row.hasRuns ? row.skipped : null,
			realCatches,
			catches: { confirmed: row.confirmed, likely: row.likely },
			lastRealCatch: row.lastRealCatch,
			failures: row.pairFailures,
			labels: row.labels,
			neverFailed,
			catchStatus,
			onlyFailsWhenEdited:
				(row.labels['tests-changed'] ?? 0) >= 1 &&
				!row.everOtherPairFailure &&
				row.failed <= row.pairFailures,
			costStatus,
			runsStatus: row.hasRuns ? 'observed' : 'unknown',
			mergeQueueRuns: row.mergeQueueRuns,
		},
		rawMinutes,
		settings
	);
}

function summarizeReportPayload(report, trackedPaths, settings, sourceNote) {
	const merged = new Map();
	const mergeEntry = (key, entry) => {
		const prev = merged.get(key);
		if (!prev) {
			merged.set(key, entry);
			return;
		}
		merged.set(key, {
			...prev,
			...entry,
			only_fails_when_edited:
				Boolean(prev.only_fails_when_edited) || Boolean(entry.only_fails_when_edited),
			labels: { ...(prev.labels ?? {}), ...(entry.labels ?? {}) },
		});
	};
	for (const entry of report.only_fails_when_edited ?? []) {
		if (!entry?.file) continue;
		mergeEntry(normalizeRepoPath(entry.file), {
			...entry,
			only_fails_when_edited: true,
			failures: entry.tests_changed_failures ?? 0,
			labels: { 'tests-changed': entry.tests_changed_failures ?? 0 },
		});
	}
	for (const entry of report.costly_and_quiet ?? []) {
		if (entry?.file) mergeEntry(normalizeRepoPath(entry.file), entry);
	}
	for (const row of report.rows ?? []) {
		if (row?.file) mergeEntry(normalizeRepoPath(row.file), row);
	}
	const omittedRows = Number(report.more?.rows ?? 0);
	const omittedCq = Number(report.more?.costly_and_quiet ?? 0);
	const omittedEdit = Number(report.more?.only_fails_when_edited ?? 0);
	const reportTruncated = omittedRows > 0 || omittedCq > 0 || omittedEdit > 0;
	const missingStatus = reportTruncated ? 'omitted-from-report' : 'unknown';
	const mapRow = (r) =>
		makeObservedOutcome(
			{
				minutesPerWeek: r.minutes_per_week ?? null,
				secondsPerWeek: r.seconds_per_week ?? null,
				runs: r.runs ?? null,
				passed: r.passed ?? null,
				failed: r.failed ?? null,
				skipped: r.skipped ?? null,
				realCatches: r.real_catches ?? 0,
				catches: r.catches ?? { confirmed: 0, likely: 0 },
				lastRealCatch: r.last_real_catch ?? null,
				failures: r.failures ?? 0,
				labels: r.labels ?? {},
				neverFailed: r.never_failed ?? null,
				catchStatus: r.catch_status ?? 'unknown',
				onlyFailsWhenEdited: Boolean(r.only_fails_when_edited),
				costStatus: r.cost_status ?? (r.minutes_per_week != null ? 'measured' : 'unknown'),
				runsStatus: r.runs_status ?? (r.runs != null ? 'observed' : 'unknown'),
				mergeQueueRuns: r.merge_queue_runs ?? 0,
			},
			r.minutes_per_week ?? null,
			settings
		);
	const byPath = new Map(
		trackedPaths.map((p) => [
			p,
			merged.has(p) ? mapRow(merged.get(p)) : unknownFileOutcome(missingStatus),
		])
	);
	const runRecords =
		Number(report.coverage?.test_files?.run_records ?? 0) ||
		[...merged.values()].filter((r) => r.runs != null).length;
	const pairRecords =
		report.coverage?.test_files?.only_fails_when_edited_status === 'evaluated' ||
		[...merged.values()].some((r) => (r.failures ?? 0) > 0)
			? 1
			: 0;
	const samplesByFile = new Map();
	const reportWeeks = (report.window?.days ?? settings.days) / 7;
	for (const [p, r] of merged) {
		const denom =
			typeof r.timed === 'number' && r.timed > 0
				? r.timed
				: typeof r.runs === 'number' && r.runs > 0
					? r.runs
					: 0;
		if (typeof r.seconds_per_week === 'number' && denom > 0) {
			const avgSec = (r.seconds_per_week * reportWeeks) / denom;
			samplesByFile.set(p, [[Date.now(), avgSec]]);
		}
	}
	return finalizeSummary(byPath, trackedPaths, {
		...settings,
		days: report.window?.days ?? settings.days,
		why: null,
		runRecords,
		pairRecords,
		samplesByFile,
		reportTruncated,
		reportOmittedRows: omittedRows,
		reportOmittedCostlyAndQuiet: omittedCq,
		reportOmittedOnlyFailsWhenEdited: omittedEdit,
		savedWhenItRuns: report.when_it_runs ?? null,
		savedPerMergeBudget: report.per_merge_budget ?? null,
		sourceNote,
	});
}

export function summarizeTestFileOutcomes(
	parsed,
	trackedPaths,
	{
		knownPaths = trackedPaths,
		days = 7,
		now = new Date(),
		costlyMinutesPerWeek = DEFAULT_COSTLY_MINUTES_PER_WEEK,
		quietMinRuns = DEFAULT_QUIET_MIN_RUNS,
		areaOf = () => '.',
		sourceNote = null,
	} = {}
) {
	const settings = { days, costlyMinutesPerWeek, quietMinRuns, areaOf };
	if (!parsed) {
		return finalizeSummary(
			new Map(trackedPaths.map((p) => [p, unknownFileOutcome()])),
			trackedPaths,
			{ ...settings, why: 'no gate-outcome record found (missing records are unknown)', sourceNote }
		);
	}
	if (parsed.kind === 'report') {
		return summarizeReportPayload(parsed.report, trackedPaths, settings, sourceNote);
	}

	const endUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
	const startUtc = endUtc - days * 86_400_000;
	const weeks = days / 7.0;
	const knownFiles = new Set(knownPaths.map(normalizeRepoPath));
	for (const line of parsed.testFiles) {
		for (const entry of line.files) {
			if (Array.isArray(entry) && typeof entry[0] === 'string')
				knownFiles.add(normalizeRepoPath(entry[0]));
		}
	}
	const suffixIndex = buildSuffixIndex(knownFiles);
	const acc = new Map();
	const getAcc = (path) => {
		if (!acc.has(path)) {
			acc.set(path, {
				hasRuns: false,
				everFailed: false,
				everOtherPairFailure: false,
				...zeroMap([
					'passed',
					'failed',
					'skipped',
					'unknown',
					'seconds',
					'timed',
					'untimed',
					'mergeQueueRuns',
					'pairFailures',
					'confirmed',
					'likely',
				]),
				labels: {},
				lastRealCatch: null,
				lastRealCatchMs: null,
			});
		}
		return acc.get(path);
	};
	const isBadPath = (p) =>
		typeof p !== 'string' || p.startsWith('/') || p.includes('\\') || p.split('/').includes('..');
	const everFailed = new Set();
	const everOtherPairFailure = new Set();
	const samplesByFile = new Map();
	let runRecords = 0;
	let pairRecords = 0;

	for (const line of parsed.testFiles) {
		if (!ALLOWED_WHERE.has(line.where)) continue;
		const startedMs = parseTimeMs(line.started);
		if (startedMs === null || startedMs >= endUtc) continue;
		const inWindow = startedMs >= startUtc;
		if (inWindow) runRecords += 1;
		const seenInLine = new Set();
		for (const entry of line.files) {
			if (!Array.isArray(entry) || entry.length !== 3) continue;
			const [rawPath, seconds, outcome] = entry;
			if (isBadPath(rawPath) || !TEST_FILE_OUTCOMES.has(outcome)) continue;
			const path = resolveFile(rawPath, knownFiles, suffixIndex);
			if (seenInLine.has(path)) continue;
			seenInLine.add(path);
			if (outcome === 'failed') everFailed.add(path);
			if (!inWindow) continue;
			const row = getAcc(path);
			row.hasRuns = true;
			row[outcome] += 1;
			if (outcome !== 'skipped') {
				if (line.where === 'merge_group') row.mergeQueueRuns += 1;
				if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
					row.seconds += seconds;
					row.timed += 1;
					const runKey = `${line.source}:${line.run}:${line.attempt}`;
					if (!samplesByFile.has(path)) samplesByFile.set(path, new Map());
					const byRun = samplesByFile.get(path);
					const prev = byRun.get(runKey);
					if (prev) byRun.set(runKey, [Math.min(prev[0], startedMs), prev[1] + seconds]);
					else byRun.set(runKey, [startedMs, seconds]);
				} else row.untimed += 1;
			}
		}
	}

	const latestCatches = new Map();
	for (const pair of parsed.pairs) {
		if (!ALLOWED_WHERE.has(pair.where)) continue;
		const failedMs = parseTimeMs(pair.failed_at);
		if (failedMs === null || failedMs >= endUtc) continue;
		const inWindow = failedMs >= startUtc;
		if (inWindow) pairRecords += 1;
		const isCatch = CATCH_LABELS.has(pair.label);
		const files = new Set(
			(Array.isArray(pair.tests_failed) ? pair.tests_failed : [])
				.map(extractTestFile)
				.filter(Boolean)
				.map((ext) => resolveFile(ext, knownFiles, suffixIndex))
		);
		for (const path of files) {
			everFailed.add(path);
			if (pair.label !== 'tests-changed') everOtherPairFailure.add(path);
			if (isCatch) {
				const prev = latestCatches.get(path);
				if (!prev || failedMs > prev[0]) latestCatches.set(path, [failedMs, pair.failed_at]);
			}
			if (inWindow) {
				const row = getAcc(path);
				row.pairFailures += 1;
				row.labels[pair.label] = (row.labels[pair.label] ?? 0) + 1;
				if (isCatch) row[pair.label === 'confirmed-catch' ? 'confirmed' : 'likely'] += 1;
			}
		}
	}
	for (const [path, row] of acc) {
		if (everFailed.has(path)) row.everFailed = true;
		if (everOtherPairFailure.has(path)) row.everOtherPairFailure = true;
		if (latestCatches.has(path)) {
			[row.lastRealCatchMs, row.lastRealCatch] = latestCatches.get(path);
		}
	}
	const byPath = new Map(
		trackedPaths.map((path) => [
			path,
			acc.has(path) ? outcomeFromAccumulator(acc.get(path), weeks, settings) : unknownFileOutcome(),
		])
	);
	return finalizeSummary(byPath, trackedPaths, {
		...settings,
		why: null,
		runRecords,
		pairRecords,
		samplesByFile,
		sourceNote,
	});
}

export function loadTestFileOutcomes(root, trackedPaths, { outcomePath, ...rest } = {}) {
	if (outcomePath !== undefined) {
		if (!existsSync(outcomePath)) throw new Error(`Outcome record not found: ${outcomePath}`);
		return summarizeTestFileOutcomes(
			parseGateOutcomeInput(readFileSync(outcomePath, 'utf8')),
			trackedPaths,
			rest
		);
	}
	const autoPath = defaultGateOutcomeRecordPath(root);
	const exists = Boolean(autoPath && existsSync(autoPath));
	const parsed = exists ? parseGateOutcomeInput(readFileSync(autoPath, 'utf8')) : null;
	return summarizeTestFileOutcomes(parsed, trackedPaths, {
		...rest,
		sourceNote: exists ? LOCAL_RECORD_NOTE : null,
	});
}
