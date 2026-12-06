/**
 * @fileoverview Call command
 */

import { Writable } from 'node:stream';
import type { McpClient } from '@lushly-dev/afd-client';
import { type CommandResult, failure, isIdempotencyKey } from '@lushly-dev/afd-core';
import { createDirectApprovalExchange } from '@lushly-dev/afd-core/internal/direct-approval';
import chalk from 'chalk';
import type { Command } from 'commander';
import { approvalDetails, callWithApproval, interactiveApproval } from '../approval.js';
import { CONTEXT_META_KEY, describeArgsError, parseMetaFlags, parseToolArgs } from '../args.js';
import type { CliTransport } from '../config.js';
import {
	type ConnectFlags,
	callWithOAuthRetry,
	headersOrExit,
	isReadOnlyListedTool,
	requireClient,
} from '../connection.js';
import {
	errorFromException,
	exitCodeFor,
	exitCodes,
	exitWithFailure,
	exitWithUsageError,
	type OutputFormat,
	printResult,
	progress,
} from '../output.js';
import { terminalText } from '../terminal.js';
import {
	contextOption,
	formatOption,
	headerOption,
	metaOption,
	transportOption,
} from './options.js';
import { loadReplayTarget, ReplaySetupError } from './replay.js';

interface CallOptions extends ConnectFlags {
	connect?: string;
	transport?: CliTransport;
	timeout?: string;
	format: OutputFormat;
	verbose?: boolean;
	module?: string;
	export: string;
	approve?: boolean;
	idempotencyKey?: string;
	meta?: string[];
	context?: string;
}

/**
 * Register the call command.
 */
export function registerCallCommand(program: Command): void {
	program
		.command('call')
		.description('Call a tool/command')
		.argument('<name>', 'Tool name (e.g., document-create)')
		.argument('[args]', 'JSON object or key=value pairs (quote values with spaces)')
		.option('--connect <url>', 'Use an MCP server URL for this call without changing saved config')
		.addOption(
			transportOption(
				'Transport type for --connect (default: inferred from the URL: sse for /sse, http for /message, streamable-http otherwise)',
				undefined,
				'--transport <type>'
			)
		)
		.option('--timeout <ms>', 'Connection timeout in milliseconds')
		.addOption(headerOption())
		.addOption(formatOption())
		.option('-v, --verbose', 'Show detailed output including reasoning and sources')
		.option(
			'-m, --module <path>',
			'Run the command in-process on the registry this JavaScript module exports, instead of over MCP'
		)
		.option('--export <name>', 'Export to use from --module', 'default')
		.option(
			'--approve',
			'Approve without asking when the call is held for approval (needs --module)'
		)
		.option(
			'--idempotency-key <key>',
			'Send the call with this idempotency key (1 to 200 of A-Z a-z 0-9 . _ ~ -). Repeat a call whose outcome you do not know with the same key: a server that keeps keys answers it without applying it twice'
		)
		.addOption(metaOption())
		.addOption(contextOption())
		.addHelpText(
			'after',
			`
Approvals: when a call fails with APPROVAL_REQUIRED, an in-process call
(--module) shows the summary and expiry, asks "Approve? [y/N]" on a terminal,
and on yes retries the same command and input through a private approval
exchange. --approve approves without asking, once. Approval credentials
never appear in the held result.
With no terminal and no --approve, a token-free APPROVAL_REQUIRED result is
printed and the exit code is 1.

Over MCP the CLI cannot deliver approval evidence: tool arguments never carry
it, and MCP has no trusted channel for it yet. The result is printed unchanged.`
		)
		.action(async (name: string, args: string | undefined, options: CallOptions) => {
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

			if (options.idempotencyKey !== undefined && !isIdempotencyKey(options.idempotencyKey)) {
				return exitWithUsageError(
					'--idempotency-key must be 1 to 200 characters, each one of A-Z a-z 0-9 . _ ~ -',
					options.format
				);
			}

			if (options.module !== undefined) {
				if (options.connect !== undefined) {
					return exitWithUsageError(
						'--module and --connect cannot be used together',
						options.format,
						'Pass --module to run in-process, or --connect to call a server, not both'
					);
				}
				if (meta !== undefined) {
					return exitWithUsageError(
						'--meta and --context are sent as MCP _meta, so they need a server',
						options.format,
						'Drop --module to call a server (--connect, or the one saved by afd connect), or drop --meta and --context'
					);
				}
				// --module never reaches requireClient, which checks -H for the MCP branch, so a
				// malformed header is refused here before the module loads.
				headersOrExit(options.header, options.format);
				const result = await callInProcess(name, parsedArgs, options);
				printResult(result, { format: options.format, verbose: options.verbose });
				// Exit explicitly, since the loaded module may hold handles open.
				process.stdout.write('', () =>
					process.exit(
						result.error?.code === 'MODULE_LOAD_FAILED' ? exitCodes().usage : exitCodeFor(result)
					)
				);
				return;
			}
			if (options.approve) {
				return exitWithUsageError(
					'--approve needs --module: over MCP the CLI cannot deliver approval evidence (tool arguments never carry it)',
					options.format,
					'Drop --approve, or run the command in-process with --module'
				);
			}

			const client = await requireClient(options, {
				url: options.connect,
				transport: options.transport,
				timeout: options.timeout ? Number.parseInt(options.timeout, 10) : undefined,
				oneShot: true,
				format: options.format,
			});

			const spinner = progress(`Calling ${terminalText(name)}...`, options.format);

			try {
				const raw = await callWithOAuthRetry(
					client,
					name,
					parsedArgs,
					undefined,
					options.idempotencyKey !== undefined || meta !== undefined
						? {
								...(options.idempotencyKey !== undefined && {
									idempotencyKey: options.idempotencyKey,
								}),
								...(meta !== undefined && { meta }),
							}
						: undefined
				);
				const result = await retryableIfReadOnly(client, name, raw);
				spinner.stop();

				printResult(result, {
					format: options.format,
					verbose: options.verbose,
				});
				if (approvalDetails(result) && options.format !== 'json') {
					console.error(
						chalk.dim(
							'The CLI cannot approve a call over MCP: approval evidence needs a trusted channel, and tool arguments never carry it. Approve it in the application, or run it in-process with --module.'
						)
					);
				}

				// exitCode, not exit(): a large result piped to stdout must be written in full first.
				if (!result.success) process.exitCode = exitCodeFor(result);
			} catch (error) {
				spinner.fail(`Failed to call ${terminalText(name)}`);
				exitWithFailure(
					errorFromException(
						'Command execution failed',
						error,
						'COMMAND_EXECUTION_ERROR',
						'Check the connection with "afd status", then repeat the call if it is safe to'
					),
					exitCodes().failure,
					options.format
				);
			}
		});
}

