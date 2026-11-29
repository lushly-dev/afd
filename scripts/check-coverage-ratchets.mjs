#!/usr/bin/env node
/**
 * Coverage ratchets: a floor per group of files, over the coverage the unit's own run measured.
 *
 * One threshold for a whole package hides a new module with no tests behind the well-tested
 * rest, and a threshold kept in each runner's config is one more place an agent can lower it.
 * This keeps every floor in one config (default `scripts/policy/coverage-ratchets.json`):
 *
 * - A unit is a directory whose tests write one coverage artifact. Its `include` and `exclude`
 *   globs name its source files: the files git tracks or would track that its coverage measures.
 * - Each unit's `groups` partition those files by `paths` globs. A source file in no group, or
 *   in two, fails, as does a group that matches no file: a new module gets a floor on the day it
 *   lands. `--membership` checks this alone, with no coverage run, so a hook can run it.
 * - A group's coverage below one of its `floors` (statements, branches, functions, lines, as a
 *   percentage) fails. A floor on a metric the artifact's format does not measure fails too,
 *   because it could never fail: LCOV has no statements, coverage.py no functions.
 * - The artifact is reconciled with the sources both ways: a source the report leaves out and a
 *   measured file that is no source both fail, so a runner's own coverage exclude cannot shrink
 *   what a floor covers. A missing artifact fails, and so does one older than a file under its
 *   unit: an unmeasured or stale run is a failure to measure, not a pass.
 * - Floors only rise. Lowering one, or removing a group or a unit, is reported by
 *   `report-test-changes.mjs` (`loosenedRatchets` below), like any other loosened check.
 *
 * Paths after the options limit grading to the configured units at or under them, for a gate that
 * runs only the affected units' tests. Globs are relative to the unit; `**`, `*`, `?` and `{a,b}`.
 *
 * Re-derived, generic logic only, from Lushly's `scripts/check-coverage-ratchets.mjs` (group
 * floors, the one-group membership rule, its no-coverage membership mode and the refusal to grade
 * an artifact no run accounts for), under MIT by the owner's authorization (lushly-dev/afd#1387).
 * It reads coverage through `report-coverage-measures.mjs`, so every format has one parser.
 *
 * Needs only Node and git. Usage:
 *   node check-coverage-ratchets.mjs [--root <dir>] [--config <path>] [--membership] [<path>...]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitPath, globToRegExp } from './discovery-parsers.mjs';
import {
	COVERAGE_FILENAMES,
	METRICS,
	parseCoverageFiles,
	resolveCoverageTarget,
} from './report-coverage-measures.mjs';

export const DEFAULT_CONFIG = 'scripts/policy/coverage-ratchets.json';

const UNIT_KEYS = new Set(['path', 'report', 'include', 'exclude', 'groups']);
const GROUP_KEYS = new Set(['name', 'paths', 'floors']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const under = (file, prefix) => prefix === '.' || file === prefix || file.startsWith(`${prefix}/`);
/** A unit-relative file as a repository path, for messages. */
const repoPath = (unit, file) => (unit.path === '.' ? file : `${unit.path}/${file}`);

/** A repository- or unit-relative path in git's form: no `./`, `..`, backslash or leading `/`. */
function pathFailure(value) {
	if (typeof value !== 'string' || value.length === 0) return 'must be a non-empty string';
	if (value.includes('\\')) return 'must use forward slashes';
	if (isAbsolute(value) || /^[A-Za-z]:/.test(value)) return 'must be relative';
	if (value !== gitPath(value) || value.includes('//') || value.split('/').includes('..'))
		return 'must be normalized (no ./, .., // or trailing /)';
	return undefined;
}

function globsFailures(value, label, { optional = false } = {}) {
	if (value === undefined && optional) return [];
	if (!Array.isArray(value) || (!optional && value.length === 0))
		return [`${label} must be ${optional ? 'an' : 'a non-empty'} array of globs`];
	return value.flatMap((glob, index) => {
		const failure = pathFailure(glob);
		return failure ? [`${label}[${index}] ${failure} (${JSON.stringify(glob)})`] : [];
	});
}

function floorsFailures(floors, label) {
	if (!isObject(floors) || Object.keys(floors).length === 0)
		return [`${label}: floors must name at least one of ${METRICS.join(', ')}`];
	return Object.entries(floors).flatMap(([metric, floor]) => {
		if (!METRICS.includes(metric))
			return [`${label}: unknown floor "${metric}" (expected ${METRICS.join(', ')})`];
		// A floor of 0 can never fail, so it is refused rather than left to look like a gate.
		return typeof floor === 'number' && Number.isFinite(floor) && floor > 0 && floor <= 100
			? []
			: [`${label} ${metric}: a floor is a number above 0 and at most 100`];
	});
}

