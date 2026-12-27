/**
 * @lushly-dev/afd-testing - CLI Wrapper
 *
 * Executes CLI commands (afd call <command>) and captures structured output.
 * Supports both subprocess execution and in-process execution modes.
 */

import { spawn } from 'node:child_process';
import type { CommandResult } from '@lushly-dev/afd-core';
import { killProcessTree } from '@lushly-dev/afd-core/internal/process-tree';
import { clampTimerDelay } from '@lushly-dev/afd-core/internal/timer';
import { prepareSpawn } from '@lushly-dev/afd-core/platform';
import type { StepError } from '../types/report.js';
import { createStepError } from '../types/report.js';

/** JavaScript entry points that Node can run directly. */
const NODE_SCRIPT_EXT = /\.[cm]?js$/i;

/** How long a timed-out command's output may take to close before the wrapper returns anyway. */
const STOP_GRACE_MS = 1000;

// ============================================================================
// Configuration Types
// ============================================================================

export interface CliConfig {
	/** Path to the AFD CLI executable (default: "afd") */
	cliPath?: string;

	/** Working directory for CLI execution */
	cwd?: string;

	/** Environment variables to pass to CLI */
	env?: Record<string, string>;

	/**
	 * Default timeout in milliseconds (default: 30000). Values above 2,147,483,647 ms count as
	 * that maximum. When it passes, the CLI and the processes it started are killed. The error
	 * comes within about a second, even if a process that could not be killed still holds the
	 * output open.
	 */
	timeout?: number;

	/** MCP server URL for --connect option */
	serverUrl?: string;
	/** Transport used by the per-command connection (default: let the CLI infer from serverUrl) */
	transport?: 'sse' | 'http';

	/** Whether to output verbose logging */
	verbose?: boolean;
}

export interface ExecuteOptions {
	/** Override timeout for this command. Values above 2,147,483,647 ms count as that maximum. */
	timeout?: number;

	/** Additional environment variables */
	env?: Record<string, string>;

	/** Kills the CLI process when aborted */
	signal?: AbortSignal;
}

// ============================================================================
// Execution Result Types
// ============================================================================

export interface ExecuteSuccess {
	success: true;
	result: CommandResult<unknown>;
	durationMs: number;
	stdout: string;
	stderr: string;
}

export interface ExecuteError {
	success: false;
	error: StepError;
	durationMs: number;
	stdout: string;
	stderr: string;
	exitCode?: number;
}

export type ExecuteResult = ExecuteSuccess | ExecuteError;

// ============================================================================
// CLI Wrapper Class
// ============================================================================

/**
 * Wrapper for executing AFD CLI commands.
 *
 * @example
 * ```typescript
 * const cli = new CliWrapper({ serverUrl: "http://localhost:3000/mcp" });
 * const result = await cli.execute("todo-create", { title: "Buy groceries" });
 * if (result.success) {
 *   console.log(result.result.data);
 * }
 * ```
 */
export class CliWrapper {
	private config: Required<Omit<CliConfig, 'serverUrl' | 'transport'>> & {
		serverUrl?: string;
		transport?: CliConfig['transport'];
	};

	constructor(config: CliConfig = {}) {
		this.config = {
			cliPath: config.cliPath ?? 'afd',
			cwd: config.cwd ?? process.cwd(),
			env: config.env ?? {},
			timeout: config.timeout ?? 30000,
			verbose: config.verbose ?? false,
			serverUrl: config.serverUrl,
			transport: config.transport,
		};
	}

	/**
	 * Execute a command via the AFD CLI.
	 *
	 * @param command - Command name (e.g., "todo-create")
	 * @param input - Input parameters as an object
	 * @param options - Execution options
	 */
	async execute(
		command: string,
		input?: Record<string, unknown>,
		options?: ExecuteOptions
	): Promise<ExecuteResult> {
		const timeout = options?.timeout ?? this.config.timeout;
		const startTime = Date.now();

		// Build CLI arguments
		const args = this.buildArgs(command, input);

		if (this.config.verbose) {
			console.log(`[CLI] ${this.config.cliPath} ${args.join(' ')}`);
		}

		try {
			const { stdout, stderr, exitCode } = await this.spawn(
				args,
				timeout,
				options?.env,
				options?.signal
			);
			const durationMs = Date.now() - startTime;

			if (this.config.verbose) {
				console.log(`[CLI] exit=${exitCode} duration=${durationMs}ms`);
				if (stderr) console.log(`[CLI] stderr: ${stderr}`);
			}

			// Try to parse JSON output
			const parseResult = this.parseOutput(stdout, stderr, exitCode);

			if (parseResult.success) {
				return {
					success: true,
					result: parseResult.result,
					durationMs,
					stdout,
					stderr,
				};
			} else {
				return {
					success: false,
					error: parseResult.error,
					durationMs,
					stdout,
					stderr,
					exitCode,
				};
			}
		} catch (err) {
			const durationMs = Date.now() - startTime;
			const message = err instanceof Error ? err.message : String(err);

			return {
				success: false,
				error: createStepError('unknown', `CLI execution failed: ${message}`, {
					cause: err instanceof Error ? err : undefined,
				}),
				durationMs,
				stdout: '',
				stderr: message,
			};
		}
	}

