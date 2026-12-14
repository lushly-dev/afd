/**
 * Portable built-in JS/TS proof engine for `report-test-changes.mjs --prove-added`
 * (lushly-dev/afd#4801).
 *
 * Needs only Node and git. Proves added test cases in JavaScript/TypeScript files running under
 * Vitest or `node --test` against `mergeBase` in one temporary detached git worktree, without
 * touching the session's working tree or index. Non-JS files (Python, Rust, C++, scenarios) or
 * repositories needing custom build/setup steps implement `<root>/scripts/findings-prove-added.mjs`.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maskSource } from './check-test-quarantine.mjs';
import {
	CONFIG_NAMES,
	findInstalledVitest,
	gitPath,
	globToRegExp,
	parseVitestConfig,
} from './discovery-parsers.mjs';

export const DEFAULT_STEP_TIMEOUT = 300;
const STOP_GRACE_MS = 5000;
const JS_FILE = /\.[cm]?[jt]sx?$/;
const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const DEFAULT_VITEST_INCLUDE = ['**/*.{test,spec}.?(c|m)[jt]s?(x)'];
const NAMED_VITEST_CONFIG = /^vitest(?:\.[\w-]+)?\.config(?:\.[\w-]+)?\.[cm]?[jt]s$/;
const SESSION_ONLY_ENV = new Set(['NODE_TEST_CONTEXT', 'UV_PROJECT_ENVIRONMENT', 'VIRTUAL_ENV']);
const HOOK_FAILURE_TYPES = new Set(['hookFailed', 'cancelledByParent']);
const SKIPPED_VITEST_STATUSES = new Set(['skipped', 'pending', 'todo']);

const LOCKFILE_INSTALLERS = [
	[
		'pnpm-lock.yaml',
		'pnpm',
		['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
	],
	['package-lock.json', 'npm', ['ci', '--prefer-offline', '--ignore-scripts']],
	['yarn.lock', 'yarn', ['install', '--frozen-lockfile', '--ignore-scripts']],
	['bun.lock', 'bun', ['install', '--frozen-lockfile', '--ignore-scripts']],
	['bun.lockb', 'bun', ['install', '--frozen-lockfile', '--ignore-scripts']],
];

const NODE_TEST_REPORTER = `import { writeFileSync } from 'node:fs';
export default async function* reporter(source) {
	const events = [];
	for await (const event of source) {
		if (event.type === 'test:pass' || event.type === 'test:fail') {
			events.push({
				type: event.type,
				name: event.data.name,
				file: event.data.file ?? null,
				line: event.data.line ?? null,
				column: event.data.column ?? null,
				nesting: event.data.nesting ?? 0,
				skip: Boolean(event.data.skip),
				todo: Boolean(event.data.todo),
				kind: event.data.details?.type ?? null,
				failureType: event.data.details?.error?.failureType ?? null,
			});
		}
	}
	writeFileSync(process.env.__PROVE_ADDED_OUT, JSON.stringify(events));
}
`;

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function templateToRegExp(template) {
	const parts = template.split(/(%[sdifjop$#%]|\$(?:#|[A-Za-z_][\w.]*))/g);
	const body = parts
		.map((part, index) => {
			if (index % 2 === 0) return escapeRegExp(part);
			return part === '%%' ? '%' : '.*?';
		})
		.join('');
	return new RegExp(`^${body}$`, 's');
}

function cleanEnv(env = process.env) {
	return Object.fromEntries(
		Object.entries(env).filter(([name]) => !name.startsWith('GIT_') && !SESSION_ONLY_ENV.has(name))
	);
}

function gitIn(cwd, env) {
	return (args) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		});
}

function validateRepoPath(path) {
	if (typeof path !== 'string' || !path) return 'path is empty';
	if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path))
		return `${path} must be a relative POSIX path`;
	if (/[\0\r\n]/.test(path)) return `${path} contains control characters`;
	const parts = path.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..'))
		return `${path} contains an invalid path segment`;
	if (parts.some((part) => part.toLowerCase() === '.git')) return `${path} is inside .git`;
	return null;
}

