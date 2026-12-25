/**
 * Which check a test file belongs to, as `pnpm verify` would run it for that file: the proof's
 * planner (lushly-dev/afd#3181, docs/operations/findings-proof.md). It reuses `pnpm verify`'s own
 * planner (`scripts/affected.mjs`) on the proof's worktree, so the steps a proof runs are the ones
 * a pull request's checks would run for the same files, without their lints and type checks.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { resolveScope } from './affected/scope.mjs';
import { SUITES } from './affected/suites.generated.mjs';
import { readWorkspace } from './affected/workspace.mjs';
import { planSuites, pnpmArgs } from './affected.mjs';
import { cmakeTestTarget } from './findings-cpp.mjs';
import { commandFolders, runsPythonTool, runsUvSync } from './findings-prove-classify.mjs';
import { integrationTarget, modulePath, packageName } from './findings-rust.mjs';

/** Whether `path` is `dir` or inside it; the empty folder is the repository. */
export const inside = (path, dir) =>
	dir === '' || dir === '.' || path === dir || path.startsWith(`${dir}/`);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const JS = /\.[cm]?[jt]sx?$/;
const TOOLING = /^(?:scripts|tests\/consumers)\/.*\.test\.mjs$/;
const KINDS = [
	['setup', /^uv\s+sync\b/],
	[
		'test',
		/^cargo\s+test\b|\bpytest\b|\bctest\b|^node\s+--test\b|\bpnpm\b.*\btest(?::[\w:-]+)?(?:\s|$)|\bpython\s+\S*tests?\.py\b/,
	],
	['build', /\bpnpm\b.*\bbuild\b|^cmake\s+(?:--build|--preset|-S)\b/],
];
/** What a suite step does for a proof: `setup`, `build`, `test`, or null for a lint or format. */
export function stepKind(run) {
	if (/\b(?:lint|fmt|clippy|format|mypy|ruff|typecheck|tsc)\b/.test(run)) return null;
	return KINDS.find(([, pattern]) => pattern.test(run))?.[0] ?? null;
}

/** The suites a worktree's own generated table lists, or the session's when it has none. */
export async function suitesOf(worktree) {
	const file = join(worktree, 'scripts/affected/suites.generated.mjs');
	if (!existsSync(file)) return SUITES;
	try {
		return (await import(pathToFileURL(file).href)).SUITES ?? SUITES;
	} catch {
		return SUITES;
	}
}

// Separate collection roots from options once, so narrowing preserves option values.
const VALUED = new Set([
	'--ignore',
	'--deselect',
	'--rootdir',
	'--confcutdir',
	'--basetemp',
	'--maxfail',
]);
function pytestCommand(run, directory) {
	const words = tokenizeSimpleCommand(run);
	const index = words?.indexOf('pytest') ?? -1;
	if (index < 0) return null;
	const command = words.slice(0, index + 1);
	const ignored = [];
	const named = [];
	for (let i = index + 1; i < words.length; i++) {
		const word = words[i];
		if (!word.startsWith('-')) {
			named.push(posix.normalize(word).replace(/\/$/, ''));
			continue;
		}
		command.push(word);
		if (word.startsWith('--ignore=')) ignored.push(word.slice(9));
		if (/^-[mkpcoWn]$/.test(word) || VALUED.has(word)) {
			if (++i === words.length) return null;
			command.push(words[i]);
			if (word === '--ignore') ignored.push(words[i]);
		}
	}
	// Passing explicit files overrides pytest's default search roots. Preserve the
	// reviewed project's testpaths when the suite did not supply its own paths.
	if (!named.length && directory) {
		const manifest = join(directory, 'pyproject.toml');
		if (existsSync(manifest)) {
			const config = parseToml(readFileSync(manifest, 'utf8')).tool?.pytest;
			const roots = config?.ini_options?.testpaths ?? config?.testpaths ?? [];
			for (const root of Array.isArray(roots) ? roots : roots.split(/\s+/))
				named.push(posix.normalize(root).replace(/\/$/, ''));
		}
	}
	const excludes = ignored.map((dir) => posix.normalize(dir).replace(/\/$/, ''));
	const collects = (rel) =>
		!excludes.some((dir) => inside(rel, dir)) &&
		(!named.length || named.some((dir) => inside(rel, dir)));
	return { command, collects };
}

export function pytestRuns(run, rel) {
	return pytestCommand(run)?.collects(rel) ?? false;
}

/** Keep review replays whole. Only added-test proofs replace collection roots with file arguments. */
export function pytestProofStep(step, jobs, worktree) {
	if (!jobs.every((job) => job.source === 'added')) return { ...step, shell: `${step.shell} -rA` };
	const parsed = pytestCommand(step.shell, worktree && join(worktree, step.cwd));
	if (!parsed) return null;
	const targets = jobs
		.flatMap((job) => job.tests)
		.filter((path) => inside(path, step.cwd))
		.map((path) => posix.relative(step.cwd, path))
		.filter(parsed.collects);
	if (!targets.length) return null;
	// Keep repository filenames out of the shell, including spaces and metacharacters.
	const [file, ...args] = parsed.command;
	args.push('-rA', ...targets.map((path) => (/^[-@]/.test(path) ? `./${path}` : path)));
	return { kind: step.kind, cwd: step.cwd, file, args, label: [file, ...args].join(' ') };
}

const DRIVER = /\bpython\s+(\S*tests?\.py)\b/;

/**
 * The check of a file only a test driver runs (Botcore's `scripts/package_tests.py`), from the
 * driver's own `check`: one per package, since the driver's output names a case from the folder
 * that holds the package's `tests`. Which files a package holds, and how they run, stays the
 * driver's to say. `{ reason }` when the reviewed state's driver cannot run named files.
 */
