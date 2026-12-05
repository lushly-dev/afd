#!/usr/bin/env node
/**
 * Defect-mode helper for the bloat-sweeper skill.
 *
 * Re-derived under MIT from Lushly's `do-sweep` defect mode (lushly-dev/afd#1387, #2832).
 *
 *   targets [--area <name>] [--top <n>] [--json]
 *       Rank free hotspot source files by size and recent git churn for defect inspection.
 *
 *   file --title <t> --summary <s> --test-name <name> --test-file <path>
 *        [--test-branch <branch>] [--labels <a,b,...>] [--expect-output <text>]
 *        [--dry-run] [--json] -- <test-command...>
 *       Verify that the attached test actually executes and fails on the current checkout,
 *       validate issue labels against `scripts/issue-labels.mjs` when present, and file a
 *       `type:bug` issue with `gh issue create`. Refuses to file without a verified failing test.
 *
 * Exit: 0 done, 1 refused or error (reason on stderr).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
	win32,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	areaResolver,
	churnByPath,
	countLines,
	isMeasured,
	loadSettings,
	measuredAreas,
	openPullRequestsByPath,
	requireKnownArea,
	trackedFiles,
	withSeededSkillsExcluded,
} from './sweep.mjs';

const MAX_TEST_SOURCE_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 4_000;
const MAX_OUTPUT_LINES = 60;
const WIN_SHIMS = new Set([
	'pnpm',
	'npm',
	'npx',
	'pnpx',
	'corepack',
	'yarn',
	'lefthook',
	'changeset',
]);
const WIN_UNSAFE = /["%^&|<>\r\n]/;
const DIR_FLAGS = new Set(['--directory', '--dir', '-C', '--prefix']);
const INLINE_EVAL_FLAGS = new Map([
	['node', new Set(['-e', '--eval', '-p', '--print'])],
	['nodejs', new Set(['-e', '--eval', '-p', '--print'])],
	['bun', new Set(['-e', '--eval', '-p', '--print'])],
	['deno', new Set(['eval'])],
	['python', new Set(['-c'])],
	['python3', new Set(['-c'])],
	['py', new Set(['-c'])],
	['sh', new Set(['-c'])],
	['bash', new Set(['-c'])],
	['zsh', new Set(['-c'])],
	['dash', new Set(['-c'])],
	['ksh', new Set(['-c'])],
	['pwsh', new Set(['-c', '-command', '--command'])],
	['powershell', new Set(['-c', '-command'])],
	['cmd', new Set(['/c', '/k'])],
]);
const RUNNER_NON_EXEC_RE =
	/(?:^Could not find ['"][^'"]+['"]\s*$|^\s*(?:#\s*)?Error \[ERR_MODULE_NOT_FOUND\]|^\s*ERROR collecting\b|\b(?:ImportError while importing test module|errors? during collection|file or directory not found|collected 0 items|no tests ran|no test files found)\b)/im;
const GENERIC_MISSING_RE =
	/\b(?:Could not find|ENOENT|No such file or directory|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|ImportError)\b/i;
const canonicalPath =
	typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

/** Thrown by physicalPath when a path names one file by name and another through its links. */
const READINGS_DIFFER = 'PATH_READINGS_DIFFER';

/**
 * The one file a path names, however a runner reads `..`. A POSIX shell, and Git for
 * Windows' bash, follow each link before a later `..` applies; Win32 programs such as node
 * on Windows collapse `..` by name first. Each component is resolved through the OS, links
 * followed, and the result must equal the by-name reading, or this throws with
 * `code: 'PATH_READINGS_DIFFER'`, since a runner could then run a different file than the
 * one checked. Throws as realpath does when a component does not exist.
 */
function physicalPath(path) {
	const windows = process.platform === 'win32';
	// A `\\?\` or `\\.\` prefix only turns off Win32 normalization; walk the plain path.
	let plain = path;
	if (windows && /^\\\\[?.]\\UNC\\/i.test(path)) plain = `\\\\${path.slice(8)}`;
	else if (windows && /^\\\\[?.]\\[A-Za-z]:/.test(path)) plain = path.slice(4);
	const { root } = parse(plain);
	let current = canonicalPath(root || '.');
	for (const part of plain.slice(root.length).split(windows ? /[\\/]+/ : /\/+/)) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			// As realpath does, `..` after a file is not a directory's parent.
			if (!statSync(current).isDirectory()) {
				throw Object.assign(new Error(`${path}: not a directory before \`..\``), {
					code: 'ENOTDIR',
				});
			}
			current = dirname(current);
		} else {
			current = canonicalPath(join(current, part));
		}
	}
	let byName = null;
	try {
		byName = canonicalPath(resolve(plain));
	} catch {
		// The by-name reading names nothing: it still disagrees with the one that exists.
	}
	if (byName !== current) {
		throw Object.assign(new Error(`${path} names a different file when \`..\` is read by name`), {
			code: READINGS_DIFFER,
		});
	}
	return current;
}