function readBlobAtRef(root, ref, path, env) {
	let listed;
	try {
		listed = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-z', '--', ref, path], {
			cwd: root,
			encoding: 'utf8',
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 1024 * 1024,
		});
	} catch {
		return { error: `${path} could not be read at ${ref}` };
	}
	const entry = listed.split('\0').find(Boolean);
	if (!entry) return { error: `${path} is not in ${ref}` };
	const [mode, type] = entry.split('\t')[0].split(' ');
	if (type !== 'blob' || !REGULAR_FILE_MODES.has(mode)) {
		return { error: `${path} at ${ref} is a link or not a regular file (mode ${mode})` };
	}
	try {
		const bytes = execFileSync('git', ['--literal-pathspecs', 'cat-file', '-p', `${ref}:${path}`], {
			cwd: root,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		});
		return { bytes };
	} catch {
		return { error: `${path} could not be read at ${ref}` };
	}
}

function readSourceBytes({ root, realRoot, head, path, env }) {
	const bad = validateRepoPath(path);
	if (bad) return { error: bad };
	if (head) return readBlobAtRef(root, head, path, env);
	const file = join(root, path);
	if (!existsSync(file)) return { error: `${path} is not in the working tree` };
	const stat = lstatSync(file);
	if (!stat.isFile() || !realpathSync(file).startsWith(`${realRoot}${sep}`))
		return { error: `${path} is a link or not a file` };
	return { bytes: readFileSync(file) };
}

function writeInside(worktree, path, content) {
	const bad = validateRepoPath(path);
	if (bad) return bad;
	let dir = worktree;
	for (const part of path.split('/').slice(0, -1)) {
		dir = join(dir, part);
		let stat = null;
		try {
			stat = lstatSync(dir);
		} catch {}
		if (!stat) mkdirSync(dir);
		else if (!stat.isDirectory()) return `${path}: parent is a link or file in the base tree`;
	}
	const target = join(worktree, path);
	try {
		if (!lstatSync(target).isFile()) return `${path} is a link or folder in the base tree`;
	} catch {}
	writeFileSync(target, content);
	return null;
}

function restorePaths(worktree, wtGit, base, noHooks, written) {
	for (const path of new Set(written)) {
		try {
			wtGit(['cat-file', '-e', `${base}:${path}`]);
			wtGit(['--literal-pathspecs', ...noHooks, 'checkout', base, '--', path]);
		} catch {
			rmSync(join(worktree, path), { force: true });
		}
	}
}

