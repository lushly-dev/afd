/**
 * How `scripts/findings-prove.mjs` runs a step of a proof: it spawns the step (through cmd.exe for
 * Windows shims), writes its output to a log, stops a step that runs past the time limit, and stops
 * a step's whole process tree when the proof is cut off. Its `state` is the running proof's.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, writeSync } from 'node:fs';
import { win32 } from 'node:path';
import { toolCommand, windowsCommandLine } from './release/exec-tool.mjs';

// `clock`: the clockWatch of the tree being proven.
export const state = { child: null, interrupted: null, clock: null, stepTimeout: 0 };
/** How long a step may run, in seconds, unless `--timeout` says otherwise. */
export const DEFAULT_STEP_TIMEOUT = 1800;
/** The longest limit a timer holds: Node fires a delay over 2^31 - 1 ms at once. */
export const MAX_STEP_TIMEOUT = Math.floor((2 ** 31 - 1) / 1000);
/** How long a stopped step's tree has before it is killed outright. */
const STOP_GRACE_MS = 5000;
/** Variables that would point a step at the session's checkout or environments. */
const SESSION_ONLY = new Set(['NODE_TEST_CONTEXT', 'UV_PROJECT_ENVIRONMENT', 'VIRTUAL_ENV']);

/**
 * The environment a proof's steps run in: none of a hook's GIT_ variables, which could name the
 * session's index or repository, no test context and no Python environment of the session's.
 */
export function stepEnvironment(env = process.env) {
	return Object.fromEntries(
		Object.entries(env).filter(([name]) => !name.startsWith('GIT_') && !SESSION_ONLY.has(name))
	);
}

/**
 * How `runStep` starts a step on `platform`: `{ command, args, shell }`.
 * On Windows, `.cmd` shims (`pnpm`, `npm`, `npx`, etc., or explicit `.cmd`/`.bat` paths) must run
 * through cmd.exe (`shell: true`) with quoted arguments via `windowsCommandLine` rather than
 * `spawn(file, args)`, which fails with ENOENT/EINVAL.
 */
export function stepSpawnSpec(step, platform = process.platform, exists = existsSync) {
	if (step.shell) return { command: step.shell, args: null, shell: true };
	const args = step.args ?? [];
	if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(step.file))
		return { command: windowsCommandLine(step.file, args), args: null, shell: true };
	const { file, shell } = toolCommand(step.file, platform, exists);
	if (shell) return { command: windowsCommandLine(file, args), args: null, shell: true };
	return { command: file, args, shell: false };
}

/** The system `taskkill.exe` on Windows, matching `tarCommand` in `scripts/release/exec-tool.mjs`. */
export function taskkillCommand(platform = process.platform, environment = process.env) {
	if (platform !== 'win32') return null;
	const root = environment.SystemRoot ?? environment.windir;
	return root ? win32.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
}

/**
 * Runs one step with its output to `log`; resolves `{ code, error }`, never rejects. A step still
 * running after `state.stepTimeout` ms has its whole process tree stopped (`stopProcessTree`:
 * `taskkill /T /F` on Windows; on POSIX its process group gets SIGTERM, then SIGKILL 5 s later)
 * and resolves `{ code: null, timedOut: <seconds> }`, so a check that hangs on the reviewed state
 * cannot hold the proof, or its worktree, forever (lushly-dev/afd#3665).
 */
export function runStep(step, { cwd, env, log }) {
	if (state.interrupted) return Promise.resolve({ code: null, error: state.interrupted });
	return new Promise((done) => {
		const fd = openSync(log, 'a');
		writeSync(fd, `$ ${step.label}\n`);
		const options = {
			cwd,
			env,
			stdio: ['ignore', fd, fd],
			detached: process.platform !== 'win32',
		};
		let child;
		try {
			const spec = stepSpawnSpec(step);
			child = spec.shell
				? spawn(spec.command, { ...options, shell: true })
				: spawn(spec.command, spec.args, options);
		} catch (error) {
			closeSync(fd);
			done({ code: null, error });
			return;
		}
		state.child = child;
		let settled = false;
		let timedOut = 0;
		const timers = [];
		const finish = (result) => {
			if (settled) return;
			settled = true;
			for (const timer of timers) clearTimeout(timer);
			state.child = null;
			state.clock?.sample();
			closeSync(fd);
			done(timedOut ? { code: null, timedOut, signal: result.signal } : result);
		};
		// After a step is stopped at the limit, its `close` is held until the grace has passed and the
		// group has had SIGKILL: on POSIX the leader (`sh`, `pnpm`) closes as soon as SIGTERM ends it,
		// since its output is a file, while a descendant that ignores SIGTERM would run on.
		let closed = null;
		let killed = false;
		const limit = state.stepTimeout;
		if (limit > 0)
			timers.push(
				setTimeout(() => {
					timedOut = Math.round(limit / 1000);
					try {
						writeSync(fd, `\n$ prove: stopped after ${timedOut}s, the step had not finished\n`);
					} catch {}
					stopProcessTree(child, 'SIGTERM');
					timers.push(
						setTimeout(() => {
							// On Windows taskkill /F has ended the tree; once it has closed, its PID may be
							// another process's, so it is not named again.
							if (process.platform !== 'win32' || !closed) stopProcessTree(child, 'SIGKILL');
							killed = true;
							if (closed) finish(closed);
							// A tree that does not exit even when killed is let go; its worktree may be left.
							else timers.push(setTimeout(() => finish({ code: null }), STOP_GRACE_MS * 2));
						}, STOP_GRACE_MS)
					);
				}, limit)
			);
		const onClose = (result) => {
			if (!timedOut || killed) finish(result);
			else closed = result;
		};
		child.on('error', (error) => finish({ code: null, error }));
		child.on('close', (code, signal) => onClose({ code: code ?? (signal ? 128 : 1), signal }));
	});
}

/**
 * Stops a running step and every process it spawned.
 * On POSIX, steps run in their own process group (`detached: true`), so `-pid` signals the whole
 * group. On Windows, `child.kill()` only ends `cmd.exe` and leaves its children running with their
 * working directory inside the proof's worktree, so `taskkill /T /F /PID <pid>` terminates the
 * whole tree synchronously before cleanup runs.
 */
export function stopProcessTree(
	child,
	signal,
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
			const res = runSync(taskkillCommand(platform, env), ['/T', '/F', '/PID', String(child.pid)], {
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
	} catch {}
}

export function stopChild(signal) {
	stopProcessTree(state.child, signal);
}