const LANG_BY_EXT = {
	'.ts': 'ts',
	'.tsx': 'ts',
	'.mts': 'ts',
	'.cts': 'ts',
	'.js': 'js',
	'.jsx': 'js',
	'.mjs': 'js',
	'.cjs': 'js',
	'.py': 'python',
	'.rs': 'rust',
	'.cpp': 'cpp',
	'.hpp': 'cpp',
	'.cc': 'cpp',
	'.h': 'cpp',
};
const USAGE =
	'Usage: defect-sweep.mjs targets [--area <name>] [--top <n>] [--json] | file --title <t> --summary <s> --test-name <name> --test-file <path> [--test-branch <branch>] [--labels <csv>] [--expect-output <text>] [--dry-run] [--json] -- <test-cmd...>';

export class DefectFilingError extends Error {}

function resolveExec(command, args) {
	if (process.platform !== 'win32' || win32.extname(command) !== '') {
		return { file: command, args, shell: false };
	}
	const isPath = /[\\/]/.test(command);
	const needsShell = isPath ? existsSync(`${command}.cmd`) : WIN_SHIMS.has(command);
	if (!needsShell) return { file: command, args, shell: false };
	const file = isPath ? `${command}.cmd` : command;
	const line = [file, ...args]
		.map((arg) => {
			const text = String(arg);
			if (WIN_UNSAFE.test(text)) {
				throw new DefectFilingError(`Refusing to pass ${JSON.stringify(text)} through cmd.exe.`);
			}
			return text === '' || /\s/.test(text) ? `"${text}"` : text;
		})
		.join(' ');
	return { file: line, args: [], shell: true };
}

function defaultExec(command, args, { cwd }) {
	const target = resolveExec(command, args);
	// A startup file named in the caller's environment would run before the test.
	const env = { ...process.env };
	for (const name of STARTUP_VARIABLES) delete env[name];
	const result = spawnSync(target.file, target.args, {
		cwd,
		env,
		shell: target.shell,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 16 * 1024 * 1024,
	});
	return {
		status: result.status,
		signal: result.signal ?? null,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
		error: result.error ?? null,
	};
}

/** Hotspot ranking score: size weighted by recent churn so active complex files rank first. */
export function hotspotScore(lines, churn) {
	return lines * (1 + churn);
}

/** Rank measured files as defect-inspection hotspots: churned or oversized files first. */
export function rankHotspots(files, threshold) {
	return files
		.filter((file) => file.churn > 0 || file.lines >= threshold)
		.map((file) => ({ ...file, score: hotspotScore(file.lines, file.churn) }))
		.sort(
			(a, b) =>
				b.score - a.score || b.churn - a.churn || b.lines - a.lines || a.path.localeCompare(b.path)
		);
}

export function measureTargets(root, settings, area, paths) {
	const areaOf = areaResolver(paths);
	const measured = paths.filter(
		(path) => isMeasured(path, settings) && existsSync(join(root, path))
	);
	if (measured.length === 0) {
		throw new DefectFilingError('Measured no source files: check [sweep] extensions and exclude.');
	}
	const churn = churnByPath(root, settings.churnDays);
	const pulls = openPullRequestsByPath(root);
	const files = measured.map((path) => ({
		path,
		area: areaOf(path),
		lines: countLines(readFileSync(join(root, path), 'utf8')),
		churn: churn.get(path) ?? 0,
		openPullRequests: pulls.byPath.get(path) ?? [],
	}));
	const inArea = rankHotspots(files, settings.threshold).filter((f) => !area || f.area === area);
	const hotspots = inArea.filter((file) => file.openPullRequests.length === 0);
	const skippedOpenPrCount = inArea.length - hotspots.length;
	const headResult = defaultExec('git', ['rev-parse', '--short', 'HEAD'], { cwd: root });
	const head = headResult.status === 0 ? headResult.stdout.trim() : 'unknown';
	return {
		head,
		date: new Date().toISOString().slice(0, 10),
		churnDays: settings.churnDays,
		threshold: settings.threshold,
		area: area ?? hotspots[0]?.area ?? null,
		hotspots,
		skippedOpenPrCount,
		pullRequestsKnown: pulls.known,
	};
}

export function formatTargets(report, top) {
	const lines = [
		`Defect sweep hotspots @ ${report.head} (${report.date})`,
		`  area: ${report.area ?? 'none: no free hotspot candidates'}`,
		`  window: ${report.churnDays} days, size threshold: ${report.threshold} lines`,
		'',
		`Hotspots, by lines x (1 + commits in ${report.churnDays} days):`,
		...report.hotspots
			.slice(0, top)
			.map(
				(file) =>
					`  ${String(file.lines).padStart(5)} lines ${String(file.churn).padStart(3)} commits  ${file.path}  (${file.area})`
			),
	];
	if (report.hotspots.length === 0) {
		lines.push('  (no free files with recent churn or above threshold)');
	}
	if (report.skippedOpenPrCount > 0) {
		lines.push(`  (${report.skippedOpenPrCount} hotspot(s) skipped due to open pull requests)`);
	}
	if (!report.pullRequestsKnown) {
		lines.push('', 'Open pull requests were not read (`gh` failed): check candidates by hand.');
	}
	return lines.join('\n');
}

