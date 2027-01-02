/**
 * @fileoverview Output formatting utilities
 *
 * Text output passes every server-provided string through
 * `sanitizeForTerminal`, so a server cannot send escape sequences to the
 * user's terminal. JSON output is printed with `safeJson`, which also escapes
 * DEL (`0x7f`) and C1 (`0x80`–`0x9f`) control characters that `JSON.stringify`
 * leaves raw.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { McpClient } from '@lushly-dev/afd-client';
import type { CommandError, CommandResult, McpTool } from '@lushly-dev/afd-core';
import { isFailure, isSuccess } from '@lushly-dev/afd-core';
import chalk from 'chalk';
import ora, { type Ora } from 'ora';
import { redactUrl } from './credentials.js';

/**
 * `text` with every http(s) URL in it redacted (`redactUrl`): a fetch error repeats the URL it
 * failed on, user, password and token query parameters included.
 */
export function redactUrlsIn(text: string): string {
	return text.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactUrl(url));
}

import { sanitizeForTerminal, terminalText } from './terminal.js';
import { toolCategory } from './tool-category.js';

export type OutputFormat = 'json' | 'text' | 'table';

/**
 * The CLI's exit codes with `AFD_FORMAT` set, the same for every command (README, "Exit codes").
 * A stream stopped with Ctrl+C exits 130, the shell's convention. Without `AFD_FORMAT` the CLI
 * keeps its earlier codes ({@link LEGACY_EXIT_CODES}) until the next major release.
 */
export const EXIT_CODES = {
	/** The command ran and succeeded. */
	success: 0,
	/** The command ran and failed, or a batch had a failed command. */
	failure: 1,
	/** The arguments or options were refused before anything was sent. */
	usage: 2,
	/** No server is configured, or the CLI could not connect to it. */
	notConnected: 3,
	/** The request may have been applied: `OUTCOME_UNKNOWN`. Check before repeating it. */
	outcomeUnknown: 4,
} as const;

/**
 * The exit codes without `AFD_FORMAT`, as before it existed: every failure exits 1, and a batch
 * in which some commands failed exits 2. The next major release drops them.
 */
export const LEGACY_EXIT_CODES = {
	success: 0,
	failure: 1,
	usage: 1,
	notConnected: 1,
	outcomeUnknown: 1,
} as const;

/** Environment variable that sets the default output format (`json` or `text`). */
export const FORMAT_ENV = 'AFD_FORMAT';

/** `AFD_FORMAT` when it is `json` or `text`. */
function formatFromEnv(): 'json' | 'text' | undefined {
	const fromEnv = process.env[FORMAT_ENV]?.trim().toLowerCase();
	return fromEnv === 'json' || fromEnv === 'text' ? fromEnv : undefined;
}

/**
 * Whether the caller opted in to the exit codes of {@link EXIT_CODES}, by setting `AFD_FORMAT`.
 * The next major release makes them the only ones.
 */
export function exitCodesOptedIn(): boolean {
	return formatFromEnv() !== undefined;
}

/** The exit codes in force: {@link EXIT_CODES} with `AFD_FORMAT` set, otherwise the earlier ones. */
export function exitCodes(): { readonly [K in keyof typeof EXIT_CODES]: number } {
	return exitCodesOptedIn() ? EXIT_CODES : LEGACY_EXIT_CODES;
}

/** The exit code of a batch that ran but in which some command failed. */
export function partialBatchExitCode(): number {
	return exitCodesOptedIn() ? EXIT_CODES.failure : 2;
}

/** The default `--format`: `AFD_FORMAT` when it is `json` or `text`, otherwise `text`. */
export function defaultFormat(): 'json' | 'text' {
	return formatFromEnv() ?? 'text';
}

/** The exit code for a command's result. */
export function exitCodeFor(
	result: Pick<CommandResult, 'success'> & { error?: { code?: string } }
): number {
	const codes = exitCodes();
	if (result.success) return codes.success;
	switch (result.error?.code) {
		case 'OUTCOME_UNKNOWN':
			return codes.outcomeUnknown;
		case 'NOT_CONNECTED':
			return codes.notConnected;
		default:
			return codes.failure;
	}
}