	/**
	 * Build CLI arguments for a command.
	 */
	private buildArgs(command: string, input?: Record<string, unknown>): string[] {
		const args: string[] = ['call', command];

		// The CLI accepts one positional JSON argument and prints structured output
		// through its regular --format option.
		if (input && Object.keys(input).length > 0) {
			args.push(JSON.stringify(input));
		}

		// Add server URL if configured
		if (this.config.serverUrl) {
			args.push('--connect', this.config.serverUrl);
			if (this.config.transport) {
				args.push('--transport', this.config.transport);
			}
		}

		args.push('--format', 'json');

		return args;
	}

	/**
	 * Spawn CLI process and capture output.
	 */
	private spawn(
		args: string[],
		timeout: number,
		extraEnv?: Record<string, string>,
		signal?: AbortSignal
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		return new Promise((resolve, reject) => {
			const env = {
				...process.env,
				...this.config.env,
				...extraEnv,
			};
			// Never shell: true. On Windows a .cmd CLI shim runs through cmd.exe with every
			// argument (including JSON input from scenario files) escaped. A .js/.mjs/.cjs CLI
			// runs with this Node binary instead: Windows ignores shebangs, and cmd.exe would
			// hand the script to its file association rather than to Node.
			const invocation =
				process.platform === 'win32' && NODE_SCRIPT_EXT.test(this.config.cliPath)
					? {
							command: process.execPath,
							args: [this.config.cliPath, ...args],
							windowsVerbatimArguments: false,
						}
					: prepareSpawn(this.config.cliPath, args, { cwd: this.config.cwd, env });
			const proc = spawn(invocation.command, invocation.args, {
				cwd: this.config.cwd,
				env,
				shell: false,
				windowsVerbatimArguments: invocation.windowsVerbatimArguments,
				signal,
			});

			let stdout = '';
			let stderr = '';

			proc.stdout.on('data', (data: Buffer) => {
				stdout += data.toString();
			});

			proc.stderr.on('data', (data: Buffer) => {
				stderr += data.toString();
			});

			const timeoutError = () => new Error(`Command timed out after ${timeout}ms`);
			let graceId: ReturnType<typeof setTimeout> | undefined;

			// Not spawn's own `timeout`: it ends only the CLI, which hides what the CLI started.
			const timeoutId = setTimeout(() => {
				// The pipes stay open meanwhile: closing them can end the CLI before its processes
				// have been listed. `close` alone would wait for every process that holds the output.
				graceId = setTimeout(() => {
					for (const stream of proc.stdio) stream?.destroy();
					proc.unref();
					reject(timeoutError());
				}, STOP_GRACE_MS);
				killProcessTree(proc);
			}, clampTimerDelay(timeout));

			proc.on('close', (code) => {
				clearTimeout(timeoutId);
				clearTimeout(graceId);
				if (graceId) reject(timeoutError());
				else resolve({ stdout, stderr, exitCode: code ?? 0 });
			});

			proc.on('error', (err) => {
				// A refused kill also lands here: the grace period ends the wait.
				if (!graceId) reject(err);
			});
		});
	}

	/**
	 * Parse CLI output into a CommandResult.
	 */
	private parseOutput(
		stdout: string,
		stderr: string,
		exitCode: number
	): { success: true; result: CommandResult<unknown> } | { success: false; error: StepError } {
		// Ignore surrounding CLI messages, leaving JSON.parse to validate the entire object.
		const start = stdout.indexOf('{');
		const end = stdout.lastIndexOf('}');
		if (start < 0 || end < start) {
			return {
				success: false,
				error: createStepError(
					'parse_error',
					stderr || stdout || `CLI exited ${exitCode} without the requested JSON result`
				),
			};
		}

		try {
			const parsed = JSON.parse(stdout.slice(start, end + 1)) as unknown;

			// Check if it's a CommandResult-like object
			if (typeof parsed === 'object' && parsed !== null && 'success' in parsed) {
				return {
					success: true,
					result: parsed as CommandResult<unknown>,
				};
			}

			// Wrap raw data in a CommandResult
			return {
				success: true,
				result: {
					success: exitCode === 0,
					data: parsed,
				},
			};
		} catch (err) {
			return {
				success: false,
				error: createStepError(
					'parse_error',
					`Failed to parse JSON output: ${err instanceof Error ? err.message : String(err)}`
				),
			};
		}
	}

	/**
	 * Update configuration. Passing `{ transport: undefined }` clears an explicit
	 * transport override so the CLI infers it from `serverUrl`; omitting `transport`
	 * keeps the current value.
	 */
	configure(config: Partial<CliConfig>): void {
		if (config.cliPath !== undefined) this.config.cliPath = config.cliPath;
		if (config.cwd !== undefined) this.config.cwd = config.cwd;
		if (config.env !== undefined) this.config.env = config.env;
		if (config.timeout !== undefined) this.config.timeout = config.timeout;
		if (config.serverUrl !== undefined) this.config.serverUrl = config.serverUrl;
		if ('transport' in config) this.config.transport = config.transport;
		if (config.verbose !== undefined) this.config.verbose = config.verbose;
	}
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Create a CLI wrapper with the given configuration.
 */
export function createCliWrapper(config?: CliConfig): CliWrapper {
	return new CliWrapper(config);
}