function backtickFence(text) {
	let longest = 2;
	for (const match of text.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	return '`'.repeat(longest + 1);
}

function boundOutput(text) {
	const lines = text.trim().split('\n');
	let out = (lines.length > MAX_OUTPUT_LINES ? lines.slice(-MAX_OUTPUT_LINES) : lines).join('\n');
	if (out.length > MAX_OUTPUT_CHARS) out = `...\n${out.slice(-MAX_OUTPUT_CHARS)}`;
	return out;
}

function normalizeLabels(rawLabels, hasIssueLabelsScript) {
	const raw =
		typeof rawLabels === 'string' && rawLabels.trim()
			? rawLabels
					.split(',')
					.map((item) => item.trim())
					.filter(Boolean)
			: hasIssueLabelsScript
				? []
				: ['type:bug'];
	const labels = [...new Set(raw)];
	if (labels.length === 0) {
		throw new DefectFilingError(
			'Refusing to file: provide triaged --labels (including `type:bug`) that satisfy scripts/issue-labels.mjs.'
		);
	}
	if (!labels.includes('type:bug')) {
		throw new DefectFilingError(
			`Refusing to file: defect issues must include the \`type:bug\` label (got: ${labels.join(', ')}).`
		);
	}
	return labels;
}

export function buildIssueBody({
	summary,
	testName,
	testCommand,
	testFile,
	testBranch,
	branchSha,
	testSource,
	baseSha,
	exitCode,
	output,
}) {
	const sections = [
		'## Defect',
		'',
		summary.trim(),
		'',
		'## Failing test',
		'',
		`- **Test:** \`${testName.trim()}\``,
		`- **Base:** \`${baseSha}\``,
		`- **Command:** \`${testCommand.join(' ')}\``,
	];
	if (testBranch) {
		sections.push(`- **Branch:** \`${testBranch}\` @ \`${branchSha}\` (\`${testFile}\`)`);
	} else {
		sections.push(`- **File:** \`${testFile}\``);
	}
	if (testSource !== null) {
		const src = testSource.trimEnd();
		const fence = backtickFence(src);
		const lang = LANG_BY_EXT[extname(testFile).toLowerCase()] ?? '';
		sections.push('', `${fence}${lang}`, src, fence);
	}
	const bounded = boundOutput(output);
	const outFence = backtickFence(bounded);
	sections.push(
		'',
		'## Observed failure',
		'',
		`Exited with status \`${exitCode}\`:`,
		'',
		`${outFence}text`,
		bounded,
		outFence,
		'',
		`_Filed by sweep defect mode (verified failing on \`${baseSha}\`)._`
	);
	return `${sections.join('\n')}\n`;
}

function isInsideDir(base, target) {
	const rel = relative(base, target).replaceAll('\\', '/');
	return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function joinRaw(base, rel) {
	if (isAbsolute(rel)) return rel;
	return base.endsWith(sep) || base.endsWith('/') ? `${base}${rel}` : `${base}${sep}${rel}`;
}

function resolveRepoTestFile(root, testFile) {
	if (testFile.includes('\0')) {
		throw new DefectFilingError(
			`Refusing to file: invalid --test-file ${JSON.stringify(testFile)}.`
		);
	}
	let realRoot;
	try {
		realRoot = physicalPath(root);
	} catch {
		throw new DefectFilingError(`Refusing to file: repository root "${root}" does not exist.`);
	}

	const rawTestFile = joinRaw(root, testFile);

	// Resolve via OS before any lexical path.resolve so symlink/.. cannot bypass containment.
	let realTestFile;
	try {
		realTestFile = physicalPath(rawTestFile);
	} catch (err) {
		if (err?.code === READINGS_DIFFER) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" must be inside the repository and name one file: through its links it reaches a different file than \`..\` read by name.`
			);
		}
		let lstat = null;
		try {
			lstat = lstatSync(rawTestFile);
		} catch {
			// Target itself does not exist; inspect existing prefixes below.
		}
		if (lstat?.isSymbolicLink()) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" is a dangling symlink.`
			);
		}
		if (!isAbsolute(testFile)) {
			const parts = testFile.split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
			let current = root;
			for (const part of parts) {
				current = joinRaw(current, part);
				try {
					const realCurrent = physicalPath(current);
					if (realCurrent !== realRoot && !isInsideDir(realRoot, realCurrent)) {
						throw new DefectFilingError(
							`Refusing to file: --test-file "${testFile}" escapes the repository via symlink or traversal.`
						);
					}
				} catch (err) {
					if (err instanceof DefectFilingError) throw err;
					break;
				}
			}
		}
		const absTestFile = resolve(root, testFile);
		if (!isInsideDir(root, absTestFile) && !isInsideDir(realRoot, absTestFile)) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" must be inside the repository.`
			);
		}
		throw new DefectFilingError(`Refusing to file: --test-file "${testFile}" does not exist.`);
	}

	if (!isInsideDir(realRoot, realTestFile)) {
		throw new DefectFilingError(
			`Refusing to file: --test-file "${testFile}" must be inside the repository.`
		);
	}

	let stat;
	try {
		stat = statSync(realTestFile);
	} catch {
		throw new DefectFilingError(`Refusing to file: --test-file "${testFile}" is not readable.`);
	}
	if (!stat.isFile()) {
		throw new DefectFilingError(
			`Refusing to file: --test-file "${testFile}" must be a regular file.`
		);
	}

	const relPosix = relative(realRoot, realTestFile).replaceAll('\\', '/');
	return { realRoot, realTestFile, relPosix };
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);
const PYTHONS = new Set(['python', 'python3', 'py']);
/**
 * Programs that start the command after them. `value` lists the options that take the next
 * argument (single letters may end a cluster such as `-iu X`); `chdir` the options that run the
 * command elsewhere, and `split` those that make a new command line out of one argument, both
 * refused; `operands` the arguments the wrapper reads before the command (timeout's duration).
 */