/** Everything wrong with the config's shape, as messages; empty when it can be applied. */
export function validateConfig(config) {
	if (!isObject(config) || !Array.isArray(config.units) || config.units.length === 0)
		return ['the config must define at least one unit: {"units": [{"path", "include", "groups"}]}'];
	const failures = [];
	const paths = [];
	config.units.forEach((unit, index) => {
		const label = typeof unit?.path === 'string' ? unit.path : `units[${index}]`;
		if (!isObject(unit)) {
			failures.push(`${label}: a unit must be an object`);
			return;
		}
		for (const key of Object.keys(unit))
			if (!UNIT_KEYS.has(key)) failures.push(`${label}: unknown key "${key}"`);
		const pathError = pathFailure(unit.path);
		if (pathError) failures.push(`${label}: path ${pathError}`);
		else {
			const nested = paths.find((other) => under(unit.path, other) || under(other, unit.path));
			if (nested) failures.push(`${label}: overlaps unit ${nested}; a file belongs to one unit`);
			paths.push(unit.path);
		}
		if (unit.report !== undefined) {
			const reportError = pathFailure(unit.report);
			if (reportError) failures.push(`${label}: report ${reportError}`);
		}
		failures.push(...globsFailures(unit.include, `${label}: include`));
		failures.push(...globsFailures(unit.exclude, `${label}: exclude`, { optional: true }));
		if (!Array.isArray(unit.groups) || unit.groups.length === 0) {
			failures.push(`${label}: groups must be a non-empty array`);
			return;
		}
		const names = new Set();
		unit.groups.forEach((group, at) => {
			const name = typeof group?.name === 'string' && group.name ? group.name : `groups[${at}]`;
			const where = `${label}:${name}`;
			if (!isObject(group)) {
				failures.push(`${where}: a group must be an object`);
				return;
			}
			for (const key of Object.keys(group))
				if (!GROUP_KEYS.has(key)) failures.push(`${where}: unknown key "${key}"`);
			if (typeof group.name !== 'string' || group.name.length === 0)
				failures.push(`${where}: name must be a non-empty string`);
			else if (names.has(group.name)) failures.push(`${where}: group names are unique in a unit`);
			names.add(group.name);
			failures.push(...globsFailures(group.paths, `${where}: paths`));
			failures.push(...floorsFailures(group.floors, where));
		});
	});
	return failures;
}

/** Read and validate the config, throwing with every problem listed. */
export function loadConfig(root, configPath = DEFAULT_CONFIG) {
	const full = resolve(root, configPath);
	if (!existsSync(full))
		throw new Error(
			`${configPath} not found. Start one as {"units": [{"path": "<dir>", "include": ["src/**"], "groups": [...]}]}.`
		);
	let config;
	try {
		config = JSON.parse(readFileSync(full, 'utf8'));
	} catch (cause) {
		throw new Error(`${configPath} is not valid JSON: ${cause.message}`);
	}
	const failures = validateConfig(config);
	if (failures.length > 0) throw new Error(`${configPath} is invalid:\n- ${failures.join('\n- ')}`);
	return config;
}

/** Files git tracks or would track under `paths`, repository-relative. */
export function listFiles(root, paths = []) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
	return execFileSync(
		'git',
		['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths],
		{ cwd: root, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 }
	)
		.split('\0')
		.filter(Boolean);
}

const matcher = (globs = []) => {
	const patterns = globs.map(globToRegExp);
	return (file) => patterns.some((pattern) => pattern.test(file));
};

/** The unit's source files, unit-relative: under its path, in `include` and not in `exclude`. */
export function unitSources(unit, files) {
	const included = matcher(unit.include);
	const excluded = matcher(unit.exclude);
	return files
		.filter((file) => under(file, unit.path) && file !== unit.path)
		.map((file) => (unit.path === '.' ? file : file.slice(unit.path.length + 1)))
		.filter((file) => included(file) && !excluded(file))
		.sort();
}

