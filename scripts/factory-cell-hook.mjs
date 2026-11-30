#!/usr/bin/env node
/**
 * Factory cell hooks for Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`).
 *
 * Interactive sessions are unaffected until G5. Inside a factory cell (detected via
 * `FACTORY_CELL` / `FACTORY_CELL_BRANCH`, `<worktree>/.factory/cell.json`, or the active cell
 * list in `botcore-factory`'s `state.json`), this hook:
 * - Enforces a cooperative G1 shell denylist via `scripts/factory-cell-command.mjs` (which imports
 *   `DOOR_PATTERNS` directly from `scripts/check-process.mjs`), covering both Bash and PowerShell.
 * - Requires verified read-only token provenance before allowing `gh` reads: matching process
 *   `GH_TOKEN`/`GITHUB_TOKEN` (for Codex, PowerShell, or launched cells) or a validated
 *   `SessionStart` injection record bound to `session_id` + worktree + token hash (for Claude Bash).
 * - Refuses Write/Edit tool changes to `.claude/settings.json`, `.codex/hooks.json`,
 *   `scripts/factory-cell-*`, and `.factory/cell.json` via `guard-edit` (ancestor-canonicalized,
 *   case-insensitive on macOS/Windows, fail-closed on malformed input).
 * - On Claude Code `SessionStart`, validates source and destination descriptors (`O_NOFOLLOW`,
 *   `0600`/owner on POSIX, private ACL on Windows) before writing `GH_TOKEN` to `CLAUDE_ENV_FILE`.
 *
 * Usage:
 *   node scripts/factory-cell-hook.mjs claude
 *   node scripts/factory-cell-hook.mjs codex
 *   node scripts/factory-cell-hook.mjs guard-edit
 *   node scripts/factory-cell-hook.mjs session-start
 *   node scripts/factory-cell-hook.mjs codex-session-start
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCellCommand, shellSingleQuote } from './factory-cell-command.mjs';

export { evaluateCellCommand };

const DEFAULT_READ_ONLY_TOKEN_PARTS = ['.config', 'factory-gateway', 'read-only.token'];
const ACTIVE_CELL_EXCLUDED_STATES = new Set(['merged', 'dropped']);
const SHELL_TOOL_NAMES = new Set([
	'Bash',
	'bash',
	'PowerShell',
	'powershell',
	'pwsh',
	'shell',
	'exec_command',
]);
const POWERSHELL_TOOL_NAMES = new Set(['PowerShell', 'powershell', 'pwsh']);
const EDIT_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PROTECTED_GUARDRAIL_PATHS = new Set([
	'.claude/settings.json',
	'.claude/settings.local.json',
	'.codex/hooks.json',
	'scripts/factory-cell-hook.mjs',
	'scripts/factory-cell-command.mjs',
	'.factory/cell.json',
]);

function canonicalPath(target) {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/**
 * Canonicalize a path even when its leaf (or intermediate directories) do not exist yet,
 * by resolving the nearest existing ancestor through `realpathSync` and rejoining remaining parts.
 */
function canonicalizeWithNonexistent(target) {
	let current = resolve(target);
	const trailing = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		trailing.unshift(basename(current));
		current = parent;
	}
	const base = canonicalPath(current);
	return trailing.length > 0 ? join(base, ...trailing) : base;
}