const WRAPPERS = new Map([
	['env', { value: ['u', '--unset'], chdir: ['C', '--chdir'], split: ['S', '--split-string'] }],
	['timeout', { value: ['s', 'k', '--signal', '--kill-after'], operands: 1 }],
	['nice', { value: ['n', '--adjustment'] }],
	['nohup', {}],
	['time', { value: ['f', 'o', '--format', '--output'] }],
	['command', {}],
	['wsl', { value: ['d', 'u', '--distribution', '--user', '--shell-type'], chdir: ['--cd'] }],
]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/**
 * A variable that makes a shell, the loader or an interpreter run other code first, or makes
 * the command name another program: an assignment of one runs code besides the test.
 */
const CODE_ENV =
	/^(?:BASH_ENV|ENV|ZDOTDIR|PATH|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|BASH_FUNC_[^=]*|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE_OPTIONS|NODE_PATH|PYTHON[A-Z0-9_]*|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB)=/;
/** Inherited variables of `CODE_ENV` the test command must not see: each sources a file first. */
const STARTUP_VARIABLES = ['BASH_ENV', 'ENV', 'ZDOTDIR'];
/** A `..` path segment, alone or after a separator or `=` (`--setup=../x`), not `a..b` or `...`. */
const PARENT_SEGMENT = /(?:^|[\\/=])\.\.(?:[\\/]|$)/;
/** A root-relative POSIX path such as `/Users/x/a.test.mjs`, which MSYS bash reads under its own root. */
const ROOT_RELATIVE = /^(?:--?[^=\s]+=)?[\\/](?![\\/])[^\\/]*[\\/]/;
/** A path that starts at the root of the current drive on Windows: `/run.sh` or `\run.sh`. */
const DRIVE_ROOT_RELATIVE = /^[\\/](?![\\/])/;

function binaryName(arg) {
	return basename(arg ?? '')
		.replace(/\.(?:exe|cmd|bat)$/i, '')
		.toLowerCase();
}

/**
 * The program a command runs, past wrappers such as `env`, `timeout` and `wsl` and their
 * options, with the index of its first argument. `refused` names a wrapper option that hides
 * the program or runs it elsewhere.
 */
function commandBinary(testCommand) {
	let idx = 0;
	let bin = binaryName(testCommand[0]);
	while (WRAPPERS.has(bin)) {
		const { value = [], chdir = [], split = [], operands: wanted = 0 } = WRAPPERS.get(bin);
		let operands = wanted;
		let optionsDone = false;
		idx++;
		while (idx < testCommand.length) {
			const arg = testCommand[idx];
			if (!optionsDone && arg === '--') {
				optionsDone = true;
				idx++;
				continue;
			}
			if (!optionsDone && arg.startsWith('--')) {
				const name = arg.split('=')[0];
				if (chdir.includes(name) || split.includes(name)) return { bin, refused: arg };
				idx += value.includes(name) && !arg.includes('=') ? 2 : 1;
				continue;
			}
			if (!optionsDone && /^-[^-]/.test(arg)) {
				// A cluster: each letter is an option, and one that takes a value takes the rest
				// of the cluster, or the next argument when it ends the cluster.
				let skip = 1;
				for (let at = 1; at < arg.length; at++) {
					const letter = arg[at];
					if (chdir.includes(letter) || split.includes(letter)) return { bin, refused: arg };
					if (value.includes(letter)) {
						if (at === arg.length - 1) skip = 2;
						break;
					}
				}
				idx += skip;
				continue;
			}
			if (bin === 'env' && ENV_ASSIGNMENT.test(arg)) {
				idx++;
				continue;
			}
			if (operands > 0) {
				operands--;
				idx++;
				continue;
			}
			break;
		}
		bin = binaryName(testCommand[idx]);
	}
	return { bin, argStart: idx + 1 };
}

/**
 * How a shell reads its command line: the script it runs (its first argument that is not an
 * option, or the one after `--`), whether an option evaluates an argument (`-c`, alone or in a
 * cluster such as `-ec`), and `refused` for an option that reads commands from elsewhere first:
 * stdin (`-s`, `-`), an interactive or login shell's startup files (`-i`, `-l`, `--login`, ksh's
 * `-E`) or a named one (`--rcfile`, `--init-file`). `-o` and `-O` take the next argument. Arguments after
 * the script are the script's own.
 */
function shellCommandLine(testCommand, argStart, bin) {
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') return { script: testCommand[i + 1] ?? null };
		if (arg === '-') return { refused: arg };
		if (arg.startsWith('--')) {
			if (/^--(?:rcfile|init-file|login)(?:=|$)/.test(arg)) return { refused: arg };
			continue;
		}
		if (/^[-+][A-Za-z]+$/.test(arg)) {
			const letters = arg.slice(1);
			if (arg[0] === '-' && letters.includes('c')) return { inline: true };
			if (arg[0] === '-' && /[sil]/.test(letters)) return { refused: arg };
			// ksh's `-E` reads `$HOME/.kshrc` (bash's `-E` only traces errors).
			if (arg[0] === '-' && /ksh$/.test(bin) && letters.includes('E')) return { refused: arg };
			i += (letters.match(/[oO]/g) ?? []).length;
			continue;
		}
		return { script: arg };
	}
	return { script: null };
}