/**
 * Serialize `value` as JSON with DEL (`0x7f`) and C1 control characters (`0x80`–`0x9f`)
 * escaped as `\u00xx`. `JSON.stringify` escapes C0 (`0x00`–`0x1f`) only, so without this
 * server-controlled text could emit raw 8-bit CSI (`0x9b`) or OSC (`0x9d`) to a terminal,
 * while `JSON.parse` still restores the exact original value.
 */
export function safeJson(value: unknown, space?: number): string {
	const json = JSON.stringify(value, null, space);
	let out = '';
	let start = 0;
	for (let i = 0; i < json.length; i++) {
		const code = json.charCodeAt(i);
		if (code >= 0x7f && code <= 0x9f) {
			out += `${json.slice(start, i)}\\u${code.toString(16).padStart(4, '0')}`;
			start = i + 1;
		}
	}
	return start === 0 ? json : out + json.slice(start);
}

/**
 * Print a failure the CLI raises itself (a refused argument, no connection). With
 * `json` it is a `CommandResult` failure on stdout, as a server's failure is, on one line so a
 * reader of `afd stream`'s one-chunk-per-line output can parse it too; otherwise the message
 * and suggestion go to stderr. Without a format, the default (`defaultFormat`) decides.
 */
function printFailure(error: CommandError, format: OutputFormat | undefined): void {
	// A command without -f follows the default, so a piped `afd connect` fails in JSON too.
	if ((format ?? defaultFormat()) === 'json') {
		console.log(safeJson({ success: false, error }));
	} else {
		console.error(chalk.red('Error:'), sanitizeForTerminal(error.message));
		console.error(chalk.dim('Suggestion:'), terminalText(error.suggestion ?? ''));
	}
}

export function exitWithFailure(
	error: CommandError,
	exitCode: number,
	format: OutputFormat | undefined
): never {
	printFailure(error, format);
	return process.exit(exitCode);
}

/** A spinner on stderr for text output; silent with JSON, so an agent's stderr stays quiet. */
export function progress(text: string, format: OutputFormat | undefined): Ora {
	return ora({ text, isSilent: (format ?? defaultFormat()) === 'json' }).start();
}

// Only runCli handles thrown usage errors. Direct createCli callers retain the default exit
// behaviour, including when two parses overlap.
export const throwOnUsageError = new AsyncLocalStorage<boolean>();

export class UsageError extends Error {
	constructor(
		message: string,
		readonly format: OutputFormat | undefined,
		readonly suggestion = 'Run the command with --help to see its arguments and options'
	) {
		super(message);
	}

	print(): void {
		printFailure(
			{
				code: 'INVALID_COMMAND_ARGS',
				message: this.message,
				suggestion: this.suggestion,
				retryable: false,
			},
			this.format
		);
	}
}

/** Stop even a nested argument parser before it can attempt a connection. */
export function exitWithUsageError(
	message: string,
	format: OutputFormat | undefined,
	suggestion?: string
): never {
	const error = new UsageError(message, format, suggestion);
	if (throwOnUsageError.getStore()) throw error;
	error.print();
	return process.exit(exitCodes().usage);
}

/**
 * Output options.
 */
export interface OutputOptions {
	format?: OutputFormat;
	verbose?: boolean;
	color?: boolean;
}

/**
 * Format and print a CommandResult.
 */