/** Each file's groups, and the failures of the one-group rule over `files` (unit-relative). */
export function membership(unit, files) {
	const groups = unit.groups.map((group) => ({ group, matches: matcher(group.paths) }));
	const failures = [];
	const owner = new Map();
	const used = new Set();
	if (files.length === 0)
		failures.push(`${unit.path}: include matches no file, so nothing is measured or graded`);
	for (const file of files) {
		const owners = groups.filter(({ matches }) => matches(file)).map(({ group }) => group.name);
		for (const name of owners) used.add(name);
		if (owners.length === 0)
			failures.push(`${repoPath(unit, file)}: in no coverage group of ${unit.path}; add it to one`);
		else if (owners.length > 1)
			failures.push(
				`${repoPath(unit, file)}: in ${owners.length} groups (${owners.join(', ')}); keep it in one`
			);
		else owner.set(file, owners[0]);
	}
	for (const { group } of groups)
		if (files.length > 0 && !used.has(group.name))
			failures.push(`${unit.path}:${group.name}: its paths match no source file`);
	return { owner, failures };
}

/** The unit's coverage artifact: `report` if given, else the first recognized one in the unit or its `coverage/`. */
function findReport(root, unit) {
	const target = unit.report ? repoPath(unit, unit.report) : unit.path;
	try {
		return { path: resolveCoverageTarget(resolve(root), target) };
	} catch {
		return {
			failure: `${unit.path}: no coverage report (${unit.report ?? `looked for ${COVERAGE_FILENAMES.join(', ')} in it and its coverage/`}). Run its tests with coverage first; Vitest writes none when a test fails. An unmeasured unit is a failure to measure, not a pass.`,
		};
	}
}

/**
 * The newest file under the unit, other than the report and a report directory inside the unit
 * (its `coverage/`), when it is newer than the report. A report written to the unit's own
 * directory skips only itself, so the unit's sources still date it.
 */
function newerThanReport(root, unit, reportPath, files, sources) {
	const reportTime = statSync(reportPath).mtimeMs;
	const reportFile = gitPath(relative(resolve(root), reportPath));
	const reportDir = gitPath(relative(resolve(root), dirname(reportPath)));
	const unitDir = unit.path === '.' ? '' : unit.path;
	const skipDir = reportDir !== unitDir && reportDir !== '' ? reportDir : undefined;
	let newest;
	for (const file of files) {
		// A source is never skipped, even in the report's directory (`report: "src/coverage.json"`).
		if (
			!under(file, unit.path) ||
			file === reportFile ||
			(skipDir && under(file, skipDir) && !sources.has(file))
		)
			continue;
		let time;
		try {
			time = statSync(resolve(root, file)).mtimeMs;
		} catch {
			continue; // deleted in the working tree but still in the index
		}
		if (time > reportTime && (!newest || time > newest.time)) newest = { file, time };
	}
	return newest?.file;
}

/** A path as the artifact wrote it, made unit-relative: absolute ones against the root, relative ones against the unit. */
function measuredPath(root, unit, path) {
	const full = isAbsolute(path) ? path : resolve(root, unit.path, path);
	return gitPath(relative(resolve(root, unit.path), full));
}

const pct = (metric) => (metric.total === 0 ? 100 : (metric.covered / metric.total) * 100);
/** A percentage truncated to two places, as Istanbul prints it, so 79.996% never reads as 80.00%. */
const shown = (metric) => (Math.floor(pct(metric) * 100 + 1e-9) / 100).toFixed(2);

