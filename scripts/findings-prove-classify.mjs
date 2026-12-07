/**
 * Pure failure-classification and command/output parsing helpers for `scripts/findings-prove.mjs`.
 * Kept separate from worktree orchestration and subprocess execution so each module stays focused.
 */
import { checkPath } from './findings.mjs';
import { targetOwns } from './findings-rust.mjs';

const MAX_CASES = 50;
const MAX_NAME = 200;

export const bounded = (names) =>
	[...new Set(names)].slice(0, MAX_CASES).map((name) => name.slice(0, MAX_NAME));

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A path in git's `/` form. */
export const gitPath = (path) => path.replaceAll('\\', '/');

/** The test's own name in a reader's line: what follows `<binary>: ` for cargo. */
const testName = (name) => {
	const at = name.indexOf(': ');
	return at === -1 ? name : name.slice(at + 2);
};

/** Whether a reader's name is a file that failed to load rather than a case that failed. */
export function loadFailure(name, rel) {
	if (/\(the file failed to run\)(?: \[[^\]]*\])?$/.test(name)) return true;
	// pytest's ERROR row for a file it could not collect names the file alone, with no "::".
	if (name === rel || name.endsWith(`/${rel}`)) return true;
	// node:test names a file that would not load by its own path, at its start: "<path>:1:1:
	// <path>". A case elsewhere titled with that path is a case.
	const own = new RegExp(`(?:^|/)${escapeRegExp(rel)}:1:1: (?:.*/)?${escapeRegExp(rel)}$`);
	return own.test(name);
}

/**
 * Whether a reader's name belongs to a test file: the file's path relative to the check's folder
 * (or the repository) at the start of the name or after a `/` or space, then `:`, ` ` or the end.
 */
export function belongsTo(name, rels) {
	return rels.some((rel) => new RegExp(`(?:^|[/ ])${escapeRegExp(rel)}(?::|\\s|$)`).test(name));
}

/**
 * Whether a reader's name is one of a pair's cases: a Rust integration file's by its target and
 * module (cargo names a module of `tests/it/main.rs` by that file, #3910), any other by its path.
 */
const pairOwns = (name, pair) =>
	pair.target ? targetOwns(name, pair.target) : belongsTo(name, pair.rels);

/** Whether a reader's name is one of a job's own cases (`pairOwns` for each of its files). */
export function jobOwns(name, job) {
	return job.pairs?.some((pair) => pair.target)
		? job.pairs.some((pair) => pairOwns(name, pair))
		: belongsTo(name, job.rels);
}

/**
 * A case's own title in a reader's name: after the file and node:test's location, the last part of
 * a vitest path (`suite > case`) or a pytest node id (`Class::test`), without a project or
 * parameters.
 */
export function caseTitle(name, rel) {
	const at = name.indexOf(rel);
	const rest = (at === -1 ? name : name.slice(at + rel.length))
		.replace(/^:\d+:\d+: /, '')
		.replace(/^::/, '')
		.replace(/ \[[^\]]*\]$/, '')
		.trim();
	return rest
		.split(/ > |::/)
		.at(-1)
		.trim();
}

/** Whether the reviewed file already held a case of this title: it was there before the fix. */
export function wasThere(title, reviewed) {
	if (!reviewed || !title) return false;
	const plain = title.replace(/\[.*\]$/, '');
	return [`'${title}'`, `"${title}"`, `\`${title}\``, `def ${plain}(`, `fn ${plain}(`].some(
		(form) => reviewed.includes(form)
	);
}

/**
 * A reader's name with its file in git's `/` form, as a finding names it. On Windows node:test
 * names a case's file with `\` (`test at scripts\add.test.mjs:5:1`), and cargo its source
 * (`Running unittests src\lib.rs`), so no case would be the finding's. What changes: node:test's
 * `file:line:column: ` prefix, a title that is that file (a file that did not load:
 * `✖ scripts\missing.test.mjs`), and cargo's `<binary> <source>.rs: `. A case's title keeps its `\`.
 */