export function printResult<T>(result: CommandResult<T>, options: OutputOptions = {}): void {
	const { format = 'text', verbose = false } = options;

	if (format === 'json') {
		console.log(safeJson(result, 2));
		return;
	}

	// Text format
	if (isSuccess(result)) {
		console.log(chalk.green('✓ Success'));

		if (result.data !== undefined) {
			console.log();
			console.log(chalk.bold('Data:'));
			console.log(formatValue(result.data));
		}

		// Show UX fields if present
		if (result.confidence !== undefined) {
			console.log();
			console.log(chalk.dim('Confidence:'), formatConfidence(result.confidence));
		}

		if (result.reasoning && verbose) {
			console.log();
			console.log(chalk.dim('Reasoning:'), terminalText(result.reasoning));
		}

		if (result.sources && result.sources.length > 0 && verbose) {
			console.log();
			console.log(chalk.dim('Sources:'));
			for (const source of result.sources) {
				const location = source.location ? ` (${source.location})` : '';
				console.log(`  - ${terminalText(`${source.title || source.type}${location}`)}`);
			}
		}

		if (result.warnings && result.warnings.length > 0) {
			console.log();
			for (const warning of result.warnings) {
				console.log(chalk.yellow(`⚠ ${terminalText(warning.message)}`));
			}
		}
	} else if (isFailure(result)) {
		// isFailure only checks `success === false`; a server may omit `error`.
		const error: Partial<CommandError> & Pick<CommandError, 'code' | 'message'> = result.error ?? {
			code: 'UNKNOWN_ERROR',
			message: 'The command failed without error details',
		};
		console.log(chalk.red('✗ Failed'));
		console.log();
		console.log(chalk.bold('Error:'), formatErrorSummary(error));

		if (error.suggestion) {
			console.log();
			console.log(chalk.dim('Suggestion:'), terminalText(error.suggestion));
		}

		if (error.retryable) {
			console.log(chalk.dim('(This error may be resolved by retrying)'));
		}

		if (verbose && error.details) {
			console.log();
			console.log(chalk.dim('Details:'));
			console.log(formatValue(error.details));
		}
	}
}

/**
 * Format a list of tools, grouped by `_meta.category` (else the kebab-case
 * `domain-` prefix of the name).
 */
export function printTools(tools: McpTool[], options: OutputOptions = {}): void {
	const { format = 'text' } = options;

	if (format === 'json') {
		console.log(safeJson(tools, 2));
		return;
	}

	if (tools.length === 0) {
		console.log(chalk.dim('No tools available'));
		return;
	}

	console.log(chalk.bold(`Available Tools (${tools.length}):`));
	console.log();

	const grouped = new Map<string, McpTool[]>();
	for (const tool of tools) {
		const category = toolCategory(tool);
		const group = grouped.get(category) ?? [];
		group.push(tool);
		grouped.set(category, group);
	}

	for (const [category, categoryTools] of grouped) {
		console.log(chalk.cyan(`  ${terminalText(category)}/`));
		for (const tool of categoryTools) {
			console.log(`    ${chalk.white(terminalText(tool.name))}${toolHints(tool)}`);
			if (tool.description) {
				console.log(`      ${chalk.dim(terminalText(tool.description))}`);
			}
		}
		console.log();
	}
}

/**
 * Safety hints from a tool's `_meta`, such as ` (destructive, undoable)`. Empty when
 * neither is set. Grouped tools carry these per action, so they get no hint.
 */
function toolHints(tool: McpTool): string {
	const hints = [
		tool._meta?.destructive === true && 'destructive',
		tool._meta?.undoable === true && 'undoable',
	].filter(Boolean);
	return hints.length > 0 ? ` ${chalk.dim(`(${hints.join(', ')})`)}` : '';
}

/**
 * Print connection status. Credentials in the URL are redacted.
 */
export function printStatus(status: {
	connected: boolean;
	url?: string | null;
	serverName?: string;
	serverVersion?: string;
}): void {
	if (status.connected) {
		console.log(chalk.green('● Connected'));
		if (status.url) {
			console.log(chalk.dim('  URL:'), terminalText(redactUrl(status.url)));
		}
		if (status.serverName) {
			console.log(
				chalk.dim('  Server:'),
				terminalText(`${status.serverName} v${status.serverVersion || '?'}`)
			);
		}
	} else {
		console.log(chalk.dim('○ Not connected'));
	}
}

/** Print the status of a client, or "Not connected" without one. */
export function printClientStatus(client: Pick<McpClient, 'getStatus'> | null): void {
	if (!client) {
		printStatus({ connected: false });
		return;
	}
	const status = client.getStatus();
	printStatus({
		connected: status.state === 'connected',
		url: status.url,
		serverName: status.serverInfo?.name,
		serverVersion: status.serverInfo?.version,
	});
}