function usesInlineEvalFlag(testCommand) {
	const { bin, argStart } = commandBinary(testCommand);
	if (SHELLS.has(bin)) return Boolean(shellCommandLine(testCommand, argStart, bin).inline);
	const flags = INLINE_EVAL_FLAGS.get(bin);
	if (!flags) return false;
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') break;
		if (PYTHONS.has(bin) && /^-[A-Za-z]/.test(arg)) {
			// Python's letters in order: `-c` (alone or in a cluster such as `-Bc`) evaluates its
			// argument; `-m <module>` hands the rest to the module, whose `-c` is its own; `-W` and
			// `-X` take the rest of the cluster, or the next argument, as their value.
			let module = false;
			for (let at = 1; at < arg.length; at++) {
				const letter = arg[at];
				// The rest of the argument after a character that is not a letter is a value
				// (`py -V:3.12-arm64`), never more options.
				if (!/[A-Za-z]/.test(letter)) break;
				if (letter === 'c') return true;
				if (letter === 'm') {
					module = true;
					break;
				}
				if (letter === 'W' || letter === 'X') {
					if (at === arg.length - 1) i++;
					break;
				}
			}
			if (module) break;
			continue;
		}
		const eq = arg.indexOf('=');
		const token = (eq > 0 ? arg.slice(0, eq) : arg).toLowerCase();
		if (flags.has(token)) return true;
	}
	return false;
}

/**
 * Why a test command cannot be shown to run the test file it names, or null. Each form can
 * run other code while one argument still resolves to the test file.
 */
export function commandRefusal(testCommand, { platform = process.platform } = {}) {
	const { bin, argStart, refused } = commandBinary(testCommand);
	if (refused) {
		return `\`${refused}\` runs the command from another directory or out of one argument; give the command as separate arguments, run from the repository root.`;
	}
	for (const arg of testCommand) {
		// zsh reads `$HOME/.zshenv`, and ksh `-E` `$HOME/.kshrc`, before the script.
		if (CODE_ENV.test(arg) || (/^HOME=/.test(arg) && /^(?:zsh|ksh|mksh)$/.test(bin))) {
			return `\`${arg.slice(0, arg.indexOf('='))}=\` can run code other than the test; leave it out.`;
		}
		if (PARENT_SEGMENT.test(arg)) {
			return `"${arg}" has a \`..\` segment, which a runner can read through a link to another file; name the path from the repository root.`;
		}
		if (platform === 'win32' && ROOT_RELATIVE.test(arg)) {
			return `"${arg}" is a root-relative path, which a POSIX runner on Windows reads under its own root; use a drive path or a path from the repository root.`;
		}
	}
	if (SHELLS.has(bin)) {
		const line = shellCommandLine(testCommand, argStart, bin);
		if (line.refused) {
			return `\`${line.refused}\` makes the shell read commands from somewhere besides the test file; run the test file as the shell's script.`;
		}
		if (platform === 'win32' && line.script && DRIVE_ROOT_RELATIVE.test(line.script)) {
			return `"${line.script}" is a root-relative path, which a POSIX runner on Windows reads under its own root; use a drive path or a path from the repository root.`;
		}
	}
	return null;
}