function driverCheck(worktree, path, check) {
	const step = check.steps.find((entry) => entry.kind === 'test');
	const script = posix.join(step.cwd, DRIVER.exec(step.shell)[1]);
	let source = '';
	try {
		source = readFileSync(join(worktree, script), 'utf8');
	} catch {}
	if (!source.includes('"--only"'))
		return {
			reason: `only ${script} runs ${path}, and the reviewed state's copy cannot run named files (--only)`,
		};
	const within = posix.relative(step.cwd, path);
	const holder = /^(?:(.*?)\/)?tests\//.exec(within);
	if (!holder) return { reason: `${path} is in no tests folder, so ${script} does not run it` };
	const cwd = posix.join(step.cwd, holder[1] ?? '');
	const steps = check.steps.map((entry) => (entry === step ? { ...entry, driver: true } : entry));
	// The driver's name keeps the scenarios apart from the core tests, which share their folder.
	const id = `${check.id.replace(/ \(.*\)$/, '')} (${cwd}: ${posix.basename(script)})`;
	return { ...check, id, cwd, steps };
}

/** A test driver's step limited to the jobs' files, whatever asked for the proof. */
export function driverProofStep(step, jobs) {
	const [file, ...args] = tokenizeSimpleCommand(step.shell);
	const tests = jobs.flatMap((job) => job.tests).map((path) => posix.relative(step.cwd, path));
	args.push('--only', ...tests);
	return { ...step, shell: undefined, file, args, label: [file, ...args].join(' ') };
}

/**
 * The names cargo gives the test binaries that hold a crate file's unit tests, as Botcore's reader
 * reads them (dashes as underscores): the library's or package's, or a `src/bin` file's own.
 */
export function binariesOf(worktree, crate, within) {
	const bin = /^src\/bin\/([^/]+?)(?:\/main)?\.rs$/.exec(within);
	if (bin) return [bin[1].replaceAll('-', '_')];
	let manifest = '';
	try {
		manifest = readFileSync(join(worktree, crate, 'Cargo.toml'), 'utf8');
	} catch {}
	const section = (name) =>
		new RegExp(`^\\[${name}\\][^[]*?^name\\s*=\\s*"([^"]+)"`, 'm').exec(manifest)?.[1];
	return [
		...new Set(
			[section('lib'), section('package')].filter(Boolean).map((name) => name.replaceAll('-', '_'))
		),
	];
}

/** The nearest folder above `path` (inside the worktree) whose Cargo.toml has a [package]. */
function crateOf(worktree, path) {
	let dir = posix.dirname(path);
	for (;;) {
		const manifest = join(worktree, dir, 'Cargo.toml');
		if (existsSync(manifest) && /^\[package\]/m.test(readFileSync(manifest, 'utf8'))) return dir;
		if (dir === '.' || dir === '') return null;
		dir = posix.dirname(dir);
	}
}

/** A package's `scripts`, or none when its manifest cannot be read. */
function packageScripts(worktree, dir) {
	try {
		return JSON.parse(readFileSync(join(worktree, dir, 'package.json'), 'utf8')).scripts ?? {};
	} catch {
		return {};
	}
}

/** The package script a step's command runs: the longest of `scripts` it names as a word. */
export function scriptIn(run, scripts) {
	const runs = (name) => new RegExp(`(?:^|\\s)${escapeRegExp(name)}(?:\\s|$)`).test(run);
	return (
		Object.keys(scripts)
			.filter(runs)
			.sort((a, b) => b.length - a.length)[0] ?? null
	);
}

/** A glob's regular expression: `**` any folders, `*` and `?` within one, `{a,b}` either. */
export function globPattern(glob) {
	let out = '';
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (glob.startsWith('**/', i)) {
			out += '(?:.*/)?';
			i += 2;
		} else if (glob.startsWith('**', i)) {
			out += '.*';
			i += 1;
		} else if (char === '*') out += '[^/]*';
		else if (char === '?') out += '[^/]';
		else if (char === '{') {
			const end = glob.indexOf('}', i);
			if (end === -1) out += '\\{';
			else {
				out += `(?:${glob
					.slice(i + 1, end)
					.split(',')
					.map((part) => globPattern(part).source.slice(1, -1))
					.join('|')})`;
				i = end;
			}
		} else out += escapeRegExp(char);
	}
	return new RegExp(`^${out}$`);
}

/** The index just past the bracket that closes the one at `open`, skipping strings; -1 if none. */
function closing(text, open) {
	const pairs = { '[': ']', '{': '}', '(': ')' };
	const stack = [];
	for (let i = open; i < text.length; i++) {
		const char = text[i];
		if (char === "'" || char === '"' || char === '`') {
			const end = text.indexOf(char, i + 1);
			if (end === -1) return -1;
			i = end;
		} else if (pairs[char]) stack.push(pairs[char]);
		else if (char === stack.at(-1)) {
			stack.pop();
			if (stack.length === 0) return i + 1;
		}
	}
	return -1;
}