/** Walk upward from `startDir` to find the enclosing git worktree root (`.git` file or dir). */
export function findWorktreeRoot(startDir) {
	if (!startDir) return null;
	let current = resolve(startDir);
	while (true) {
		if (existsSync(join(current, '.git'))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function resolveGitDirs(worktreeRoot) {
	const dotGit = join(worktreeRoot, '.git');
	try {
		const stat = statSync(dotGit);
		if (stat.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
		if (!stat.isFile()) return null;
		const content = readFileSync(dotGit, 'utf8');
		const match = content.match(/^gitdir:\s*(.+)$/mu);
		if (!match) return null;
		const gitDir = resolve(worktreeRoot, match[1].trim());
		const commonFile = join(gitDir, 'commondir');
		let commonDir = gitDir;
		if (existsSync(commonFile)) {
			const rel = readFileSync(commonFile, 'utf8').trim();
			if (rel) commonDir = resolve(gitDir, rel);
		}
		return { gitDir, commonDir };
	} catch {
		return null;
	}
}

function readCurrentBranch(gitDir) {
	try {
		const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
		const prefix = 'ref: refs/heads/';
		return head.startsWith(prefix) ? head.slice(prefix.length) : null;
	} catch {
		return null;
	}
}

function readOriginRepo(commonDir) {
	try {
		const config = readFileSync(join(commonDir, 'config'), 'utf8');
		const section = config.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/u);
		if (!section) return null;
		const urlMatch = section[1].match(/^\s*url\s*=\s*(.+)$/mu);
		if (!urlMatch) return null;
		const repoMatch = urlMatch[1]
			.trim()
			.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/iu);
		return repoMatch ? repoMatch[1] : null;
	} catch {
		return null;
	}
}

/** Compute `botcore-factory`'s default data directory, matching `botcore_factory.state.default_base`. */
export function factoryDataDir(env = process.env, platform = process.platform, home = homedir()) {
	if (env.BOTCORE_FACTORY_DATA_DIR?.trim()) return resolve(env.BOTCORE_FACTORY_DATA_DIR.trim());
	if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'botcore-factory');
	if (platform === 'win32') {
		return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'botcore-factory');
	}
	return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'botcore-factory');
}

/** Default path for the cell read-only GitHub token file. */
export function defaultReadOnlyTokenPath(env = process.env, home = homedir()) {
	if (env.FACTORY_CELL_READ_ONLY_TOKEN_FILE?.trim()) {
		return resolve(env.FACTORY_CELL_READ_ONLY_TOKEN_FILE.trim());
	}
	return join(home, ...DEFAULT_READ_ONLY_TOKEN_PARTS);
}

/**
 * Parse Windows `icacls` output and verify only the exact current user (`domain\user` when
 * `domain` is known, never a different domain sharing the short name), SYSTEM, and Administrators
 * hold access entries.
 */
export function isWindowsAclPrivate(icaclsStdout, { username, domain, filePath } = {}) {
	const allowed = new Set(['nt authority\\system', 'builtin\\administrators']);
	if (username) {
		const u = username.toLowerCase();
		if (domain) {
			allowed.add(`${domain.toLowerCase()}\\${u}`);
			allowed.add(u);
		} else {
			allowed.add(u);
		}
	}
	const lines = String(icaclsStdout || '')
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter((l) => l && !/^Successfully processed/iu.test(l));
	let seenPrincipal = false;
	for (let idx = 0; idx < lines.length; idx++) {
		let line = lines[idx];
		if (idx === 0) {
			if (filePath && line.toLowerCase().startsWith(filePath.toLowerCase())) {
				line = line.slice(filePath.length).trim();
			} else {
				line = line.replace(/^(?:[A-Za-z]:\\|\\\\)[^\s]+\s+/u, '');
			}
		}
		const match = line.match(/^([^:]+):\([^)]*\)/u);
		if (!match) continue;
		seenPrincipal = true;
		const principal = match[1].trim().toLowerCase();
		if (!allowed.has(principal)) {
			return { ok: false, principal: match[1].trim() };
		}
	}
	if (!seenPrincipal) return { ok: false, principal: 'unreadable ACL' };
	return { ok: true };
}

function checkWindowsPrivatePath(filePath, env = process.env, run = spawnSync) {
	try {
		const lst = lstatSync(filePath);
		if (lst.isSymbolicLink()) {
			return {
				ok: false,
				error: `${filePath} must be a regular file, not a symlink/reparse point.`,
			};
		}
	} catch (error) {
		if (error?.code !== 'ENOENT') {
			return { ok: false, error: `Cannot inspect ${filePath} (${error?.code || error?.message}).` };
		}
		return { ok: false, error: `${filePath} not found.` };
	}
	const res = run('icacls', [filePath], { encoding: 'utf8', windowsHide: true });
	if (res.status !== 0) {
		return { ok: false, error: `Cannot verify Windows ACL on ${filePath}.` };
	}
	const verdict = isWindowsAclPrivate(res.stdout, {
		username: env.USERNAME,
		domain: env.USERDOMAIN,
		filePath,
	});
	if (!verdict.ok) {
		return {
			ok: false,
			error: `${filePath} is not private on Windows (accessible by ${verdict.principal}); grant access only to the current user, SYSTEM, and Administrators.`,
		};
	}
	return { ok: true };
}