export function slashed(name) {
	// A file as a name starts with one: no space and no `:` but a drive's (a path may hold
	// brackets). So a pytest parameter holding `:1:2: ` or `.js`, past the id's `::`, or a vitest
	// title, is never read as a location.
	const file = String.raw`((?:[A-Za-z]:)?[^\s:]+?`;
	// node:test's location, as Botcore's reader takes it (`test at (\S+)`): a script's.
	const node = new RegExp(String.raw`^${file}\.[cm]?[jt]sx?)(:\d+:\d+: )(.*)$`, 's').exec(name);
	if (node) {
		const path = gitPath(node[1]);
		// A title is a file that did not load only where node:test wrote its location with `\`;
		// a case's own title (even one that reads as a path) is kept.
		const title = gitPath(node[3]);
		const isFile =
			node[1].includes('\\') &&
			node[2] === ':1:1: ' &&
			(title === path || path.endsWith(`/${title}`) || title.endsWith(`/${path}`));
		return `${path}${node[2]}${isFile ? title : node[3]}`;
	}
	// pytest's node id, or a file that did not collect: pytest writes `\` on Windows when it runs
	// below its root. Only the file changes; the id after `::` keeps its `\`.
	const pytest = new RegExp(String.raw`^${file}\.py)((?:::.*)?)$`, 's').exec(name);
	if (pytest) return `${gitPath(pytest[1])}${pytest[2]}`;
	const cargo = new RegExp(String.raw`^([\w-]+ )${file}\.rs)(: .*)$`, 's').exec(name);
	return cargo ? `${cargo[1]}${gitPath(cargo[2])}${cargo[3]}` : name;
}

/** Whether a reader's cargo name is one of a Rust job's cases, in one of its crate's binaries. */
export function rustOwn(name, job) {
	if (!job.cases.includes(testName(name))) return false;
	const at = name.indexOf(': ');
	if (at === -1 || !job.binaries?.length) return true;
	const stem = name.slice(0, at).split(' ')[0].replaceAll('-', '_');
	return job.binaries.includes(stem);
}

/**
 * A job's result from its check's failed test step: `failed-as-expected` when the reader names a
 * case of its own that the reviewed file did not hold, `failed-otherwise` when only its file failed
 * to load, a setup error is named (`errors`) or the step named no test (a setup error, a missing
 * name, a full disk), and `passed-without-the-change` when only other cases failed.
 */
export function classifyFailure(job, reader, { errors = new Set(), includeAll = false } = {}) {
	// A Rust module's added cases are known by name and crate, so only they count; elsewhere a file's.
	const own = reader.tests
		.map(slashed)
		.filter((name) => (job.cases ? rustOwn(name, job) : jobOwns(name, job)));
	const setup = [...errors].map(slashed);
	const loads = job.cases
		? []
		: own.filter(
				(name) =>
					job.rels.some((rel) => loadFailure(name, rel)) ||
					setup.some((error) => name === error || name.endsWith(`/${error}`))
			);
	const failed = own.filter((name) => !loads.includes(name));
	// A case the reviewed file held failing shows the check saw it before; it is not the added case.
	// A covered reason's check is the one already there, so its cases count as they are.
	const added =
		job.cases || job.covered
			? failed
			: failed.filter((name) => {
					const pair = job.pairs?.find((entry) => pairOwns(name, entry));
					if (!pair) return true;
					const title = pair.target
						? testName(name).split('::').at(-1)
						: caseTitle(
								name,
								pair.rels.find((candidate) => belongsTo(name, [candidate]))
							);
					return !wasThere(title, job.reviewed?.get(pair.path));
				});
	const extra = includeAll ? { failedAll: failed, addedAll: added } : {};
	// A step cargo ran across a workspace names a case by its crate-relative source alone, which
	// another crate may share: such a case cannot be told for this finding's.
	if (failed.length && job.unnarrowed)
		return {
			result: 'could-not-replay',
			why: "cargo ran more than this file's crate and names a case by its source alone, which another crate may share: give the finding a --command that runs its crate (`cargo test -p <crate> --test <target>`)",
		};
	if (added.length) return { result: 'failed-as-expected', cases: bounded(added), ...extra };
	if (loads.length)
		return {
			result: 'failed-otherwise',
			why: 'a test file did not load or set up on the reviewed state: a name it uses is missing there, or its setup failed',
		};
	if (failed.length) {
		// A case the reviewed file held, in a file the check changed, may be that case made
		// stricter: which of its assertions failed cannot be told from the fix's.
		const changed = job.pairs?.some(
			(pair) =>
				job.files?.has(pair.path) &&
				job.reviewed?.get(pair.path) !== job.files.get(pair.path).toString('utf8')
		);
		return changed
			? {
					result: 'could-not-replay',
					why: 'only cases the reviewed file already held failed, and the file changed, so a strengthened case cannot be told from one that failed before: give the added check a case of its own',
					...extra,
				}
			: {
					result: 'passed-without-the-change',
					why: 'only cases the reviewed file already held failed',
					...extra,
				};
	}
	if (reader.reasons.some((reason) => reason.startsWith('the disk is full')))
		return { result: 'failed-otherwise', why: 'the disk is full' };
	if (reader.tests.length === 0)
		return {
			result: 'failed-otherwise',
			why: 'the check failed and named no failing test: a setup error, or a name the cases use that the reviewed state lacks',
		};
	return {
		result: 'passed-without-the-change',
		why: job.cases
			? 'its added cases passed; only other cases failed'
			: "the check failed only in cases that are not this finding's",
	};
}

