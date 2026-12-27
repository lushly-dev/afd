/**
 * @fileoverview Batch command
 *
 * Execute multiple commands in a single request with partial success semantics.
 */

import type { BatchCommand, BatchOptions, BatchResult } from '@lushly-dev/afd-core';
import chalk from 'chalk';
import type { Command } from 'commander';
import { type ConnectFlags, requireClient } from '../connection.js';
import {
	errorFromException,
	exitCodeFor,
	exitCodes,
	exitWithFailure,
	exitWithUsageError,
	formatConfidence,
	formatErrorSummary,
	type OutputFormat,
	partialBatchExitCode,
	progress,
	safeJson,
} from '../output.js';
import { terminalText } from '../terminal.js';
import { formatOption, headerOption, positiveInteger, timeoutMs } from './options.js';

interface BatchCliOptions extends ConnectFlags {
	stopOnError: boolean;
	atomic: boolean;
	timeout: number;
	parallel: number;
	format: OutputFormat;
	verbose?: boolean;
}

/** Read and normalize the batch argument: a JSON array or a path to a `.json` file. */
async function parseBatchCommands(commandsArg: string): Promise<BatchCommand[]> {
	let commands: unknown;
	if (commandsArg.endsWith('.json')) {
		const fs = await import('node:fs/promises');
		commands = JSON.parse(await fs.readFile(commandsArg, 'utf-8'));
	} else {
		commands = JSON.parse(commandsArg);
	}

	if (!Array.isArray(commands)) {
		throw new Error('Commands must be an array');
	}

	// Accept `name`/`args` as aliases of `command`/`input`.
	return commands.map((entry: unknown, index): BatchCommand => {
		const cmd = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
			string,
			unknown
		>;
		const command = cmd.command ?? cmd.name;
		if (typeof command !== 'string' || command === '') {
			throw new Error(`Command at index ${index} is missing 'command' field`);
		}
		return {
			id: typeof cmd.id === 'string' ? cmd.id : `cmd-${index}`,
			command,
			input: (cmd.input ?? cmd.args ?? {}) as BatchCommand['input'],
		};
	});
}

/**
 * Register the batch command.
 */
export function registerBatchCommand(program: Command): void {
	program
		.command('batch')
		.description('Execute multiple commands in a single batch request')
		.argument(
			'<commands>',
			'JSON array of commands: [{"command":"name","input":{}},...] or file path'
		)
		.option('-s, --stop-on-error', 'Stop execution on first error', false)
		.option(
			'--atomic',
			'Validate all entries up front, execute sequentially, and roll back via undoCommand on first failure',
			false
		)
		.option('-t, --timeout <ms>', 'Timeout for entire batch in milliseconds', timeoutMs, 30000)
		.option('-p, --parallel <n>', 'Maximum parallel commands (1 = sequential)', positiveInteger, 1)
		.addOption(formatOption())
		.option('-v, --verbose', 'Show detailed output for each command')
		.addOption(headerOption())
		.action(async (commandsArg: string, options: BatchCliOptions) => {
			let commands: BatchCommand[];
			try {
				commands = await parseBatchCommands(commandsArg);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return exitWithUsageError(
					`Invalid commands format: ${msg}`,
					options.format,
					'Pass a JSON array such as [{"command":"todo-create","input":{"title":"Task 1"}}], or the path of a file holding one'
				);
			}

			const client = await requireClient(options, { oneShot: true, format: options.format });

			const batchOptions: BatchOptions = {
				stopOnError: options.stopOnError,
				timeout: options.timeout,
				parallelism: options.parallel,
				...(options.atomic ? { atomic: true } : {}),
			};

			const spinner = progress(
				`Executing batch of ${commands.length} command(s)...`,
				options.format
			);

			try {
				const result = await client.batch(commands, batchOptions);
				spinner.stop();

				// Output result
				printBatchResult(result, {
					format: options.format,
					verbose: options.verbose,
				});

				// A failed command, even in a batch that partly succeeded, is a command failure.
				// exitCode, not exit(): a large result piped to stdout must be written in full first.
				if (!result.success) {
					process.exitCode = exitCodeFor(result);
				} else if (result.summary.failureCount > 0) {
					process.exitCode = partialBatchExitCode();
				}
			} catch (error) {
				spinner.fail('Batch execution failed');
				exitWithFailure(
					errorFromException(
						'Batch execution error',
						error,
						'COMMAND_EXECUTION_ERROR',
						'Check the connection with "afd status" before repeating the batch'
					),
					exitCodes().failure,
					options.format
				);
			}
		});
}

