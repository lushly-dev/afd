/**
 * A session's record that its shell was given the read-only token, and the private folder that
 * holds it. `factory-cell-hook.mjs` writes it at `SessionStart` and asks it before a `gh` read.
 */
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
	unlinkSync,
	writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function canonicalPath(target) {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function sha256Hex(value) {
	return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function sessionProofDir(env = process.env) {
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

/** Make the session folder, or throw when it is not this user's alone: a cell's shell sources a
 * file from it, and it sits in the shared temporary folder by default. */
export function makePrivateSessionDir(dir, platform = process.platform) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (platform === 'win32') return;
	const info = lstatSync(dir);
	const ours = typeof process.getuid !== 'function' || info.uid === process.getuid();
	if (!info.isDirectory() || !ours) throw new Error(`${dir} is not this user's own folder`);
	chmodSync(dir, 0o700);
}

/** Where a session's guard script and its "this is a cell" record go, beside its proof. */
export function sessionGuardBase(sessionId, worktreeRoot, env) {
	return sessionProofPath(sessionId, worktreeRoot, env)?.slice(0, -'.json'.length) ?? null;
}

/** Whether a first session's guard is acting: it does from the marker's first sight on. */
function firstSessionIsCell(sessionId, worktreeRoot, env) {
	return (
		existsSync(join(worktreeRoot, '.factory', 'cell.json')) ||
		existsSync(`${sessionGuardBase(sessionId, worktreeRoot, env)}.cell`)
	);
}

export function recordSessionInjection(
	sessionId,
	worktreeRoot,
	token,
	{ env = process.env, platform = process.platform, firstSession = false } = {}
) {
	const path = sessionProofPath(sessionId, worktreeRoot, env);
	const revokedPath = sessionRevokedPath(sessionId, worktreeRoot, env);
	if (!path) return;
	try {
		makePrivateSessionDir(dirname(path), platform);
	} catch {
		return; // PreToolUse fails closed without a proof.
	}
	if (revokedPath) {
		try {
			unlinkSync(revokedPath);
		} catch (error) {
			if (error?.code !== 'ENOENT') return;
		}
	}
	const payload = JSON.stringify({ tokenHash: sha256Hex(token), firstSession });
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

export function hasValidSessionInjection(
	sessionId,
	worktreeRoot,
	token,
	{ env = process.env, platform = process.platform, isPowerShell = false } = {}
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
		if (parsed?.tokenHash !== sha256Hex(token)) return false;
		// A first session's guard puts the token in Bash alone, and only once the worktree is marked:
		// lane state can name this branch a cell's before that.
		return (
			!parsed.firstSession || (!isPowerShell && firstSessionIsCell(sessionId, worktreeRoot, env))
		);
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