/** A source text without its `//` and `/* *\/` comments; a string's text, globs included, is kept. */
// A string holding a backslash escape becomes `(0)`, which no list reads as a glob, and a regular
// expression literal becomes `0`, so what remains has only plain strings for `closing` and
// `elements` to skip. Null when a string or a regular expression does not end.
function withoutComments(text) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "'" || char === '"' || char === '`') {
			let end = i + 1;
			while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1;
			if (end >= text.length) return null;
			const literal = text.slice(i, end + 1);
			out += literal.includes('\\') ? '(0)' : literal;
			i = end;
		} else if (text.startsWith('//', i)) {
			const end = text.indexOf('\n', i);
			i = (end === -1 ? text.length : end) - 1;
		} else if (text.startsWith('/*', i)) {
			const end = text.indexOf('*/', i + 2);
			i = (end === -1 ? text.length : end + 2) - 1;
		} else if (
			char === '/' &&
			/(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|in|of))\s*$/.test(out)
		) {
			let end = i + 1;
			let inClass = false;
			while (end < text.length && (inClass || text[end] !== '/')) {
				if (text[end] === '\n') return null;
				if (text[end] === '[') inClass = true;
				else if (text[end] === ']') inClass = false;
				end += text[end] === '\\' ? 2 : 1;
			}
			if (end >= text.length) return null;
			while (/[a-z]/i.test(text[end + 1] ?? '')) end++;
			out += '0';
			i = end;
		} else out += char;
	}
	return out;
}

/** The top-level elements of an array literal's inside, split at its commas. */
function elements(inside) {
	const out = [];
	let start = 0;
	for (let i = 0; i < inside.length; i++) {
		const char = inside[i];
		if (char === "'" || char === '"' || char === '`') i = inside.indexOf(char, i + 1);
		else if ('[{('.includes(char)) i = closing(inside, i) - 1;
		else if (char === ',') {
			out.push(inside.slice(start, i).trim());
			start = i + 1;
		}
		if (i < 0) return null;
	}
	out.push(inside.slice(start).trim());
	return out.filter(Boolean);
}

/**
 * The `test.include` and `test.exclude` globs a vitest config file names, read from its text with
 * its comments and `coverage: { ... }` blocks (whose lists name source files) removed. Each is
 * the list's string literals; `...configDefaults.exclude` adds nothing a test file matches. A
 * list named twice (projects), or holding anything else (a variable, a conditional spread), cannot
 * be read: `include` is null when the file names none or it cannot be read, and `exclude` null
 * when it cannot be read, so what the config collects is not known.
 */