function effectiveBaseDirs(testCommand, root, realRoot) {
	const explicitDirs = [];
	for (let i = 1; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') break;
		let rawDir = null;
		if (DIR_FLAGS.has(arg) && i + 1 < testCommand.length) {
			rawDir = testCommand[i + 1];
			i++;
		} else {
			for (const flag of DIR_FLAGS) {
				if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
					rawDir = arg.slice(flag.length + 1);
					break;
				}
			}
		}
		if (!rawDir) continue;
		try {
			const raw = joinRaw(realRoot, rawDir);
			const resolved = physicalPath(raw);
			if (resolved === realRoot || isInsideDir(realRoot, resolved)) {
				// Keep the dir as named: a runner that changes into a link reads a later `..`
				// from the link's name on Windows, so the candidate is checked both ways.
				explicitDirs.push(raw);
			} else {
				return [];
			}
		} catch {
			return [];
		}
	}
	return explicitDirs.length > 0 ? [explicitDirs[explicitDirs.length - 1]] : [realRoot];
}

function stripTestSelector(raw) {
	const pytestIdx = raw.indexOf('::');
	const withoutPytest = pytestIdx > 0 ? raw.slice(0, pytestIdx) : raw;
	return withoutPytest.replace(/:\d+(?::\d+)?$/, '');
}

export function commandReferencesTestFile(
	testCommand,
	{ root, realRoot, realTestFile, relPosix, platform = process.platform }
) {
	if (commandRefusal(testCommand, { platform })) return false;
	if (usesInlineEvalFlag(testCommand)) return false;

	const { bin, argStart } = commandBinary(testCommand);
	if (bin === 'cargo' && extname(realTestFile).toLowerCase() === '.rs') {
		const stem = basename(realTestFile, '.rs');
		if (/(?:^|\/)tests\/[^/]+\.rs$/i.test(relPosix)) {
			for (let i = 1; i < testCommand.length; i++) {
				const arg = testCommand[i];
				if (arg === '--test' && testCommand[i + 1] === stem) return true;
				if (arg === `--test=${stem}`) return true;
			}
		}
	}

	const baseDirs = effectiveBaseDirs(testCommand, root, realRoot);

	const matchesCandidate = (raw) => {
		if (!raw || raw.includes('\0')) return false;
		const variants = [...new Set([raw, stripTestSelector(raw)])];
		for (const candidate of variants) {
			if (!candidate) continue;
			const targets = isAbsolute(candidate)
				? [candidate]
				: baseDirs.map((base) => joinRaw(base, candidate));
			for (const target of targets) {
				try {
					if (physicalPath(target) === realTestFile) return true;
				} catch {
					// Not a resolvable path from the effective working directory.
				}
			}
		}
		return false;
	};

	// A shell opens its script operand as written, from the repository root (a wrapper that
	// changes directory is refused), so that operand, and no other, must be the test file.
	if (SHELLS.has(bin)) {
		const { script } = shellCommandLine(testCommand, argStart, bin);
		if (!script || script.includes('\0')) return false;
		try {
			return physicalPath(isAbsolute(script) ? script : joinRaw(realRoot, script)) === realTestFile;
		} catch {
			return false;
		}
	}

	for (const arg of testCommand) {
		if (matchesCandidate(arg)) return true;
		if (arg.startsWith('--')) {
			const eq = arg.indexOf('=');
			if (eq > 2 && matchesCandidate(arg.slice(eq + 1))) return true;
		}
	}
	return false;
}

/**
 * Verify a failing test and file a GitHub bug issue (or return the verified payload under dryRun).
 * Throws `DefectFilingError` and never invokes `gh issue create` if any invariant fails.
 */
