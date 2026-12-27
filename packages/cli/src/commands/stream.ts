/**
 * @fileoverview Stream command
 *
 * Execute a command with streaming results and real-time progress.
 */

import type { StreamChunk } from '@lushly-dev/afd-core';
import { isCompleteChunk, isDataChunk, isErrorChunk, isProgressChunk } from '@lushly-dev/afd-core';
import chalk from 'chalk';
import type { Command } from 'commander';
import { CONTEXT_META_KEY, describeArgsError, parseMetaFlags, parseToolArgs } from '../args.js';
import { type ConnectFlags, requireClient } from '../connection.js';
import {
	exitCodeFor,
	exitCodes,
	exitWithUsageError,
	formatConfidence,
	formatErrorSummary,
	formatValue,
	getProgressBar,
	type OutputFormat,
	printError,
	safeJson,
} from '../output.js';
import { terminalText } from '../terminal.js';
import {
	collectValues,
	contextOption,
	formatOption,
	headerOption,
	metaOption,
	streamTimeoutMs,
} from './options.js';

interface StreamOptions extends ConnectFlags {
	timeout: number;
	format: OutputFormat;
	progress: boolean;
	meta?: string[];
	context?: string;
	confirm?: string[];
}

/**
 * Register the stream command.
 */
export function registerStreamCommand(program: Command): void {
	program
		.command('stream')
		.description('Execute a command with streaming results (Ctrl+C to cancel)')
		.argument('<name>', 'Command name (e.g., export-run)')
		.argument('[args]', 'JSON object or key=value pairs (quote values with spaces)')
		.option('-t, --timeout <ms>', 'Timeout in milliseconds', streamTimeoutMs, 60000)
		.addOption(formatOption())
		.option('--no-progress', 'Hide progress updates')
		.addOption(headerOption())
		.addOption(metaOption())
		.addOption(contextOption())
		.option(
			'--confirm <command>',
			'Confirm this command up front (sent as the Afd-Confirm header), repeatable; /stream cannot ask',
			collectValues,
			[]
		)
		.action(async (name: string, args: string | undefined, options: StreamOptions) => {
			let parsedArgs: Record<string, unknown>;
			try {
				parsedArgs = parseToolArgs(args);
			} catch (error) {
				return exitWithUsageError(
					describeArgsError(error),
					options.format,
					'Pass the arguments as a JSON object or as key=value pairs'
				);
			}
			let meta: Record<string, unknown> | undefined;
			try {
				meta = parseMetaFlags(options.meta, options.context);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return exitWithUsageError(
					message,
					options.format,
					message === `--context and --meta ${CONTEXT_META_KEY} disagree`
						? 'Give the context once: drop the --meta dev.afd/context entry, or make it match --context'
						: 'Pass each --meta as key=value, once per key, and --context with a context name'
				);
			}

			const client = await requireClient(options, {
				derivedRoute: true,
				oneShot: true,
				format: options.format,
			});

			const timeout = options.timeout;
			const format = options.format;
			const showProgress = options.progress !== false;

			// Setup abort controller for Ctrl+C
			const controller = new AbortController();
			let cancelled = false;

			const cleanup = () => {
				cancelled = true;
				controller.abort();
			};

			process.on('SIGINT', cleanup);
			process.on('SIGTERM', cleanup);

			let lastProgressLine = '';

			try {
				if (format === 'text' && showProgress) {
					console.log(chalk.dim(`Streaming ${terminalText(name)}... (Ctrl+C to cancel)`));
					console.log();
				}

				for await (const chunk of client.stream(name, parsedArgs, {
					signal: controller.signal,
					timeout,
					...(meta !== undefined && { meta }),
					...(options.confirm && options.confirm.length > 0 && { confirm: options.confirm }),
				})) {
					if (format === 'json') {
						console.log(safeJson(chunk));
						if (isErrorChunk(chunk)) {
							process.exitCode = exitCodeFor({ success: false, error: chunk.error });
							break;
						}
						continue;
					}

					// Text format
					const failed = handleTextChunk(chunk, {
						showProgress,
						setLastProgressLine: (line) => {
							lastProgressLine = line;
						},
						clearProgress: () => {
							if (lastProgressLine) {
								process.stdout.write(`\r${' '.repeat(lastProgressLine.length)}\r`);
								lastProgressLine = '';
							}
						},
					});
					if (failed) {
						process.exitCode = isErrorChunk(chunk)
							? exitCodeFor({ success: false, error: chunk.error })
							: exitCodes().failure;
						break;
					}
				}
			} catch (error) {
				if (!cancelled) {
					if (format === 'json') {
						console.log(
							safeJson({
								type: 'error',
								error: {
									code: 'STREAM_FAILED',
									message: error instanceof Error ? error.message : String(error),
									suggestion: 'Check the connection and retry the stream',
								},
								chunksBeforeError: 0,
								recoverable: true,
							})
						);
					} else {
						printError('Stream failed', error instanceof Error ? error : undefined);
					}
					process.exitCode = exitCodes().failure;
				}
			} finally {
				process.off('SIGINT', cleanup);
				process.off('SIGTERM', cleanup);

				if (cancelled) {
					if (lastProgressLine) {
						process.stdout.write(`\r${' '.repeat(lastProgressLine.length)}\r`);
					}
					if (format === 'text') {
						console.log();
						console.log(chalk.yellow('⚠ Stream cancelled by user'));
					}
					process.exitCode = 130; // Standard Ctrl+C exit code
				}
			}
		});
}