function lockWindowsNewFileAcl(filePath, env = process.env, run = spawnSync) {
	const userPrincipal =
		env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME;
	if (!userPrincipal) {
		return { ok: false, error: 'Cannot determine Windows user principal for private ACL.' };
	}
	const res = run(
		'icacls',
		[
			filePath,
			'/inheritance:r',
			'/grant:r',
			`${userPrincipal}:(F)`,
			'*S-1-5-18:(F)',
			'*S-1-5-32-544:(F)',
		],
		{ encoding: 'utf8', windowsHide: true }
	);
	if (res.status !== 0) {
		return { ok: false, error: `Failed to apply private Windows ACL on ${filePath}.` };
	}
	return { ok: true };
}

/**
 * Detect whether the current hook invocation is inside a factory cell.
 * Interactive sessions return `{ isCell: false, reason: 'interactive', ... }` and are unaffected.
 */
export function detectCellContext({
	cwd,
	env = process.env,
	platform = process.platform,
	home = homedir(),
} = {}) {
	const worktreeRoot = findWorktreeRoot(cwd || env.CLAUDE_PROJECT_DIR || process.cwd());
	const gitDirs = worktreeRoot ? resolveGitDirs(worktreeRoot) : null;
	const branch = gitDirs ? readCurrentBranch(gitDirs.gitDir) : null;

	const envFlag = (env.FACTORY_CELL || '').trim().toLowerCase();
	const envBranch = (env.FACTORY_CELL_BRANCH || '').trim();
	if (envFlag === '1' || envFlag === 'true' || envFlag === 'yes' || envBranch) {
		return { isCell: true, reason: 'env', branch: envBranch || branch, worktreeRoot };
	}

	if (worktreeRoot) {
		const markerFile = join(worktreeRoot, '.factory', 'cell.json');
		if (existsSync(markerFile)) {
			let markerBranch = branch;
			try {
				const parsed = JSON.parse(readFileSync(markerFile, 'utf8'));
				if (typeof parsed?.branch === 'string' && parsed.branch.trim()) {
					markerBranch = parsed.branch.trim();
				}
			} catch {
				// A malformed marker in a cell worktree still marks the worktree as a cell.
			}
			return { isCell: true, reason: 'marker', branch: markerBranch, worktreeRoot };
		}
	}

	const repo = env.FACTORY_REPO?.trim() || (gitDirs ? readOriginRepo(gitDirs.commonDir) : null);
	if (repo && (branch || worktreeRoot)) {
		const repoKey = repo.replace('/', '--').toLowerCase();
		const statePath = join(factoryDataDir(env, platform, home), repoKey, 'state.json');
		if (existsSync(statePath)) {
			try {
				const state = JSON.parse(readFileSync(statePath, 'utf8'));
				const cells = Array.isArray(state?.cells) ? state.cells : [];
				const canonicalWorktree = worktreeRoot ? canonicalPath(worktreeRoot) : null;
				for (const cell of cells) {
					if (!cell || typeof cell !== 'object') continue;
					if (ACTIVE_CELL_EXCLUDED_STATES.has(cell.state)) continue;
					const branchMatches = Boolean(branch && cell.branch === branch);
					const worktreeMatches = Boolean(
						canonicalWorktree &&
							typeof cell.worktree === 'string' &&
							cell.worktree.trim() &&
							canonicalPath(cell.worktree) === canonicalWorktree
					);
					if (branchMatches || worktreeMatches) {
						return {
							isCell: true,
							reason: 'lane-state',
							branch: cell.branch || branch,
							worktreeRoot,
						};
					}
				}
			} catch {
				// Unreadable state file: fall through unless another signal matched.
			}
		}
	}

	return { isCell: false, reason: 'interactive', branch, worktreeRoot };
}

/**
 * Load the cell's read-only GitHub token from `FACTORY_CELL_READ_ONLY_TOKEN` or a private file.
 * Verifies owner-only permissions on POSIX (single open fd, `O_NOFOLLOW`) and ACL/reparse-point
 * privacy on Windows. Never echoes the token.
 */