export function fileDefect(
	options,
	{ root = process.cwd(), exec = defaultExec, platform = process.platform } = {}
) {
	const title = typeof options.title === 'string' ? options.title.trim() : '';
	const summary = typeof options.summary === 'string' ? options.summary.trim() : '';
	const testName = typeof options.testName === 'string' ? options.testName.trim() : '';
	const testFile = typeof options.testFile === 'string' ? options.testFile.trim() : '';
	const testBranch = typeof options.testBranch === 'string' ? options.testBranch.trim() : '';
	const expectOutput = typeof options.expectOutput === 'string' ? options.expectOutput : undefined;
	const testCommand = Array.isArray(options.testCommand)
		? options.testCommand.filter((part) => typeof part === 'string' && part.length > 0)
		: [];

	if (!title) throw new DefectFilingError('Refusing to file: --title is required.');
	if (!summary) throw new DefectFilingError('Refusing to file: --summary is required.');
	if (!testName) {
		throw new DefectFilingError(
			'Refusing to file: --test-name is required to name the failing test.'
		);
	}
	if (!testFile) {
		throw new DefectFilingError(
			'Refusing to file: attach a failing test file via --test-file <path> (with optional --test-branch <branch>).'
		);
	}
	if (testCommand.length === 0) {
		throw new DefectFilingError(
			'Refusing to file: provide the failing test command after `--` so it can be verified failing.'
		);
	}

	const { realRoot, realTestFile, relPosix } = resolveRepoTestFile(root, testFile);
	const refusal = commandRefusal(testCommand, { platform });
	if (refusal) throw new DefectFilingError(`Refusing to file: ${refusal}`);
	const diskContent = readFileSync(realTestFile, 'utf8');
	if (!diskContent.trim()) {
		throw new DefectFilingError(`Refusing to file: --test-file "${testFile}" is empty.`);
	}

	if (
		!commandReferencesTestFile(testCommand, {
			root,
			realRoot,
			realTestFile,
			relPosix,
			platform,
		})
	) {
		throw new DefectFilingError(
			`Refusing to file: test command must reference --test-file "${relPosix}" so the attached test is what fails.`
		);
	}

	let testSource = null;
	let branchSha = null;
	if (testBranch) {
		if (testBranch.startsWith('-')) {
			throw new DefectFilingError(`Refusing to file: invalid --test-branch "${testBranch}".`);
		}
		const verifyBranch = exec(
			'git',
			['rev-parse', '--verify', '--end-of-options', `${testBranch}^{commit}`],
			{ cwd: root }
		);
		if (verifyBranch.error || verifyBranch.status !== 0 || !verifyBranch.stdout.trim()) {
			throw new DefectFilingError(
				`Refusing to file: --test-branch "${testBranch}" does not resolve to a commit.`
			);
		}
		branchSha = verifyBranch.stdout.trim();
		const kind = exec('git', ['cat-file', '-t', '--end-of-options', `${branchSha}:${relPosix}`], {
			cwd: root,
		});
		if (kind.error || kind.status !== 0 || kind.stdout.trim() !== 'blob') {
			throw new DefectFilingError(
				`Refusing to file: "${relPosix}" is not a committed file blob on branch "${testBranch}".`
			);
		}
		const blob = exec('git', ['cat-file', '-p', '--end-of-options', `${branchSha}:${relPosix}`], {
			cwd: root,
		});
		if (blob.error || blob.status !== 0 || !blob.stdout.trim()) {
			throw new DefectFilingError(
				`Refusing to file: committed test file "${relPosix}" on "${testBranch}" is empty or unreadable.`
			);
		}
		if (blob.stdout !== diskContent) {
			throw new DefectFilingError(
				`Refusing to file: "${relPosix}" on disk differs from committed blob on "${testBranch}". Commit the exact failing test first.`
			);
		}
		if (diskContent.length <= MAX_TEST_SOURCE_CHARS) testSource = diskContent;
	} else {
		if (diskContent.length > MAX_TEST_SOURCE_CHARS) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" is ${diskContent.length} chars (over ${MAX_TEST_SOURCE_CHARS}); commit it on a branch and pass --test-branch instead.`
			);
		}
		testSource = diskContent;
	}

	const labelsScript = join(realRoot, 'scripts', 'issue-labels.mjs');
	const hasLabelsScript = existsSync(labelsScript);
	const labels = normalizeLabels(options.labels, hasLabelsScript);
	if (hasLabelsScript) {
		const check = exec(process.execPath, [labelsScript, 'check', '--labels', labels.join(',')], {
			cwd: realRoot,
		});
		if (check.error || check.status !== 0) {
			const detail = (check.stderr || check.stdout || check.error?.message || '').trim();
			throw new DefectFilingError(
				`Refusing to file: labels (${labels.join(', ')}) failed scripts/issue-labels.mjs check: ${detail}`
			);
		}
	}

	const runResult = exec(testCommand[0], testCommand.slice(1), { cwd: realRoot });
	if (runResult.error || runResult.status === null) {
		const why = runResult.error
			? runResult.error.message
			: `terminated by signal ${runResult.signal}`;
		throw new DefectFilingError(
			`Refusing to file: test command could not run (${why}). A missing tool or crashed harness is not a failing test.`
		);
	}
	if (runResult.status === 0) {
		throw new DefectFilingError(
			'Refusing to file: test command passed (exit 0). Defect mode files an issue only with a failing test.'
		);
	}
	const combinedOutput = [runResult.stdout, runResult.stderr].filter(Boolean).join('\n').trim();
	if (!combinedOutput) {
		throw new DefectFilingError(
			`Refusing to file: test command exited ${runResult.status} with no diagnostic output.`
		);
	}
	const identifiesTest = combinedOutput.includes(testName);
	if (
		RUNNER_NON_EXEC_RE.test(combinedOutput) ||
		(!identifiesTest && GENERIC_MISSING_RE.test(combinedOutput))
	) {
		throw new DefectFilingError(
			'Refusing to file: test runner reported a missing file/module or zero tests executed instead of a failing test.'
		);
	}
	if (!identifiesTest) {
		throw new DefectFilingError(
			`Refusing to file: test output did not identify the named failing test "${testName}".`
		);
	}
	if (expectOutput !== undefined && !combinedOutput.includes(expectOutput)) {
		throw new DefectFilingError(
			`Refusing to file: failing test output did not contain expected text "${expectOutput}".`
		);
	}

	const headResult = exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: root });
	const baseSha =
		headResult.status === 0 && headResult.stdout.trim() ? headResult.stdout.trim() : 'HEAD';

	const body = buildIssueBody({
		summary,
		testName,
		testCommand,
		testFile: relPosix,
		testBranch,
		branchSha: branchSha ? branchSha.slice(0, 12) : null,
		testSource,
		baseSha,
		exitCode: runResult.status,
		output: combinedOutput,
	});

	if (options.dryRun) {
		return {
			filed: false,
			dryRun: true,
			title,
			labels,
			baseSha,
			testName,
			testExitCode: runResult.status,
			body,
		};
	}

	const ghArgs = [
		'issue',
		'create',
		'--title',
		title,
		'--body',
		body,
		...labels.flatMap((label) => ['--label', label]),
	];
	const created = exec('gh', ghArgs, { cwd: root });
	if (created.error || created.status !== 0) {
		const why = (
			created.stderr ||
			created.stdout ||
			created.error?.message ||
			'unknown error'
		).trim();
		throw new DefectFilingError(`gh issue create failed: ${why}`);
	}
	return {
		filed: true,
		dryRun: false,
		url: created.stdout.trim(),
		title,
		labels,
		baseSha,
		testName,
		testExitCode: runResult.status,
		body,
	};
}

