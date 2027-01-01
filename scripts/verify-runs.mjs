/**
 * The record of what each `pnpm verify` run on this machine planned, ran and passed, on which tree,
 * so that a local run can stand beside CI's runs as a run of the same checks (the test-effectiveness
 * plan, docs/features/complete/test-effectiveness/). Botcore's gate outcome collector reads it.
 *
 * This is not `verify-record.mjs`, the pass pre-push accepts: that is one file per worktree, kept
 * only for a full pass on a clean commit. This one holds every run that planned a step, passed or
 * not, clean or not, and is never read by a gate. A run that plans no step (`--list`, or nothing
 * triggered with `--skip-check`) writes nothing, and so does a push pre-push lets through on the
 * pass record: neither ran a check.
 *
 * Where it lives: `<state>/afd/verify-runs/<owner>/<name>/runs.jsonl`, one file for each repository
 * on the machine, shared by all its clones and worktrees, so removing a worktree keeps its runs.
 * `<state>` is `AFD_VERIFY_RUNS_STATE` when set (tests, or a scratch folder), else `%LOCALAPPDATA%`
 * on Windows, else `$XDG_STATE_HOME`, else `~/.local/state`. `<owner>/<name>` is the GitHub
 * repository `origin` names, in lower case; a checkout whose `origin` names none writes nothing.
 *
 * Its format: UTF-8 JSON lines, each ended by LF, only ever appended (by several runs at once, one
 * line in one write). A line an interrupted write left unfinished is ended before the next, so it
 * is one line a reader cannot parse and skips. Every line has `v` (this format's version,
 * `VERSION`), `kind`, `run` (the run's id, a random UUID of its own) and `at` (when it was written,
 * ISO 8601 UTC). The kinds:
 *
 * - `plan`, written once before the first step: `started`; `runtime` (`node`, `platform`, `arch`:
 *   what a collector maps a matrix job's leg from, such as ci.yml's Node version; a Python suite's
 *   interpreter is its uv project's own and is not recorded); `head` (the commit checked out); `base`
 *   (its merge base with the default base, or null); `default_base` (false when `--base` named
 *   another); `tree` (the id of the tree verify ran on: the working tree with staged, unstaged and
 *   untracked files that are not ignored, written into the repository's objects through a
 *   temporary index, no ref and no change to the real index; null when git could not write it);
 *   `clean` (no uncommitted change); `scope` (`mode`, and `packages`, those `pnpm check` covers);
 *   `options` (`all`, `skip_check`, `keep_going`, `retry_failed`); and `steps`, in the order they
 *   run, each `{ name, workflow, run, cwd, origin, group }`: `origin` the workflow step it stands
 *   in for, as
 *   `scripts/affected/suites.generated.mjs` names it: `{ job, leg, step }`, the job as the file
 *   writes it, the job as GitHub names it where it has one leg (null for a matrix job, whose leg
 *   is read from `runtime` where it can be) and the step, so the check's id is
 *   `<workflow> / <leg> / <step>`; or null for a check of its own. `group` is the hook group a
 *   step runs (`check` for `pnpm check`) or null. Several plan steps can share one origin, when
 *   the generator runs a workflow step's lines one by one: that check ran only where every plan
 *   step with its origin has a `step` line, and passed only where all of them passed.
 * - `step`, once a step ends: `index` (into the plan's `steps`), `result` (`passed`, `failed`, or
 *   `stopped` when a signal ended it), `seconds`, and for a group step `group`: `status` (`read`;
 *   `no-summary` when its output held no closing summary; `mismatch` when it held more than one or
 *   incomplete/ambiguous summary evidence)
 *   and `commands`, each group command as `[name, end, seconds]` (a group that could not start is
 *   `no-summary`). With the summary read, `end` is
 *   `passed`, `failed` or `not-run` (the summary does not name it) and `seconds` is the summary's,
 *   or null where it gives none; without it, every `end` is `unknown` and `seconds` null. A name
 *   is kept only when `lefthook.yml` gives the group that command, so no text of the log is kept.
 * - `retry`, once a failed step's one retry ends (`--retry-failed`, lushly-dev/afd#2997): the same
 *   fields as its `step` line, which keeps the first attempt's result. The step's result is the
 *   retry's. A local file retry also gives the number of timed-out files (`timeout_files`).
 *   A step whose `step` line failed and whose `retry` line passed passed, as a flake.
 * - `end`, once the run ends: `status` (`passed`, `failed` or `stopped`), `finished`, `seconds`,
 *   `tree_at_end` (the same id taken again: a run whose two ids differ changed under it, or null
 *   when interrupted before completion), and optionally `interrupted` (the signal or early-exit
 *   reason when verify stopped before its normal summary, #3461).
 * - `failures`, optionally appended by a caller that parses the run's log (such as the factory
 *   lane, using `botcore.failures.failing_tests` and `failing_tests_by_step`): `tests` (at most
 *   `MAX_FAILURES_TESTS` unique failing test names, single-line, no raw log output), `total`
 *   (count of every unique test name across `tests` and `by_step` before bounding), and optionally
 *   `by_step` (map of up to `MAX_FAILURES_STEPS` failed verify step names to their failing test
 *   names, capped at `MAX_FAILURES_TESTS` names in total across all steps). Callers pass their run
 *   UUID through `AFD_VERIFY_RUN_ID` so the `plan` and `failures` lines share one `run`. A
 *   `failures` line may appear with no matching `plan` (if verify failed before `startRun` or a
 *   caller ran another command) or more than once for one `run` (if a caller crashed before saving
 *   state and re-polled): readers ignore `failures`-only runs and deduplicate / take the latest
 *   line per `run`.
 *
 * A plan step with no `step` line did not run, after a failure verify stopped at, or did not
 * finish, in a run with no `end` line: one that was cut off, or is still going. Nothing else is
 * kept: no output, no file contents, no environment.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	closeSync,
	copyFileSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
	writeSync,
} from 'node:fs';
import { homedir, constants as osConstants } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { snapshotPaths } from './affected/worktrees.mjs';
import { MAX_RETRIED_STEPS, RETRIES_MARKER } from './verify-steps.mjs';
import { retryFiles } from './verify-timeouts.mjs';

export const VERSION = 1;
export const STATE_ENV = 'AFD_VERIFY_RUNS_STATE';
export const RUN_ID_ENV = 'AFD_VERIFY_RUN_ID';
export const RECORD_FILE = 'runs.jsonl';
export const STEP_RESULTS = ['passed', 'failed', 'stopped'];
export const GROUP_STATUS = ['read', 'no-summary', 'mismatch'];
export const MAX_FAILURES_TESTS = 200;
export const MAX_FAILURES_STEPS = 50;
export const MAX_FAILURE_NAME = 300;
// What a group step's output is searched for: the end of it, where Lefthook writes its summary
export const OUTPUT_TAIL_BYTES = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control and Unicode line-break chars.
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;
const PART = /^[a-z0-9_][a-z0-9._-]{0,99}$/;
const COMMAND = /^[A-Za-z0-9][A-Za-z0-9 :_.@+-]{0,99}$/;

/** Validated lowercase UUID from `AFD_VERIFY_RUN_ID`, or null when unset or invalid. */
export function runIdFromEnv(env = process.env) {
	const raw = env?.[RUN_ID_ENV];
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	return UUID.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** One-line, control-free, bounded name for a failing test or verify step, or null when blank. */
export function sanitizeTestName(value) {
	if (typeof value !== 'string') return null;
	const cleaned = value.replace(CONTROL_CHARS, ' ').trim();
	return cleaned ? cleaned.slice(0, MAX_FAILURE_NAME) : null;
}

// GitHub's remote forms: https://github.com/o/n, ssh://git@github.com/o/n and git@github.com:o/n
const GITHUB_REMOTE =
	/^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|[^@:/\s]+@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** `owner/name` of a GitHub remote URL, lower case, or null. */
export function repositoryOf(url) {
	const match = GITHUB_REMOTE.exec(url?.trim() ?? '');
	if (!match) return null;
	const [owner, name] = [match[1].toLowerCase(), match[2].toLowerCase()];
	return PART.test(owner) && PART.test(name) ? `${owner}/${name}` : null;
}

/** The folder a repository's runs are kept in on this machine. */
export function runsFolder(
	repository,
	{ env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const [owner, name] = repository.split('/');
	let state = env[STATE_ENV];
	if (!state)
		state =
			platform === 'win32'
				? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
				: env.XDG_STATE_HOME || join(home, '.local', 'state');
	return join(state, 'afd', 'verify-runs', owner, name);
}

const TEMPORARY_INDEX = /\.afd-verify-(\d+)-[0-9a-f-]{36}(?:\.lock)?$/;

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

/** Removes temporary indexes a cut-off run left beside `index`, whose process has ended. */
export function sweepTemporaryIndexes(index, { isAlive = alive } = {}) {
	let names = [];
	try {
		names = readdirSync(dirname(index));
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(`${basename(index)}.afd-verify-`)) continue;
		const match = TEMPORARY_INDEX.exec(name);
		if (match && !isAlive(Number(match[1]))) rmSync(join(dirname(index), name), { force: true });
	}
}

/**
 * The id of the tree in `root` as it stands, staged, unstaged and untracked files that are not
 * ignored included: written through a temporary copy of the index, so the real index, the working
 * tree and every ref are untouched. Null when git cannot write it.
 *
 * The copy keeps the index's modification time. Git rereads a file whose time is not older than
 * the index's, since an edit made in the second the index was written leaves its size and time as
 * the index has them; a copy made later would make git trust them and miss that edit.
 */
export function workingTree(root, { env = process.env } = {}) {
	const git = (args, extra = {}) =>
		execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			env: { ...env, ...extra },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	let temporary = null;
	try {
		const index = git(['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
		sweepTemporaryIndexes(index);
		temporary = `${index}.afd-verify-${process.pid}-${randomUUID()}`;
		if (existsSync(index)) {
			copyFileSync(index, temporary);
			const { atime, mtime } = statSync(index);
			utimesSync(temporary, atime, mtime);
		}
		git(['add', '--all', '--', ...snapshotPaths(git)], { GIT_INDEX_FILE: temporary });
		return git(['write-tree'], { GIT_INDEX_FILE: temporary }).trim();
	} catch {
		return null;
	} finally {
		if (temporary) {
			rmSync(temporary, { force: true });
			rmSync(`${temporary}.lock`, { force: true });
		}
	}
}

/** The commands of a Lefthook group in `lefthook.yml`'s text, in order. */
export function groupCommands(text, group) {
	const lines = text.replaceAll('\r\n', '\n').split('\n');
	const start = lines.findIndex((line) => line.replace(/\s+#.*$/, '').trimEnd() === `${group}:`);
	if (start < 0) return [];
	const commands = [];
	let inCommands = false;
	for (const line of lines.slice(start + 1)) {
		if (/^\S/.test(line) && !line.startsWith('#')) break; // the next group
		if (/^ {2}\S/.test(line)) inCommands = /^ {2}commands:\s*(#.*)?$/.test(line);
		const match = inCommands && /^ {4}([^\s:#][^:]*):\s*(#.*)?$/.exec(line);
		if (match && COMMAND.test(match[1])) commands.push(match[1]);
	}
	return commands;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the colour escapes are what this strips.
const COLOUR = /\x1b\[[0-9;]*[A-Za-z]/g;
const SUMMARY_START_22 = /^summary: \(done in \d+(?:\.\d+)? seconds\)$/;
const SUMMARY_LINE_22 =
	/^(?:(✔️?|✓|🥊|✗)\s+(\S(?:.*\S)?)\s+\((\d+(?:\.\d+)?) seconds\)|(🥊|✗)\s+(\S(?:.*\S)?))$/u;

// Lefthook 2.3 compact summary header (at column 0) and 2-space-indented result rows.
const DURATION_23_TEXT = '(?:<1ms|\\d+ms|\\d+(?:\\.\\d+)?s)';
const DURATION_23 = new RegExp(`^${DURATION_23_TEXT}$`);
const SUMMARY_START_23 = new RegExp(
	`^(?:✗ ([1-9]\\d*) failed(?: · ([1-9]\\d*) passed)?(?: · ([1-9]\\d*) skipped)?|✓ ([1-9]\\d*) passed(?: · ([1-9]\\d*) skipped)?|○ ([1-9]\\d*) skipped) · ${DURATION_23_TEXT}$`,
	'u'
);
const SUMMARY_ROW_PREFIX_23 = /^ {2}(✓|✗|○)(?:$|\s(.*)$)/u;
const CONTINUATION_23 = /^ {4,}\S/;

function isRoundableSeconds(seconds) {
	return Number.isFinite(seconds) && Number.isFinite(seconds * 100);
}

function parseDuration23(token) {
	let seconds;
	if (token === '<1ms') seconds = 0;
	else if (token.endsWith('ms')) seconds = Number(token.slice(0, -2)) / 1000;
	else if (token.endsWith('s')) seconds = Number(token.slice(0, -1));
	else return null;
	return isRoundableSeconds(seconds) ? seconds : null;
}

function parseHeader23(line) {
	const match = SUMMARY_START_23.exec(line);
	if (!match) return null;
	if (match[1]) {
		return {
			failed: Number(match[1]),
			passed: match[2] ? Number(match[2]) : 0,
			skipped: match[3] ? Number(match[3]) : 0,
		};
	}
	if (match[4]) {
		return {
			failed: 0,
			passed: Number(match[4]),
			skipped: match[5] ? Number(match[5]) : 0,
		};
	}
	return { failed: 0, passed: 0, skipped: Number(match[6]) };
}

function parseRow23(line) {
	const match = SUMMARY_ROW_PREFIX_23.exec(line);
	if (!match) return null;
	const sign = match[1];
	const rest = match[2] ?? '';
	if (!rest || /^\s/.test(rest) || /^·(?:\s|$)/.test(rest)) return { malformed: true };
	const sep = /\s+·\s+/.exec(rest);
	if (!sep) {
		if (/(?:^|\s)·$/.test(rest) || sign === '✓') return { malformed: true };
		return {
			kind: sign === '✗' ? 'failed' : 'skipped',
			name: rest,
			seconds: null,
			hasExtra: false,
		};
	}
	const name = rest.slice(0, sep.index);
	const afterName = rest.slice(sep.index + sep[0].length);
	if (!name || !afterName) return { malformed: true };
	if (sign === '✓') {
		if (!DURATION_23.test(afterName)) return { malformed: true };
		const seconds = parseDuration23(afterName);
		if (seconds === null) return { malformed: true };
		return { kind: 'passed', name, seconds, hasExtra: false };
	}
	if (sign === '✗') {
		const extraSep = /\s+·\s+/.exec(afterName);
		const firstMeta = extraSep ? afterName.slice(0, extraSep.index) : afterName;
		if (DURATION_23.test(firstMeta)) {
			const seconds = parseDuration23(firstMeta);
			if (seconds === null) return { malformed: true };
			return { kind: 'failed', name, seconds, hasExtra: Boolean(extraSep) };
		}
		return { kind: 'failed', name, seconds: null, hasExtra: true };
	}
	return { kind: 'skipped', name, seconds: null, hasExtra: true };
}

function parseSummaries(output) {
	const valid = [];
	let empty = 0;
	let invalid = 0;
	let current = null;

	const finish = () => {
		if (!current) return;
		const block = current;
		current = null;
		if (block.version === 22) {
			if (block.invalid) invalid += 1;
			else if (block.entries.length === 0) empty += 1;
			else valid.push({ version: 22, entries: block.entries, skippedNames: [] });
			return;
		}
		const countsMatch =
			block.passed === block.expected.passed &&
			block.failed === block.expected.failed &&
			(block.skipped === 0 || block.skipped === block.expected.skipped);
		const totalRows = block.passed + block.failed + block.skipped;
		if (block.invalid || !countsMatch) {
			if (!block.invalid && totalRows === 0) empty += 1;
			else invalid += 1;
			return;
		}
		if (block.entries.length === 0 && block.skippedNames.length === 0) empty += 1;
		else valid.push({ version: 23, entries: block.entries, skippedNames: block.skippedNames });
	};

	for (const raw of output.split(/\r?\n/)) {
		const noColour = raw.replace(COLOUR, '').trimEnd();
		const trimmed = noColour.trim();
		if (SUMMARY_START_22.test(noColour)) {
			finish();
			current = { version: 22, entries: [], seen: new Set(), invalid: false };
			continue;
		}
		const header23 = parseHeader23(noColour);
		if (header23) {
			finish();
			current = {
				version: 23,
				expected: header23,
				passed: 0,
				failed: 0,
				skipped: 0,
				entries: [],
				skippedNames: [],
				seen: new Set(),
				lastHadExtra: false,
				invalid: false,
			};
			continue;
		}
		if (!current) continue;
		if (current.version === 22) {
			const match = SUMMARY_LINE_22.exec(trimmed);
			if (!match) {
				finish();
				continue;
			}
			const seconds = match[1] ? Number(match[3]) : null;
			if (seconds !== null && !isRoundableSeconds(seconds)) {
				current.invalid = true;
				continue;
			}
			const entry = match[1]
				? [match[2], match[1] === '🥊' || match[1] === '✗' ? 'failed' : 'passed', seconds]
				: [match[5], 'failed', null];
			if (current.seen.has(entry[0])) current.invalid = true;
			current.seen.add(entry[0]);
			current.entries.push(entry);
			continue;
		}
		const row = parseRow23(noColour);
		if (!row) {
			if (current.lastHadExtra && CONTINUATION_23.test(noColour)) continue;
			finish();
			continue;
		}
		if (row.malformed) {
			current.lastHadExtra = false;
			current.invalid = true;
			continue;
		}
		current.lastHadExtra = row.hasExtra;
		if (current.seen.has(row.name)) current.invalid = true;
		current.seen.add(row.name);
		if (row.kind === 'skipped') {
			current.skipped += 1;
			current.skippedNames.push(row.name);
		} else {
			if (row.kind === 'passed') current.passed += 1;
			else current.failed += 1;
			current.entries.push([row.name, row.kind, row.seconds]);
		}
	}
	finish();
	return { valid, empty, invalid };
}

/**
 * Each closing summary Lefthook wrote in `output` (2.2 `summary: (done in ...)` or 2.3 compact
 * summary): `[command, 'passed' | 'failed', seconds | null]` lines. Botcore's CI log collector
 * (`summary.py`) strips GitHub Actions timestamps, reads both formats and rejects durations
 * that exceed the Botcore record limit.
 */
export function summaries(output) {
	return parseSummaries(output)
		.valid.filter((block) => block.entries.length > 0)
		.map((block) => block.entries);
}

/** What a group step's summary says of each of the group's commands, and nothing else. */
export function readGroup(output, commands) {
	const { valid, empty, invalid } = parseSummaries(output);
	const unknown = (status) => ({
		status,
		commands: commands.map((name) => [name, 'unknown', null]),
	});
	if (valid.length !== 1 || empty > 0 || invalid > 0) {
		return unknown(valid.length === 0 && invalid === 0 ? 'no-summary' : 'mismatch');
	}
	const block = valid[0];
	const commandSet = new Set(commands);
	const ended = new Map();
	for (const [rawName, end, seconds] of block.entries) {
		let name = rawName;
		if (block.version === 22 && end === 'failed' && !commandSet.has(name)) {
			const matches = commands.filter((cmd) => name.startsWith(`${cmd}: `));
			if (matches.length > 1) return unknown('mismatch');
			if (matches.length === 1) name = matches[0];
		}
		if (ended.has(name)) return unknown('mismatch');
		ended.set(name, [end, seconds]);
	}
	const skippedSet = new Set(block.skippedNames);
	if (commands.length > 0 && !commands.some((name) => ended.has(name) || skippedSet.has(name))) {
		return unknown('mismatch');
	}
	return {
		status: 'read',
		commands: commands.map((name) => {
			const [end, seconds] = ended.get(name) ?? ['not-run', null];
			return [name, end, seconds === null ? null : Math.round(seconds * 100) / 100];
		}),
	};
}

/** Keeps the last `limit` bytes of a stream. */
export function outputTail(limit = OUTPUT_TAIL_BYTES) {
	let tail = Buffer.alloc(0);
	return {
		add(chunk) {
			tail = Buffer.concat([tail, chunk]);
			if (tail.length > limit) tail = tail.subarray(tail.length - limit);
		},
		text: () => tail.toString('utf8'),
	};
}

/** Appends one line, ending first a line an interrupted write left unfinished. */
export function appendLine(file, line) {
	const fd = openSync(file, 'a+');
	try {
		const { size } = fstatSync(fd);
		let lead = '';
		if (size > 0) {
			const last = Buffer.alloc(1);
			readSync(fd, last, 0, 1, size - 1);
			if (last[0] !== 0x0a) lead = '\n';
		}
		writeSync(fd, `${lead}${JSON.stringify(line)}\n`);
	} finally {
		closeSync(fd);
	}
}

/** Every line of a record a reader can parse, in order. */
export function readLines(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8')
		.split('\n')
		.flatMap((text) => {
			try {
				return text ? [JSON.parse(text)] : [];
			} catch {
				return [];
			}
		});
}

/**
 * A run's record. `folder` null records nothing (`reason` says why). A write that fails is
 * reported through `warn` once and never fails verify.
 */
export function startRun({
	folder,
	reason,
	identity,
	tree,
	scope,
	options,
	steps,
	warn = () => {},
	now = () => Date.now(),
	env = process.env,
	id = runIdFromEnv(env) ?? randomUUID(),
	runtime = { node: process.version, platform: process.platform, arch: process.arch },
}) {
	const started = now();
	let file = null;
	let failed = !folder || steps.length === 0;
	let ended = false;
	if (!folder) warn(`no run record: ${reason}`);
	const write = (kind, fields) => {
		if (failed) return;
		try {
			if (!file) {
				mkdirSync(folder, { recursive: true });
				file = join(folder, RECORD_FILE);
			}
			appendLine(file, { v: VERSION, kind, run: id, at: new Date(now()).toISOString(), ...fields });
		} catch (error) {
			failed = true;
			warn(`could not write the run record in ${folder}: ${error.message}`);
		}
	};
	write('plan', {
		started: new Date(started).toISOString(),
		runtime,
		head: identity.head,
		base: identity.base,
		default_base: options.defaultBase,
		tree,
		clean: identity.clean,
		scope,
		options: {
			all: options.all,
			skip_check: options.skipCheck,
			// --retry-failed runs every step, as --keep-going does.
			keep_going: Boolean(options.keepGoing || options.retryFailed),
			retry_failed: Boolean(options.retryFailed),
		},
		steps: steps.map(({ name, workflow, run, cwd, origin, group }) => ({
			name,
			workflow,
			run,
			cwd: cwd ?? null,
			origin: origin ?? null,
			group: group ?? null,
		})),
	});
	return {
		id,
		get file() {
			return failed ? null : file;
		},
		step(index, { result, seconds, group }) {
			write('step', {
				index,
				result,
				seconds: Math.round(seconds * 100) / 100,
				...(group ? { group } : {}),
			});
		},
		retry(index, { result, seconds, group, timeoutFiles }) {
			write('retry', {
				index,
				...(timeoutFiles ? { timeout_files: timeoutFiles } : {}),
				result,
				seconds: Math.round(seconds * 100) / 100,
				...(group ? { group } : {}),
			});
		},
		end({ status, treeAtEnd, interrupted } = {}) {
			if (ended) return;
			ended = true;
			const finished = now();
			write('end', {
				status,
				finished: new Date(finished).toISOString(),
				seconds: Math.round((finished - started) / 10) / 100,
				tree_at_end: treeAtEnd ?? null,
				...(interrupted ? { interrupted } : {}),
			});
		},
	};
}

/**
 * Appends a bounded, sanitized `failures` line for `run` to `runs.jsonl` in `folder`.
 * Never throws: a write failure is reported through `warn` and returns null. Returns the written
 * line when written, or null when `folder` is absent, `run` is not a UUID, or no test name remains.
 */
export function recordFailures({
	folder,
	run,
	tests = [],
	byStep = null,
	warn = () => {},
	now = () => Date.now(),
}) {
	if (!folder || typeof run !== 'string' || !UUID.test(run.trim())) return null;
	const normalizedRun = run.trim().toLowerCase();
	const uniqueTests = [];
	const seenTests = new Set();
	for (const raw of tests ?? []) {
		const name = sanitizeTestName(raw);
		if (name && !seenTests.has(name)) {
			seenTests.add(name);
			uniqueTests.push(name);
		}
	}
	const cleanedSteps = Object.create(null);
	const seenPerStep = new Map();
	let stepNamesKept = 0;
	if (byStep && typeof byStep === 'object') {
		for (const [rawStep, stepTests] of Object.entries(byStep)) {
			if (!Array.isArray(stepTests)) continue;
			const stepName = sanitizeTestName(rawStep);
			const canAddStep =
				stepName !== null &&
				(Object.hasOwn(cleanedSteps, stepName) ||
					Object.keys(cleanedSteps).length < MAX_FAILURES_STEPS);
			for (const raw of stepTests) {
				const name = sanitizeTestName(raw);
				if (!name) continue;
				if (!seenTests.has(name)) {
					seenTests.add(name);
					uniqueTests.push(name);
				}
				if (!canAddStep || stepNamesKept >= MAX_FAILURES_TESTS) continue;
				let stepSeen = seenPerStep.get(stepName);
				if (!stepSeen) {
					stepSeen = new Set();
					seenPerStep.set(stepName, stepSeen);
				}
				if (stepSeen.has(name)) continue;
				stepSeen.add(name);
				if (!Object.hasOwn(cleanedSteps, stepName)) cleanedSteps[stepName] = [];
				cleanedSteps[stepName].push(name);
				stepNamesKept += 1;
			}
		}
	}
	if (uniqueTests.length === 0) return null;
	const line = {
		v: VERSION,
		kind: 'failures',
		run: normalizedRun,
		at: new Date(now()).toISOString(),
		tests: uniqueTests.slice(0, MAX_FAILURES_TESTS),
		total: uniqueTests.length,
		...(Object.keys(cleanedSteps).length > 0 ? { by_step: cleanedSteps } : {}),
	};
	try {
		mkdirSync(folder, { recursive: true });
		appendLine(join(folder, RECORD_FILE), line);
		return line;
	} catch (error) {
		warn(`could not write the failures record in ${folder}: ${error.message}`);
		return null;
	}
}

/** How a run ended, from its step results: a signal wins, then a failure or a step not run. */
export function runStatus(results, planned) {
	if (results.some(({ result }) => result === 'stopped')) return 'stopped';
	if (results.length < planned || results.some(({ result }) => result !== 'passed'))
		return 'failed';
	return 'passed';
}

/** Exit code for a termination signal: 128 + signo when known, else 1. */
export function signalExitCode(signal, signals = osConstants.signals) {
	const num = typeof signal === 'string' ? signals?.[signal] : undefined;
	return Number.isInteger(num) && num > 0 ? 128 + num : 1;
}

/**
 * Terminates a running verify step's process tree on interruption: `taskkill /T /F /PID` on
 * Windows (falling back to `child.kill()`), and `-pid` process-group signaling on POSIX (falling
 * back to `child.kill(signal)`) so shell/runner descendants cannot outlive verify or hold pipes
 * open (#3461).
 */
export function stopVerifyChild(
	child,
	signal = 'SIGTERM',
	{
		platform = process.platform,
		env = process.env,
		runSync = spawnSync,
		killGroup = (pid, sig) => process.kill(-pid, sig),
	} = {}
) {
	if (!child?.pid) return;
	if (platform === 'win32') {
		let killed = false;
		try {
			const rootDir = env.SystemRoot ?? env.windir;
			const taskkill = rootDir ? win32.join(rootDir, 'System32', 'taskkill.exe') : 'taskkill.exe';
			const res = runSync(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
				stdio: 'ignore',
				timeout: 15_000,
				windowsHide: true,
			});
			killed = !res?.error && res?.status === 0;
		} catch {}
		if (!killed) {
			try {
				child.kill(signal);
			} catch {}
		}
		return;
	}
	try {
		killGroup(child.pid, signal);
		return;
	} catch {}
	try {
		child.kill(signal);
	} catch {}
}

/**
 * Runs a verify step with inherited stdio without blocking the event loop, so signal handlers
 * and early-exit guards remain active during long steps (#3461). On POSIX, spawns in its own
 * process group (`detached: true`) so `stopVerifyChild` terminates shell descendants too.
 * Resolves on exit 0; rejects with `{ status, signal }` on non-zero exit, signal, or spawn error.
 */
export function spawnStep(
	command,
	args,
	{ cwd, env, shell = false, detached = process.platform !== 'win32', onChild = () => {} } = {}
) {
	return new Promise((resolve, reject) => {
		let child;
		try {
			child =
				shell && args == null
					? spawn(command, { cwd, env, shell: true, detached, stdio: 'inherit' })
					: spawn(command, args ?? [], { cwd, env, shell, detached, stdio: 'inherit' });
		} catch (error) {
			reject(Object.assign(error, { status: 1 }));
			return;
		}
		onChild(child);
		let settled = false;
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			onChild(null);
			fn(value);
		};
		child.on('error', (error) => finish(reject, Object.assign(error, { status: 1 })));
		child.on('close', (code, signal) => {
			if (code === 0 && !signal) finish(resolve);
			else
				finish(
					reject,
					Object.assign(
						new Error(
							signal ? `${command} stopped by ${signal}` : `${command} exited ${code ?? 1}`
						),
						{ status: signal ? signalExitCode(signal) : code || 1, signal }
					)
				);
		});
	});
}

/**
 * Runs a command with its output passed straight through, as `stdio: 'inherit'` would, keeping
 * the tail of its standard output for the hook group's summary. Never rejects: resolves with the
 * exit `code`, the `signal` that ended it, the kept `output`, and `error` when it could not start.
 */
export function spawnTee(
	command,
	args,
	{
		cwd,
		env,
		shell = false,
		detached = process.platform !== 'win32',
		stdout = process.stdout,
		stderr = process.stderr,
		onChild = () => {},
	} = {}
) {
	return new Promise((resolve) => {
		const tail = outputTail();
		let child;
		try {
			child = spawn(command, args, {
				cwd,
				env,
				shell,
				detached,
				stdio: ['inherit', 'pipe', 'pipe'],
			});
		} catch (error) {
			resolve({ code: null, signal: null, output: '', error });
			return;
		}
		onChild(child);
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			onChild(null);
			resolve(result);
		};
		child.stdout.on('data', (chunk) => {
			stdout.write(chunk);
			tail.add(chunk);
		});
		child.stderr.on('data', (chunk) => stderr.write(chunk));
		child.on('error', (failure) =>
			finish({ code: null, signal: null, output: tail.text(), error: failure })
		);
		child.on('close', (code, signal) => finish({ code, signal, output: tail.text(), error: null }));
	});
}

/**
 * Writes a diagnostic line to `stream`, absorbing both synchronous throws and the paired
 * asynchronous `'error'` event (such as `EPIPE` on a closed stderr pipe) so a best-effort log
 * line never crashes Node or clobbers a signal exit code (#3461).
 */
export function writeStderrBestEffort(line, stream = process.stderr) {
	if (!stream || stream.destroyed || stream.writableEnded) return;
	const onError = () => {};
	stream.once?.('error', onError);
	try {
		stream.write(`${line}\n`, (error) => {
			if (!error) stream.off?.('error', onError);
		});
	} catch {
		stream.off?.('error', onError);
	}
}

/**
 * Writes verify's closing summary lines to `stream` and waits for the write callback so an
 * asynchronous `EPIPE` (closed stderr pipe) rejects before the run is marked reported (#3461).
 */
export function writeSummary(lines, { stream = process.stderr } = {}) {
	const payload = `\n${lines.join('\n')}\n`;
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (fn, value, { keepErrorListener = false } = {}) => {
			if (settled) return;
			settled = true;
			if (!keepErrorListener) stream.off?.('error', onError);
			fn(value);
		};
		const onError = (error) => finish(reject, error);
		if (stream.destroyed || stream.writableEnded) {
			reject(Object.assign(new Error('summary stream is closed'), { code: 'EPIPE' }));
			return;
		}
		stream.once?.('error', onError);
		try {
			stream.write(payload, (error) => {
				// Node's Writable emits `'error'` on the next tick after calling the write callback
				// with an error; keep the one-shot listener attached to absorb that paired event.
				if (error) finish(reject, error, { keepErrorListener: true });
				else finish(resolve);
			});
		} catch (error) {
			finish(reject, error);
		}
	});
}

/**
 * Runs a plan's steps in order and records each as it ends. `execute(step)` resolves with the
 * group's reading for a group step (or nothing), or throws; an error with a `signal` was stopped
 * by one, and an error may carry the `group` its output gave. Without `keepGoing` or `retryFailed`
 * the first step that does not pass ends the plan and its error is thrown once it is recorded.
 *
 * `retryFailed` runs every step, then runs each failed one once more, after the others and in
 * order, when at most `MAX_RETRIED_STEPS` failed and none was stopped (scripts/verify-steps.mjs):
 * its result becomes the retry's, with `retried` (`passed`, `failed` or `stopped`) on it, and the
 * retry is recorded on a `retry` line. A `RETRIES_MARKER` line through `log` opens the retries,
 * and a retry a signal stopped ends them.
 */
export async function runPlan({
	steps,
	execute,
	runs,
	keepGoing = false,
	retryFailed = false,
	retryTimeouts = retryFiles,
	isInterrupted = () => null,
	log = (line) => console.error(line),
	now = () => Date.now(),
}) {
	let pending;
	const attempt = async (step, run = execute) => {
		const started = now();
		let result = 'passed';
		let group;
		let failure = null;
		try {
			group = (await run(step)) ?? undefined;
		} catch (error) {
			failure = error;
			result = error?.signal ? 'stopped' : 'failed';
			group = error?.group;
		}
		return { result, group, failure, seconds: (now() - started) / 1000 };
	};
	const results = [];
	const stopError = (signal) =>
		Object.assign(new Error(`verify stopped by ${signal}`), {
			status: signalExitCode(signal),
			signal,
			results,
		});
	for (const [index, step] of steps.entries()) {
		const pendingSignal = isInterrupted();
		if (pendingSignal) throw stopError(pendingSignal);
		const { result, group, failure, seconds } = await attempt(step);
		const signal = isInterrupted();
		const stepSignal = signal ?? failure?.signal ?? null;
		const files = group?.timeoutFiles;
		if (files) delete group.timeoutFiles;
		if (files?.length) {
			if (!failure) pending = { index, files, group: structuredClone(group) };
			// Lefthook saw the package receipts succeed. The tests are still unproven.
			const test = group.commands?.find(([name]) => name === 'test');
			if (test?.[1] === 'passed') test[1] = 'failed';
		}
		const stepResult = stepSignal ? 'stopped' : files?.length ? 'failed' : result;
		results.push({
			name: step.name,
			result: stepResult,
			ok: stepResult === 'passed',
			seconds,
			...(stepSignal ? { signal: stepSignal } : {}),
		});
		runs.step(index, { result: stepResult, seconds, group });
		if (signal) {
			const stop = failure ?? stopError(signal);
			stop.signal ??= signal;
			stop.status = signalExitCode(signal);
			stop.results = results;
			throw stop;
		}
		if (failure && !keepGoing && !retryFailed) {
			failure.results = results;
			throw failure;
		}
		// A step stopped directly by a signal ends the plan even under --keep-going / --retry-failed (#3461).
		if (stepResult === 'stopped') break;
	}
	if ((!retryFailed && !pending) || results.some(({ result }) => result === 'stopped'))
		return results;
	const failed = [...results.entries()].filter(([, { result }]) => result === 'failed');
	if (failed.length === 0) return results;
	if (pending && (failed.length !== 1 || failed[0][0] !== pending.index)) return results;
	if (failed.length > MAX_RETRIED_STEPS) {
		log(
			`\n[verify] ${failed.length} steps failed; --retry-failed retries at most ` +
				`${MAX_RETRIED_STEPS}, so none is retried`
		);
		return results;
	}
	log(`\n${RETRIES_MARKER}${JSON.stringify({ steps: failed.map(([, { name }]) => name) })}`);
	for (const [index, entry] of failed) {
		const pendingSignal = isInterrupted();
		if (pendingSignal) throw stopError(pendingSignal);
		// A group step prints no line of its own, so open its retry as verify's other steps open
		// theirs: what the retry prints is then read as this step's, not the last one's.
		if (steps[index].group) log(`\n[verify] ${steps[index].name}`);
		const { result, group, failure, seconds } = await attempt(
			steps[index],
			pending
				? async () => {
						entry.timeouts = await retryTimeouts(pending.files);
					}
				: execute
		);
		if (pending && failure) log(`[verify] ${failure.message}`);
		const signal = isInterrupted();
		const retrySignal = signal ?? failure?.signal ?? null;
		const retryResult = signal ? 'stopped' : result;
		entry.result = retryResult;
		entry.ok = retryResult === 'passed';
		entry.seconds += seconds;
		entry.retried =
			retryResult === 'passed' ? 'passed' : retryResult === 'stopped' ? 'stopped' : 'failed';
		if (retrySignal) entry.signal = retrySignal;
		runs.retry(index, {
			result: retryResult,
			seconds,
			// The collector uses the last group it sees. Keep the first failure
			// when recovery fails and restore the complete group only on a pass.
			group: pending && entry.ok ? pending.group : group,
			...(pending ? { timeoutFiles: pending.files.length } : {}),
		});
		if (signal) throw stopError(signal);
		if (retryResult === 'stopped') break; // a signal ends the retries too
	}
	return results;
}

/**
 * Runs a hook group (`lefthook run <group>`) with its output passed through, and reads what its
 * closing summary says of each of `commands`. Its standard output is a pipe, as in CI, so its
 * commands print without colour; `FORCE_COLOR` is not set, since it would reach every test's own
 * child processes and the text they compare. Resolves with that reading; throws, with the reading
 * as `group` (`no-summary` when the group could not start), when it did not pass.
 */
export async function runGroup(command, args, { commands, ...options }) {
	const ended = await spawnTee(command, args, options);
	const group = readGroup(ended.error ? '' : ended.output, commands);
	if (ended.error)
		throw Object.assign(new Error(`${command} could not start: ${ended.error.message}`), {
			status: 1,
			group,
		});
	if (ended.code !== 0 || ended.signal)
		throw Object.assign(new Error(`${command} ${args.join(' ')} failed`), {
			status: ended.code || 1,
			signal: ended.signal,
			group,
		});
	return group;
}

/**
 * Fails a verify that ends before it reports, and writes an `end` row naming the interruption
 * whenever the process exits or is signalled before its summary (#3475, #3461).
 *
 * - An exit with code 0 before `reported()` becomes 1, set before any logging so a broken stderr
 *   pipe cannot prevent it.
 * - Any exit (0 or non-zero) before `reported()` appends a `stopped` `end` row with `interrupted`
 *   to the attached run record (`attachRuns(runs)`).
 * - When `onSignal` is supplied, listens for termination signals (`SIGINT`, `SIGTERM`, `SIGHUP`,
 *   plus `SIGBREAK` on Windows), forwards the first signal to `onSignal` so the active child stops
 *   and `runRecorded` can unwind, and force-exits non-zero on a second signal after writing `end`.
 */
export function failUnlessReported({
	proc = process,
	log = (line) => writeStderrBestEffort(line),
	runs = null,
	platform = process.platform,
	onSignal = null,
} = {}) {
	let done = false;
	let interrupted = null;
	let record = runs;
	const safeLog = (line) => {
		try {
			log(line);
		} catch {}
	};
	const onExit = (code) => {
		if (done) return;
		const current = code ?? proc.exitCode ?? 0;
		const reason = interrupted ?? `early-exit:${current}`;
		if (current === 0) proc.exitCode = 1;
		try {
			record?.end({ status: 'stopped', treeAtEnd: null, interrupted: reason });
		} catch {}
		if (current === 0) safeLog('[verify] ended before it reported its steps, so it fails (#3475)');
	};
	proc.on('exit', onExit);
	const signalHandlers = [];
	if (onSignal) {
		const signals =
			platform === 'win32'
				? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']
				: ['SIGINT', 'SIGTERM', 'SIGHUP'];
		const handleSignal = (signal) => {
			if (interrupted) {
				try {
					onSignal('SIGKILL');
				} catch {}
				try {
					record?.end({ status: 'stopped', treeAtEnd: null, interrupted });
				} catch {}
				proc.exit(signalExitCode(signal));
				return;
			}
			interrupted = signal;
			safeLog(`[verify] interrupted by ${signal}; stopping`);
			try {
				onSignal(signal);
			} catch {}
		};
		for (const signal of signals) {
			try {
				proc.on(signal, handleSignal);
				signalHandlers.push([signal, handleSignal]);
			} catch {}
		}
	}
	return {
		attachRuns(next) {
			record = next;
		},
		interrupted: () => interrupted,
		reported() {
			done = true;
			proc.off('exit', onExit);
			for (const [signal, handler] of signalHandlers) proc.off(signal, handler);
		},
	};
}

/**
 * Runs a plan and records it to its end: the steps (`runPlan`), then, however they ended, `report`
 * given the results and the run's `end` line with the tree taken again (`treeAtEnd`). Resolves
 * with the results, or throws the first failure verify stopped at, with `results` on it.
 */
export async function runRecorded({
	steps,
	execute,
	runs,
	keepGoing = false,
	retryFailed = false,
	retryTimeouts,
	interrupted = () => null,
	treeAtEnd,
	report = () => {},
}) {
	let results = [];
	let runError = null;
	try {
		results = await runPlan({
			steps,
			execute,
			runs,
			keepGoing,
			retryFailed,
			retryTimeouts,
			isInterrupted: interrupted,
		});
	} catch (error) {
		results = error.results ?? results;
		error.results = results;
		runError = error;
	}
	let reportError = null;
	try {
		await report(results);
	} catch (error) {
		reportError = error;
	} finally {
		const signal = interrupted();
		const stepSignal = results.find((entry) => entry.result === 'stopped')?.signal ?? null;
		const pipeReason = reportError ? `summary-write:${reportError.code ?? 'error'}` : null;
		const reason = signal ?? pipeReason ?? stepSignal;
		runs.end({
			status: reason ? 'stopped' : runStatus(results, steps.length),
			treeAtEnd: reason ? null : treeAtEnd(),
			...(reason ? { interrupted: reason } : {}),
		});
	}
	if (runError) throw runError;
	if (reportError) throw Object.assign(reportError, { status: 1, results });
	return results;
}
