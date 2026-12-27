/**
 * @fileoverview Cross-platform utilities for subprocess execution
 * and path operations. Abstracts Windows/macOS/Linux differences.
 *
 * All imports must use .js extension for ESM module resolution.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from './process-tree.js';
import { clampTimerDelay } from './timer.js';
import { prepareSpawn } from './windows-spawn.js';

export type { PreparedSpawn, PrepareSpawnOptions } from './windows-spawn.js';
export { prepareSpawn } from './windows-spawn.js';

// ═══════════════════════════════════════════════════════════════════════════════
// PLATFORM CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

/** Whether the current platform is Windows */
export const isWindows = process.platform === 'win32';

/** Whether the current platform is macOS */
export const isMac = process.platform === 'darwin';

/** Whether the current platform is Linux */
export const isLinux = process.platform === 'linux';

// ═══════════════════════════════════════════════════════════════════════════════
// EXEC TYPES AND ERROR CODES
// ═══════════════════════════════════════════════════════════════════════════════

/** Error codes for exec() failures */
export enum ExecErrorCode {
	/** Process exceeded timeout */
	TIMEOUT = 'TIMEOUT',
	/** Process was killed by a signal */
	SIGNAL = 'SIGNAL',
	/** Process exited with non-zero exit code */
	EXIT_CODE = 'EXIT_CODE',
	/** Failed to spawn the process */
	SPAWN_FAILED = 'SPAWN_FAILED',
	/** stdout or stderr exceeded `maxOutputBytes`; the process was killed */
	OUTPUT_LIMIT_EXCEEDED = 'OUTPUT_LIMIT_EXCEEDED',
}

/** Default for {@link ExecOptions.maxOutputBytes}: 10 MiB per stream. */
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** How long exec() waits for a stopped command's output to close before it returns anyway. */
const STOP_GRACE_MS = 1000;

/** Options for cross-platform exec */
export interface ExecOptions {
	/** Working directory */
	cwd?: string;
	/**
	 * Timeout in milliseconds. When it passes, the process and the processes it started are
	 * killed and the result has `errorCode` `TIMEOUT`. The result comes within about a second,
	 * even if a process that could not be killed still holds the output open.
	 * Values above 2,147,483,647 ms count as that maximum.
	 */
	timeout?: number;
	/** Enable debug logging of commands (default: false) */
	debug?: boolean;
	/** Environment variables to merge with process.env */
	env?: Record<string, string>;
	/**
	 * Maximum bytes captured from each of stdout and stderr (default:
	 * {@link DEFAULT_MAX_OUTPUT_BYTES}, 10 MiB). When either stream exceeds it,
	 * the process is stopped as on a timeout and the result has `errorCode`
	 * `OUTPUT_LIMIT_EXCEEDED`, with the output captured up to the limit.
	 */
	maxOutputBytes?: number;
}

/** Result from exec() with error codes for observability */
export interface ExecResult {
	/** Standard output (trimmed) */
	stdout: string;
	/** Standard error (trimmed) */
	stderr: string;
	/** Process exit code */
	exitCode: number;
	/** Error code if failed, undefined if success */
	errorCode?: ExecErrorCode;
	/** Duration in milliseconds */
	durationMs: number;
}

/**
 * Factory function for ExecResult.
 * Follows afd-core pattern from errors.ts, streaming.ts.
 */
export function createExecResult(
	stdout: string,
	stderr: string,
	exitCode: number,
	durationMs: number,
	errorCode?: ExecErrorCode
): ExecResult {
	return { stdout, stderr, exitCode, durationMs, errorCode };
}

/**
 * Type guard: check if ExecResult indicates an error.
 */
