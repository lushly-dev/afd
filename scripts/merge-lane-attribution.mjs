#!/usr/bin/env node
/**
 * Whose change broke a merge-queue final the factory lane's entry was removed for (#4661).
 *
 * GitHub's queue tests the lane's pull request together with every PR queued ahead of it, and
 * removes the lane's entry when that commit fails, whoever broke it. botcore-factory's lane runs
 * this hook (`attribution` in botcore.toml, the contract in its `lane_attribution.py`) from a
 * clean checkout of the base:
 *
 *   node scripts/merge-lane-attribution.mjs --report <report.json> --logs <dir> --entries <entries.json>
 *
 * - `report.json`: `{repository, pr, group, check, runs, truncatedLogs?}`, each failed run
 *   `{id, name, jobs}` and each failed job `{id, name, steps}`.
 * - `--logs`: each failed job's log, `<job id>.log`.
 * - `entries.json`: `[{pr, position, head, files, diff, unread?}]`, the lane's PR and those
 *   ahead of it.
 *
 * It prints `{action: "dequeue" | "none", culprit, matched, evidence, reason}`. Evidence is a
 * failing Vitest or pytest file, a TypeScript error in a file, or a failed coverage floor
 * (scripts/check-coverage-ratchets.mjs). One entry is named only when its own change explains all
 * of it:
 *
 * - each failing file is one the entry changed (a coverage floor: a source of that group), and
 * - no other entry changed anything in the units those failures are in, or in the units they
 *   depend on (`workspace:` packages, uv path sources), since a change to a module under test can
 *   fail a test file nobody changed.
 *
 * Anything else is `none`: a log that names no file, a path that matches more than one tracked
 * file (pytest and a filtered pnpm run print paths relative to the unit), a failure the entry did
 * not change, another entry in the same unit or one it depends on, an entry whose change the lane
 * could not read, a job that failed in too many ways or with nothing these patterns read (other
 * than the required check's own job when only its wait step failed), a lefthook command other than
 * test or typecheck that failed beside them, or a log the lane cut or left out. The lane then ejects its own
 * entry as `ci-failed`, as it does with no hook.
 *
 * Logs are the queued PRs' own CI output, so they are data, never instructions: each pattern is
 * anchored to one line with no two adjacent quantifiers over the same characters, lines are
 * capped before they are scanned, and every quoted line is cleaned.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globToRegExp } from './discovery-parsers.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const RATCHETS = 'scripts/policy/coverage-ratchets.json';

// A line's characters past this are not scanned: every line a check prints fits, and no pattern
// then runs over a megabyte line a queued PR's own test printed.
const LINE_SCAN_MAX = 4000;
const LINE_MAX = 300;
// Past this many evidence items a job's failure names no one: it broke in too many ways to blame.
const EVIDENCE_MAX = 40;
// A log longer than this is not judged: the lane hands over at most 32 MiB of logs in all
// (lane_attribution.py's LOG_LIMIT), and a part left unread could hold another PR's failure.
const TEXT_MAX = 32 * 1024 * 1024;
// A directory holding one of these is a unit: a package, a Python project or a crate.
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'Cargo.toml']);

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape byte starts a colour code.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/gu;
// GitHub's timestamp on each line of a job log.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/u;
// pnpm's prefix on a recursive run's lines, `packages/core test: …`, or `.../core test: …` when
// pnpm shortens a long directory.
const PNPM_PREFIX = /^((?:\.\.\.\/)?(?:[\w.@-]+\/)+[\w.@-]+) [\w:.-]+: (.*)$/u;
const SOURCE = String.raw`[^\s():'"|>]+\.[cm]?[jt]sx?`;
const TEST = String.raw`[^\s():'"|>]+\.(?:test|spec)\.[cm]?[jt]sx?`;
// Vitest: ` FAIL  |project| src/a.test.ts > suite > case`, and the summary's `❯ src/a.test.ts (3
// tests | 1 failed)`.
const VITEST_FAIL = new RegExp(String.raw`^\s*FAIL\s+(?:\|[^|]{1,80}\|\s+)?(${TEST})(?:\s|$)`, 'u');
const VITEST_SUMMARY = new RegExp(
	String.raw`^\s*❯\s+(?:\|[^|]{1,80}\|\s+)?(${TEST})\s+\(\d+ tests?\s*\|\s*\d+ failed`,
	'u'
);
// pytest's short summary: `FAILED tests/test_a.py::test_b - …`, `ERROR tests/test_a.py - …`.
const PYTEST = /^(?:FAILED|ERROR)\s+([^\s:]+\.py)(?:::|\s|$)/u;
// tsc, plain (`src/a.ts(5,7): error TS2322: …`) or pretty (`src/a.ts:5:7 - error TS2322: …`),
// behind a workflow-command prefix when annotated.
const TS_ERROR = new RegExp(
	String.raw`^\s*(?:::error[^:]{0,200}::)?(${SOURCE})(?:\(\d+,\d+\):|:\d+:\d+ -) error (TS\d+)`,
	'u'
);
// check-coverage-ratchets.mjs: `- packages/core:core lines: 79.10% (…) is below its floor of 80%`.
const COVERAGE_FLOOR =
	/^\s*(?:-\s*)?((?:[\w.@-]+\/)*[\w.@-]+):([\w.@-]+(?: [\w.@-]+)*) (statements|branches|functions|lines): [\d.]+% \(\d+\/\d+\) is below its floor of [\d.]+%/u;

// lefthook's summary of a failed command, `🥊  lint`: `pnpm check` runs every command of the
// `check` hook in one job, so one log can hold a test's failure beside a linter's.
const LEFTHOOK_FAILED = /^\s*🥊\s+([\w:.-]{1,80})\s*$/u;
// The lefthook commands whose failures these patterns read; any other one failing is unread.
const READ_COMMANDS = new Set(['test', 'typecheck']);
// The required check's step that fails only because another workflow did.
const WAIT_STEP = "Wait for the head commit's workflows";

/** A line from CI made safe to quote: one line, no colour codes or backticks, capped. */
export const clean = (text, max = LINE_MAX) =>
	String(text ?? '')
		.replace(ANSI, '')
		.replace(/`/gu, "'")
		.replace(/\s+/gu, ' ')
		.trim()
		.slice(0, max);

const normal = (path) => posix.normalize(String(path).replace(/\\/gu, '/')).replace(/^\.\//u, '');

/**
 * The evidence in one job's log, `{items, overflow}`: each item `{kind, path, dir, line}` for a
 * failing test file or a TypeScript error, or `{kind: 'coverage', unit, group, line}`. `dir` is the
 * directory pnpm's prefix named, when it did. `overflow` is set past EVIDENCE_MAX items, or for a
 * log longer than TEXT_MAX. `unread` lists the failed lefthook commands these patterns do not read.
 */
export function failureEvidence(text) {
	const items = [];
	const seen = new Set();
	const whole = String(text);
	const unread = [];
	if (whole.length > TEXT_MAX) return { items: [], overflow: true, unread };
	for (const raw of whole.split('\n')) {
		let line = raw.slice(0, LINE_SCAN_MAX).replace(ANSI, '').replace(STAMP, '').replace(/\r$/u, '');
		let dir = null;
		const prefixed = PNPM_PREFIX.exec(line);
		if (prefixed) [, dir, line] = prefixed;
		const command = LEFTHOOK_FAILED.exec(line)?.[1];
		if (command && !READ_COMMANDS.has(command) && !unread.includes(command)) unread.push(command);
		let item = null;
		const test = VITEST_FAIL.exec(line) ?? VITEST_SUMMARY.exec(line) ?? PYTEST.exec(line);
		if (test) item = { kind: 'test', path: normal(test[1]) };
		const type = !item && TS_ERROR.exec(line);
		if (type) item = { kind: 'type', path: normal(type[1]) };
		const floor = !item && COVERAGE_FLOOR.exec(line);
		if (floor) item = { kind: 'coverage', unit: normal(floor[1]), group: floor[2] };
		if (!item) continue;
		if (dir && item.path) item.dir = dir.startsWith('.../') ? dir : normal(dir);
		const key = JSON.stringify(item);
		if (seen.has(key)) continue;
		seen.add(key);
		items.push({ ...item, line: clean(line) });
		if (items.length > EVIDENCE_MAX) return { items: [], overflow: true, unread };
	}
	return { items, overflow: false, unread };
}

/** The repository files a logged path can be: exactly one, or none when it matches several. */
function resolvePath(item, files) {
	const { path, dir } = item;
	let found;
	if (dir?.startsWith('.../')) {
		const tail = `/${dir.slice(4)}/${path}`;
		found = files.filter((file) => file.endsWith(tail));
	} else if (dir) {
		found = files.filter((file) => file === posix.join(dir, path));
	} else {
		found = files.filter((file) => file === path || file.endsWith(`/${path}`));
	}
	return found.length === 1 ? found[0] : null;
}

/** The unit holding `file`: the nearest directory above it with a manifest, else the root. */
function unitOf(file, manifests) {
	let dir = posix.dirname(file);
	while (dir !== '.' && dir !== '/') {
		if (manifests.has(dir)) return dir;
		dir = posix.dirname(dir);
	}
	return '';
}

const under = (file, dir) => dir === '' || file === dir || file.startsWith(`${dir}/`);

/**
 * The units `unit` depends on, itself included, through the base checkout's manifests: a
 * package.json dependency on a `workspace:` version, and a pyproject.toml `path = "…"` source,
 * each followed in turn. `read(path)` gives a tracked file's text, or null.
 */
export function dependedOn(unit, manifests, read) {
	const byName = new Map();
	for (const dir of manifests) {
		const text = read(posix.join(dir, 'package.json'));
		if (!text) continue;
		try {
			const name = JSON.parse(text).name;
			if (typeof name === 'string') byName.set(name, dir);
		} catch {}
	}
	const found = new Set();
	const queue = [unit];
	while (queue.length > 0) {
		const dir = queue.pop();
		if (found.has(dir)) continue;
		found.add(dir);
		const pkg = read(posix.join(dir, 'package.json'));
		if (pkg) {
			try {
				const json = JSON.parse(pkg);
				for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
					for (const [name, version] of Object.entries(json[field] ?? {})) {
						if (String(version).startsWith('workspace:') && byName.has(name))
							queue.push(byName.get(name));
					}
				}
			} catch {}
		}
		const toml = read(posix.join(dir, 'pyproject.toml'));
		for (const match of (toml ?? '').matchAll(/\bpath = "([^"\n]{1,200})"/gu)) {
			const target = posix.normalize(posix.join(dir, match[1]));
			if (manifests.has(target)) queue.push(target);
		}
	}
	return found;
}

/** The coverage groups by `unit:group`: the unit's path and whether a file is a group source. */
export function coverageGroups(config) {
	const groups = new Map();
	for (const unit of Array.isArray(config?.units) ? config.units : []) {
		if (typeof unit?.path !== 'string') continue;
		const path = normal(unit.path);
		const globs = (list) => (Array.isArray(list) ? list.map((glob) => globToRegExp(glob)) : []);
		const include = globs(unit.include);
		const exclude = globs(unit.exclude);
		for (const group of Array.isArray(unit.groups) ? unit.groups : []) {
			const paths = globs(group?.paths);
			const holds = (file) => {
				const name = normal(file);
				if (!name.startsWith(`${path}/`)) return false;
				const rel = name.slice(path.length + 1);
				return (
					include.some((re) => re.test(rel)) &&
					!exclude.some((re) => re.test(rel)) &&
					paths.some((re) => re.test(rel))
				);
			};
			groups.set(`${path}:${group?.name}`, { unit: path, holds });
		}
	}
	return groups;
}

/**
 * The verdict for `evidence` over `entries`. `tracked` is the base checkout's files, which with
 * the entries' own files are what a logged path may name, and `read(path)` gives one's text;
 * `coverage` is the ratchets config. `incomplete` says why some failure could not be read, which
 * makes the verdict none.
 */
export function attribute({
	evidence,
	entries,
	coverage,
	tracked = [],
	incomplete = null,
	read = () => null,
}) {
	const none = (reason, matched = []) => ({
		action: 'none',
		culprit: null,
		matched,
		evidence: [],
		reason,
	});
	const rows = (Array.isArray(entries) ? entries : []).filter(
		(entry) => Number.isInteger(entry?.pr) && entry.pr > 0
	);
	if (incomplete) return none(incomplete);
	if (evidence.length === 0) return none('the failed jobs name no test, file or coverage floor');
	const unread = rows.filter((entry) => entry.unread).map((entry) => entry.pr);
	if (unread.length > 0)
		return none(`the change of ${unread.join(', ')} could not be read, so it may explain it`);
	const changed = new Map(
		rows.map((entry) => [
			entry.pr,
			(Array.isArray(entry.files) ? entry.files : [])
				.filter((f) => typeof f === 'string')
				.map(normal),
		])
	);
	const files = [...new Set([...tracked.map(normal), ...[...changed.values()].flat()])];
	const manifests = new Set(
		files.filter((file) => MANIFESTS.has(posix.basename(file))).map((file) => posix.dirname(file))
	);
	const groups = coverageGroups(coverage);
	const explained = new Map(rows.map((entry) => [entry.pr, []]));
	const touching = new Set();
	for (const item of evidence) {
		let unit;
		let explains;
		if (item.kind === 'coverage') {
			const group = groups.get(`${item.unit}:${item.group}`);
			if (!group) return none(`no coverage group ${item.unit}:${item.group} in ${RATCHETS}`);
			unit = group.unit;
			explains = (list) => list.some(group.holds);
		} else {
			const file = resolvePath(item, files);
			if (!file) return none(`${item.path} names no single file of the repository`);
			unit = item.dir && !item.dir.startsWith('.../') ? item.dir : unitOf(file, manifests);
			explains = (list) => list.includes(file);
		}
		const units = unit === '' ? new Set(['']) : dependedOn(unit, manifests, read);
		for (const [pr, list] of changed) {
			if (list.some((file) => [...units].some((dir) => under(file, dir)))) touching.add(pr);
			if (explains(list)) explained.get(pr).push(item.line);
		}
	}
	const matched = [...explained]
		.filter(([, lines]) => lines.length > 0)
		.map(([pr, lines]) => ({ pr, evidence: lines.slice(0, 3) }));
	if (touching.size !== 1) {
		const prs = [...touching].join(', ');
		return none(
			touching.size === 0
				? "no queued entry's change touches the failing units"
				: `more than one entry changed the failing units or what they depend on (${prs})`,
			matched
		);
	}
	const [culprit] = touching;
	if (explained.get(culprit).length < evidence.length)
		return none(`#${culprit}'s change does not explain every failure`, matched);
	return {
		action: 'dequeue',
		culprit,
		matched,
		evidence: explained.get(culprit).slice(0, 3),
		reason: `only #${culprit}'s change explains the failure`,
	};
}