export function main(args, root, exec = defaultExec) {
	const [command, ...rest] = args;
	const resolvedRoot =
		root ??
		(() => {
			const top = exec('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd() });
			if (top.status !== 0 || !top.stdout.trim()) {
				throw new DefectFilingError('Could not find git repository root.');
			}
			return top.stdout.trim();
		})();

	if (command === 'targets') {
		const { values } = parseArgs({
			args: rest,
			options: { area: { type: 'string' }, top: { type: 'string' }, json: { type: 'boolean' } },
		});
		const top = values.top === undefined ? 10 : Number(values.top);
		if (!Number.isInteger(top) || top < 1) {
			throw new DefectFilingError(`--top takes a positive whole number.\n${USAGE}`);
		}
		const configured = loadSettings(resolvedRoot);
		const paths = trackedFiles(resolvedRoot);
		const settings = withSeededSkillsExcluded(resolvedRoot, paths, configured);
		requireKnownArea(values.area, measuredAreas(paths, settings));
		const report = measureTargets(resolvedRoot, settings, values.area, paths);
		if (values.json) {
			return JSON.stringify({ ...report, hotspots: report.hotspots.slice(0, top) }, null, 2);
		}
		return formatTargets(report, top);
	}

	if (command === 'file') {
		const sepIndex = rest.indexOf('--');
		const flagArgs = sepIndex === -1 ? rest : rest.slice(0, sepIndex);
		const testCommand = sepIndex === -1 ? [] : rest.slice(sepIndex + 1);
		const { values } = parseArgs({
			args: flagArgs,
			options: {
				title: { type: 'string' },
				summary: { type: 'string' },
				'test-name': { type: 'string' },
				'test-file': { type: 'string' },
				'test-branch': { type: 'string' },
				labels: { type: 'string' },
				'expect-output': { type: 'string' },
				'dry-run': { type: 'boolean' },
				json: { type: 'boolean' },
			},
		});
		const result = fileDefect(
			{
				title: values.title,
				summary: values.summary,
				testName: values['test-name'],
				testFile: values['test-file'],
				testBranch: values['test-branch'],
				labels: values.labels,
				expectOutput: values['expect-output'],
				dryRun: Boolean(values['dry-run']),
				testCommand,
			},
			{ root: resolvedRoot, exec }
		);
		if (values.json) return JSON.stringify(result, null, 2);
		if (result.dryRun) {
			return `Verified failing test (exit ${result.testExitCode}) on ${result.baseSha}; dry-run would file "${result.title}" with labels [${result.labels.join(', ')}].`;
		}
		return `Filed ${result.url} (verified failing test "${result.testName}", exit ${result.testExitCode} on ${result.baseSha}).`;
	}

	throw new DefectFilingError(USAGE);
}

function isEntry() {
	try {
		return (
			Boolean(process.argv[1]) &&
			realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
}

if (isEntry()) {
	try {
		console.log(main(process.argv.slice(2)));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