export function isExecError(result: ExecResult): boolean {
	return result.errorCode !== undefined;
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXEC FUNCTION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Execute a command with cross-platform support.
 *
 * Never uses `shell: true`. On Windows, `.cmd`/`.bat` commands (such as `npm`) run through
 * cmd.exe with every argument escaped; see {@link prepareSpawn}.
 *
 * @param cmd - Command as array of strings [command, ...args]
 * @param options - Execution options
 * @returns Promise resolving to ExecResult
 *
 * @example
 * ```typescript
 * const result = await exec(['git', 'status']);
 * if (!isExecError(result)) {
 *   console.log(result.stdout);
 * }
 * ```
 */
export function exec(cmd: string[], options: ExecOptions = {}): Promise<ExecResult> {
	return new Promise((resolve) => {
		// Validate command
		if (!Array.isArray(cmd) || cmd.length === 0) {
			resolve(
				createExecResult('', 'Command must be a non-empty array', 1, 0, ExecErrorCode.SPAWN_FAILED)
			);
			return;
		}
		const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
		if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
			resolve(
				createExecResult(
					'',
					'maxOutputBytes must be a nonnegative integer',
					1,
					0,
					ExecErrorCode.SPAWN_FAILED
				)
			);
			return;
		}

		const startTime = Date.now();

		// Debug logging (command only, never output)
		if (options.debug) {
			console.log(`[exec] ${cmd.join(' ')}`);
		}

		// After validation, cmd[0] is guaranteed to exist
		const command = cmd[0] as string;
		const args = cmd.slice(1);

		let child: ChildProcess | undefined;
		let timedOut = false;
		let outputLimitExceeded = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		let graceId: ReturnType<typeof setTimeout> | undefined;
		// `close` waits for every process that holds the output, so it cannot be relied on here.
		const stop = () => {
			if (!child || graceId) return;
			const stopped = child;
			graceId = setTimeout(() => {
				for (const stream of stopped.stdio) stream?.destroy();
				stopped.unref();
				finishClosed(stopped.exitCode, stopped.signalCode);
			}, STOP_GRACE_MS);
			killProcessTree(stopped);
		};
		const onOverflow = () => {
			if (outputLimitExceeded || timedOut) return;
			outputLimitExceeded = true;
			stop();
		};
		const stdout = createOutputCapture(maxOutputBytes, onOverflow);
		const stderr = createOutputCapture(maxOutputBytes, onOverflow);
		const finish = (exitCode: number, errorCode?: ExecErrorCode, stderrText = stderr.text()) => {
			clearTimeout(timeoutId);
			clearTimeout(graceId);
			const durationMs = Date.now() - startTime;
			resolve(
				createExecResult(stdout.text().trim(), stderrText.trim(), exitCode, durationMs, errorCode)
			);
		};

		const finishClosed = (code: number | null, signal: NodeJS.Signals | null) => {
			const exitCode = code ?? 1;
			if (outputLimitExceeded) finish(exitCode, ExecErrorCode.OUTPUT_LIMIT_EXCEEDED);
			else if (timedOut) finish(exitCode, ExecErrorCode.TIMEOUT);
			else if (signal) finish(exitCode, ExecErrorCode.SIGNAL);
			else if (exitCode !== 0) finish(exitCode, ExecErrorCode.EXIT_CODE);
			else finish(0);
		};

		try {
			const env = options.env ? { ...process.env, ...options.env } : process.env;
			const invocation = prepareSpawn(command, args, { cwd: options.cwd, env });
			const spawned = spawn(invocation.command, invocation.args, {
				cwd: options.cwd,
				env,
				shell: false,
				windowsVerbatimArguments: invocation.windowsVerbatimArguments,
			});
			child = spawned;

			// Handle timeout
			if (options.timeout && options.timeout > 0) {
				timeoutId = setTimeout(() => {
					timedOut = true;
					stop();
				}, clampTimerDelay(options.timeout));
			}

			spawned.stdout?.on('data', (data: Buffer) => stdout.write(data));
			spawned.stderr?.on('data', (data: Buffer) => stderr.write(data));

			spawned.on('error', (error: Error) => {
				// A refused kill also lands here: the command ran, and the grace period ends the wait.
				if (graceId) return;
				finish(1, ExecErrorCode.SPAWN_FAILED, error.message);
			});

			spawned.on('close', finishClosed);
		} catch (error) {
			const durationMs = Date.now() - startTime;
			const message = error instanceof Error ? error.message : String(error);
			resolve(createExecResult('', message, 1, durationMs, ExecErrorCode.SPAWN_FAILED));
		}
	});
}

/**
 * Collect a child stream's output as UTF-8 text, keeping at most `limit` bytes.
 * Decoding is incremental, so a multibyte character split across chunks stays
 * intact, and a character cut by the limit is dropped rather than garbled.
 * `onOverflow` runs once when more than `limit` bytes arrive.
 */
function createOutputCapture(limit: number, onOverflow: () => void) {
	const decoder = new StringDecoder('utf8');
	let text = '';
	let bytes = 0;
	let full = false;
	return {
		write(chunk: Buffer): void {
			if (full) return;
			const room = limit - bytes;
			if (chunk.length > room) {
				text += decoder.write(chunk.subarray(0, room));
				bytes = limit;
				full = true;
				onOverflow();
				return;
			}
			bytes += chunk.length;
			text += decoder.write(chunk);
		},
		text(): string {
			return full ? text : text + decoder.end();
		},
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// PATH UTILITIES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Find a file by walking up parent directories.
 *
 * @param filename - Name of file to find
 * @param cwd - Starting directory (defaults to process.cwd())
 * @returns Absolute path to found file, or null if not found
 *
 * @example
 * ```typescript
 * const packageJson = findUp('package.json');
 * if (packageJson) {
 *   console.log('Found at:', packageJson);
 * }
 * ```
 */
export function findUp(filename: string, cwd?: string): string | null {
	let dir = cwd ?? process.cwd();
	while (true) {
		const candidate = join(dir, filename);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return null; // reached root
		dir = parent;
	}
}

/**
 * Get the system temporary directory.
 *
 * @returns Path to the system temp directory
 *
 * @example
 * ```typescript
 * const tempDir = getTempDir();
 * // Windows: 'C:\\Users\\...\\AppData\\Local\\Temp'
 * // macOS/Linux: '/tmp'
 * ```
 */
export function getTempDir(): string {
	return tmpdir();
}

/**
 * Normalize a path to use the platform's path separator.
 *
 * @param path - Path with mixed separators
 * @returns Path with consistent separators
 *
 * @example
 * ```typescript
 * // On Windows:
 * normalizePath('foo/bar\\baz'); // 'foo\\bar\\baz'
 * // On macOS/Linux:
 * normalizePath('foo/bar\\baz'); // 'foo/bar/baz'
 * ```
 */
export function normalizePath(path: string): string {
	return path.replace(/[/\\]/g, sep);
}