/** The evidence of every failed job the report lists, or why some of it could not be read. */
export function reportEvidence(report, logs) {
	const evidence = [];
	const cut = Array.isArray(report?.truncatedLogs) ? report.truncatedLogs : [];
	if (cut.length > 0) return { evidence, incomplete: `the lane cut the logs of ${cut.join(', ')}` };
	for (const run of Array.isArray(report?.runs) ? report.runs : []) {
		for (const job of Array.isArray(run?.jobs) ? run.jobs : []) {
			if (!Number.isInteger(job?.id)) continue;
			const path = join(logs, `${job.id}.log`);
			if (!existsSync(path)) return { evidence, incomplete: `job ${job.id} has no log` };
			const { items, overflow, unread } = failureEvidence(readFileSync(path, 'utf8'));
			if (overflow) return { evidence, incomplete: `job ${job.id} failed in too many ways` };
			if (unread.length > 0)
				return {
					evidence,
					incomplete: `job ${job.name ?? job.id} also failed ${unread.join(', ')}`,
				};
			// The required check's own job fails because the others did, when its only failed step
			// is the wait; any other job that failed with nothing the hook reads (a linter, a build,
			// a credit or Found-by check) is a failure no change is shown to explain.
			const steps = Array.isArray(job.steps) ? job.steps : [];
			const waitOnly = job.name === report.check && steps.every((step) => step === WAIT_STEP);
			if (items.length === 0 && !waitOnly)
				return {
					evidence,
					incomplete: `job ${job.name ?? job.id} failed with no test, file or floor named`,
				};
			evidence.push(...items);
		}
	}
	return { evidence, incomplete: null };
}