/** Grade one unit: membership, the artifact's reconciliation with the sources, and each floor. */
export function gradeUnit(root, unit, files) {
	const sources = unitSources(unit, files);
	const { owner, failures } = membership(unit, sources);
	const found = findReport(root, unit);
	if (found.failure) return { failures: [...failures, found.failure], groups: [] };
	const reportRel = gitPath(relative(resolve(root), found.path));
	const stale = newerThanReport(
		root,
		unit,
		found.path,
		files,
		new Set(sources.map((file) => repoPath(unit, file)))
	);
	if (stale)
		return {
			failures: [
				...failures,
				`${reportRel} is older than ${stale}, so it does not measure this tree. Re-run the unit's tests with coverage.`,
			],
			groups: [],
		};
	let parsed;
	try {
		parsed = parseCoverageFiles(found.path);
	} catch (cause) {
		return { failures: [...failures, `${reportRel}: ${cause.message}`], groups: [] };
	}
	const sourceSet = new Set(sources);
	const measured = new Map();
	for (const record of parsed.files) {
		const file = measuredPath(root, unit, record.path);
		if (file.startsWith('../') || file === '..' || isAbsolute(file)) {
			failures.push(`${reportRel}: measures ${record.path}, outside ${unit.path}`);
			continue;
		}
		if (measured.has(file)) {
			// Two records for one file (LCOV tracefiles appended, not merged) cannot be summed:
			// the lines one misses and the other hits would count twice.
			failures.push(
				`${reportRel}: lists ${repoPath(unit, file)} more than once; merge its records (lcov -a) before grading`
			);
			continue;
		}
		if (!sourceSet.has(file))
			failures.push(
				`${repoPath(unit, file)}: measured by ${reportRel} but not a source of the unit; add it to include or have the runner leave it out`
			);
		measured.set(file, record);
	}
	for (const file of sources)
		if (!measured.has(file))
			failures.push(
				`${repoPath(unit, file)}: a source the report does not measure; the runner's coverage include or exclude leaves it out`
			);
	const groups = [];
	for (const group of unit.groups) {
		const label = `${unit.path}:${group.name}`;
		const totals = Object.fromEntries(METRICS.map((metric) => [metric, { covered: 0, total: 0 }]));
		const lacking = Object.fromEntries(METRICS.map((metric) => [metric, []]));
		let count = 0;
		for (const [file, record] of measured) {
			if (owner.get(file) !== group.name) continue;
			count += 1;
			for (const metric of record.missing ?? []) lacking[metric].push(repoPath(unit, file));
			for (const metric of METRICS) {
				totals[metric].covered += record[metric].covered;
				totals[metric].total += record[metric].total;
			}
		}
		for (const [metric, floor] of Object.entries(group.floors)) {
			if (!parsed.recorded.includes(metric)) {
				failures.push(
					`${label}: a ${metric} floor, but ${parsed.format} records no ${metric}; a floor that cannot fail is no floor`
				);
				continue;
			}
			if (lacking[metric].length > 0) {
				failures.push(
					`${label} ${metric}: ${reportRel} has no ${metric} counters for ${lacking[metric].length} of its files (${lacking[metric][0]}); a file with no evidence is not covered`
				);
				continue;
			}
			const { covered, total } = totals[metric];
			// Compare as percentages with a tolerance: 264/375 is exactly 70.4%, and 70.4 * 375
			// is a hair over 26400 in floating point.
			if (total > 0 && (covered / total) * 100 + 1e-9 < floor)
				failures.push(
					`${label} ${metric}: ${shown(totals[metric])}% (${covered}/${total}) is below its floor of ${floor}%`
				);
		}
		groups.push({ unit: unit.path, name: group.name, files: count, floors: group.floors, totals });
	}
	return { failures, groups };
}

const selected = (unit, paths) =>
	paths.length === 0 || paths.some((path) => under(unit.path, path) || under(path, unit.path));

/** Run the check: membership only, or membership plus grading, over the selected units. */
export function checkCoverageRatchets({
	root = process.cwd(),
	config: configPath = DEFAULT_CONFIG,
	membershipOnly = false,
	paths = [],
} = {}) {
	// Coverage tools write real paths, so a root reached through a link would put every file outside it.
	root = realpathSync(resolve(root));
	const config = loadConfig(root, configPath);
	// A path is the caller's claim of what to grade: one that names nothing is an error, not "nothing to do".
	const wanted = paths.map((path) => {
		const given = resolve(root, path);
		const full = existsSync(given) ? realpathSync(given) : given;
		const rel = gitPath(relative(root, full)) || '.';
		if (!existsSync(full) || rel === '..' || rel.startsWith('../'))
			throw new Error(`${path}: no such directory under ${root}`);
		return rel;
	});
	const units = config.units.filter((unit) => selected(unit, wanted));
	if (units.length === 0) return { units: 0, failures: [], groups: [] };
	const files = listFiles(
		root,
		units.map((unit) => unit.path)
	).map(gitPath);
	const failures = [];
	const groups = [];
	for (const unit of units) {
		if (membershipOnly) {
			failures.push(...membership(unit, unitSources(unit, files)).failures);
			continue;
		}
		const result = gradeUnit(root, unit, files);
		failures.push(...result.failures);
		groups.push(...result.groups);
	}
	return { units: units.length, failures, groups };
}