/**
 * Print an error message. Both the message and the error's own message may
 * carry server text, so both are sanitized.
 */
export function printError(message: string, error?: Error): void {
	console.error(chalk.red('Error:'), sanitizeForTerminal(message));
	if (error?.message && error.message !== message) {
		console.error(chalk.dim(terminalText(error.message)));
	}
	const suggestion =
		error &&
		'suggestion' in error &&
		typeof (error as { suggestion?: unknown }).suggestion === 'string'
			? (error as { suggestion: string }).suggestion
			: undefined;
	if (suggestion) {
		console.error(chalk.dim('Suggestion:'), terminalText(suggestion));
	}
}

/**
 * Print a success message.
 */
export function printSuccess(message: string): void {
	console.log(chalk.green('✓'), sanitizeForTerminal(message));
}

/**
 * Print an info message.
 */
export function printInfo(message: string): void {
	console.log(chalk.blue('ℹ'), sanitizeForTerminal(message));
}

/**
 * Print a warning message.
 */
export function printWarning(message: string): void {
	console.log(chalk.yellow('⚠'), sanitizeForTerminal(message));
}

/**
 * Format a value for display. Strings print as they are; anything else as
 * indented JSON. Either way the result is safe for the terminal.
 */
export function formatValue(value: unknown, indent = 2): string {
	return terminalText(typeof value === 'string' ? value : JSON.stringify(value, null, indent));
}

/** `[CODE] message` for a command error, safe for the terminal. */
export function formatErrorSummary(error: Pick<CommandError, 'code' | 'message'>): string {
	return terminalText(`[${error.code}] ${error.message}`);
}

/**
 * Render a fixed-width bar for a 0-1 ratio.
 *
 * Servers are not trusted to stay in range: values above 1, below 0 or NaN are
 * clamped, because `String.prototype.repeat` throws on a negative count.
 */
export function renderBar(ratio: number, width: number, color: (text: string) => string): string {
	const clamped = Number.isNaN(ratio) ? 0 : Math.min(1, Math.max(0, ratio));
	const filled = Math.round(clamped * width);
	return color('█'.repeat(filled)) + chalk.dim('░'.repeat(width - filled));
}

/**
 * Create a visual confidence bar, colored by confidence level.
 */
export function getConfidenceBar(confidence: number): string {
	const color = confidence >= 0.8 ? chalk.green : confidence >= 0.5 ? chalk.yellow : chalk.red;
	return renderBar(confidence, 10, color);
}

/** Confidence bar followed by the percentage, e.g. `████████░░ 80%`. */
export function formatConfidence(confidence: number): string {
	return `${getConfidenceBar(Number(confidence))} ${Math.round(Number(confidence) * 100)}%`;
}

/**
 * Create a visual progress bar.
 */
export function getProgressBar(progress: number): string {
	return chalk.cyan('[') + renderBar(progress, 20, chalk.cyan) + chalk.cyan(']');
}

/**
 * A `CommandError` for an exception the CLI caught: its own `code` and `suggestion` when it
 * carries them (`OAuthFlowError`, `TokenStoreError`, a client error), otherwise `fallbackCode`.
 * The message is `prefix: message`.
 */
export function errorFromException(
	prefix: string,
	error: unknown,
	fallbackCode: string,
	fallbackSuggestion: string
): CommandError {
	// Nested parsers (scenario run, auth logout) can reject input inside a command catch.
	if (error instanceof UsageError) throw error;
	const record = (typeof error === 'object' && error !== null ? error : {}) as {
		code?: unknown;
		suggestion?: unknown;
		message?: unknown;
	};
	const detail = redactUrlsIn(
		typeof record.message === 'string' && record.message !== '' ? record.message : String(error)
	);
	return {
		code:
			typeof record.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(record.code)
				? record.code
				: fallbackCode,
		message: `${prefix}: ${detail}`,
		suggestion: typeof record.suggestion === 'string' ? record.suggestion : fallbackSuggestion,
	};
}
