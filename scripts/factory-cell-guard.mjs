/**
 * What puts a factory cell's Bash on the read-only GitHub token, and the marker that makes a
 * worktree a cell. `factory-cell-hook.mjs` decides when each is written.
 */
import { spawnSync } from 'node:child_process';
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { shellSingleQuote } from './factory-cell-command.mjs';
import { makePrivateSessionDir } from './factory-cell-session.mjs';

/** What a cell's shell holds when it has no read-only token. It is not empty, because `gh` uses
 * the account's stored sign-in when `GH_TOKEN` is empty. */
const NO_TOKEN = 'factory-cell-has-no-read-only-token';
/** A cell's git configuration; `botcore_factory.cell_env` gives `factory-cell` the same. */
const CELL_GIT_CONFIG = [
	['credential.helper', ''],
	[
		'credential.https://github.com.helper',
		'!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
	],
	['http.https://github.com/.extraheader', ''],
	['url.https://github.com/.insteadOf', 'git@github.com:'],
	['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
];
/** The same for Windows, where Claude Code's PowerShell tool is not given a variable whose value
 * holds a slash: git stops when `GIT_CONFIG_COUNT` counts a key it was not given. */
const WINDOWS_CELL_GIT_CONFIG = [
	['credential.helper', ''],
	[
		'credential.helper',
		'!f() { test "$1" = get && grep -qxF host=github.com && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
	],
	['http.extraheader', ''],
];
const posix = (path) => shellSingleQuote(path.split(sep).join('/'));

/** The worktree's and account's own authorization headers, which git sends whatever the
 * credential helper says. A more specific URL wins, so each is reset by its own key. */
function headerResets(worktreeRoot) {
	const found = spawnSync(
		'git',
		['config', '--name-only', '--get-regexp', '^http\\.(.*\\.)?extraheader$'],
		{ cwd: worktreeRoot, encoding: 'utf8', windowsHide: true }
	);
	return [...new Set((found.stdout || '').split(/\r?\n/u).filter(Boolean))].map((key) => [key, '']);
}

/** An authorization header Windows cannot be told to reset (its key holds a slash), or none. */
export function unresettableHeader(worktreeRoot, platform = process.platform) {
	if (platform !== 'win32') return null;
	return headerResets(worktreeRoot).find(([key]) => key.includes('/'))?.[0] ?? null;
}

/** `export NAME='value'` lines for everything but the token. Claude Code gives its PowerShell tool
 * an env file's variables only when every line is a plain assignment, so these stay plain. */
function plainExports(worktreeRoot, platform = process.platform) {
	const config =
		platform === 'win32'
			? WINDOWS_CELL_GIT_CONFIG
			: [...CELL_GIT_CONFIG, ...headerResets(worktreeRoot)];
	return Object.entries({
		GH_HOST: '',
		GH_ENTERPRISE_TOKEN: '',
		GITHUB_ENTERPRISE_TOKEN: '',
		GH_TOKEN: NO_TOKEN,
		GITHUB_TOKEN: NO_TOKEN,
		FACTORY_CELL: '1',
		...Object.fromEntries(
			config.flatMap(([key, value], index) => [
				[`GIT_CONFIG_KEY_${index}`, key],
				[`GIT_CONFIG_VALUE_${index}`, value],
			])
		),
		GIT_CONFIG_COUNT: config.length,
		GIT_SSH_COMMAND: 'false',
		GIT_ASKPASS: '',
		GIT_TERMINAL_PROMPT: '0',
	}).map(([name, value]) => `export ${name}=${shellSingleQuote(value)}`);
}

/** Write `content` to a file that only this user can change, never through a symlink. */
function writeOwnFile(path, content, flag) {
	const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | flag | (fsConstants.O_NOFOLLOW ?? 0);
	const fd = openSync(path, flags, 0o600);
	try {
		const info = fstatSync(fd);
		const ours = typeof process.getuid !== 'function' || info.uid === process.getuid();
		if (!info.isFile() || !ours || (process.platform !== 'win32' && info.mode & 0o022)) {
			throw new Error(`${path} can be changed by another user`);
		}
		writeSync(fd, content);
	} finally {
		closeSync(fd);
	}
}

/**
 * For a session that is a cell when it starts: take every inherited GitHub credential out of its
 * shell. The caller then adds the read-only token, when there is one.
 */
export function installCellExports(envFile, worktreeRoot, platform = process.platform) {
	if (!envFile || !worktreeRoot) return false;
	try {
		writeOwnFile(
			envFile,
			`${plainExports(worktreeRoot, platform).join('\n')}\n`,
			fsConstants.O_APPEND
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * For a session that is not a cell yet: one line for `CLAUDE_ENV_FILE`, which every Bash command
 * runs first and which does nothing until the worktree has its marker. From then on, for the rest
 * of the session (`<base>.cell`, so `git clean -x` cannot end it), it sources `<base>.sh`. That
 * script reads the token file each time, so neither file holds a secret. Not on Windows, where the
 * condition would cost the session's PowerShell tool the env file's other variables; a cell there
 * is stopped at its first prompt, and is a marked one when its session starts again.
 */
export function installFirstSessionGuard(
	envFile,
	worktreeRoot,
	{ base, tokenPath, platform = process.platform }
) {
	if (!envFile || !worktreeRoot || !base || platform === 'win32') return false;
	const token = posix(tokenPath);
	const script = [
		'case $- in *x*) set +x ;; esac',
		`: >| ${posix(`${base}.cell`)}`,
		...plainExports(worktreeRoot),
		'if [ -n "$FACTORY_CELL_READ_ONLY_TOKEN" ]; then',
		'GH_TOKEN="$FACTORY_CELL_READ_ONLY_TOKEN"',
		`elif [ -f ${token} ] && [ ! -L ${token} ] && [ -O ${token} ] && [ -s ${token} ]; then`,
		`GH_TOKEN="$(tr -d '\\r\\n' < ${token})"`,
		'fi',
		`[ -n "$GH_TOKEN" ] || GH_TOKEN='${NO_TOKEN}'`,
		'GITHUB_TOKEN="$GH_TOKEN"',
		'',
	].join('\n');
	const marker = posix(join(worktreeRoot, '.factory', 'cell.json'));
	// A cleared temporary folder takes the script with it: run nothing on the inherited credential.
	const refused =
		'{ echo "This factory cell lost its GitHub token guard: start its session again." >&2; exit 126; }';
	try {
		makePrivateSessionDir(dirname(base), platform);
		writeOwnFile(`${base}.sh`, script, fsConstants.O_TRUNC);
		writeOwnFile(
			envFile,
			`if [ -e ${marker} ] || [ -e ${posix(`${base}.cell`)} ]; then . ${posix(`${base}.sh`)} || ${refused}; fi\n`,
			fsConstants.O_APPEND
		);
		return true;
	} catch {
		return false;
	}
}

/** The account's netrc file that signs in to github.com, which git asks before any helper. */
export function netrcSignIn(home) {
	for (const name of ['.netrc', '_netrc']) {
		const path = join(home, name);
		try {
			if (/(?:^|\s)(?:machine\s+github\.com|default)(?:\s|$)/iu.test(readFileSync(path, 'utf8'))) {
				return path;
			}
		} catch {
			// No such file, or one git cannot read either.
		}
	}
	return null;
}

/** Write `.factory/cell.json` as `cell_env.write_cell_marker` does: never through a symlink. */
export function writeCellMarker(worktreeRoot, branch) {
	const dir = join(worktreeRoot, '.factory');
	mkdirSync(dir, { recursive: true });
	if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a regular directory`);
	const temp = join(dir, `.cell.json.${process.pid}.tmp`);
	writeFileSync(temp, `${JSON.stringify({ branch, readOnlyToken: true }, null, 2)}\n`, {
		flag: 'wx',
		mode: 0o600,
	});
	renameSync(temp, join(dir, 'cell.json'));
}