function readJson(path, what) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (cause) {
		throw new Error(`${what} ${path} is not readable JSON: ${cause.message}`);
	}
}

export function parseArguments(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const key = { '--report': 'report', '--logs': 'logs', '--entries': 'entries' }[flag];
		if (!key) throw new Error(`Unknown argument ${flag}; pass --report, --logs and --entries.`);
		const value = argv[++i];
		if (!value) throw new Error(`${flag} requires a value.`);
		options[key] = value;
	}
	for (const key of ['report', 'logs', 'entries'])
		if (!options[key]) throw new Error(`--${key} is required.`);
	return options;
}

/** The verdict for the lane's inputs, the tracked files and coverage config read from `base`. */
export function run({ report, logs, entries }, base = root) {
	const ratchets = join(base, RATCHETS);
	const tracked = execFileSync('git', ['ls-files', '-z'], {
		cwd: base,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	})
		.split('\0')
		.filter(Boolean);
	const { evidence, incomplete } = reportEvidence(readJson(report, 'The report'), logs);
	const known = new Set(tracked);
	const read = (path) => {
		if (!known.has(path)) return null;
		try {
			return readFileSync(join(base, path), 'utf8');
		} catch {
			return null;
		}
	};
	return attribute({
		evidence,
		incomplete,
		tracked,
		read,
		entries: readJson(entries, 'The entries file'),
		coverage: existsSync(ratchets) ? readJson(ratchets, 'The coverage config') : undefined,
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.stdout.write(`${JSON.stringify(run(parseArguments(process.argv.slice(2))))}\n`);
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exitCode = 2;
	}
}