/**
 * Handle a stream chunk in text format. Every server-provided value, including
 * string data, is passed through `terminalText`.
 */
function handleTextChunk<T>(
	chunk: StreamChunk<T>,
	options: {
		showProgress: boolean;
		setLastProgressLine: (line: string) => void;
		clearProgress: () => void;
	}
): boolean {
	const { showProgress, clearProgress, setLastProgressLine } = options;

	if (isProgressChunk(chunk)) {
		if (!showProgress) return false;

		// Clear previous progress line
		clearProgress();

		const percent = Math.round(chunk.progress * 100);
		const bar = getProgressBar(chunk.progress);
		const message = terminalText(chunk.message || '');
		const items =
			chunk.itemsProcessed !== undefined && chunk.itemsTotal !== undefined
				? terminalText(` (${chunk.itemsProcessed}/${chunk.itemsTotal})`)
				: '';

		const line = `${bar} ${percent}%${items} ${chalk.dim(message)}`;
		process.stdout.write(line);
		setLastProgressLine(line);
	} else if (isDataChunk(chunk)) {
		// Clear any progress line
		clearProgress();

		// Print the data
		const data = chunk.data;
		if (typeof data === 'string') {
			process.stdout.write(terminalText(data));
		} else {
			console.log(formatValue(data));
		}

		if (chunk.isLast) {
			console.log();
		}
	} else if (isCompleteChunk(chunk)) {
		clearProgress();
		console.log();
		console.log(chalk.green('✓ Stream complete'));

		if (chunk.totalChunks > 0) {
			console.log(chalk.dim(`  Chunks: ${terminalText(chunk.totalChunks)}`));
		}
		console.log(chalk.dim(`  Duration: ${terminalText(chunk.totalDurationMs)}ms`));

		if (chunk.confidence !== undefined) {
			console.log(chalk.dim('  Confidence:'), formatConfidence(chunk.confidence));
		}

		if (chunk.reasoning) {
			console.log(chalk.dim(`  ${terminalText(chunk.reasoning)}`));
		}

		if (chunk.data !== undefined) {
			console.log();
			console.log(chalk.bold('Final Result:'));
			console.log(terminalText(JSON.stringify(chunk.data, null, 2)));
		}
	} else if (isErrorChunk(chunk)) {
		clearProgress();
		console.log();
		console.log(chalk.red('✗ Stream error'));
		console.log(`  ${chalk.red('Error:')} ${formatErrorSummary(chunk.error)}`);

		if (chunk.error.suggestion) {
			console.log(`  ${chalk.dim('Suggestion:')} ${terminalText(chunk.error.suggestion)}`);
		}

		if (chunk.chunksBeforeError > 0) {
			console.log(chalk.dim(`  Chunks before error: ${terminalText(chunk.chunksBeforeError)}`));
		}

		if (chunk.recoverable) {
			console.log(chalk.dim('  This error may be recoverable'));
			if (chunk.resumeFrom !== undefined) {
				console.log(chalk.dim(`  Resume from: ${terminalText(chunk.resumeFrom)}`));
			}
		}

		return true;
	}
	return false;
}