export function vitestGlobs(text, readBase = null) {
	let own = withoutComments(text);
	if (own === null) return { include: null, exclude: null };
	for (
		let at = own.search(/\bcoverage\s*:\s*\{/);
		at !== -1;
		at = own.search(/\bcoverage\s*:\s*\{/)
	) {
		const end = closing(own, own.indexOf('{', at));
		if (end === -1) return { include: null, exclude: null };
		own = own.slice(0, at) + own.slice(end);
	}
	// The string literals of the array literal opening at `open`; a spread of a `const` array this
	// file declares is read in place.
	const array = (open, depth = 0) => {
		const end = closing(own, open);
		const items = end === -1 ? null : elements(own.slice(open + 1, end - 1));
		if (!items || depth > 3) return null;
		const globs = [];
		for (const item of items) {
			const literal = /^(['"`])([^'"`$]*)\1$/.exec(item);
			const spread = /^\.\.\.([A-Za-z_$][\w$]*)$/.exec(item);
			if (literal) globs.push(literal[2]);
			else if (item === '...configDefaults.exclude') continue;
			else if (spread) {
				const declared = [
					...own.matchAll(new RegExp(`\\bconst\\s+${escapeRegExp(spread[1])}\\s*=\\s*\\[`, 'g')),
				];
				const inner =
					declared.length === 1
						? array(declared[0].index + declared[0][0].length - 1, depth + 1)
						: null;
				if (!inner) return null;
				globs.push(...inner);
			} else return null;
		}
		return globs;
	};
	// `test: { ...base.test }` with `base` imported from a relative file: its lists, when read.
	const name = /\.\.\.([A-Za-z_$][\w$]*)\.test\b/.exec(own)?.[1];
	const from = name
		? new RegExp(`\\bimport\\s+${escapeRegExp(name)}\\s+from\\s+(['"])(\\.{1,2}/[^'"]+)\\1`).exec(
				own
			)?.[2]
		: null;
	const base = name ? (from && readBase ? readBase(from) : null) : { include: null, exclude: [] };
	const list = (key) => {
		const found = [...own.matchAll(new RegExp(`\\b${key}\\s*:\\s*\\[`, 'g'))];
		if (found.length === 0) return base ? base[key] : null;
		if (found.length > 1) return null;
		return array(found[0].index + found[0][0].length - 1);
	};
	const include = list('include');
	return { include: include?.length ? include : null, exclude: list('exclude') };
}

/**
 * Each vitest run a package script makes: its config (`--config`, `-c`, else null for the
 * package's `vitest.config.*`), the file filters it passes, its `--exclude` globs, and whether it
 * runs once (`run`, `--run`) rather than watching. A script's commands are split at `&&`, `||`,
 * `;` and `|`.
 */
export function vitestRuns(script) {
	const runs = [];
	for (const command of (script ?? '').split(/&&|\|\||;|\|/)) {
		const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		const at = words.findIndex((word) => /(?:^|\/)vitest$/.test(word));
		if (at === -1) continue;
		const run = { config: null, filters: [], exclude: [], once: false };
		const unquote = (word) => word.replace(/^["']|["']$/g, '');
		for (let i = at + 1; i < words.length; i++) {
			const word = unquote(words[i]);
			const [flag, inline] = word.startsWith('--') ? word.split(/=(.*)/s) : [word];
			const value = () => inline ?? unquote(words[++i] ?? '');
			if (word === 'run' && i === at + 1) run.once = true;
			else if (flag === '--run') run.once = true;
			else if (flag === '--config' || flag === '-c') run.config = value();
			else if (flag === '--exclude') run.exclude.push(value());
			else if (
				[
					'--project',
					'--reporter',
					'--root',
					'--dir',
					'--mode',
					'-t',
					'--testNamePattern',
				].includes(flag)
			)
				value();
			else if (
				['--coverage', '--watch', '--passWithNoTests', '--silent', '--globals'].includes(flag)
			) {
				// Flags that take no value.
			} else if (word.startsWith('-')) run.unknown = true;
			else run.filters.push(word.replace(/^\.\//, ''));
		}
		runs.push(run);
	}
	return runs;
}

/**
 * A vitest config file's globs (`vitestGlobs`), reading a config it extends (`...base.test`) from
 * the file it imports, `.js` read as the `.ts` beside it as vitest does; at most `depth` deep.
 */
function configGlobs(file, depth = 2) {
	const readBase = (spec) => {
		if (depth === 0) return null;
		const target = join(dirname(file), spec);
		const found = [target, target.replace(/\.(m?)js$/, '.$1ts')].find((path) => existsSync(path));
		try {
			return found ? configGlobs(found, depth - 1) : null;
		} catch {
			return null;
		}
	};
	return vitestGlobs(readFileSync(file, 'utf8'), readBase);
}

/**
 * Whether one parsed vitest run collects `rel` (the file's path in the package): true when its
 * config's include (and not its exclude), its own filters, and its `--exclude` globs accept it,
 * false when one leaves it out, null when its config cannot be read or it carries an unknown flag.
 */
function vitestRunCollects(worktree, dir, run, rel) {
	const matches = (globs) => globs.some((glob) => globPattern(glob).test(rel));
	const config =
		run.config ??
		['ts', 'mts', 'js', 'mjs']
			.map((ext) => `vitest.config.${ext}`)
			.find((file) => existsSync(join(worktree, dir, file)));
	let globs = { include: null, exclude: null };
	try {
		if (config && existsSync(join(worktree, dir, config))) {
			globs = configGlobs(join(worktree, dir, config));
		}
	} catch {}
	// A flag not read here may take a value that reads as a file filter, so the run is unknown.
	if (!globs.include || !globs.exclude || run.unknown) return null;
	if (!matches(globs.include) || matches(globs.exclude)) return false;
	// A file filter is matched as vitest matches it: a part of the file's path.
	if (run.filters.length && !run.filters.some((filter) => rel.includes(filter))) return false;
	if (matches(run.exclude)) return false;
	return true;
}

/**
 * Whether a package script runs `rel` (the file's path in the package): true when one of its
 * vitest runs collects it (its config's include and not its exclude, then the run's own filters
 * and `--exclude`), false when none does, null when a config cannot be read or the script runs no
 * vitest.
 */
export function scriptCollects(worktree, dir, script, rel) {
	// A `node --test` (or `tsx --test`) command that names the file runs it.
	const named = new RegExp(`(?:^|[\\s"'])(?:\\./)?${escapeRegExp(rel)}(?:[\\s"']|$)`);
	if (
		(script ?? '')
			.split(/&&|\|\||;|\|/)
			.some(
				(command) =>
					/(?:^|\s)(?:node|tsx)\s+(?:\S+\s+)*?--test\b/.test(command) && named.test(command)
			)
	)
		return true;
	const runs = vitestRuns(script);
	if (runs.length === 0) return null;
	let known = true;
	for (const run of runs) {
		const verdict = vitestRunCollects(worktree, dir, run, rel);
		if (verdict === null) known = false;
		else if (verdict) return true;
	}
	return known ? false : null;
}

/**
 * Splits a command string on unquoted `&&` only. Returns null when the string holds any other
 * shell operator (`||`, `;`, `|`, single `&`, redirection, subshell, backtick, newline, or unquoted
 * `$` expansion) or unclosed quotes.
 */
function splitAndChain(text) {
	if (typeof text !== 'string' || !text.trim()) return null;
	const segments = [];
	let current = '';
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === '\n' || ch === '\r') return null;
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === '$' || ch === '`') return null;
			if (ch === '\\') {
				if (i + 1 >= text.length) return null;
				current += ch + text[++i];
				continue;
			}
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === '&' && text[i + 1] === '&') {
			if (!current.trim()) return null;
			segments.push(current.trim());
			current = '';
			i += 1;
			continue;
		}
		if (/[;|&><()`$]/.test(ch)) return null;
		current += ch;
	}
	if (quote !== null || !current.trim()) return null;
	segments.push(current.trim());
	return segments;
}

/** Tokenizes one simple shell command into unquoted argv tokens, or null on unsupported syntax. */
function tokenizeSimpleCommand(segment) {
	if (typeof segment !== 'string' || !segment.trim()) return null;
	const tokens = [];
	let current = '';
	let inToken = false;
	let quote = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (ch === '\n' || ch === '\r') return null;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '$' || ch === '`') return null;
			if (ch === '\\') {
				if (i + 1 >= segment.length) return null;
				const next = segment[++i];
				current += next === '"' || next === '\\' ? next : `\\${next}`;
				continue;
			}
			if (ch === '"') quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = '';
				inToken = false;
			}
			continue;
		}
		if (/[;|&><()`$\\]/.test(ch)) return null;
		current += ch;
		inToken = true;
	}
	if (quote !== null) return null;
	if (inToken) tokens.push(current);
	return tokens.length > 0 ? tokens : null;
}

const PNPM_BOOL_FLAGS = new Set([
	'-r',
	'--recursive',
	'--no-bail',
	'--if-present',
	'--silent',
	'-s',
	'--stream',
	'--aggregate-output',
	'--parallel',
]);
const PNPM_VALUED_FLAGS = new Set(['-F', '--filter', '-C', '--dir', '--workspace-concurrency']);

/** Reads `{ scriptName, extraArgs }` from a pnpm test step for `pkgName`/`pkgDir`, or null. */
function parsePnpmScriptStep(step, pkgName, pkgDir, scripts) {
	let tokens;
	if (step.file && Array.isArray(step.args)) {
		tokens = [step.file, ...step.args];
	} else if (step.shell) {
		const chain = splitAndChain(step.shell);
		if (chain?.length !== 1) return null;
		tokens = tokenizeSimpleCommand(chain[0]);
	} else {
		return null;
	}
	if (!tokens || !/(?:^|\/)pnpm(?:\.cmd)?$/i.test(tokens[0])) return null;
	let matchedPkg = false;
	let sawFilterOrDir = false;
	let sawRun = false;
	let scriptIndex = -1;
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		const [flag, inline] = tok.startsWith('--') ? tok.split(/=(.*)/s) : [tok];
		if (!sawRun && PNPM_VALUED_FLAGS.has(flag)) {
			const val = inline ?? tokens[++i];
			if (val === undefined || val === '') return null;
			if (flag === '-F' || flag === '--filter') {
				sawFilterOrDir = true;
				const plain = val.replace(/^\{(.*)\}$/, '$1');
				if (plain.includes('...') || plain.includes('*')) return null;
				const norm = plain.replace(/^\.\//, '').replace(/\/+$/, '');
				if (plain === pkgName || (pkgDir && norm === pkgDir)) matchedPkg = true;
			} else if (flag === '-C' || flag === '--dir') {
				sawFilterOrDir = true;
				const norm = val.replace(/^\.\//, '').replace(/\/+$/, '');
				if (pkgDir && norm === pkgDir) matchedPkg = true;
			}
			continue;
		}
		if (
			PNPM_BOOL_FLAGS.has(flag) &&
			inline === undefined &&
			(!sawRun || flag === '--if-present' || flag === '--silent' || flag === '-s')
		) {
			continue;
		}
		if (!sawRun && tok === 'run') {
			sawRun = true;
			continue;
		}
		if (tok.startsWith('-')) return null;
		if (Object.hasOwn(scripts, tok)) {
			scriptIndex = i;
			break;
		}
		return null;
	}
	if (scriptIndex === -1) return null;
	if (!matchedPkg && (sawFilterOrDir || (step.cwd ?? '') !== pkgDir)) return null;
	const extraArgs = tokens.slice(scriptIndex + 1);
	if (extraArgs[0] === '--') extraArgs.shift();
	return { scriptName: tokens[scriptIndex], extraArgs };
}

const VITEST_FORWARDED_VALUED = new Set([
	'--project',
	'--reporter',
	'--mode',
	'-t',
	'--testNamePattern',
]);
const VITEST_FORWARDED_BOOL = new Set(['--silent', '--globals', '--no-file-parallelism']);

/**
 * Classifies one `&&` segment of a package script as `{ kind: 'vitest', ... }`,
 * `{ kind: 'other', segment }`, or `{ kind: 'unsupported' }`.
 */
function parseVitestSegment(segment, extraArgs = []) {
	const tokens = tokenizeSimpleCommand(segment);
	if (!tokens) return { kind: 'unsupported' };
	let start = -1;
	if (/(?:^|\/)vitest$/.test(tokens[0])) start = 1;
	else if (
		/(?:^|\/)pnpm$/.test(tokens[0]) &&
		tokens[1] === 'exec' &&
		/(?:^|\/)vitest$/.test(tokens[2] ?? '')
	)
		start = 3;
	if (start === -1) {
		return extraArgs.length > 0 ? { kind: 'unsupported' } : { kind: 'other', segment, tokens };
	}
	const rest = [...tokens.slice(start), ...extraArgs];
	let once = false;
	let config = null;
	const exclude = [];
	const filters = [];
	const forwardedArgs = [];
	for (let i = 0; i < rest.length; i++) {
		const tok = rest[i];
		if (i === 0 && tok === 'run') {
			once = true;
			continue;
		}
		const [flag, inline] = tok.startsWith('--') ? tok.split(/=(.*)/s) : [tok];
		const takeVal = () => (inline !== undefined ? inline : rest[++i]);
		if (flag === '--run' && inline === undefined) {
			once = true;
			continue;
		}
		if (flag === '--coverage') continue;
		if (flag === '--coverage.enabled') {
			if (inline === undefined && (rest[i + 1] === 'true' || rest[i + 1] === 'false')) i += 1;
			continue;
		}
		if (flag === '--config' || tok === '-c') {
			const val = takeVal();
			if (!val) return { kind: 'unsupported' };
			config = val;
			forwardedArgs.push('--config', val);
		} else if (flag === '--exclude') {
			const val = takeVal();
			if (!val) return { kind: 'unsupported' };
			exclude.push(val);
			forwardedArgs.push('--exclude', val);
		} else if (VITEST_FORWARDED_VALUED.has(flag)) {
			const val = takeVal();
			if (val === undefined || val === '') return { kind: 'unsupported' };
			forwardedArgs.push(flag, val);
		} else if (VITEST_FORWARDED_BOOL.has(flag) && inline === undefined) {
			forwardedArgs.push(flag);
		} else if (tok.startsWith('-')) {
			// Includes --watch, --passWithNoTests, --root, --dir, --shard and any unknown flag.
			return { kind: 'unsupported' };
		} else {
			filters.push(tok.replace(/^\.\//, ''));
		}
	}
	if (!once) return { kind: 'unsupported' };
	return { kind: 'vitest', config, exclude, filters, forwardedArgs };
}

/**
 * Narrows a workspace JS/TS Vitest test step to the package-relative `targetFiles` when its
 * package script is a supported Vitest invocation (including leading `&&` prerequisites such as
 * `build:host` and chained multi-config Vitest scripts such as Loam web's `test:browser`).
 * Returns an array of replacement steps, or null when the runner or script is unsupported so the
 * caller keeps the original unnarrowed step.
 */
export function narrowVitestStep(worktree, step, { pkgName, pkgDir, targetFiles }) {
	if (step?.kind !== 'test' || !pkgName || !targetFiles?.length) return null;
	if (targetFiles.some((rel) => !rel || rel.startsWith('..') || posix.isAbsolute(rel))) return null;
	const scripts = packageScripts(worktree, pkgDir);
	const parsedStep = parsePnpmScriptStep(step, pkgName, pkgDir, scripts);
	if (!parsedStep) return null;
	if (
		Object.hasOwn(scripts, `pre${parsedStep.scriptName}`) ||
		Object.hasOwn(scripts, `post${parsedStep.scriptName}`)
	)
		return null;
	const segments = splitAndChain(scripts[parsedStep.scriptName]);
	if (!segments) return null;

	const parsed = segments.map((segment, index) =>
		parseVitestSegment(segment, index === segments.length - 1 ? parsedStep.extraArgs : [])
	);
	if (parsed.some((entry) => entry.kind === 'unsupported')) return null;

	let sawVitest = false;
	const leading = [];
	const vitests = [];
	for (const entry of parsed) {
		if (entry.kind === 'vitest') {
			sawVitest = true;
			vitests.push(entry);
		} else {
			// A non-vitest command after a vitest run may be another runner or post-check: do not drop it.
			if (sawVitest) return null;
			leading.push(entry);
		}
	}
	if (vitests.length === 0) return null;
	if (vitests.length > 1 && parsedStep.extraArgs.length > 0) return null;

	const kept = [];
	if (vitests.length === 1) {
		const run = vitests[0];
		const verdicts = targetFiles.map((rel) => vitestRunCollects(worktree, pkgDir, run, rel));
		if (verdicts.some((verdict) => verdict === false)) return null;
		if (
			verdicts.some((verdict) => verdict === null) &&
			run.filters.length > 0 &&
			!targetFiles.every((rel) => run.filters.some((filter) => rel.includes(filter)))
		)
			return null;
		kept.push({ run, files: targetFiles });
	} else {
		const covered = new Set();
		for (const run of vitests) {
			const matched = [];
			for (const rel of targetFiles) {
				const verdict = vitestRunCollects(worktree, pkgDir, run, rel);
				if (verdict === null) return null;
				if (verdict) {
					matched.push(rel);
					covered.add(rel);
				}
			}
			if (matched.length > 0) kept.push({ run, files: matched });
		}
		if (covered.size !== targetFiles.length || kept.length === 0) return null;
	}

	const steps = leading.map((entry) => {
		const isPnpm = /(?:^|\/)pnpm(?:\.cmd)?$/i.test(entry.tokens[0]);
		const args = isPnpm ? entry.tokens.slice(1) : ['exec', ...entry.tokens];
		return {
			label: ['pnpm', ...args].join(' '),
			kind: 'setup',
			file: 'pnpm',
			args,
			cwd: pkgDir,
		};
	});
	for (const { run, files } of kept) {
		const fileArgs = files.map((rel) => (rel.startsWith('-') ? `./${rel}` : rel));
		const args = [
			'exec',
			'vitest',
			'run',
			...run.forwardedArgs,
			'--coverage.enabled=false',
			...fileArgs,
		];
		steps.push({
			label: ['pnpm', ...args].join(' '),
			kind: 'test',
			file: 'pnpm',
			args,
			cwd: pkgDir,
		});
	}
	return steps;
}

/** Whether `step` is a Vitest run `narrowVitestStep` made (`pnpm exec vitest run ... <files>`). */
export const narrowedVitest = (step) =>
	step.kind === 'test' &&
	step.file === 'pnpm' &&
	step.args?.[0] === 'exec' &&
	step.args[1] === 'vitest' &&
	step.args[2] === 'run';

/**
 * A narrowed Vitest step with only the verbose reporter, which names each case under its file,
 * passed or not: Vitest 5's default reporter prints no line for a passing file when its output is
 * not a terminal, so the proof could not tell that the file ran (lushly-dev/afd#5431). A forwarded
 * reporter goes (`dot` writes its marks on the line a verbose row starts), and `--no-color` keeps a
 * project's name in its `|name|` form: in colour it is a bare word on a coloured background.
 */
export function verboseVitest(step) {
	const kept = step.args
		.slice(3)
		.filter((arg, i, rest) => !/^--reporter(?:=|$)/.test(arg) && rest[i - 1] !== '--reporter');
	const args = [...step.args.slice(0, 3), '--reporter=verbose', '--no-color', ...kept];
	return { ...step, args, label: ['pnpm', ...args].join(' ') };
}

/** Narrows supported Vitest test steps in `steps` for a workspace JS/TS check group. */
export function narrowJsSteps(worktree, steps, js, jobs) {
	if (!js || !jobs?.length) return steps;
	const targetFiles = [
		...new Set(jobs.flatMap((job) => job.tests.map((path) => posix.relative(js.dir, path)))),
	];
	return steps.flatMap((step) => {
		if (step.kind !== 'test') return [step];
		return (
			narrowVitestStep(worktree, step, { pkgName: js.name, pkgDir: js.dir, targetFiles }) ?? [step]
		);
	});
}

/** The package scripts that run once (not watch) and run `rel`, for a refusal to name. */
function scriptsFor(worktree, dir, scripts, rel) {
	return Object.keys(scripts).filter(
		(name) =>
			vitestRuns(scripts[name]).every((run) => run.once) &&
			scriptCollects(worktree, dir, scripts[name], rel) === true
	);
}

/**
 * The check `path` belongs to in `worktree`: `{ id, cwd, steps, rust?, cpp? }`, where each step is
 * `{ label, kind, file, args }` or `{ label, kind, shell }` with `cwd` relative to the worktree,
 * or `{ reason }` when no check `pnpm verify` plans runs it.
 */
export function checkFor(
	worktree,
	path,
	{ suites = SUITES, platform = process.platform, tooling = null, overrides = null } = {}
) {
	const workspace = existsSync(join(worktree, 'pnpm-workspace.yaml'));
	const workflows = existsSync(join(worktree, '.github/workflows'));
	const plan = () => {
		if (!workspace || !workflows) return [];
		const scope = resolveScope({ root: worktree, files: [path] });
		return planSuites(scope, { root: worktree, suites, platform }).filter(({ suite }) =>
			existsSync(join(worktree, '.github/workflows', suite.workflow))
		);
	};
	/**
	 * The owning suite's steps for the file: every setup and build step it plans (a build in
	 * another folder is a prerequisite), then the test steps `runs` keeps.
	 */
	const fromSuite = (entries, runs) => {
		const first = entries.find(({ step }) => stepKind(step.run) === 'test' && runs(step));
		if (!first) return null;
		const steps = entries
			.filter(
				({ suite, step }) =>
					suite === first.suite &&
					(['setup', 'build'].includes(stepKind(step.run)) ||
						(stepKind(step.run) === 'test' && runs(step)))
			)
			.map(({ step }) => ({
				label: step.run,
				kind: stepKind(step.run),
				shell: step.run,
				cwd: step.cwd ?? '',
			}));
		return {
			id: `${first.suite.workflow}${first.step.cwd ? ` (${first.step.cwd})` : ''}`,
			cwd: first.step.cwd ?? '',
			steps,
		};
	};
	if (path.endsWith('.rs')) {
		const crate = crateOf(worktree, path);
		const check =
			crate === null
				? null
				: fromSuite(
						plan(),
						(step) => step.cwd && inside(path, step.cwd) && /^cargo\s+test\b/.test(step.run)
					);
		if (!check) return { reason: `no cargo test step pnpm verify plans runs ${path}` };
		const within = posix.relative(crate, path);
		const integration = /^(?:tests|benches|examples)\//.test(within);
		const module = integration ? null : modulePath(within);
		if (!integration && module === null)
			return { reason: `${path} is not under its crate's src/ or tests/` };
		const rust = { crate, integration, module, binaries: binariesOf(worktree, crate, within) };
		if (integration) {
			// A module of `tests/<target>/main.rs` is named by that file in cargo's output (#3910).
			const target = integrationTarget(within, (source) =>
				existsSync(join(worktree, crate, source))
			);
			let manifest = null;
			try {
				manifest = readFileSync(join(worktree, crate, 'Cargo.toml'), 'utf8');
			} catch {}
			if (target) Object.assign(rust, { target, package: packageName(manifest) });
		}
		return { ...check, rust };
	}
	if (path.endsWith('.py')) {
		const entries = plan();
		const local = (step) => step.cwd && inside(path, step.cwd);
		const check = fromSuite(
			entries,
			(step) => local(step) && pytestRuns(step.run, posix.relative(step.cwd, path))
		);
		if (check) return { ...check, python: true };
		const driver = fromSuite(entries, (step) => local(step) && DRIVER.test(step.run));
		return driver
			? driverCheck(worktree, path, driver)
			: { reason: `no pytest step pnpm verify plans runs ${path}` };
	}
	if (/\.(?:c|cc|cpp|cxx|h|hh|hpp)$/.test(path)) {
		const check = fromSuite(
			plan(),
			(step) => step.cwd && inside(path, step.cwd) && /\bctest\b/.test(step.run)
		);
		if (!check) return { reason: `no ctest step pnpm verify plans runs ${path}` };
		const target = cmakeTestTarget(worktree, check.cwd, path, { overrides });
		if (!target)
			return {
				reason: `${path} is not a source of any CTest test target under ${check.cwd} (if it is a new test file, add its CMakeLists.txt with --with)`,
			};
		return { ...check, cpp: target };
	}
	if (!JS.test(path)) return { reason: `${path} is not a test file a proof can run` };
	if (TOOLING.test(path)) {
		// The tooling gate runs the files its list names, so an unlisted file proves nothing.
		if (tooling && !tooling.includes(path))
			return {
				reason: `${path} is not in scripts/run-tooling-tests.mjs's testFiles, so no gate runs it`,
			};
		return {
			id: 'ci.yml (tooling tests)',
			cwd: '',
			tooling: true,
			steps: [
				// The spec reporter on every Node: before 23, node:test writes TAP when its output is
				// not a terminal, whose rows name a case without its file.
				{
					label: 'node --test',
					kind: 'test',
					file: process.execPath,
					args: ['--test', '--test-reporter=spec'],
					cwd: '',
				},
			],
		};
	}
	if (!workspace) return { reason: `${path} belongs to no workspace package` };
	const owner = readWorkspace(worktree)
		.filter((pkg) => inside(path, pkg.dir))
		.sort((a, b) => b.dir.length - a.dir.length)[0];
	if (!owner) return { reason: `${path} belongs to no workspace package` };
	const scope = resolveScope({ root: worktree, files: [path] });
	const lane = scope.lanes.some((entry) => entry.packages.includes(owner.name));
	const named = new RegExp(
		`(?:-F|--filter)\\s+"?${escapeRegExp(owner.name)}(?:\\.\\.\\.)?"?(?:\\s|$)`
	);
	// Which of the package's scripts run the file, read from their vitest configs: a browser or e2e
	// suite runs in a workflow of its own, not in ci.yml's `test` (lushly-dev/afd#3696).
	const scripts = packageScripts(worktree, owner.dir);
	const rel = posix.relative(owner.dir, path);
	const collects = (name) => scriptCollects(worktree, owner.dir, scripts[name], rel);
	// A step of a workflow that names the package; `sure` asks that its script is known to run the
	// file, where a lane's steps are kept unless their script is known not to.
	const stepRuns = (sure) => (step) => {
		if (!named.test(step.run)) return false;
		const script = scriptIn(step.run, scripts);
		const runs = script ? collects(script) : null;
		return sure ? runs === true : runs !== false;
	};
	// Two scripts of one workflow are two checks, so their findings are not run as one group.
	const own = (check) => {
		const names = [
			...new Set(
				check.steps
					.filter((step) => step.kind === 'test')
					.map((step) => scriptIn(step.label, scripts) ?? 'test')
			),
		];
		return {
			...check,
			id: `${check.id} (${owner.name}: ${names.join(', ')})`,
			cwd: owner.dir,
			js: { name: owner.name, dir: owner.dir },
		};
	};
	if (!lane && (scripts.test === undefined || collects('test') === false)) {
		const check = fromSuite(plan(), stepRuns(true));
		if (check) return own(check);
		const others = scriptsFor(worktree, owner.dir, scripts, rel).filter((name) => name !== 'test');
		const which = others.length ? `the script that does (${others.join(', ')})` : 'it';
		const why =
			scripts.test === undefined
				? `${owner.name} has no test script`
				: `${owner.name}'s test script does not run ${path} (its vitest config's include or exclude, or the script's own filters, leave it out)`;
		return {
			reason: `${why}, and no step pnpm verify plans runs ${which}: prove it with --command, such as "pnpm -F ${owner.name} ${others[0] ?? '<script>'}"`,
		};
	}
	if (!lane) {
		const build = pnpmArgs(scope, 'build');
		return {
			id: `ci.yml (${owner.name})`,
			cwd: owner.dir,
			js: { name: owner.name, dir: owner.dir },
			steps: [
				...(build
					? [
							{
								label: `pnpm ${build.join(' ')}`,
								kind: 'build',
								file: 'pnpm',
								args: build,
								cwd: '',
							},
						]
					: []),
				{
					label: `pnpm -r --filter ${owner.name} run --if-present test`,
					kind: 'test',
					cwd: '',
					file: 'pnpm',
					args: ['-r', '--filter', owner.name, 'run', '--if-present', 'test'],
				},
			],
		};
	}
	// The suite's setup and builds come along; its test steps are the ones that name the package
	// and run a script that may run the file.
	const check = fromSuite(plan(), stepRuns(false));
	if (!check) return { reason: `no step pnpm verify plans runs ${owner.name}'s tests` };
	return own(check);
}

const PYTHON_ENV_FILE =
	/(?:^|\/)(?:pyproject\.toml|uv\.lock|setup\.py|setup\.cfg|requirements[^/]*\.txt)$/i;

/** Whether any overlaid path changes a Python project's dependency manifests under `dir`. */
export const touchesPythonEnv = (writtenPaths, dir) =>
	writtenPaths.some((path) => inside(path, dir) && PYTHON_ENV_FILE.test(path));

function findUvSyncStep(worktree, dir, suites) {
	for (const suite of suites ?? []) {
		if (suite.workflow && !existsSync(join(worktree, '.github/workflows', suite.workflow)))
			continue;
		for (const step of suite.steps ?? []) {
			if ((step.cwd ?? '') === dir && stepKind(step.run) === 'setup') {
				return { label: step.run, kind: 'setup', shell: step.run, cwd: dir };
			}
		}
	}
	return null;
}

/**
 * Python `uv sync` setup steps from the worktree's suites for a `--command` that invokes Python
 * tooling inside a locked Python project folder (`cd python && uv run pytest ...`,
 * `uv run --project python pytest ...`), so the proof worktree has dev/testing extras installed
 * rather than failing to spawn pytest (#4300). Skipped when the command already runs `uv sync` or
 * passes `--no-project`.
 */
export function pythonSetupSteps(command, worktree, suites) {
	if (!runsPythonTool(command)) return [];
	if (runsUvSync(command) || /(?:^|\s)--no-project(?:\s|$)/.test(command)) return [];
	const { dirs } = commandFolders(command);
	const steps = [];
	const seen = new Set();
	for (const dir of dirs) {
		if (seen.has(dir) || !existsSync(join(worktree, dir, 'uv.lock'))) continue;
		const match = findUvSyncStep(worktree, dir, suites);
		if (!match) continue;
		seen.add(dir);
		steps.push(match);
	}
	return steps;
}

/** The folders of the worktree a command runs in besides its root (`commandFolders`). */
export function commandRunsIn(command, worktree) {
	const { dirs, packages } = commandFolders(command);
	if (packages.length === 0 || !existsSync(join(worktree, 'pnpm-workspace.yaml'))) return dirs;
	let workspace = [];
	try {
		workspace = readWorkspace(worktree);
	} catch {}
	return [
		...dirs,
		...workspace.filter((entry) => packages.includes(entry.name)).map((entry) => entry.dir),
	];
}