function floorsOf(config) {
	const floors = new Map();
	for (const unit of isObject(config) && Array.isArray(config.units) ? config.units : []) {
		if (!isObject(unit) || typeof unit.path !== 'string') continue;
		const groups = (Array.isArray(unit.groups) ? unit.groups : []).filter(
			(group) => isObject(group) && typeof group.name === 'string'
		);
		floors.set(unit.path, {
			unit,
			paths: new Map(groups.map((group) => [group.name, group.paths])),
			groups: new Map(
				(Array.isArray(unit.groups) ? unit.groups : [])
					.filter((group) => isObject(group) && typeof group.name === 'string')
					.map((group) => [group.name, isObject(group.floors) ? group.floors : {}])
			),
		});
	}
	return floors;
}

const sorted = (value) => (Array.isArray(value) ? [...value].sort() : (value ?? []));
const sameList = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/**
 * What a config change loosened, comparing the base's config with the branch's: a floor lowered or
 * dropped, a group or a unit removed, a unit's include or exclude changed (which can drop sources
 * from every floor). Raised floors and new groups are not listed. Either side may be undefined.
 */
export function loosenedRatchets(before, after) {
	const was = floorsOf(before);
	const now = floorsOf(after);
	const loosened = [];
	for (const [path, old] of was) {
		const current = now.get(path);
		if (!current) {
			loosened.push({ unit: path, detail: 'unit removed, with every floor in it' });
			continue;
		}
		if (
			!sameList(old.unit.include, current.unit.include) ||
			!sameList(old.unit.exclude, current.unit.exclude)
		)
			loosened.push({
				unit: path,
				detail: 'include or exclude changed: the sources under its floors may shrink',
			});
		if (old.unit.report !== current.unit.report)
			loosened.push({
				unit: path,
				detail: 'report changed: the floors now grade another artifact',
			});
		for (const [name, floors] of old.groups) {
			const next = current.groups.get(name);
			if (!next) {
				loosened.push({ unit: path, group: name, detail: 'group removed, with its floors' });
				continue;
			}
			if (!sameList(old.paths.get(name), current.paths.get(name)))
				loosened.push({
					unit: path,
					group: name,
					detail: 'paths changed: a file may have moved under a lower floor',
				});
			for (const [metric, floor] of Object.entries(floors)) {
				if (typeof floor !== 'number') continue;
				const to = next[metric];
				if (to === undefined)
					loosened.push({
						unit: path,
						group: name,
						metric,
						from: floor,
						detail: `${metric} floor ${floor}% removed`,
					});
				else if (typeof to !== 'number' || to < floor)
					loosened.push({
						unit: path,
						group: name,
						metric,
						from: floor,
						to,
						detail: `${metric} floor ${floor}% → ${to}%`,
					});
			}
		}
	}
	return loosened;
}

function formatGroups(groups) {
	return groups.map((group) => {
		const parts = Object.keys(group.floors).map((metric) => {
			const value = shown(group.totals[metric]);
			return `${metric} ${value}% (floor ${group.floors[metric]}%)`;
		});
		return `  ${group.unit}:${group.name}, ${group.files} files: ${parts.join(', ')}`;
	});
}

function parseArguments(argv) {
	const options = { paths: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			const next = argv[++i];
			if (next === undefined || next.trim() === '') throw new Error(`${arg} requires a value.`);
			return next;
		};
		if (arg === '--root') options.root = resolve(value());
		else if (arg === '--config') options.config = value();
		else if (arg === '--membership') options.membershipOnly = true;
		else if (arg.startsWith('--')) throw new Error(`Unknown argument ${arg}.`);
		else options.paths.push(arg);
	}
	return options;
}

// Compare real paths: run through a symlinked skills folder, argv names the link while
// import.meta.url names the target, and a plain comparison would skip the check.
if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
	try {
		const options = parseArguments(process.argv.slice(2));
		const result = checkCoverageRatchets(options);
		const what = options.membershipOnly ? 'Coverage group membership' : 'Coverage ratchets';
		if (result.units === 0) {
			console.log(
				`${what}: no configured unit at or under ${options.paths.join(', ')}; nothing to check.`
			);
		} else if (result.failures.length > 0) {
			console.error(`${what} failed:\n- ${result.failures.join('\n- ')}`);
			process.exitCode = 1;
		} else if (options.membershipOnly) {
			console.log(
				`${what} passed: every source file of ${result.units} ${result.units === 1 ? 'unit' : 'units'} is in exactly one group.`
			);
		} else {
			console.log(`${what} passed:\n${formatGroups(result.groups).join('\n')}`);
		}
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exitCode = 1;
	}
}
