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

/** Splits a shell command on unquoted `;`, `|`, `||`, `&`, `&&`, and newlines while preserving quoted tokens and line continuations. */
function shellSegments(command) {
	const segments = [];
	let current = '';
	let quote = null;
	const text = command ?? '';
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			current += ch;
			if (ch === '\\' && quote === '"' && i + 1 < text.length) current += text[++i];
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
			i += text[i + 1] === '\r' ? 2 : 1;
			current += ' ';
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
			if (current.trim()) segments.push(current.trim());
			current = '';
			if ((ch === '|' || ch === '&') && text[i + 1] === ch) i += 1;
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

const stripQuotes = (token) => token.replace(/^["']|["']$/g, '');

const unquoteShellArg = (token) => {
	if (token.startsWith('"') && token.endsWith('"') && token.length >= 2)
		return token.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
	return stripQuotes(token);
};

const cleanToken = (token) =>
	token.endsWith('"') || token.endsWith("'") ? token : token.replace(/[)}]+$/, '');

const exeName = (token) => {
	const base = gitPath(stripQuotes(token)).split('/').at(-1) ?? '';
	return base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
};

const UV_VALUED_FLAGS = new Set([
	'-p',
	'-w',
	'--python',
	'--project',
	'--directory',
	'--with',
	'--with-editable',
	'--with-requirements',
	'--extra',
	'--no-extra',
	'--group',
	'--only-group',
	'--no-group',
	'--package',
	'--index',
	'--default-index',
	'--index-url',
	'--extra-index-url',
	'--env-file',
	'--python-preference',
	'--link-mode',
	'--cache-dir',
	'--config-file',
	'--color',
	'-C',
]);

const PNPM_VALUED_FLAGS = new Set([
	'-F',
	'--filter',
	'--filter-prod',
	'--test-pattern',
	'--changed-files-ignore-pattern',
	'-C',
	'--dir',
	'--workspace-concurrency',
	'--loglevel',
	'--reporter',
]);

const NPM_VALUED_FLAGS = new Set(['-w', '--workspace', '-C', '--prefix', '--loglevel']);
const CARGO_VALUED_FLAGS = new Set(['-C', '--color', '--config', '-Z']);
const NPX_VALUED_FLAGS = new Set(['-p', '--package', '-c', '--call']);
const ENV_VALUED_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const TIMEOUT_VALUED_FLAGS = new Set(['-s', '--signal', '-k', '--kill-after']);
const TIME_VALUED_FLAGS = new Set(['-f', '--format', '-o', '--output']);
const XVFB_VALUED_FLAGS = new Set(
	'-e --error-file -f --auth-file -n --server-num -p --xauth-protocol -s --server-args -w --wait'.split(
		' '
	)
);
const DBUS_VALUED_FLAGS = new Set(['--config-file', '--dbus-daemon']);
const FNM_VALUED_FLAGS = new Set([
	'--using',
	'--node-dist-mirror',
	'--fnm-dir',
	'--log-level',
	'--arch',
	'--version-file-strategy',
]);
const SHELL_EXES = new Set(['sh', 'bash', 'zsh', 'dash']);
const NODE_VALUED_FLAGS = new Set([
	'-r',
	'--require',
	'--import',
	'--loader',
	'--experimental-loader',
	'-C',
	'--conditions',
	'--env-file',
	'--env-file-if-exists',
	'--test-reporter',
	'--test-reporter-destination',
	'--test-name-pattern',
	'--test-skip-pattern',
	'--test-concurrency',
	'--test-shard',
	'--test-timeout',
	'--redirect-warnings',
	'--input-type',
	'--title',
	'--max-old-space-size',
	'--heapsnapshot-signal',
	'--diagnostic-dir',
]);

const SHELL_PREFIX = new Set(['if', 'then', 'else', 'elif', 'do', '!']);
const KNOWN_TEST_RUNNERS = new Set([
	'vitest',
	'pytest',
	'node-test',
	'cargo-test',
	'playwright',
	'ctest',
]);

const MAX_INSPECT_DEPTH = 16;
const TOKEN = /(?:[^\s"']|"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?)+/g;

const isPythonExe = (name) => /^python(?:3(?:\.\d+)?)?$|^py$/.test(name);

/** Checks whether a python invocation passes `-m pytest` before its target script/module. */
function pythonRunsPytest(tokens, startIndex) {
	for (let i = startIndex; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === '-m') {
			const mod = tokens[i + 1];
			return mod !== undefined && !/^["']/.test(mod) && mod.toLowerCase() === 'pytest';
		}
		if (tok === '-c' || tok === '--') return false;
		if (tok.startsWith('-')) {
			if ((tok === '-W' || tok === '-X') && i + 1 < tokens.length) i += 1;
			continue;
		}
		return false;
	}
	return false;
}

/** Classifies a `node` invocation: `--test`, a direct `vitest` entrypoint script, or plain `node`. */
function inspectNode(tokens, startIndex) {
	for (let i = startIndex; i < tokens.length; i++) {
		const tok = stripQuotes(tokens[i]);
		if (tok === '--test') return 'node-test';
		if (
			tok === '-e' ||
			tok === '--eval' ||
			tok.startsWith('--eval=') ||
			tok === '-p' ||
			tok === '--print' ||
			tok.startsWith('--print=') ||
			tok === '-c' ||
			tok === '--check'
		)
			return 'node';
		if (tok === '--') {
			const script = tokens[i + 1] ? gitPath(stripQuotes(tokens[i + 1])) : '';
			return /(?:^|\/)vitest\.[cm]?js$/i.test(script) ? 'vitest' : 'node';
		}
		if (!tok.startsWith('-')) {
			return /(?:^|\/)vitest\.[cm]?js$/i.test(gitPath(tok)) ? 'vitest' : 'node';
		}
		if (!tok.includes('=') && NODE_VALUED_FLAGS.has(tok)) i += 1;
	}
	return 'node';
}

/** Skips wrapper flags (and optional `--`) and returns the index of the wrapped command. */
function skipFlags(tokens, startIndex, valuedFlags) {
	let j = startIndex;
	while (j < tokens.length) {
		const tok = tokens[j];
		if (tok === '--') return j + 1;
		if (!tok.startsWith('-')) return j;
		if (!tok.includes('=') && valuedFlags.has(tok)) j += 1;
		j += 1;
	}
	return j;
}

/** Classifies a token slice into `{ runner, python }` entries, unwrapping shells and launchers. */
function inspectTokens(tokens, startIndex = 0, depth = 0) {
	let i = startIndex;
	while (
		i < tokens.length &&
		(SHELL_PREFIX.has(tokens[i]) || /^[({]+$/.test(tokens[i]) || /^[A-Za-z_]\w*=/.test(tokens[i]))
	)
		i += 1;
	if (i >= tokens.length || depth > MAX_INSPECT_DEPTH) return [{ runner: '', python: false }];
	const firstToken =
		tokens[i].startsWith('"') || tokens[i].startsWith("'")
			? tokens[i]
			: tokens[i].replace(/^[({!]+/, '');
	const first = exeName(firstToken);
	if (first === 'env') {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j];
			if (tok === '--') {
				j += 1;
				break;
			}
			if (tok.startsWith('-')) {
				if (!tok.includes('=') && ENV_VALUED_FLAGS.has(tok)) j += 1;
				j += 1;
				continue;
			}
			if (/^[A-Za-z_]\w*=/.test(tok)) {
				j += 1;
				continue;
			}
			break;
		}
		return inspectTokens(tokens, j, depth + 1);
	}
	if (first === 'cross-env') {
		let j = i + 1;
		while (j < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[j])) j += 1;
		return inspectTokens(tokens, j, depth + 1);
	}
	if (first === 'corepack') return inspectTokens(tokens, i + 1, depth + 1);
	if (first === 'time')
		return inspectTokens(tokens, skipFlags(tokens, i + 1, TIME_VALUED_FLAGS), depth + 1);
	if (first === 'xvfb-run')
		return inspectTokens(tokens, skipFlags(tokens, i + 1, XVFB_VALUED_FLAGS), depth + 1);
	if (first === 'dbus-run-session')
		return inspectTokens(tokens, skipFlags(tokens, i + 1, DBUS_VALUED_FLAGS), depth + 1);
	if (first === 'timeout') {
		const atDuration = skipFlags(tokens, i + 1, TIMEOUT_VALUED_FLAGS);
		return inspectTokens(tokens, atDuration + 1, depth + 1);
	}
	if (first === 'fnm') {
		const atSub = skipFlags(tokens, i + 1, FNM_VALUED_FLAGS);
		const sub = tokens[atSub] ? stripQuotes(tokens[atSub]).toLowerCase() : '';
		if (sub !== 'exec') return [{ runner: 'fnm', python: false }];
		return inspectTokens(tokens, skipFlags(tokens, atSub + 1, FNM_VALUED_FLAGS), depth + 1);
	}
	if (SHELL_EXES.has(first)) {
		let j = i + 1;
		let hasC = false;
		while (j < tokens.length) {
			const tok = stripQuotes(tokens[j]);
			if (tok === '--') {
				j += 1;
				break;
			}
			if (!tok.startsWith('-') && !tok.startsWith('+')) break;
			if (/^-[A-Za-z]+$/.test(tok)) {
				if (tok.includes('c')) hasC = true;
				if (tok.includes('o')) j += 1;
				j += 1;
				continue;
			}
			if (tok === '+o') {
				j += 2;
				continue;
			}
			j += 1;
		}
		if (hasC && tokens[j] !== undefined) {
			const script = unquoteShellArg(tokens[j]);
			return script ? inspectCommand(script, depth + 1) : [{ runner: first, python: false }];
		}
		return [{ runner: first, python: false }];
	}
	if (first === 'pytest') return [{ runner: 'pytest', python: true }];
	if (isPythonExe(first)) {
		return [{ runner: pythonRunsPytest(tokens, i + 1) ? 'pytest' : 'python', python: true }];
	}
	if (first === 'vitest') return [{ runner: 'vitest', python: false }];
	if (first === 'ctest') return [{ runner: 'ctest', python: false }];
	if (first === 'playwright') {
		const sub = tokens[i + 1] ? stripQuotes(tokens[i + 1]).toLowerCase() : '';
		return [{ runner: sub === 'test' ? 'playwright' : 'playwright-other', python: false }];
	}
	if (first === 'node') {
		return [{ runner: inspectNode(tokens, i + 1), python: false }];
	}
	if (first === 'cargo') {
		let j = i + 1;
		if (j < tokens.length && stripQuotes(tokens[j]).startsWith('+')) j += 1;
		while (j < tokens.length && tokens[j].startsWith('-')) {
			const flag = tokens[j];
			if (!flag.includes('=') && CARGO_VALUED_FLAGS.has(flag)) j += 1;
			j += 1;
		}
		const sub = tokens[j] ? stripQuotes(tokens[j]).toLowerCase() : '';
		return [{ runner: sub === 'test' ? 'cargo-test' : 'cargo', python: false }];
	}
	if (first === 'uv') {
		let j = i + 1;
		while (j < tokens.length && tokens[j].startsWith('-')) {
			const flag = tokens[j];
			if (!flag.includes('=') && UV_VALUED_FLAGS.has(flag)) j += 1;
			j += 1;
		}
		const sub = tokens[j] ? stripQuotes(tokens[j]).toLowerCase() : '';
		if (sub === 'sync') return [{ runner: 'uv-sync', python: true }];
		if (sub !== 'run') return [{ runner: 'uv', python: false }];
		j = skipFlags(tokens, j + 1, UV_VALUED_FLAGS);
		if (j >= tokens.length) return [{ runner: 'uv', python: true }];
		const inner = inspectTokens(tokens, j, depth + 1);
		return inner.map((entry) => ({
			runner: KNOWN_TEST_RUNNERS.has(entry.runner) ? entry.runner : 'uv',
			python: true,
		}));
	}
	if (first === 'pnpm') {
		let j = i + 1;
		while (j < tokens.length && tokens[j].startsWith('-')) {
			const flag = tokens[j];
			if (!flag.includes('=') && PNPM_VALUED_FLAGS.has(flag)) j += 1;
			j += 1;
		}
		if (j >= tokens.length) return [{ runner: 'pnpm', python: false }];
		const sub = stripQuotes(tokens[j]).toLowerCase();
		if (sub === 'exec' || sub === 'dlx') {
			j += 1;
			while (j < tokens.length) {
				const tok = tokens[j];
				if (tok === '--') {
					j += 1;
					break;
				}
				if (!tok.startsWith('-')) break;
				if (
					!tok.includes('=') &&
					(PNPM_VALUED_FLAGS.has(tok) || tok === '--package' || tok === '-p')
				)
					j += 1;
				j += 1;
			}
			return inspectTokens(tokens, j, depth + 1);
		}
		if (sub === 'vitest' || sub === 'playwright') return inspectTokens(tokens, j, depth + 1);
		return [{ runner: 'pnpm', python: false }];
	}
	if (first === 'npx' || first === 'bunx') {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j];
			if (tok === '--') {
				j += 1;
				break;
			}
			if (!tok.startsWith('-')) break;
			if (!tok.includes('=') && NPX_VALUED_FLAGS.has(tok)) {
				if (tok === '-c' || tok === '--call') return [{ runner: first, python: false }];
				j += 1;
			}
			j += 1;
		}
		return inspectTokens(tokens, j, depth + 1);
	}
	if (first === 'npm' || first === 'yarn') {
		let j = i + 1;
		while (j < tokens.length && tokens[j].startsWith('-')) {
			const flag = tokens[j];
			if (!flag.includes('=') && (first === 'npm' ? NPM_VALUED_FLAGS.has(flag) : flag === '--cwd'))
				j += 1;
			j += 1;
		}
		if (j >= tokens.length) return [{ runner: first, python: false }];
		const sub = stripQuotes(tokens[j]).toLowerCase();
		if (sub === 'exec') {
			j += 1;
			while (j < tokens.length) {
				const tok = tokens[j];
				if (tok === '--') {
					j += 1;
					break;
				}
				if (!tok.startsWith('-')) break;
				if (first === 'npm' && (tok === '-c' || tok === '--call'))
					return [{ runner: first, python: false }];
				if (
					!tok.includes('=') &&
					((first === 'npm' ? NPM_VALUED_FLAGS.has(tok) : tok === '--cwd') ||
						tok === '-p' ||
						tok === '--package')
				)
					j += 1;
				j += 1;
			}
			return inspectTokens(tokens, j, depth + 1);
		}
		if (first === 'yarn' && (sub === 'vitest' || sub === 'playwright'))
			return inspectTokens(tokens, j, depth + 1);
		return [{ runner: first, python: false }];
	}
	return [{ runner: first, python: false }];
}

/** Classifies every shell segment in `command` into `{ runner, python }` entries. */
function inspectCommand(command, depth = 0) {
	if (depth > MAX_INSPECT_DEPTH) return [];
	return shellSegments(command).flatMap((segment) => {
		const stripped = segment.replace(/^\s*(?:[({!]\s*)+/, '');
		const tokens = (stripped.match(TOKEN) ?? []).map(cleanToken).filter(Boolean);
		return inspectTokens(tokens, 0, depth);
	});
}

/** Whether any shell segment in `command` invokes pytest (directly, via `python -m`, or `uv run`). */
export function runsPytest(command) {
	return inspectCommand(command).some((entry) => entry.runner === 'pytest');
}

/** Whether any shell segment in `command` invokes `cargo test`. */
const runsCargoTest = (command) =>
	inspectCommand(command).some((entry) => entry.runner === 'cargo-test');

/** Whether any shell segment in `command` invokes a known test runner Botcore's reader parses. */
export function runsTestRunner(command) {
	return inspectCommand(command).some((entry) => KNOWN_TEST_RUNNERS.has(entry.runner));
}

/** Whether any shell segment in `command` invokes Python tooling (`uv run`, `pytest`, or `python`). */
export function runsPythonTool(command) {
	return inspectCommand(command).some((entry) => entry.python);
}

/** Whether any shell segment in `command` explicitly runs `uv sync`. */
export function runsUvSync(command) {
	return inspectCommand(command).some((entry) => entry.runner === 'uv-sync');
}

/**
 * The folders a command runs in besides the repository's root, from which it may name a file by
 * its path there: `cd <dir>` (cmd's `cd /d` too), vitest's `--root <dir>`, pnpm's `--dir` /
 * `-C <dir>`, uv's `--directory <dir>` / `--project <dir>` (`dirs`), and the workspace packages
 * pnpm's `-F` / `--filter <name>` picks (`packages`, by name; a `./<dir>` filter is a folder).
 */
export function commandFolders(command) {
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
	for (const segment of shellSegments(command)) {
		const words = (segment.match(TOKEN) ?? [])
			.map((word) => stripQuotes(word).replace(/[;&|)]+$/, ''))
			.filter(Boolean);
		const isUv = words.some((word) => exeName(word) === 'uv');
		const dirFlags = isUv
			? ['--root', '--dir', '-C', '--directory', '--project']
			: ['--root', '--dir', '-C', '--directory'];
		for (let i = 0; i < words.length; i++) {
			const word = words[i];
			const value = (flags) => {
				const eq = flags.find((flag) => word.startsWith(`${flag}=`));
				if (eq) return stripQuotes(word.slice(eq.length + 1));
				return flags.includes(word) && words[i + 1] !== undefined
					? stripQuotes(words[i + 1])
					: undefined;
			};
			if (word.toLowerCase() === 'cd') {
				const next = words[i + 1]?.toLowerCase() === '/d' ? words[i + 2] : words[i + 1];
				if (next) folder(next);
				continue;
			}
			const dir = value(dirFlags);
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
	}
	return { dirs: [...new Set(dirs)], packages: [...new Set(packages)] };
}

/**
 * Whether a step's output names one of the files, as a whole path and not inside a longer one, read
 * in git's `/` form: on Windows node:test names a file with `\`, and a case that timed out has no
 * stack line to name it otherwise. Strips `runStep`'s leading `$ <label>` header so a narrowed
 * command that names the file on its command line does not count as runner output (#5211).
 */
export function namesFile(text, rels) {
	const named = gitPath(cleanOutput(text));
	return rels.some((rel) =>
		new RegExp(`(?:^|[\\s/(])${escapeRegExp(rel)}(?=[\\s:)]|$)`, 'm').test(named)
	);
}

/**
 * Whether a Vitest step's output shows one of the files passing: a passed mark (`✓`, or `√` where
 * the terminal lacks Unicode) on the file's own line, as the verbose reporter prints a case
 * (`✓ src/a.test.ts > suite > case`, or `src/a.test.ts:12 >` with task locations) or the default
 * reporter a file (`✓ src/a.test.ts (3 tests)`), after an optional `|project|` label. Vitest 5's
 * default reporter prints no line for a passing file when its output is not a terminal, so a
 * summary of green counts, a skipped (`↓`) case, the command line or another file's line is no
 * evidence that this file ran (lushly-dev/afd#5431).
 */
export function vitestPassedFile(text, rels) {
	const named = gitPath(cleanOutput(text));
	return rels.some((rel) =>
		new RegExp(
			`^\\s*[✓√]\\s+(?:\\|[^|\\n]+\\|\\s+)?${escapeRegExp(rel)}(?:(?::\\d+)?\\s+>|\\s+\\()`,
			'm'
		).test(named)
	);
}

/** Terminal control sequences (a runner's colours), which split a summary's words. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's escape is what is matched.
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/**
 * `pnpm -r`'s prefix on a package's output: its directory, then the script (Botcore's `_PNPM`,
 * without matching `:` in a path token such as `src/foo.test.ts:42: AssertionError:`).
 */
const PNPM_PREFIX = /^((?:[A-Za-z]:)?[^\s:/\\]*[/\\][^\s:]*) [\w:.-]+: /gm;

/** The cases a `pytest -rA` summary says ran; a skipped or deselected case has no such row. */
function pytestCasesRun(log) {
	const [, ...summaries] = cleanOutput(log).split(/^=+ short test summary info =+$/m);
	const rows = /^(?:PASSED|FAILED|XFAIL|XPASS) (\S+?\.py::.+?)(?: - .*)?$/gm;
	return [...(summaries.at(-1) ?? '').matchAll(rows)].map((match) => slashed(match[1]));
}

/** Output stripped of its leading `$ <label>` header, ANSI escapes, CRLF and `pnpm -r` prefixes. */
function cleanOutput(log) {
	return log
		.replace(/\r\n?/g, '\n')
		.replace(/^\$ [^\n]*\n/, '')
		.replace(ANSI, '')
		.replace(PNPM_PREFIX, '');
}

/** The command recorded on `runStep`'s leading `$ <label>` line, or empty when absent. */
const headerCommand = (log) => /^\$ ([^\r\n]*)/.exec(log)?.[1] ?? '';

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
		// A path may hold spaces only from its root (`C:\Program Files\...`, `../a b/...`); a quote
		// mark before it is a quotation, not a path (#4526).
		String.raw`^(?:(?:[A-Za-z]:|~|\.\.?)?[/\\][^\n:]*[/\\]|[^\s'"\x60]*[/\\])?python[\d.]*(?:\.exe)?: No module named \S`,
		String.raw`^(?:[^\s'"\x60]*/)?(?:ba|da|z)?sh: (?:(?:line )?\d+: )?[^\n:]+: not found\b`,
	].join('|'),
	'm'
);

/**
 * Output without its quotations ('…', "…", `…`), diff lines (`+ …`, `- …`, pytest's `E   + …`) or
 * lines that title a case or suite (TAP's `# Subtest: …` and `not ok 1 - …`, the spec and dot
 * reporters' `▶ …` and `✖ …`).
 */
const unquoted = (text) =>
	text
		.split('\n')
		.filter((line) => !/^\s*(?:(?:E\s+)?[+-] |(?:not )?ok \d+ - |# Subtest: |[✖✔▶] )/.test(line))
		.join('\n')
		.replace(/'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g, "''");

/**
 * Output without the lines that report a check passing (#4575): TAP's `ok - …` and `ok 1 - …` and
 * the `# Subtest: …` title node:test prints before each, and the `✓`, `✔` and `√` lines of
 * Vitest's and node:test's spec reporters. A passing check that quotes `ERR_MODULE_NOT_FOUND` (a
 * gate proving a module is absent) shows nothing missing.
 */
const unpassed = (text) =>
	text
		.split('\n')
		.filter((line) => !/^\s*(?:ok(?: \d+)? - |# Subtest: |[✓✔√] )/.test(line))
		.join('\n');

/** The codes node gives a missing module or file. */
const MISSING_CODES = new Set(['ENOENT', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']);

/**
 * Whether a failed test's own error code in node:test's TAP YAML block is a missing module's or
 * file's. The block's keys sit at the indent of its `---` line, which grows with each `describe`
 * around the test; a compared value's `code:` (under `expected:`/`actual:`, or in a diff) is
 * indented further, so an assertion about an error code is not read as one.
 */
function missingCode(output) {
	let indent = null;
	for (const line of output.split('\n')) {
		const open = /^( *)---\s*$/.exec(line);
		if (open) indent = open[1];
		else if (/^ *\.\.\.\s*$/.test(line)) indent = null;
		else if (indent !== null && line.startsWith(`${indent}code: `)) {
			const code = /^code: ['"]?([\w-]+)/.exec(line.slice(indent.length))?.[1];
			if (MISSING_CODES.has(code)) return true;
		}
	}
	return false;
}

/** How a step ended, for a result's sentence: its exit, or the time limit that stopped it. */
export function ended(ran) {
	return ran.timedOut
		? `did not finish within ${ran.timedOut}s and was stopped (raise it with --timeout)`
		: `exited ${ran.code ?? 'without starting'}`;
}

/**
 * Output showing the test runner itself never started or refused its CLI arguments, so no test
 * ran: uv's `error: Failed to spawn: <program>` (#4300), pnpm exec's `Command "<name>" not found`,
 * pytest's usage / missing-path errors, and vitest's `CACError` option errors. Matched at the
 * start of a cleaned line so an assertion quoting one is not mistaken for it.
 */
const PYTEST_PROG = String.raw`(?:(?:python(?:3(?:\.\d+)?)?|py(?:[ \t]+-\S+)*)[ \t]+-m[ \t]+)?pytest`;

const RUNNER_NOT_STARTED = new RegExp(
	[
		String.raw`^[ \t]*error:[ \t]+Failed to spawn:[ \t]+\S`,
		String.raw`^[ \t]*(?:[×x][ \t]+)?Command[ \t]+"[^"\n]+"[ \t]+not found\b`,
		String.raw`^[ \t]*ERROR:[ \t]+usage:[ \t]+${PYTEST_PROG}\b`,
		String.raw`^[ \t]*ERROR:[ \t]+file or directory not found:`,
		String.raw`^[ \t]*${PYTEST_PROG}:[ \t]+error:`,
		String.raw`^[ \t]*CACError:[ \t]+`,
	].join('|'),
	'm'
);

/** Whether a step's output shows its test runner failed to start or parse its CLI options. */
export function runnerNotStarted(log) {
	return RUNNER_NOT_STARTED.test(cleanOutput(log));
}

/**
 * A runner's own line saying it ran no test, or that a test file did not load, which proves
 * nothing: vitest's `No test files found` (a filter it resolved from another folder), its
 * `Tests  no tests` summary and its all-skipped/todo summary (e.g. `-t` matching nothing or
 * Windows single-quoted `-t 'a b'`, #4300), vite's `Failed to resolve import` / `Failed to load
 * url` (a package the tree has not built), jest's `No tests found` and all-skipped/0-total
 * summary, Playwright's `Error: No tests found`, pytest's `no tests ran`, all-deselected/skipped
 * summaries (`-k` matching nothing) and collection errors, node:test's `tests 0` and `Could not
 * find '<file>'`, and pnpm's `No projects matched the filters`.
 * Each is matched only at the start of a line (after stripping terminal colours and `pnpm -r`'s
 * package prefix), so an assertion's message or a diff quoting one is not read as it.
 */
const NO_TESTS = new RegExp(
	[
		String.raw`^[ \t]*No test files found\b`,
		String.raw`^[ \t]*Test(?:s| Files)[ \t]+no tests\b`,
		String.raw`^[ \t]*Tests[ \t]+\d+[ \t]+(?:skipped|todo)(?:[ \t]*\|[ \t]*\d+[ \t]+(?:skipped|todo))*[ \t]*\(\d+\)[ \t]*$`,
		String.raw`^[ \t]*(?:\S*Error: )?Failed to (?:resolve import|load url)\b`,
		String.raw`^[ \t]*(?:Error:[ \t]+)?No tests found\b`,
		String.raw`^[ \t]*Tests:[ \t]+\d+[ \t]+(?:skipped|todo)(?:,[ \t]+\d+[ \t]+(?:skipped|todo))*,[ \t]+\d+[ \t]+total[ \t]*$`,
		String.raw`^[ \t]*Tests:[ \t]+0[ \t]+total[ \t]*$`,
		String.raw`^[ \t]*(?:=+[ \t]*)?no tests ran\b`,
		String.raw`^[ \t]*collected[ \t]+\d+[ \t]+items?[ \t]*/[ \t]*\d+[ \t]+deselected[ \t]*/[ \t]*0[ \t]+selected[ \t]*$`,
		String.raw`^[ \t]*(?:=+[ \t]*)?\d+[ \t]+(?:skipped|deselected)(?:,[ \t]*\d+[ \t]+(?:skipped|deselected|warnings?))*[ \t]+in[ \t]+\d+(?:\.\d+)?s(?:[ \t]+\([^)\n]+\))?(?:[ \t]*=+)?[ \t]*$`,
		String.raw`^[ \t_]*ERROR collecting\b`,
		String.raw`^[ \t=!]*Interrupted: \d+ errors? during collection\b`,
		String.raw`^[ \t]*[#ℹ] tests 0[ \t]*$`,
		String.raw`^[ \t]*Could not find ['"][^'"\n]+['"][ \t]*$`,
		String.raw`^[ \t]*No projects matched the filters\b`,
	].join('|'),
	'm'
);

/** Whether a step's output shows its runner ran no test, read without its `$ <label>` header. */
export function ranNoTest(log) {
	const clean = cleanOutput(log);
	if (NO_TESTS.test(clean)) return true;
	// node:test when every test was skipped or todo (0 passed, 0 failed, 0 cancelled, >= 1 skipped/todo).
	if (
		/^[ \t]*[#ℹ] pass 0[ \t]*$/m.test(clean) &&
		/^[ \t]*[#ℹ] fail 0[ \t]*$/m.test(clean) &&
		/^[ \t]*[#ℹ] (?:skipped|todo) [1-9]\d*[ \t]*$/m.test(clean) &&
		!/^[ \t]*[#ℹ] (?:pass|fail|cancelled) [1-9]\d*[ \t]*$/m.test(clean)
	)
		return true;
	// cargo test when every test binary ran 0 passed and 0 failed (e.g. a filter matched nothing).
	// Also require every `running N test(s)` banner to be 0 and matched by a `test result:` line,
	// so a binary that aborts mid-test (stack overflow, SIGABRT, process::exit) is not misread as
	// having run no tests.
	const cargoResults = [
		...clean.matchAll(/^[ \t]*test result: \w+\. (\d+) passed; (\d+) failed;/gm),
	];
	const cargoRunning = [...clean.matchAll(/^[ \t]*running (\d+) tests?[ \t]*$/gm)];
	if (
		cargoResults.length > 0 &&
		cargoResults.every((match) => match[1] === '0' && match[2] === '0') &&
		cargoRunning.every((match) => match[1] === '0') &&
		(cargoRunning.length === 0 || cargoRunning.length === cargoResults.length)
	)
		return true;
	return false;
}

/**
 * Whether a reader's name is a test file that did not load rather than a case: vitest's
 * `<file> (the file failed to run)`, node:test's `<file>:1:1: <file>` and pytest's bare file.
 */
function fileFailed(name) {
	if (/\(the file failed to run\)(?: \[[^\]]*\])?$/.test(name)) return true;
	if (/^\S+\.py$/.test(name)) return true;
	// node:test's TAP and dot reporters name a file that did not load bare, as pytest does.
	if (/^\S+\.[cm]?[jt]sx?$/.test(name)) return true;
	const node = /^(.+?):1:1: (.+)$/.exec(slashed(name));
	return Boolean(node) && (node[1] === node[2] || node[1].endsWith(`/${node[2]}`));
}

/** `cargo test` summary line reporting at least one failed case (`-q` and `--nocapture` lack `test <name> ... FAILED`). */
const CARGO_TEST_FAILED = /^[ \t]*test result: FAILED\. \d+ passed; [1-9]\d* failed;/m;

/** A command's result from its exit: it must fail, and not for want of starting. */
export function commandResult(ran, reader, log, { command, allowBuildFailure = false } = {}) {
	if (ran.code === null || ran.code === 126 || ran.code === 127 || ran.code === 9009)
		return { result: 'failed-otherwise', why: 'the command could not be started or was not found' };
	// A case the reader names failing is a catch, even beside another runner's empty run or a
	// teardown ERROR on the same case. A run that names only files that did not load or pure
	// pytest setup errors, or none beside a runner's own "ran no test" or startup error, is not.
	const failed = new Set([...pytestFailed(log)].map(slashed));
	const setup = [...pytestErrors(log)].map(slashed).filter((error) => !failed.has(error));
	const cases = (reader.tests ?? []).filter((name) => {
		if (fileFailed(name)) return false;
		const clean = slashed(name);
		return !setup.some((error) => clean === error || clean.endsWith(`/${error}`));
	});
	if (cases.length === 0 && runnerNotStarted(log))
		return {
			result: 'failed-otherwise',
			why: 'the command could not start its test runner',
		};
	// Strip the leading `$ <label>\n` header runStep prepends so tokens in the command text itself
	// (such as ENOENT or a missing-file phrase) are not mistaken for command output.
	const output = log.replace(/^\$ [^\n]*\n/, '');
	const clean = cleanOutput(log);
	if ((reader.tests ?? []).length === 0 && NOT_STARTED.test(clean))
		return {
			result: 'failed-otherwise',
			why: 'the command could not start: a program it runs is not installed on the reviewed state (for `uv run`, add the extra that holds it, as `--extra dev`)',
		};
	// Where the reader names a failing case, its own output (an assertion message, a diff) may quote
	// a missing-file message (#4526): only one outside a quotation or a diff line stops the run, or
	// an error's own code (TAP's YAML block quotes the message). An assertion's own message is
	// printed unquoted, so a log held in one still reads as missing. A line that reports a passing
	// check is never read as one (#4575).
	const unpassedOutput = unpassed(clean);
	if (
		missingCode(output) ||
		MISSING.test((reader.tests ?? []).length ? unquoted(unpassedOutput) : unpassedOutput)
	)
		return {
			result: 'failed-otherwise',
			why: 'the command failed for want of a module or file the reviewed state lacks: add it with --with, or build it in the command',
		};
	const cmd = command ?? headerCommand(log);
	if (cases.length === 0 && (ran.code === 4 || ran.code === 5) && runsPytest(cmd))
		return {
			result: 'failed-otherwise',
			why:
				ran.code === 4
					? 'the command could not start its test runner: pytest exited 4 (usage error)'
					: 'the command ran no test: pytest exited 5 (no tests collected)',
		};
	if (cases.length === 0 && ((reader.tests ?? []).length > 0 || ranNoTest(log)))
		return {
			result: 'failed-otherwise',
			why: 'the command ran no test: its runner found no test file, matched no test, or the test file did not load or set up on the reviewed state',
		};
	if (reader.reasons.some((reason) => reason.startsWith('the disk is full')))
		return { result: 'failed-otherwise', why: 'the disk is full' };
	// A command that invokes a known test runner and fails without naming a failing case ended
	// before any test caught the defect (e.g. a build type error on the reviewed tree, #6305).
	// `cargo test -q` and `--nocapture` omit `test <name> ... FAILED`, so cargo's own failed
	// summary line still counts as a reported failing case.
	if (
		cases.length === 0 &&
		!allowBuildFailure &&
		runsTestRunner(cmd) &&
		!(runsCargoTest(cmd) && CARGO_TEST_FAILED.test(clean))
	)
		return {
			result: 'failed-otherwise',
			why: 'the command ended before its test runner reported a case (pass --allow-build-failure if it is meant to fail in a build)',
		};
	return { result: 'failed-as-expected' };
}

/** A check stopped at the step time limit (lushly-dev/afd#3665). */
export const timedOutResult = (step, ran) => ({
	result: 'timed-out',
	why: `the check did not finish on the reviewed state: ${step.label} ${ended(ran)}`,
});

export const passed = (job) => ({
	result: 'passed-without-the-change',
	why: 'the check passed on the reviewed state',
	cases: job.cases ? bounded(job.cases) : [],
});

export const notRun = (job) => ({
	// A test driver lists each case it ran, so with none listed they were skipped or left out.
	result: job.casesRun ? 'could-not-replay' : 'failed-otherwise',
	why: `nothing in the check's output shows that ${job.tests.join(', ')} ran`,
});

/** Why a test driver replayed nothing: it refused the files (exit 64), or pytest ran no case (5). */
export function driverRefusal(ran, text) {
	if (ran.code === 64)
		return `not supported: ${/^package_tests: not supported: (.*)$/m.exec(text)?.[1] ?? 'the test driver refused the files'}`;
	return ran.code === 5
		? `the test driver ran none of the cases (${/^== (.*)$/m.exec(text)?.[1] ?? 'no package named'}): they are deselected there`
		: null;
}

/**
 * The jobs whose file a test driver ran, each given the cases that ran (`casesRun`). Only a case's
 * own row shows it: the command line names the file too.
 */
export function driverRuns(text, jobs) {
	const cases = pytestCasesRun(text);
	return [...jobs].filter((job) => {
		job.casesRun = cases;
		return cases.some((name) => belongsTo(name, job.rels));
	});
}