export function loadReadOnlyToken({
	env = process.env,
	home = homedir(),
	platform = process.platform,
	run = spawnSync,
} = {}) {
	const inline = env.FACTORY_CELL_READ_ONLY_TOKEN;
	if (typeof inline === 'string' && inline.trim()) {
		const value = inline.trim();
		if (/[\r\n\0]/u.test(value)) {
			return {
				ok: false,
				error:
					'FACTORY_CELL_READ_ONLY_TOKEN must be a single-line token without control characters.',
			};
		}
		return { ok: true, token: value, source: 'env' };
	}

	const tokenPath = defaultReadOnlyTokenPath(env, home);
	if (platform === 'win32') {
		const aclCheck = checkWindowsPrivatePath(tokenPath, env, run);
		if (!aclCheck.ok) return aclCheck;
	}
	let fd = -1;
	try {
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(tokenPath, flags);
		const info = fstatSync(fd);
		if (!info.isFile()) {
			return { ok: false, error: `${tokenPath} is not a regular file.` };
		}
		if (platform !== 'win32') {
			if ((info.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `${tokenPath} is readable by group or others; run chmod 600 on it.`,
				};
			}
			if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
				return {
					ok: false,
					error: `${tokenPath} is owned by another user; make it owned by the cell user.`,
				};
			}
		}
		const raw = readFileSync(fd, 'utf8').replace(/\r?\n$/u, '');
		if (!raw.trim()) {
			return { ok: false, error: `${tokenPath} is empty.` };
		}
		if (/[\r\n\0]/u.test(raw)) {
			return { ok: false, error: `${tokenPath} must contain a single-line token.` };
		}
		return { ok: true, token: raw.trim(), source: tokenPath };
	} catch (error) {
		const code = error?.code;
		if (code === 'ENOENT') {
			return { ok: false, error: `Read-only token file not found at ${tokenPath}.` };
		}
		if (code === 'ELOOP') {
			return { ok: false, error: `${tokenPath} must be a regular file, not a symlink.` };
		}
		return {
			ok: false,
			error: `Cannot read ${tokenPath} (${code || error?.message || 'unknown error'}).`,
		};
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

/**
 * Append secret lines to `CLAUDE_ENV_FILE` through one validated open descriptor:
 * refuses symlinks (`O_NOFOLLOW`), non-regular files, wrong owner, and group/world-accessible
 * pre-existing files (plus Windows private ACL enforcement on both new and existing files) before
 * writing any secret bytes.
 */
export function appendPrivateEnvFile(
	envFilePath,
	content,
	{ env = process.env, platform = process.platform, run = spawnSync } = {}
) {
	const existed = existsSync(envFilePath);
	if (platform === 'win32') {
		// On Windows, verify privacy BEFORE creating/opening: an existing file must already have a
		// private ACL, and a newly created file requires a private parent directory so no other
		// principal can open a read handle against an inherited ACL during creation.
		const preCheckPath = existed ? envFilePath : dirname(envFilePath);
		const aclCheck = checkWindowsPrivatePath(preCheckPath, env, run);
		if (!aclCheck.ok) return aclCheck;
	}
	let fd = -1;
	try {
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_APPEND |
			(fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(envFilePath, flags, 0o600);
		const info = fstatSync(fd);
		if (!info.isFile()) {
			return { ok: false, error: `${envFilePath} is not a regular file.` };
		}
		if (platform === 'win32') {
			if (!existed) {
				const locked = lockWindowsNewFileAcl(envFilePath, env, run);
				if (!locked.ok) return locked;
			}
			const verified = checkWindowsPrivatePath(envFilePath, env, run);
			if (!verified.ok) return verified;
		} else {
			if ((info.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `${envFilePath} is readable by group or others; refusing to write secret.`,
				};
			}
			if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
				return {
					ok: false,
					error: `${envFilePath} is owned by another user; refusing to write secret.`,
				};
			}
		}
		writeSync(fd, content, null, 'utf8');
		return { ok: true };
	} catch (error) {
		const code = error?.code;
		if (code === 'ELOOP') {
			return { ok: false, error: `${envFilePath} is a symlink; refusing to write secret.` };
		}
		return {
			ok: false,
			error: `Cannot write ${envFilePath} (${code || error?.message || 'unknown error'}).`,
		};
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function sha256Hex(value) {
	return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function sessionProofDir(env = process.env) {
	return env.FACTORY_CELL_SESSION_DIR?.trim()
		? resolve(env.FACTORY_CELL_SESSION_DIR.trim())
		: join(tmpdir(), 'afd-factory-cell-sessions');
}

function sessionProofPath(sessionId, worktreeRoot, env = process.env) {
	if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) return null;
	const scope = worktreeRoot ? canonicalPath(worktreeRoot) : '';
	const key = sha256Hex(`${sessionId.trim()}\0${scope}`);
	return join(sessionProofDir(env), `${key}.json`);
}

function sessionRevokedPath(sessionId, worktreeRoot, env = process.env) {
	const path = sessionProofPath(sessionId, worktreeRoot, env);
	return path ? `${path.slice(0, -'.json'.length)}.revoked` : null;
}

export function clearSessionInjection(sessionId, worktreeRoot, { env = process.env } = {}) {
	const path = sessionProofPath(sessionId, worktreeRoot, env);
	const revokedPath = sessionRevokedPath(sessionId, worktreeRoot, env);
	if (!path) return { ok: true };
	try {
		unlinkSync(path);
		return { ok: true };
	} catch (error) {
		if (error?.code === 'ENOENT') return { ok: true };
		// Unlink failed (e.g., EACCES/EBUSY/EPERM on immutable file): try overwriting the proof file.
		let fd = -1;
		try {
			const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
			fd = openSync(path, flags, 0o600);
			const info = fstatSync(fd);
			if (info.isFile()) {
				writeSync(fd, '{"tokenHash":null,"revoked":true}\n', null, 'utf8');
				return { ok: true };
			}
		} catch {
			// Proof file itself is immutable or unwritable: fall through to sibling tombstone.
		} finally {
			if (fd >= 0) {
				try {
					closeSync(fd);
				} catch {
					// Ignore close errors.
				}
			}
		}
		// Fallback for immutable (e.g., macOS `uchg`) proof files retaining mode 0600 in a 0700 dir:
		// write a sibling `.revoked` tombstone that `hasValidSessionInjection` checks before reading.
		if (revokedPath) {
			let rfd = -1;
			try {
				const rflags =
					fsConstants.O_WRONLY |
					fsConstants.O_CREAT |
					fsConstants.O_TRUNC |
					(fsConstants.O_NOFOLLOW ?? 0);
				rfd = openSync(revokedPath, rflags, 0o600);
				const rinfo = fstatSync(rfd);
				if (rinfo.isFile()) {
					writeSync(rfd, '{"revoked":true}\n', null, 'utf8');
					return { ok: true };
				}
			} catch {
				// Both proof mutation and sibling tombstone failed.
			} finally {
				if (rfd >= 0) {
					try {
						closeSync(rfd);
					} catch {
						// Ignore close errors.
					}
				}
			}
		}
		return {
			ok: false,
			error: `Cannot invalidate prior session proof (${error?.code || error?.message || 'unknown error'}).`,
		};
	}
}

function recordSessionInjection(
	sessionId,
	worktreeRoot,
	token,
	{ env = process.env, platform = process.platform } = {}
) {
	const path = sessionProofPath(sessionId, worktreeRoot, env);
	const revokedPath = sessionRevokedPath(sessionId, worktreeRoot, env);
	if (!path) return;
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (platform !== 'win32') {
		try {
			chmodSync(dir, 0o700);
		} catch {
			// Best-effort tighten on pre-existing dir; verified on read below.
		}
	}
	if (revokedPath) {
		try {
			unlinkSync(revokedPath);
		} catch (error) {
			if (error?.code !== 'ENOENT') return;
		}
	}
	const payload = JSON.stringify({ tokenHash: sha256Hex(token) });
	let fd = -1;
	try {
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_TRUNC |
			(fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(path, flags, 0o600);
		const info = fstatSync(fd);
		if (info.isFile() && (platform === 'win32' || (info.mode & 0o077) === 0)) {
			writeSync(fd, `${payload}\n`, null, 'utf8');
		}
	} catch {
		// If proof cannot be recorded, PreToolUse will fail closed until fixed.
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function hasValidSessionInjection(
	sessionId,
	worktreeRoot,
	token,
	{ env = process.env, platform = process.platform } = {}
) {
	const path = sessionProofPath(sessionId, worktreeRoot, env);
	const revokedPath = sessionRevokedPath(sessionId, worktreeRoot, env);
	if (!path) return false;
	if (revokedPath && existsSync(revokedPath)) return false;
	let fd = -1;
	try {
		if (platform !== 'win32') {
			const dirInfo = lstatSync(dirname(path));
			if (!dirInfo.isDirectory() || (dirInfo.mode & 0o777) !== 0o700) return false;
			if (typeof process.getuid === 'function' && dirInfo.uid !== process.getuid()) return false;
		}
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(path, flags);
		const info = fstatSync(fd);
		if (!info.isFile()) return false;
		if (platform !== 'win32') {
			// Require exact owner-read-write (0600) so an immutable/read-only proof that
			// `SessionStart` could neither unlink nor overwrite can never authorize `PreToolUse`.
			if ((info.mode & 0o777) !== 0o600) return false;
			if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false;
		}
		const parsed = JSON.parse(readFileSync(fd, 'utf8'));
		return parsed?.tokenHash === sha256Hex(token);
	} catch {
		return false;
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

/** Build the PreToolUse deny JSON envelope supported by both Claude Code and Codex. */
export function denyEnvelope(reason) {
	return {
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: reason,
		},
	};
}

/**
 * Determine whether the executing shell has verified read-only token provenance for `gh` reads:
 * - Always requires the configured read-only token (`loadReadOnlyToken().ok`); an arbitrary
 *   inherited `GH_TOKEN` with no configured read-only token is never trusted.
 * - If the process env already carries the exact configured token (`GH_TOKEN === loaded.token` or
 *   `GITHUB_TOKEN === loaded.token`), provenance is verified for any client/shell.
 * - For Codex or native PowerShell (neither sources bash `CLAUDE_ENV_FILE`), process env match is
 *   mandatory.
 * - For Claude Bash, requires a valid `SessionStart` proof record bound to `session_id`, worktree,
 *   and token hash proving `CLAUDE_ENV_FILE` received the configured read-only token.
 */
function resolveReadOnlyTokenState(mode, { event, cell, isPowerShell, env, home, platform }) {
	const loaded = loadReadOnlyToken({ env, home, platform });
	if (!loaded.ok) {
		return {
			hasReadOnlyToken: false,
			code: 'READ_ONLY_TOKEN_MISSING',
			reason: `Refused in factory cell: ${loaded.error} Configure the cell read-only token (\`FACTORY_CELL_READ_ONLY_TOKEN_FILE\`, default \`~/.config/factory-gateway/read-only.token\`) or use the gateway read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`).`,
		};
	}

	const active = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
	if (active === loaded.token) {
		return { hasReadOnlyToken: true };
	}

	if (mode === 'codex' || isPowerShell) {
		if (active) {
			return {
				hasReadOnlyToken: false,
				code: 'READ_ONLY_TOKEN_MISMATCH',
				reason:
					'Refused in factory cell: `GH_TOKEN` does not match the configured cell read-only token (refusing inherited credentials). Launch the cell via `botcore_factory.cell_env.build_cell_env` or use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
			};
		}
		return {
			hasReadOnlyToken: false,
			code: 'READ_ONLY_TOKEN_MISSING',
			reason:
				'Refused in factory cell: this shell does not source bash `CLAUDE_ENV_FILE`, so the cell process must be launched with `GH_TOKEN` set to the configured read-only token (via `botcore_factory.cell_env.build_cell_env`). Use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
		};
	}

	if (
		hasValidSessionInjection(event?.session_id, cell?.worktreeRoot, loaded.token, { env, platform })
	) {
		return { hasReadOnlyToken: true };
	}

	return {
		hasReadOnlyToken: false,
		code: 'READ_ONLY_TOKEN_NOT_INJECTED',
		reason:
			'Refused in factory cell: `SessionStart` has not confirmed injecting the read-only token into `CLAUDE_ENV_FILE` for this session (and `GH_TOKEN` is not set to it). Restart the session after binding `.factory/cell.json` or `FACTORY_CELL=1`, or use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
	};
}

/**
 * Evaluate a Claude Code or Codex PreToolUse shell event.
 * Returns `{ allow: true }` or `{ allow: false, code, reason, output }`.
 */
export function evaluatePreToolUse(
	event,
	{ mode = 'claude', cwd, env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	if (!cell.isCell) return { allow: true, cell };

	if (!event || typeof event !== 'object') {
		const reason =
			'Refused in factory cell: hook received unreadable tool input (failing closed). Use the factory gateway MCP commands (`issue-get`, `pr-status`, `branch-push`) for GitHub operations.';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const tool = String(event.tool_name || '');
	if (tool && !SHELL_TOOL_NAMES.has(tool)) return { allow: true, cell };

	const input = event.tool_input;
	const command =
		input && typeof input === 'object'
			? typeof input.command === 'string'
				? input.command
				: typeof input.cmd === 'string'
					? input.cmd
					: null
			: null;
	if (command === null) {
		const reason =
			'Refused in factory cell: shell tool event is missing a string `command` field (failing closed). Use the factory gateway MCP commands for GitHub operations.';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const isPowerShell = POWERSHELL_TOOL_NAMES.has(tool);
	const tokenState = resolveReadOnlyTokenState(mode, {
		event,
		cell,
		isPowerShell,
		env,
		home,
		platform,
	});
	const verdict = evaluateCellCommand(command, {
		hasReadOnlyToken: tokenState.hasReadOnlyToken,
		tokenRefusalCode: tokenState.code,
		tokenRefusalReason: tokenState.reason,
		isPowerShell,
	});
	if (!verdict) return { allow: true, cell };

	return {
		allow: false,
		code: verdict.code,
		reason: verdict.reason,
		output: denyEnvelope(verdict.reason),
		cell,
	};
}

/**
 * Guardrail edit protection: inside a factory cell, refuse Write/Edit tool calls targeting the
 * cell's own hook config, hook scripts, or `.factory/cell.json` marker (canonicalizing existing
 * ancestors for nonexistent targets and comparing case-insensitively on macOS/Windows).
 * Fails closed on malformed input in cell mode; interactive sessions pass.
 */
export function evaluateGuardEdit(
	event,
	{ cwd, env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	if (!cell.isCell) return { allow: true, cell };
	if (!event || typeof event !== 'object') {
		const reason =
			'Refused in factory cell: guard-edit hook received unreadable tool input (failing closed).';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}
	if (event.tool_name && !EDIT_TOOL_NAMES.has(event.tool_name)) return { allow: true, cell };
	const filePath = event.tool_input?.file_path || event.tool_input?.notebook_path;
	if (typeof filePath !== 'string' || !filePath.trim()) {
		const reason =
			'Refused in factory cell: edit tool event is missing a target path (failing closed).';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const root = cell.worktreeRoot || findWorktreeRoot(event.cwd || cwd || process.cwd());
	if (!root) return { allow: true, cell };
	const canonRoot = canonicalPath(root);
	const canonTarget = canonicalizeWithNonexistent(resolve(root, filePath));
	const caseInsensitive = platform === 'darwin' || platform === 'win32';
	const rawRel = relative(
		caseInsensitive ? canonRoot.toLowerCase() : canonRoot,
		caseInsensitive ? canonTarget.toLowerCase() : canonTarget
	)
		.split(sep)
		.join('/');
	const compareRel = caseInsensitive ? rawRel.toLowerCase() : rawRel;
	if (PROTECTED_GUARDRAIL_PATHS.has(compareRel)) {
		const reason = `Refused in factory cell: editing \`${rawRel}\` is not allowed from inside a cell because it weakens the cell's GitHub write and \`git push\` guardrail.`;
		return {
			allow: false,
			code: 'GUARDRAIL_EDIT_REFUSED',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}
	return { allow: true, cell };
}

/**
 * Handle `SessionStart` in Claude Code or Codex.
 * In Claude mode, invalidates any prior session proof before attempting injection, writes the
 * validated read-only token into `CLAUDE_ENV_FILE` through a validated private descriptor without
 * printing the secret, and records a fresh session-keyed token-hash proof only on success.
 * Reports `configured: false` whenever neither `CLAUDE_ENV_FILE` injection nor matching process
 * `GH_TOKEN` succeeded. Interactive sessions return `{ active: false }` untouched.
 */
export function handleSessionStart(
	event,
	{
		mode = 'session-start',
		cwd,
		env = process.env,
		platform = process.platform,
		home = homedir(),
	} = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	if (!cell.isCell) return { active: false, cell };

	// Invalidate any stale injection proof for this session before attempting a fresh start/resume.
	const cleared = clearSessionInjection(event?.session_id, cell.worktreeRoot, { env });
	if (!cleared.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell could not invalidate prior session proof (${cleared.error}). Start a fresh session or clear ${sessionProofDir(env)}.`,
				},
			},
		};
	}

	const loaded = loadReadOnlyToken({ env, home, platform });
	if (!loaded.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell read-only token not loaded (${loaded.error}). Direct \`gh\` calls will be refused in this cell until configured; use the gateway MCP read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`) and \`factory-cell call lane-enqueue\`.`,
				},
			},
		};
	}

	const activeToken = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
	if (mode === 'codex-session-start') {
		if (activeToken === loaded.token) {
			return { active: true, configured: true, cell, output: null };
		}
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext:
						'Codex SessionStart cannot export environment variables into the shell. Launch Codex cells via `botcore_factory.cell_env.build_cell_env` so `GH_TOKEN` carries the read-only token; until then, direct `gh` reads are refused and you should use the gateway MCP read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
				},
			},
		};
	}

	if (!env.CLAUDE_ENV_FILE?.trim()) {
		if (activeToken === loaded.token) {
			return { active: true, configured: true, cell, output: null };
		}
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext:
						'CLAUDE_ENV_FILE is not set and GH_TOKEN does not carry the cell read-only token; direct `gh` calls will be refused in this cell. Use the gateway MCP read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
				},
			},
		};
	}

	const lines = [
		`export GH_TOKEN=${shellSingleQuote(loaded.token)}`,
		`export GITHUB_TOKEN=${shellSingleQuote(loaded.token)}`,
		`export FACTORY_CELL='1'`,
	];
	if (cell.branch) {
		lines.push(`export FACTORY_CELL_BRANCH=${shellSingleQuote(cell.branch)}`);
	}
	const written = appendPrivateEnvFile(env.CLAUDE_ENV_FILE.trim(), `${lines.join('\n')}\n`, {
		env,
		platform,
	});
	if (!written.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell refused to write read-only token to CLAUDE_ENV_FILE (${written.error}). Use the gateway MCP read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`).`,
				},
			},
		};
	}

	recordSessionInjection(event?.session_id, cell.worktreeRoot, loaded.token, { env, platform });
	return { active: true, configured: true, cell, output: null };
}