/**
 * Run the call on the registry `options.module` exports, through the approval flow. A module
 * that cannot be loaded, or a call that throws, is a failure result.
 */
async function callInProcess(
	name: string,
	input: Record<string, unknown>,
	options: CallOptions
): Promise<CommandResult> {
	let registry: Awaited<ReturnType<typeof loadReplayTarget>>;
	try {
		registry = await loadReplayTarget(options.module as string, options.export);
	} catch (error) {
		return failure(
			errorFromException(
				'Could not load --module',
				error,
				'MODULE_LOAD_FAILED',
				error instanceof ReplaySetupError
					? error.suggestion
					: 'Check the --module path and --export name'
			)
		);
	}

	const prompt = options.approve ? undefined : interactiveApproval();
	const exchange = createDirectApprovalExchange();
	try {
		return await callWithApproval(
			name,
			// Same command, input and context on every attempt; only the evidence is added.
			(approval) =>
				registry.execute(
					name,
					input,
					exchange.bind({
						interface: 'cli',
						...(options.idempotencyKey !== undefined && { idempotencyKey: options.idempotencyKey }),
						...(approval !== undefined ? { approval } : {}),
					})
				),
			{
				approve: options.approve === true,
				exchange,
				...(prompt ? { prompt } : {}),
				// Keep stderr quiet for JSON consumers unless a human is being asked.
				output:
					options.format === 'json' && !prompt
						? new Writable({ write: (_chunk, _encoding, done) => done() })
						: process.stderr,
			}
		);
	} catch (error) {
		return failure(
			errorFromException(
				'Command execution failed',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check the command and its input, then run it again'
			)
		);
	} finally {
		exchange.dispose();
	}
}

/**
 * The CLI connects without listing tools (one call needs no list), so the client cannot tell a
 * read-only command from a write and reports a lost result as `OUTCOME_UNKNOWN`. List the tools
 * now, and when the command is read-only, report the transport's error instead: repeating it is
 * safe. If the list cannot be fetched, the result stays as it was.
 */
export async function retryableIfReadOnly(
	client: McpClient,
	name: string,
	result: CommandResult<unknown>
): Promise<CommandResult<unknown>> {
	if (result.success || result.error?.code !== 'OUTCOME_UNKNOWN') return result;
	// The client records the transport's error as details.cause (a code, or the error itself on
	// the OAuth path). Without one the server itself answered OUTCOME_UNKNOWN: keep it.
	const cause = result.error.details?.cause as unknown;
	const code =
		typeof cause === 'string'
			? cause
			: typeof (cause as { code?: unknown } | undefined)?.code === 'string'
				? (cause as { code: string }).code
				: undefined;
	if (code === undefined) return result;
	try {
		await client.refreshTools();
	} catch {
		return result;
	}
	if (!isReadOnlyListedTool(client, name)) return result;
	return failure({
		code,
		message: result.error.message.replace(/ The server may have run the command\.$/, ''),
		suggestion: `${name} is read-only, so repeating the call is safe`,
		retryable: true,
		details: result.error.details,
	});
}
