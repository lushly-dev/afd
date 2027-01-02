/**
 * @fileoverview Main CLI setup
 */

import { Command, CommanderError } from 'commander';
import { registerAuthCommand } from './commands/auth.js';
import { registerBatchCommand } from './commands/batch.js';
import { registerCallCommand } from './commands/call.js';
import {
	registerConnectCommand,
	registerDisconnectCommand,
	registerStatusCommand,
} from './commands/connect.js';
import { registerReplayCommand } from './commands/replay.js';
import { registerScenarioCommand } from './commands/scenario.js';
import { registerShellCommand } from './commands/shell.js';
import { registerStreamCommand } from './commands/stream.js';
import { registerToolsCommand } from './commands/tools.js';
import { registerValidateCommand } from './commands/validate.js';
import {
	defaultFormat,
	EXIT_CODES,
	exitCodes,
	exitWithFailure,
	type OutputFormat,
	redactUrlsIn,
	throwOnUsageError,
	UsageError,
} from './output.js';
import { CLI_VERSION } from './version.js';

/**
 * The output format `args` asks for: the last `-f`/`--format` value, or the default (JSON when
 * stdout is not a terminal). Read before Commander parses, so a usage error can be printed in
 * the format the caller expects.
 */
export function requestedFormat(args: readonly string[]): OutputFormat {
	let format: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === '--') break;
		if (arg === '-f' || arg === '--format') format = args[index + 1];
		else if (arg.startsWith('--format=')) format = arg.slice('--format='.length);
		else if (/^-f[^-]/.test(arg)) format = arg.slice(2);
	}
	return format === 'json' || format === 'text' ? format : defaultFormat();
}

/** Options for {@link createCli}. */
export interface CreateCliOptions {
	/**
	 * Throw a `CommanderError` instead of exiting on a usage error, and leave its message to the
	 * caller. {@link runCli} sets it so a usage error exits with the usage code (2 with `AFD_FORMAT`
	 * set, 1 without) in the requested format; without it,
	 * Commander prints the error and exits as it always has.
	 */
	throwOnUsageError?: boolean;
}

/**
 * Create the CLI program. With `throwOnUsageError`, `args` (default: the process's arguments)
 * decides the format of a usage error: with JSON, Commander writes nothing to stderr.
 */
export function createCli(
	args: readonly string[] = process.argv.slice(2),
	options: CreateCliOptions = {}
): Command {
	const program = new Command();
	const json = requestedFormat(args) === 'json';

	program
		.name('afd')
		.description(
			'Agent-First Development CLI - Build software where AI agents are first-class users'
		)
		.version(CLI_VERSION)
		.addHelpText(
			'after',
			`
Output: -f json or -f text (default text). With -f json every failure,
including a refused argument or a failed connection, is a CommandResult on
stdout.

Agents: set AFD_FORMAT=json (or text). It sets the default format and turns on
the exit codes: 0 success, 1 command failure (a failed command, or any failed
command in a batch), 2 usage (arguments or options refused), 3 not connected
(no server saved, or the connection failed), 4 outcome unknown (OUTCOME_UNKNOWN:
the request may have been applied). Without AFD_FORMAT every failure exits 1
and a batch with a failed command exits 2; the next major release makes the
new codes the only ones. A stream stopped with Ctrl+C exits 130.`
		);
	if (options.throwOnUsageError) {
		// Subcommands copy these settings when they are created, so set them first. Commander then
		// throws instead of exiting; runCli prints the error once, in the requested format. With
		// JSON, the help Commander writes to stderr for a missing subcommand is dropped too.
		program.exitOverride().configureOutput({
			outputError: () => {},
			writeErr: (text) => {
				if (!json) process.stderr.write(text);
			},
		});
	}

	// Register commands
	registerAuthCommand(program);
	registerConnectCommand(program);
	registerDisconnectCommand(program);
	registerStatusCommand(program);
	registerToolsCommand(program);
	registerCallCommand(program);
	registerBatchCommand(program);
	registerStreamCommand(program);
	registerValidateCommand(program);
	registerShellCommand(program);
	registerScenarioCommand(program);
	registerReplayCommand(program);

	return program;
}

/** Commander's codes for help and version output, which are not errors. */
const INFORMATIONAL = new Set(['commander.helpDisplayed', 'commander.help', 'commander.version']);

/**
 * Run the CLI on `args`. A usage error Commander raises (an unknown option, a missing argument or
 * subcommand, a value outside an option's choices) exits with the usage code (2 with `AFD_FORMAT`
 * set, 1 without), printed as a `CommandResult` failure with JSON. An unexpected exception exits 1 as `INTERNAL_ERROR`.
 */
export async function runCli(args: readonly string[] = process.argv.slice(2)): Promise<void> {
	const format = requestedFormat(args);
	const program = createCli(args, { throwOnUsageError: true });
	try {
		await throwOnUsageError.run(true, () => program.parseAsync([...args], { from: 'user' }));
	} catch (error) {
		let usageError = error instanceof UsageError ? error : undefined;
		if (error instanceof CommanderError) {
			// Help or version asked for: not an error.
			if (INFORMATIONAL.has(error.code) && error.exitCode === 0) {
				process.exitCode = 0;
				return;
			}
			const { path, next } = commandPath(program, args);
			const named = ['afd', ...path].join(' ');
			let message = error.message.replace(/^error:\s*/i, '');
			if (error.code === 'commander.help') {
				message =
					next === undefined
						? `"${named}" needs a subcommand`
						: `unknown command '${next}' for "${named}"`;
			}
			usageError = new UsageError(
				message,
				format,
				`Run "${named} --help" to see its arguments, options and subcommands`
			);
		}
		if (usageError) {
			// Let Node drain the diagnostic even when a large argument fills the pipe.
			usageError.print();
			process.exitCode = exitCodes().usage;
			return;
		}
		exitWithFailure(
			{
				code: 'INTERNAL_ERROR',
				message: redactUrlsIn(error instanceof Error ? error.message : String(error)),
				suggestion: 'This is a bug in the afd CLI; report it with the command that was run',
				retryable: false,
			},
			exitCodes().failure,
			format
		);
	}
}

/**
 * The subcommands `args` names, as far as they are known, and the first word after them that is
 * not one. An option's value is skipped, so `afd -f text auth` resolves to `auth`.
 */
export function commandPath(
	program: Command,
	args: readonly string[]
): { path: string[]; next?: string } {
	const path: string[] = [];
	let current = program;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === '--') break;
		// `help <command>` names the command it asks about.
		if (arg === 'help' && path.length === 0) continue;
		if (arg.startsWith('-')) {
			const option = current.options.find((item) => item.short === arg || item.long === arg);
			const following = args[index + 1];
			const takesValue = option
				? option.required || option.optional
				: // An option this command does not know: its value is the next word, unless that word
					// is a subcommand.
					following !== undefined &&
					!following.startsWith('-') &&
					!current.commands.some((item) => item.name() === following);
			if (takesValue && !arg.includes('=')) index++;
			continue;
		}
		const sub = current.commands.find(
			(item) => item.name() === arg || item.aliases().includes(arg)
		);
		if (!sub) return { path, next: arg };
		path.push(sub.name());
		current = sub;
	}
	return { path };
}

export { defaultFormat, EXIT_CODES };