/** Whether a JS/TS test file imports `node:test` (comments and string literals masked out). */
export function importsNodeTest(source) {
	const masked = maskSource(source);
	const patterns = [
		/(?:^|[\s;])import(?:\s+[^;=()]*?\s+from\s*|\s*)(['"][^'"]*['"])/g,
		/\brequire\s*\(\s*(['"][^'"]*['"])\s*\)/g,
		/\bimport\s*\(\s*(['"][^'"]*['"])\s*\)/g,
	];
	for (const pattern of patterns) {
		for (const match of masked.matchAll(pattern)) {
			const rawSlice = source.slice(match.index, match.index + match[0].length);
			const spec = /(['"])([^'"]+)\1\s*\)?$/.exec(rawSlice);
			if (spec?.[2] === 'node:test') return true;
		}
	}
	return false;
}

function cmdQuote(arg) {
	if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function taskkillExe(env) {
	const root = env.SystemRoot ?? env.windir;
	return root ? win32.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
}

function stopTree(child, signal, env) {
	if (!child?.pid) return;
	if (process.platform === 'win32') {
		try {
			const res = spawnSync(taskkillExe(env), ['/T', '/F', '/PID', String(child.pid)], {
				stdio: 'ignore',
				timeout: 15_000,
				windowsHide: true,
			});
			if (!res.error && res.status === 0) return;
		} catch {}
		try {
			child.kill(signal);
		} catch {}
		return;
	}
	try {
		process.kill(-child.pid, signal);
	} catch {}
}

/** Run one process with timeout and whole process-tree kill. */
function runProcess(command, args, { cwd, env, timeoutSeconds, runState, useShellOnWin = false }) {
	if (runState.interrupted) return Promise.resolve({ code: null, stdout: '', stderr: '' });
	return new Promise((done) => {
		const isWinShell = useShellOnWin && process.platform === 'win32';
		const options = {
			cwd,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
		};
		let child;
		try {
			child = isWinShell
				? spawn([command, ...args].map(cmdQuote).join(' '), { ...options, shell: true })
				: spawn(command, args, options);
		} catch (error) {
			done({ code: null, stdout: '', stderr: String(error.message), error });
			return;
		}
		runState.child = child;
		let stdout = '';
		let stderr = '';
		let settled = false;
		let timedOut = 0;
		let closed = null;
		let killed = false;
		const timers = [];
		const finish = (result) => {
			if (settled) return;
			settled = true;
			for (const timer of timers) clearTimeout(timer);
			runState.child = null;
			done(
				timedOut
					? { code: null, timedOut, stdout, stderr, signal: result.signal }
					: { ...result, stdout, stderr }
			);
		};
		child.stdout?.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on('data', (chunk) => {
			stderr += chunk;
		});
		if (timeoutSeconds > 0) {
			timers.push(
				setTimeout(() => {
					timedOut = timeoutSeconds;
					stopTree(child, 'SIGTERM', env);
					timers.push(
						setTimeout(() => {
							if (process.platform !== 'win32' || !closed) stopTree(child, 'SIGKILL', env);
							killed = true;
							if (closed) finish(closed);
							else timers.push(setTimeout(() => finish({ code: null }), STOP_GRACE_MS * 2));
						}, STOP_GRACE_MS)
					);
				}, timeoutSeconds * 1000)
			);
		}
		child.on('error', (error) => finish({ code: null, error }));
		child.on('close', (code, signal) => {
			const res = { code: code ?? (signal ? 128 : 1), signal };
			if (!timedOut || killed) finish(res);
			else closed = res;
		});
	});
}

function matchesConfig(parsed, relFromConfigDir) {
	if (parsed.isStorybook) return 'no';
	if (parsed.projects.length > 0) return 'dynamic';
	const includes = parsed.include ?? DEFAULT_VITEST_INCLUDE;
	const excludes = parsed.exclude ?? [];
	const rel = relFromConfigDir.replace(/^\.\//, '');
	if (excludes.some((glob) => globToRegExp(glob).test(rel))) return 'no';
	if (includes.some((glob) => globToRegExp(glob).test(rel))) return 'match';
	return parsed.include === null ? 'dynamic' : 'no';
}

/** Find the Vitest config file and working directory for `file` inside `worktree`. */
export function findVitestConfigForFile(worktree, file) {
	let dir = posix.dirname(file);
	if (dir === '.') dir = '';
	let nearestPkgDir = null;
	const standardSet = new Set(CONFIG_NAMES.vitest);
	for (;;) {
		const absDir = dir ? join(worktree, dir) : worktree;
		if (nearestPkgDir === null && existsSync(join(absDir, 'package.json'))) nearestPkgDir = dir;
		if (existsSync(absDir)) {
			const entries = new Set(readdirSync(absDir));
			const candidates = [];
			for (const name of CONFIG_NAMES.vitest) {
				if (entries.has(name)) candidates.push({ name, isVite: name.startsWith('vite.') });
			}
			const named = [...entries]
				.filter((name) => !standardSet.has(name) && NAMED_VITEST_CONFIG.test(name))
				.sort();
			for (const name of named) candidates.push({ name, isVite: false });

			let exactMatch = null;
			let dynamicMatch = null;
			const relFromDir = dir ? posix.relative(dir, file) : file;
			for (const candidate of candidates) {
				const configPath = dir ? `${dir}/${candidate.name}` : candidate.name;
				let text;
				try {
					text = readFileSync(join(worktree, configPath), 'utf8');
				} catch {
					continue;
				}
				const parsed = parseVitestConfig(text, configPath, worktree);
				if (candidate.isVite && !parsed.hasTest) continue;
				const fit = matchesConfig(parsed, relFromDir);
				if (fit === 'match' && !exactMatch) exactMatch = { invokeDir: dir, configFile: configPath };
				else if (fit === 'dynamic' && !dynamicMatch)
					dynamicMatch = { invokeDir: dir, configFile: configPath };
			}
			if (exactMatch) return exactMatch;
			if (dynamicMatch) return dynamicMatch;
		}
		if (dir === '') break;
		const parent = posix.dirname(dir);
		dir = parent === '.' ? '' : parent;
	}
	return { invokeDir: nearestPkgDir ?? '', configFile: null };
}

function isPreExistingCase(title, beforeCases) {
	if (!beforeCases || beforeCases.length === 0) return false;
	return beforeCases.some((prior) => {
		if (prior.dynamic) return false;
		if (prior.template) return templateToRegExp(prior.name).test(title);
		return prior.name === title;
	});
}

function firstLine(text) {
	return (text ?? '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find(Boolean);
}

function failureTail(ran) {
	return (
		firstLine(ran.error?.message) ||
		firstLine(ran.stderr) ||
		firstLine(ran.stdout) ||
		`exit ${ran.code}`
	);
}

function sameFilePath(a, b) {
	if (!a || !b) return false;
	const norm = (value) => {
		let resolved = resolve(value);
		try {
			resolved = realpathSync(resolved);
		} catch {}
		return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
	};
	return norm(a) === norm(b);
}

/** Adjacent Vitest default snapshot path `<dir>/__snapshots__/<file>.snap` for `file`. */
function adjacentSnapshotPath(file) {
	const dir = posix.dirname(file);
	const base = posix.basename(file);
	return dir === '.' ? `__snapshots__/${base}.snap` : `${dir}/__snapshots__/${base}.snap`;
}

/** Parse Vitest `--reporter=json` output for one target `file` across all matching projects. */
export function interpretVitestJson({
	json,
	file,
	absFile,
	rels,
	check,
	ran,
	beforeCases,
	timeoutSeconds,
}) {
	if (ran.timedOut) {
		return {
			check,
			result: 'timed-out',
			why: `vitest did not finish within ${timeoutSeconds}s (raise it with --timeout)`,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}
	if (!json || !Array.isArray(json.testResults)) {
		return {
			check,
			result: 'failed-otherwise',
			why: `vitest wrote no JSON report (${failureTail(ran)})`,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}
	const entries = json.testResults.filter((item) => sameFilePath(item?.name, absFile));
	if (entries.length === 0) {
		return {
			check,
			result: 'failed-otherwise',
			why: `vitest ran no tests for ${file} (config may exclude it or failed to collect it)`,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}

	const assertions = entries.flatMap((entry) =>
		Array.isArray(entry.assertionResults) ? entry.assertionResults : []
	);
	const active = assertions.filter((a) => a.status === 'passed' || a.status === 'failed');
	const failed = assertions.filter((a) => a.status === 'failed');
	const skipped = assertions.filter((a) => SKIPPED_VITEST_STATUSES.has(a.status));

	const formatCase = (a) => {
		const chain = [...(Array.isArray(a.ancestorTitles) ? a.ancestorTitles : []), a.title].filter(
			Boolean
		);
		return `${file} > ${chain.join(' > ')}`;
	};
	const failedCases = [...new Set(failed.map(formatCase))];
	const addedCases = [
		...new Set(failed.filter((a) => !isPreExistingCase(a.title, beforeCases)).map(formatCase)),
	];
	const activeSet = new Set(active.map(formatCase));
	const skippedCases = [...new Set(skipped.map(formatCase))].filter((name) => !activeSet.has(name));

	if (addedCases.length > 0) {
		return {
			check,
			result: 'failed-as-expected',
			cases: addedCases,
			failedCases,
			addedCases,
			skippedCases,
			rels,
		};
	}

	const loadErrorEntry = entries.find(
		(entry) =>
			entry.status === 'failed' &&
			!(
				Array.isArray(entry.assertionResults) &&
				entry.assertionResults.some((a) => a.status === 'failed')
			)
	);
	if (loadErrorEntry) {
		const reason =
			firstLine(loadErrorEntry.message) || 'test file failed to load or set up on the base source';
		return {
			check,
			result: 'failed-otherwise',
			why: reason,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases,
			rels,
		};
	}

	if (active.length === 0) {
		if (skippedCases.length > 0) {
			return {
				check,
				result: 'could-not-replay',
				why: 'all cases in the file were skipped at run time on the base source',
				cases: [],
				failedCases: [],
				addedCases: [],
				skippedCases,
				rels,
			};
		}
		return {
			check,
			result: 'failed-otherwise',
			why: 'vitest ran zero active tests for this file',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}

	if (failedCases.length > 0) {
		return {
			check,
			result: 'could-not-replay',
			why: 'only cases already present in the base file failed',
			cases: [],
			failedCases,
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	if (entries.every((entry) => entry.status === 'passed') && ran.code === 0) {
		return {
			check,
			result: 'passed-without-the-change',
			why: 'the test passed on the base source',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	const entryMessage = entries.map((entry) => firstLine(entry.message)).find(Boolean);
	return {
		check,
		result: 'failed-otherwise',
		why: entryMessage || failureTail(ran),
		cases: [],
		failedCases: [],
		addedCases: [],
		skippedCases,
		rels,
	};
}

/** Parse structured `node --test` reporter JSON events for one target `file`. */
export function interpretNodeTestEvents({
	events,
	file,
	absFile,
	rels,
	check,
	ran,
	beforeCases,
	timeoutSeconds,
}) {
	if (ran.timedOut) {
		return {
			check,
			result: 'timed-out',
			why: `node --test did not finish within ${timeoutSeconds}s (raise it with --timeout)`,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}
	if (!Array.isArray(events)) {
		return {
			check,
			result: 'failed-otherwise',
			why:
				ran.code === 0
					? 'node --test ran zero active tests for this file'
					: `node --test wrote no test report (${failureTail(ran)})`,
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}
	const isFileEvent = (event) => {
		if (event.nesting !== 0 || event.line !== 1) return false;
		const eventName = gitPath(String(event.name ?? ''));
		return (
			sameFilePath(event.name, absFile) || eventName === file || eventName.endsWith(`/${file}`)
		);
	};
	const loadFails = events.filter((event) => event.type === 'test:fail' && isFileEvent(event));
	const hookFails = events.filter(
		(event) => event.type === 'test:fail' && HOOK_FAILURE_TYPES.has(event.failureType)
	);
	const skipped = events.filter(
		(event) =>
			event.kind !== 'suite' && !isFileEvent(event) && (Boolean(event.skip) || Boolean(event.todo))
	);
	const leaves = events.filter(
		(event) =>
			event.kind !== 'suite' &&
			!event.skip &&
			!event.todo &&
			!isFileEvent(event) &&
			!(event.type === 'test:fail' && HOOK_FAILURE_TYPES.has(event.failureType))
	);
	const failed = leaves.filter((event) => event.type === 'test:fail');
	const passed = leaves.filter((event) => event.type === 'test:pass');

	const formatCase = (event) => `${file}:${event.line ?? 1}:${event.column ?? 1}: ${event.name}`;
	const failedCases = failed.map(formatCase);
	const addedCases = failed
		.filter((event) => !isPreExistingCase(event.name, beforeCases))
		.map(formatCase);
	const skippedCases = [...new Set(skipped.map(formatCase))];

	if (addedCases.length > 0) {
		return {
			check,
			result: 'failed-as-expected',
			cases: addedCases,
			failedCases,
			addedCases,
			skippedCases,
			rels,
		};
	}
	if (loadFails.length > 0) {
		return {
			check,
			result: 'failed-otherwise',
			why: 'test file failed to load on the base source',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	if (hookFails.length > 0) {
		return {
			check,
			result: 'failed-otherwise',
			why: 'a test hook failed on the base source before assertions ran',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	if (failed.length === 0 && passed.length === 0) {
		if (skippedCases.length > 0) {
			return {
				check,
				result: 'could-not-replay',
				why: 'all cases in the file were skipped at run time on the base source',
				cases: [],
				failedCases: [],
				addedCases: [],
				skippedCases,
				rels,
			};
		}
		return {
			check,
			result: 'failed-otherwise',
			why: 'node --test ran zero active tests for this file',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases: [],
			rels,
		};
	}

	if (failedCases.length > 0) {
		return {
			check,
			result: 'could-not-replay',
			why: 'only cases already present in the base file failed',
			cases: [],
			failedCases,
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	if (ran.code === 0 && passed.length > 0) {
		return {
			check,
			result: 'passed-without-the-change',
			why: 'the test passed on the base source',
			cases: [],
			failedCases: [],
			addedCases: [],
			skippedCases,
			rels,
		};
	}
	return {
		check,
		result: 'failed-otherwise',
		why: failureTail(ran),
		cases: [],
		failedCases: [],
		addedCases: [],
		skippedCases,
		rels,
	};
}

function emptyResult(result, why, { check = null, rels, skippedCases } = {}) {
	return {
		check,
		result,
		...(why ? { why } : {}),
		cases: [],
		failedCases: [],
		addedCases: [],
		...(skippedCases ? { skippedCases } : {}),
		...(rels ? { rels } : {}),
	};
}

function abortAll(files, why, notes, extra = {}) {
	const byFile = new Map(files.map((file) => [file, emptyResult('could-not-replay', why)]));
	return { byFile, logs: [], left: [], notes, ...extra };
}

/**
 * Proves every added JS/TS test file in `files` against `mergeBase` using Vitest or `node --test`
 * inside a temporary detached git worktree.
 */
export async function proveAddedJsFiles({
	root,
	mergeBase,
	head,
	files,
	withPaths = [],
	beforeByFile = new Map(),
	timeoutSeconds = DEFAULT_STEP_TIMEOUT,
	vitestBinResolver = findInstalledVitest,
	err = () => {},
}) {
	const uniqueFiles = [...new Set(files)];
	const byFile = new Map();
	const notes = [];
	if (uniqueFiles.length === 0) return { byFile, logs: [], left: [], notes };

	const env = cleanEnv();
	const git = gitIn(root, env);
	let commit;
	try {
		commit = git(['rev-parse', '--verify', '--quiet', `${mergeBase}^{commit}`]).trim();
	} catch {
		const why = `${mergeBase} is not a commit in this repository`;
		return abortAll(uniqueFiles, why, [why]);
	}

	const realRoot = realpathSync(root);
	const cleanWith = [...new Set(withPaths)].filter((path) => !uniqueFiles.includes(path));
	const withBuffers = new Map();
	for (const path of cleanWith) {
		const read = readSourceBytes({ root, realRoot, head, path, env });
		if (read.error)
			return abortAll(uniqueFiles, `--with file invalid: ${read.error}`, [read.error]);
		withBuffers.set(path, read.bytes);
	}

	const jsJobs = [];
	for (const file of uniqueFiles) {
		if (!JS_FILE.test(file)) {
			byFile.set(
				file,
				emptyResult(
					'could-not-replay',
					'built-in proof engine supports Vitest and node:test only; add scripts/findings-prove-added.mjs for other runners'
				)
			);
			continue;
		}
		const read = readSourceBytes({ root, realRoot, head, path: file, env });
		if (read.error) {
			byFile.set(file, emptyResult('could-not-replay', read.error));
			continue;
		}
		const text = read.bytes.toString('utf8');
		const runner = importsNodeTest(text) ? 'node-test' : 'vitest';
		let snapshot = null;
		if (runner === 'vitest') {
			const snapPath = adjacentSnapshotPath(file);
			if (!withBuffers.has(snapPath)) {
				const snapRead = readSourceBytes({ root, realRoot, head, path: snapPath, env });
				if (!snapRead.error) snapshot = { path: snapPath, bytes: snapRead.bytes };
			}
		}
		jsJobs.push({ file, bytes: read.bytes, text, runner, snapshot });
	}
	if (jsJobs.length === 0) return { byFile, logs: [], left: [], notes };

	const scratch = mkdtempSync(join(tmpdir(), 'prove-added-'));
	const worktree = join(scratch, 'wt');
	const noHooks = ['-c', `core.hooksPath=${join(scratch, 'no-hooks')}`];
	const reporterPath = join(scratch, 'node-test-reporter.mjs');
	writeFileSync(reporterPath, NODE_TEST_REPORTER, 'utf8');

	const runState = { child: null, interrupted: null };
	const onSignal = (signal) => {
		runState.interrupted = `interrupted by ${signal}`;
		if (runState.child) stopTree(runState.child, 'SIGTERM', env);
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);

	let worktreeAdded = false;
	try {
		try {
			git([...noHooks, 'worktree', 'add', '--detach', worktree, commit]);
			worktreeAdded = true;
		} catch (error) {
			const why = `could not create proof worktree at ${commit.slice(0, 12)}: ${firstLine(String(error.stderr || error.message))}`;
			for (const job of jsJobs)
				byFile.set(job.file, {
					check: null,
					result: 'could-not-replay',
					why,
					cases: [],
					failedCases: [],
					addedCases: [],
				});
			return { byFile, logs: [], left: [], notes: [why] };
		}

		const wtGit = gitIn(worktree, env);
		let installError = null;
		const installer = LOCKFILE_INSTALLERS.find(([lock]) => existsSync(join(worktree, lock)));
		if (installer) {
			const [, pm, args] = installer;
			err(`prove-added: installing dependencies with ${pm} in proof worktree`);
			const ran = await runProcess(pm, args, {
				cwd: worktree,
				env,
				timeoutSeconds,
				runState,
				useShellOnWin: true,
			});
			if (runState.interrupted) {
				for (const job of jsJobs)
					byFile.set(job.file, {
						check: null,
						result: 'could-not-replay',
						why: runState.interrupted,
						cases: [],
						failedCases: [],
						addedCases: [],
					});
				return {
					byFile,
					logs: [],
					left: [],
					notes: [runState.interrupted],
					interrupted: true,
				};
			}
			if (ran.timedOut) {
				installError = `${pm} install timed out after ${timeoutSeconds}s (raise it with --timeout)`;
			} else if (ran.code !== 0) {
				installError = `${pm} install failed: ${failureTail(ran)}`;
			}
		}

		let fileIndex = 0;
		for (const job of jsJobs) {
			if (runState.interrupted) {
				byFile.set(job.file, {
					check: null,
					result: 'could-not-replay',
					why: runState.interrupted,
					cases: [],
					failedCases: [],
					addedCases: [],
				});
				continue;
			}
			if (installError) {
				byFile.set(job.file, {
					check: job.runner === 'node-test' ? 'node --test' : null,
					result: 'failed-otherwise',
					why: `dependencies did not install: ${installError}`,
					cases: [],
					failedCases: [],
					addedCases: [],
					rels: [job.file],
				});
				continue;
			}
			fileIndex += 1;
			const beforeCases = beforeByFile.get(job.file) ?? [];

			if (job.runner === 'vitest') {
				const { invokeDir, configFile } = findVitestConfigForFile(worktree, job.file);
				const vitestBin = vitestBinResolver(worktree, invokeDir);
				if (!vitestBin) {
					byFile.set(job.file, {
						check: null,
						result: 'could-not-replay',
						why: `no vitest installation found under node_modules from ${invokeDir || '.'} up to the repository root (and file does not import node:test)`,
						cases: [],
						failedCases: [],
						addedCases: [],
					});
					continue;
				}
				const check = configFile ? `vitest (${configFile})` : 'vitest';
				const relFromInvoke = invokeDir ? posix.relative(invokeDir, job.file) : job.file;
				const rels = [...new Set([job.file, relFromInvoke])];
				const written = [];
				let writeErr = writeInside(worktree, job.file, job.bytes);
				if (!writeErr) written.push(job.file);
				if (!writeErr && job.snapshot) {
					writeErr = writeInside(worktree, job.snapshot.path, job.snapshot.bytes);
					if (!writeErr) written.push(job.snapshot.path);
				}
				for (const [extraPath, buf] of withBuffers) {
					if (writeErr) break;
					writeErr = writeInside(worktree, extraPath, buf);
					if (!writeErr) written.push(extraPath);
				}
				try {
					if (writeErr) {
						byFile.set(job.file, {
							check,
							result: 'could-not-replay',
							why: writeErr,
							cases: [],
							failedCases: [],
							addedCases: [],
							rels,
						});
						continue;
					}
					const outJson = join(scratch, `vitest-${fileIndex}.json`);
					const fileArg = relFromInvoke.startsWith('-') ? `./${relFromInvoke}` : relFromInvoke;
					const args = [
						vitestBin,
						'run',
						'--coverage.enabled=false',
						'--no-file-parallelism',
						'--reporter=json',
						`--outputFile=${outJson}`,
						...(configFile ? ['--config', resolve(worktree, configFile)] : []),
						fileArg,
					];
					const ran = await runProcess(process.execPath, args, {
						cwd: resolve(worktree, invokeDir),
						env: { ...env, CI: 'true' },
						timeoutSeconds,
						runState,
					});
					if (runState.interrupted) {
						byFile.set(job.file, {
							check,
							result: 'could-not-replay',
							why: runState.interrupted,
							cases: [],
							failedCases: [],
							addedCases: [],
							rels,
						});
						continue;
					}
					let parsed = null;
					if (existsSync(outJson)) {
						try {
							parsed = JSON.parse(readFileSync(outJson, 'utf8'));
						} catch {
							parsed = null;
						}
					}
					byFile.set(
						job.file,
						interpretVitestJson({
							json: parsed,
							file: job.file,
							absFile: resolve(worktree, job.file),
							rels,
							check,
							ran,
							beforeCases,
							timeoutSeconds,
						})
					);
				} finally {
					restorePaths(worktree, wtGit, commit, noHooks, written);
				}
				continue;
			}

			// node --test (run file directly without --test so bracketed paths like app/[id]/ are not parsed as globs)
			const check = 'node --test';
			const rels = [job.file];
			const written = [];
			let writeErr = writeInside(worktree, job.file, job.bytes);
			if (!writeErr) written.push(job.file);
			for (const [extraPath, buf] of withBuffers) {
				if (writeErr) break;
				writeErr = writeInside(worktree, extraPath, buf);
				if (!writeErr) written.push(extraPath);
			}
			try {
				if (writeErr) {
					byFile.set(job.file, {
						check,
						result: 'could-not-replay',
						why: writeErr,
						cases: [],
						failedCases: [],
						addedCases: [],
						rels,
					});
					continue;
				}
				const outJson = join(scratch, `node-test-${fileIndex}.json`);
				const args = [
					`--test-reporter=${pathToFileURL(reporterPath).href}`,
					resolve(worktree, job.file),
				];
				const ran = await runProcess(process.execPath, args, {
					cwd: worktree,
					env: { ...env, __PROVE_ADDED_OUT: outJson },
					timeoutSeconds,
					runState,
				});
				if (runState.interrupted) {
					byFile.set(job.file, {
						check,
						result: 'could-not-replay',
						why: runState.interrupted,
						cases: [],
						failedCases: [],
						addedCases: [],
						rels,
					});
					continue;
				}
				let events = null;
				if (existsSync(outJson)) {
					try {
						events = JSON.parse(readFileSync(outJson, 'utf8'));
					} catch {
						events = null;
					}
				}
				byFile.set(
					job.file,
					interpretNodeTestEvents({
						events,
						file: job.file,
						absFile: resolve(worktree, job.file),
						rels,
						check,
						ran,
						beforeCases,
						timeoutSeconds,
					})
				);
			} finally {
				restorePaths(worktree, wtGit, commit, noHooks, written);
			}
		}

		return {
			byFile,
			logs: [],
			left: [],
			notes,
			...(runState.interrupted ? { interrupted: true } : {}),
		};
	} finally {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		let worktreeRemoved = !worktreeAdded;
		if (worktreeAdded) {
			try {
				git([...noHooks, 'worktree', 'remove', '--force', worktree]);
				worktreeRemoved = true;
			} catch (error) {
				notes.push(
					`proof worktree ${worktree} could not be removed (${firstLine(String(error.stderr || error.message))})`
				);
			}
		}
		if (worktreeRemoved) {
			try {
				rmSync(scratch, { recursive: true, force: true });
			} catch {}
		}
	}
}