function readStdinJson() {
	try {
		const raw = readFileSync(0, 'utf8').trim();
		if (!raw) return null;
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/** Run the hook CLI entrypoint for a given mode (`claude`, `codex`, `guard-edit`, `session-start`, `codex-session-start`). */
export function runCli(mode = 'claude') {
	try {
		const event = readStdinJson();
		if (mode === 'session-start' || mode === 'codex-session-start') {
			const result = handleSessionStart(event, { mode });
			if (result.output) process.stdout.write(`${JSON.stringify(result.output)}\n`);
			return;
		}
		if (mode === 'guard-edit') {
			const result = evaluateGuardEdit(event);
			if (!result.allow) process.stdout.write(`${JSON.stringify(result.output)}\n`);
			return;
		}
		const result = evaluatePreToolUse(event, { mode });
		if (!result.allow) process.stdout.write(`${JSON.stringify(result.output)}\n`);
	} catch (error) {
		const cell = detectCellContext();
		if (cell.isCell && mode !== 'session-start' && mode !== 'codex-session-start') {
			const reason = `Refused in factory cell: hook error (${error?.message || 'unknown error'}). Use the factory gateway MCP commands instead.`;
			process.stdout.write(`${JSON.stringify(denyEnvelope(reason))}\n`);
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runCli(process.argv[2] || 'claude');
}
