/**
 * @fileoverview Output shared by the `afd scenario` commands: `--json` prints a command's bare
 * report, `AFD_FORMAT=json` one `CommandResult` around it. The flag wins when both are set.
 */

import {
	type CommandError,
	type CommandResult,
	failure,
	success,
	type Warning,
} from '@lushly-dev/afd-core';
import type { Ora } from 'ora';
import { isUnauthorizedError } from '../connection.js';
import {
	defaultFormat,
	errorFromException,
	exitCodes,
	exitCodesOptedIn,
	exitWithFailure,
	type OutputFormat,
	printError,
	printResult,
	safeJson,
} from '../output.js';

/** The option that asks a scenario command for its bare report. */
export interface ReportOptions {
	json?: boolean;
}

/** JSON with the command's own `--json` flag or `AFD_FORMAT=json`, its failures included. */
export function scenarioFormat(options: ReportOptions): OutputFormat {
	return options.json ? 'json' : defaultFormat();
}

/**
 * Print a finished report as JSON: bare with `--json`, otherwise as a `CommandResult`, a failure
 * with the report in `error.details` when `failed` is given.
 */
export function printJsonReport(
	options: ReportOptions,
	report: object,
	failed: Pick<CommandError, 'code' | 'message' | 'suggestion'> | undefined,
	warnings: Warning[] = []
): void {
	if (options.json) {
		console.log(safeJson(report, 2));
		return;
	}
	const extra = warnings.length > 0 ? { warnings } : {};
	const result: CommandResult<object> = failed
		? failure({ ...failed, retryable: false, details: { ...report } }, extra)
		: success(report, extra);
	printResult(result, { format: 'json' });
}

/**
 * Exit because the command ended before it had a report. With `AFD_FORMAT` set, `error` is
 * printed in that format and `exitCode` used, as every command does; without it, `legacy` is
 * printed as text and the exit code is 1. `--json` asks for a report, so it changes neither.
 */
export function exitWithoutReport(
	spinner: { ora: Ora | null; text: string },
	error: CommandError,
	exitCode: number,
	legacy: { message: string; cause?: unknown }
): never {
	spinner.ora?.fail(spinner.text);
	if (exitCodesOptedIn()) return exitWithFailure(error, exitCode, defaultFormat());
	printError(legacy.message, legacy.cause instanceof Error ? legacy.cause : undefined);
	return process.exit(1);
}

/**
 * The error for a server that a scenario command could not connect to. With `AFD_FORMAT=json` its
 * code is `CONNECTION_ERROR` or `UNAUTHORIZED`, as other commands report it; otherwise the
 * client's own code is kept, as `scenario run --json` has always printed it.
 */
export function connectionFailure(error: unknown): CommandError {
	const unauthorized = isUnauthorizedError(error);
	const named = defaultFormat() === 'json';
	const failed = errorFromException(
		'Could not connect to MCP server',
		error,
		'CONNECTION_ERROR',
		named && unauthorized
			? 'Sign in with "afd auth login <url>", or pass --header "Name: value"'
			: 'Check --server, --transport and any --header the server needs'
	);
	if (!named) return failed;
	return {
		...failed,
		code: unauthorized ? 'UNAUTHORIZED' : 'CONNECTION_ERROR',
		retryable: !unauthorized,
	};
}

/**
 * Load the `--commands` list, or exit: the option's value is refused, so it is a usage error.
 */
export async function expectedCommandsOrExit(
	load: () => Promise<string[]>,
	spinner: { ora: Ora | null; text: string }
): Promise<string[]> {
	try {
		return await load();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return exitWithoutReport(
			spinner,
			{
				code: 'INVALID_COMMAND_ARGS',
				message,
				suggestion:
					'Pass --commands a comma-separated list, or the path of a JSON or text file of command names',
				retryable: false,
			},
			exitCodes().usage,
			{ message, cause: error }
		);
	}
}

/** The error for a `scenario init` that could not write `path`. */
export function initFailure(path: string, error: unknown): CommandError {
	const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
	if (code === 'EEXIST' && syscall === 'open') {
		return {
			code: 'ALREADY_EXISTS',
			message: `${path} already exists, so it was left as it is`,
			suggestion: 'Choose another path with --output, or move the existing file first',
			retryable: false,
		};
	}
	// mkdir's codes for a file where a folder is needed: the direct parent, or one further up.
	if (code === 'EEXIST' || code === 'ENOTDIR') {
		return {
			code: 'NOT_A_DIRECTORY',
			message: `Could not create ${path}: a parent of the path is a file, not a folder`,
			suggestion: 'Choose a path whose parents are folders with --output',
			retryable: false,
		};
	}
	return {
		...errorFromException(
			'Failed to create scenario file',
			error,
			'WRITE_FAILED',
			'Check that you can write to the folder, or choose another path with --output'
		),
		// Not the system's own code (EACCES): the message has it.
		code: 'WRITE_FAILED',
		retryable: false,
	};
}