/** Botcore's reader's cargo binary line, which names a binary by its crate and source. */
const CARGO_RUNNING =
	/^\s*Running (?:unittests )?(\S+) \((?:.*[/\\])?([^/\\()]+?)(?:-[0-9a-f]{6,})?(?:\.exe)?\)/;

/**
 * The cargo cases a step's log shows as run, passed or failed, each as Botcore's reader names one
 * (`<binary> <source>: <case>`), so a same-named case of another crate is not taken for this one.
 */
export function cargoCasesRun(log) {
	const seen = new Set();
	let binary = null;
	for (const line of log.split('\n')) {
		const running = CARGO_RUNNING.exec(line);
		if (running) binary = `${running[2]} ${gitPath(running[1])}`;
		else if (/^\s*Doc-tests /.test(line)) binary = null;
		const ran = /^test (\S+) \.\.\. (?:ok|FAILED)\b/.exec(line);
		if (ran && binary) seen.add(`${binary}: ${ran[1]}`);
	}
	return seen;
}

/** The repository paths a command names: words with a folder and an extension. */
export function commandPaths(command) {
	return (command ?? '')
		.split(/\s+/)
		.map((word) => gitPath(word.replace(/^["']|["']$/g, '')).replace(/^(?:\.\/)+/, ''))
		.filter((word) => /^[\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z0-9]+$/.test(word) && !checkPath(word));
}

/**
 * The folders a command runs in besides the repository's root, from which it may name a file by
 * its path there: `cd <dir>` (cmd's `cd /d` too), vitest's `--root <dir>` and pnpm's `--dir` /
 * `-C <dir>` (`dirs`), and the workspace packages pnpm's `-F` / `--filter <name>` picks
 * (`packages`, by name; a `./<dir>` filter is a folder).
 */
export function commandFolders(command) {
	const words = (command ?? '')
		.split(/\s+/)
		.map((word) => word.replace(/^["']|["']$/g, '').replace(/[;&|)]+$/, ''))
		.filter(Boolean);
	const dirs = [];
	const packages = [];
	const folder = (word) => {
		const path = gitPath(word)
			.replace(/^(?:\.\/)+/, '')
			.replace(/\/+$/, '');
		if (
			path &&
			!path.startsWith('/') &&
			!/^[A-Za-z]:/.test(path) &&
			!path.split('/').includes('..')
		)
			dirs.push(path);
	};
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		const value = (flags) => {
			const eq = flags.find((flag) => word.startsWith(`${flag}=`));
			if (eq) return word.slice(eq.length + 1);
			return flags.includes(word) ? words[i + 1] : undefined;
		};
		if (word.toLowerCase() === 'cd') {
			const next = words[i + 1]?.toLowerCase() === '/d' ? words[i + 2] : words[i + 1];
			if (next) folder(next);
			continue;
		}
		const dir = value(['--root', '--dir', '-C']);
		if (dir) {
			folder(dir);
			continue;
		}
		const filter = value(['-F', '--filter']);
		if (!filter) continue;
		const plain = filter.replace(/^\{(.*)\}$/, '$1').replace(/\.{3}$|^\.{3}/g, '');
		if (/^\.{1,2}[\\/]/.test(plain)) folder(plain);
		else packages.push(plain);
	}
	return { dirs: [...new Set(dirs)], packages: [...new Set(packages)] };
}

/**
 * Whether a step's output names one of the files, as a whole path and not inside a longer one, read
 * in git's `/` form: on Windows node:test names a file with `\`, and a case that timed out has no
 * stack line to name it otherwise.
 */
export function namesFile(text, rels) {
	const named = gitPath(text);
	return rels.some((rel) =>
		new RegExp(`(?:^|[\\s/(])${escapeRegExp(rel)}(?=[\\s:)]|$)`, 'm').test(named)
	);
}

/** Terminal control sequences (a runner's colours), which split a summary's words. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's escape is what is matched.
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/**
 * `pnpm -r`'s prefix on a package's output: its directory, then the script (Botcore's `_PNPM`,
 * without matching `:` in a path token such as `src/foo.test.ts:42: AssertionError:`).
 */
const PNPM_PREFIX = /^((?:[A-Za-z]:)?[^\s:]*[/\\][^\s:]*) [\w:.-]+: /gm;

/** Output stripped of its leading `$ <label>` header, ANSI escapes and `pnpm -r` package prefixes. */
function cleanOutput(log) {
	return log
		.replace(/^\$ [^\n]*\n/, '')
		.replace(ANSI, '')
		.replace(PNPM_PREFIX, '');
}

/** The names pytest's short summary gives an `ERROR` row: a setup or collection error, not a case. */
export function pytestErrors(log) {
	return new Set(
		[...cleanOutput(log).matchAll(/^ERROR (\S+?\.py(?:::.+?)?)(?: - .*)?$/gm)].map(
			(match) => match[1]
		)
	);
}

/** The names pytest's short summary gives a `FAILED` row: a test body that actually ran and failed. */
function pytestFailed(log) {
	return new Set(
		[...cleanOutput(log).matchAll(/^FAILED (\S+?\.py(?:::.+?)?)(?: - .*)?$/gm)].map(
			(match) => match[1]
		)
	);
}

/** A run that stopped because something it loads is not there, which proves nothing. */
const MISSING =
	/\bCannot find module\b|\bERR_MODULE_NOT_FOUND\b|\bENOENT\b|No such file or directory|command not found|\bModuleNotFoundError\b|is not recognized as an internal or external command|The system cannot find the (?:file|path) specified/;

/**
 * A launcher's or shell's own line saying the program it was to run is not there (#4514): uv's
 * `error: Failed to spawn: <name>` (an environment built without the extra that holds it),
 * Python's `<python>: No module named <name>` and a POSIX shell's `sh: 1: <name>: not found`.
 * Matched only at a line's start, read without terminal colours or `pnpm -r`'s package prefix, and
 * only where the reader names no failing case, so an assertion quoting one is not read as it.
 */
const NOT_STARTED = new RegExp(
	[
		String.raw`^\s*error: Failed to spawn: `,
		// A path may hold spaces only from its root (`C:\Program Files\...`, `/Users/a b/...`).
		String.raw`^(?:(?:[A-Za-z]:|[~.])?[/\\][^\n:]*[/\\]|\S*[/\\])?python[\d.]*(?:\.exe)?: No module named \S`,
		String.raw`^(?:\S*/)?(?:ba|da|z)?sh: (?:(?:line )?\d+: )?[^\n:]+: not found\b`,
	].join('|'),
	'm'
);

/** How a step ended, for a result's sentence: its exit, or the time limit that stopped it. */
export function ended(ran) {
	return ran.timedOut
		? `did not finish within ${ran.timedOut}s and was stopped (raise it with --timeout)`
		: `exited ${ran.code ?? 'without starting'}`;
}

/**
 * A runner's own line saying it ran no test, or that a test file did not load, which proves
 * nothing: vitest's `No test files found` (a filter it resolved from another folder) and its
 * `Tests  no tests` summary, vite's `Failed to resolve import` / `Failed to load url` (a package
 * the tree has not built), jest's `No tests found`, Playwright's `Error: No tests found`, pytest's
 * `no tests ran` and collection errors, and node:test's `tests 0` and `Could not find '<file>'`.
 * Each is matched only at the start of a line (after stripping terminal colours and `pnpm -r`'s
 * package prefix), so an assertion's message or a diff quoting one is not read as it.
 */
const NO_TESTS = new RegExp(
	[
		String.raw`^\s*No test files found\b`,
		String.raw`^\s*Test(?:s| Files)\s+no tests\b`,
		String.raw`^\s*(?:\S*Error: )?Failed to (?:resolve import|load url)\b`,
		String.raw`^\s*(?:Error:\s+)?No tests found\b`,
		String.raw`^\s*=*\s*no tests ran\b`,
		String.raw`^[\s_]*ERROR collecting\b`,
		String.raw`^[\s=!]*Interrupted: \d+ errors? during collection\b`,
		String.raw`^\s*[#ℹ] tests 0\s*$`,
		String.raw`^\s*Could not find ['"][^'"]+['"]\s*$`,
	].join('|'),
	'm'
);

/** Whether a step's output shows its runner ran no test, read without its `$ <label>` header. */
export function ranNoTest(log) {
	return NO_TESTS.test(cleanOutput(log));
}

/**
 * Whether a reader's name is a test file that did not load rather than a case: vitest's
 * `<file> (the file failed to run)`, node:test's `<file>:1:1: <file>` and pytest's bare file.
 */
function fileFailed(name) {
	if (/\(the file failed to run\)(?: \[[^\]]*\])?$/.test(name)) return true;
	if (/^\S+\.py$/.test(name)) return true;
	const node = /^(.+?):1:1: (.+)$/.exec(slashed(name));
	return Boolean(node) && (node[1] === node[2] || node[1].endsWith(`/${node[2]}`));
}

/** A command's result from its exit: it must fail, and not for want of starting. */
export function commandResult(ran, reader, log) {
	if (ran.code === null || ran.code === 126 || ran.code === 127 || ran.code === 9009)
		return { result: 'failed-otherwise', why: 'the command could not be started or was not found' };
	// Strip the leading `$ <label>\n` header runStep prepends so tokens in the command text itself
	// (such as ENOENT or a missing-file phrase) are not mistaken for command output.
	const output = log.replace(/^\$ [^\n]*\n/, '');
	if ((reader.tests ?? []).length === 0 && NOT_STARTED.test(cleanOutput(log)))
		return {
			result: 'failed-otherwise',
			why: 'the command could not start: a program it runs is not installed on the reviewed state (for `uv run`, add the extra that holds it, as `--extra dev`)',
		};
	if (MISSING.test(output))
		return {
			result: 'failed-otherwise',
			why: 'the command failed for want of a module or file the reviewed state lacks: add it with --with, or build it in the command',
		};
	// A case the reader names failing is a catch, even beside another runner's empty run or a
	// teardown ERROR on the same case. A run that names only files that did not load or pure
	// pytest setup errors, or none beside a runner's own "ran no test", is not.
	const failed = new Set([...pytestFailed(log)].map(slashed));
	const setup = [...pytestErrors(log)].map(slashed).filter((error) => !failed.has(error));
	const cases = (reader.tests ?? []).filter((name) => {
		if (fileFailed(name)) return false;
		const clean = slashed(name);
		return !setup.some((error) => clean === error || clean.endsWith(`/${error}`));
	});
	if (cases.length === 0 && ((reader.tests ?? []).length > 0 || ranNoTest(log)))
		return {
			result: 'failed-otherwise',
			why: 'the command ran no test: its runner found no test file, or the test file did not load or set up on the reviewed state',
		};
	if (reader.reasons.some((reason) => reason.startsWith('the disk is full')))
		return { result: 'failed-otherwise', why: 'the disk is full' };
	return { result: 'failed-as-expected' };
}