/**
 * Print batch result in the appropriate format. Every server-provided value is
 * passed through `terminalText` in text mode and `safeJson` in JSON mode.
 */
function printBatchResult<T>(
	result: BatchResult<T>,
	options: {
		format?: OutputFormat;
		verbose?: boolean;
	}
): void {
	const { format = 'text', verbose = false } = options;

	if (format === 'json') {
		console.log(safeJson(result, 2));
		return;
	}

	// Text format
	const { summary, timing } = result;

	// Header with overall status
	if (result.success && summary.failureCount === 0) {
		console.log(chalk.green('✓ Batch completed successfully'));
	} else if (result.success && summary.failureCount > 0) {
		console.log(chalk.yellow('⚠ Batch completed with partial failures'));
	} else {
		console.log(chalk.red('✗ Batch failed'));
	}

	// Summary stats
	console.log();
	console.log(chalk.bold('Summary:'));
	console.log(`  Total:    ${terminalText(summary.total)}`);
	console.log(`  Success:  ${chalk.green(terminalText(summary.successCount))}`);
	if (summary.failureCount > 0) {
		console.log(`  Failed:   ${chalk.red(terminalText(summary.failureCount))}`);
	}
	if (summary.skippedCount > 0) {
		console.log(`  Skipped:  ${chalk.dim(terminalText(summary.skippedCount))}`);
	}
	if (summary.atomic) {
		console.log(`  Atomic:   ${terminalText('true')}`);
		console.log(`  Rolled back: ${terminalText(summary.rolledBack ?? 0)}`);
		if (summary.notRolledBack && summary.notRolledBack.length > 0) {
			console.log(
				`  Not rolled back: ${chalk.red(terminalText(summary.notRolledBack.join(', ')))}`
			);
		}
	}

	// Timing
	console.log();
	console.log(chalk.bold('Timing:'));
	console.log(`  Total:    ${terminalText(timing.totalMs)}ms`);
	console.log(`  Average:  ${Number(timing.averageMs).toFixed(1)}ms/command`);

	// Confidence
	console.log();
	console.log(chalk.bold('Confidence:'), formatConfidence(result.confidence));

	// Reasoning
	if (result.reasoning) {
		console.log(chalk.dim(`  ${terminalText(result.reasoning)}`));
	}

	// Individual results (verbose mode)
	if (verbose && result.results.length > 0) {
		console.log();
		console.log(chalk.bold('Command Results:'));

		for (const cmdResult of result.results) {
			const status = cmdResult.result.success ? chalk.green('✓') : chalk.red('✗');
			const id = terminalText(cmdResult.id || `#${cmdResult.index}`);
			const command = terminalText(cmdResult.command);
			const duration = terminalText(cmdResult.durationMs);

			console.log();
			console.log(`  ${status} ${chalk.cyan(command)} ${chalk.dim(`(${id}, ${duration}ms)`)}`);

			if (cmdResult.result.success && cmdResult.result.data !== undefined) {
				const dataPreview = JSON.stringify(cmdResult.result.data);
				const truncated =
					dataPreview.length > 100 ? `${dataPreview.slice(0, 100)}...` : dataPreview;
				console.log(`    ${chalk.dim('Data:')} ${terminalText(truncated)}`);
			}

			if (!cmdResult.result.success && cmdResult.result.error) {
				console.log(`    ${chalk.red('Error:')} ${formatErrorSummary(cmdResult.result.error)}`);
				if (cmdResult.result.error.suggestion) {
					console.log(
						`    ${chalk.dim('Suggestion:')} ${terminalText(cmdResult.result.error.suggestion)}`
					);
				}
			}
		}
	}

	// Warnings
	if (result.warnings && result.warnings.length > 0) {
		console.log();
		console.log(chalk.yellow('Warnings:'));
		for (const warning of result.warnings) {
			console.log(
				`  ⚠ ${terminalText(`[${warning.code}] ${warning.message} (${warning.commandId})`)}`
			);
		}
	}

	// Error (batch-level failure)
	if (result.error) {
		console.log();
		console.log(chalk.red('Error:'), formatErrorSummary(result.error));
		if (result.error.suggestion) {
			console.log(chalk.dim('Suggestion:'), terminalText(result.error.suggestion));
		}
	}
}
