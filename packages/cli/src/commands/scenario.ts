/**
 * @fileoverview Scenario command - run JTBD test scenarios
 */

import { relative, resolve } from 'node:path';
import type { McpClient } from '@lushly-dev/afd-client';
import { type CommandResult, success } from '@lushly-dev/afd-core';
import type { Scenario, Step } from '@lushly-dev/afd-testing';
import {
	calculateSummary,
	InProcessExecutor,
	parseScenarioFile,
	type ScenarioResult,
	TerminalReporter,
	type TestReport,
} from '@lushly-dev/afd-testing';
import chalk from 'chalk';
import type { Command } from 'commander';
import ora, { type Ora } from 'ora';
import type { CliTransport } from '../config.js';
import {
	type ConnectFlags,
	connectWithAuth,
	exitWithUrlUserinfoError,
	headersOrExit,
	inferTransport,
	setClient,
} from '../connection.js';
import { urlHasUserinfo } from '../credentials.js';
import {
	defaultFormat,
	errorFromException,
	exitCodes,
	exitWithFailure,
	exitWithUsageError,
	printError,
	printInfo,
	printResult,
	printSuccess,
	printWarning,
	progress,
} from '../output.js';
import { sanitizeDeep, terminalText } from '../terminal.js';
import { CLI_VERSION } from '../version.js';
import { headerOption, transportOption } from './options.js';
import {
	evaluateScenarioCoverage,
	evaluateScenarioValidation,
	loadExpectedCommands,
	parseFailUnder,
} from './scenario-coverage.js';
import { findScenarioFiles, SAMPLE_SCENARIO } from './scenario-files.js';
import {
	connectionFailure,
	exitWithoutReport,
	expectedCommandsOrExit,
	initFailure,
	printJsonReport,
	scenarioFormat,
} from './scenario-output.js';
import { collectSurfaceCommands } from './surface-commands.js';

interface RunOptions extends ConnectFlags {
	server?: string;
	transport?: CliTransport;
	verbose?: boolean;
	json?: boolean;
	color: boolean;
	stopOnFailure: boolean;
	failOnParseError?: boolean;
	timeout: string;
}

interface ValidateScenarioOptions {
	commands?: string;
	requireCoverage?: boolean;
	json?: boolean;
}

interface CoverageScenarioOptions extends ConnectFlags {
	commands?: string;
	server?: string;
	transport?: CliTransport;
	timeout: string;
	json?: boolean;
	failUnder?: string;
	requireFull?: boolean;
}

/**
 * Register the scenario command.
 */
export function registerScenarioCommand(program: Command): void {
	const scenarioCmd = program.command('scenario').description('Run JTBD test scenarios');

	// afd scenario run <path>
	scenarioCmd
		.command('run <path>')
		.description('Run scenario file(s)')
		.option('-s, --server <url>', 'MCP server URL to test against')
		.addOption(
			transportOption(
				'Transport type (default: sse for a /sse URL, http for a /message URL, streamable-http otherwise)'
			)
		)
		.option('-v, --verbose', 'Show detailed output including all assertions')
		.option('--json', 'Output results as JSON')
		.option('--no-color', 'Disable colored output')
		.option('--stop-on-failure', 'Stop after the first failing scenario', true)
		.option('--no-stop-on-failure', 'Run every scenario, even after one fails')
		.option('--fail-on-parse-error', 'Exit non-zero if any scenario file fails to parse')
		.option('--timeout <ms>', 'Default timeout per command in milliseconds', '30000')
		.addOption(headerOption())
		.action(async (path: string, options: RunOptions) => {
			await runScenarios(path, options);
		});

	// afd scenario validate <path>
	scenarioCmd
		.command('validate <path>')
		.description('Validate scenario files without running them')
		.option(
			'--commands <list-or-file>',
			'Expected command names (comma-separated list or path to JSON/text file) for coverage checking'
		)
		.option(
			'--require-coverage',
			'Fail if any expected command is uncovered or any scenario references an unknown command'
		)
		.option('--json', 'Output validation results as JSON')
		.action(async (path: string, options: ValidateScenarioOptions) => {
			await validateScenariosCommand(path, options);
		});

	// afd scenario coverage <path>
	scenarioCmd
		.command('coverage <path>')
		.description('Analyze command coverage across scenario files')
		.option(
			'--commands <list-or-file>',
			'Expected command names (comma-separated list or path to JSON/text file)'
		)
		.option('-s, --server <url>', 'MCP server URL to fetch the expected command list from')
		.addOption(
			transportOption(
				'Transport type (default: sse for a /sse URL, http for a /message URL, streamable-http otherwise)'
			)
		)
		.option('--timeout <ms>', 'Connection timeout in milliseconds when using --server', '30000')
		.option('--json', 'Output coverage report as JSON')
		.option('--fail-under <pct>', 'Exit non-zero if command coverage percentage is below <pct>')
		.option(
			'--require-full',
			'Exit non-zero if any expected command is uncovered or any unknown command is referenced'
		)
		.addOption(headerOption())
		.action(async (path: string, options: CoverageScenarioOptions) => {
			await coverageScenariosCommand(path, options);
		});

	// afd scenario init
	scenarioCmd
		.command('init')
		.description('Create a sample scenario file')
		.option('-o, --output <path>', 'Output file path', 'scenarios/example.scenario.yaml')
		.action(async (options) => {
			const { writeFile, mkdir } = await import('node:fs/promises');
			const { dirname } = await import('node:path');

			const outputPath = resolve(process.cwd(), options.output);

			try {
				await mkdir(dirname(outputPath), { recursive: true });
				await writeFile(outputPath, SAMPLE_SCENARIO, { encoding: 'utf-8', flag: 'wx' });
				if (defaultFormat() === 'json') {
					printResult(
						success(
							{ created: true, path: options.output },
							{
								suggestions: [
									`Edit the file to match your API commands, then run "afd scenario run ${options.output} --server <url>"`,
								],
							}
						),
						{ format: 'json' }
					);
					return;
				}
				printSuccess(`Created sample scenario: ${options.output}`);
				printInfo('Edit the file to match your API commands, then run:');
				console.log(chalk.cyan(`  afd scenario run ${options.output}`));
			} catch (error) {
				const failed = initFailure(options.output, error);
				if (failed.code === 'ALREADY_EXISTS') {
					return exitWithFailure(failed, exitCodes().failure, defaultFormat());
				}
				exitWithoutReport({ ora: null, text: '' }, failed, exitCodes().failure, {
					message: 'Failed to create scenario file',
					cause: error,
				});
			}
		});
}

const NO_FILES_SUGGESTION =
	'Pass a scenario file, a glob or a folder that holds .scenario.yaml files, or create one with "afd scenario init"';

interface LoadedScenarios {
	scenarios: Array<{ path: string; scenario: Scenario }>;
	parseErrors: Array<{ path: string; error: string }>;
}

/**
 * Parse every scenario file matching `path`; exits when none is usable. Text output warns about
 * the files that do not parse; JSON output leaves them to the caller's report.
 */
async function loadScenarios(
	path: string,
	cwd: string,
	spinner: Ora,
	options: RunOptions
): Promise<LoadedScenarios> {
	const format = scenarioFormat(options);
	const files = await findScenarioFiles(resolve(cwd, path));

	if (files.length === 0) {
		const message = `No .scenario.yaml files found matching: ${path}`;
		const notFound = {
			code: 'NOT_FOUND',
			message,
			suggestion: NO_FILES_SUGGESTION,
			retryable: false,
		};
		if (format === 'json') {
			return exitWithFailure(notFound, exitCodes().failure, format);
		}
		return exitWithoutReport(
			{ ora: spinner, text: 'No scenario files found' },
			notFound,
			exitCodes().failure,
			{ message }
		);
	}

	spinner.text = `Loading ${files.length} scenario(s)...`;

	const scenarios: LoadedScenarios['scenarios'] = [];
	const parseErrors: LoadedScenarios['parseErrors'] = [];

	for (const file of files) {
		const result = await parseScenarioFile(file);
		if (result.success) {
			scenarios.push({ path: file, scenario: result.scenario });
		} else {
			parseErrors.push({ path: relative(cwd, file), error: result.error });
		}
	}

	if (parseErrors.length > 0 && format !== 'json') {
		spinner.warn(`${parseErrors.length} scenario(s) failed to parse`);
		for (const err of parseErrors) {
			printWarning(`${err.path}: ${err.error}`);
		}
	}

	if (scenarios.length === 0) {
		if (format === 'json') {
			return exitWithFailure(
				{
					code: 'PARSE_ERROR',
					message: 'No valid scenarios to run',
					suggestion: 'Fix the files listed in details.parseErrors, then run again',
					retryable: false,
					details: { parseErrors },
				},
				exitCodes().failure,
				format
			);
		}
		spinner.fail('No valid scenarios to run');
		return process.exit(1);
	}

	spinner.succeed(`Found ${scenarios.length} scenario(s)`);
	return { scenarios, parseErrors };
}

async function runScenarios(path: string, options: RunOptions): Promise<void> {
	const startTime = Date.now();
	const cwd = process.cwd();
	// Checked before any spinner starts, so its error is not printed under a live frame.
	if (options.server && urlHasUserinfo(options.server)) {
		return exitWithUrlUserinfoError(options.server, scenarioFormat(options));
	}
	const headers = headersOrExit(options.header);
	const spinner = progress('Finding scenarios...', scenarioFormat(options));

	try {
		const { scenarios, parseErrors } = await loadScenarios(path, cwd, spinner, options);

		// Human output prints server text (error messages, assertion details), so
		// the reporter gets sanitized copies. JSON output uses `safeJson` directly
		// so DEL and C1 control characters are escaped.
		const json = scenarioFormat(options) === 'json';
		const reporter = json
			? null
			: new TerminalReporter({
					format: 'human',
					verbose: options.verbose,
					// Off with --no-color; otherwise the reporter colors only a terminal.
					colors: options.color === false ? false : undefined,
				});

		if (!options.server) {
			return exitWithUsageError(
				'Server URL required',
				scenarioFormat(options),
				'Pass --server <url>'
			);
		}

		const connectSpinner = progress('Connecting to server...', scenarioFormat(options));
		let client: McpClient;

		try {
			const connected = await connectWithAuth({
				url: options.server,
				transport: options.transport ?? inferTransport(options.server),
				timeout: Number.parseInt(options.timeout, 10),
				autoReconnect: false,
				headers,
			});
			client = connected.client;
			// Registered so the CLI entry point disconnects it on every exit path.
			setClient(client);
			connectSpinner.succeed('Connected to server');
		} catch (error) {
			connectSpinner.fail('Failed to connect to server');
			return exitWithFailure(
				connectionFailure(error),
				exitCodes().notConnected,
				scenarioFormat(options)
			);
		}

		// The scenario whose steps are running. Steps are attributed to it
		// directly: several scenarios can share a command name.
		let current: { scenario: Scenario; stepIndex: number } | null = null;

		// Create in-process executor that uses the client. It always skips the
		// rest of a scenario after a failed step; --no-stop-on-failure only
		// decides whether later scenarios still run. A step's `meta` goes out as
		// the call's `_meta`.
		const executor = new InProcessExecutor({
			supportsActorAndClock: false,
			handler: async (
				command: string,
				input?: Record<string, unknown>,
				_context?: unknown,
				meta?: Record<string, unknown>
			): Promise<CommandResult<unknown>> => {
				try {
					return meta
						? await client.call(command, input ?? {}, { meta })
						: await client.call(command, input ?? {});
				} catch (err) {
					return {
						success: false,
						error: {
							code: 'execution_error',
							message: err instanceof Error ? err.message : String(err),
						},
					};
				}
			},
			onScenarioStart: (scenario: Scenario) => {
				current = { scenario, stepIndex: 0 };
				if (reporter) {
					reporter.reportScenarioStart(
						terminalText(scenario.job),
						terminalText(scenario.description)
					);
				}
			},
			onStepComplete: (step: Step, result) => {
				if (!current) return;
				const stepIndex = current.stepIndex++;
				if (reporter) {
					reporter.reportStepProgress(
						sanitizeDeep(step),
						sanitizeDeep(result),
						stepIndex,
						current.scenario.steps.length
					);
				}
			},
		});

		// Run scenarios
		const results: ScenarioResult[] = [];

		for (const { path: scenarioPath, scenario } of scenarios) {
			const result = await executor.execute(scenario);
			result.scenarioPath = relative(cwd, scenarioPath);
			results.push(result);

			// `partial` (some steps failed) counts as failed, as in the summary.
			if (result.outcome !== 'pass' && options.stopOnFailure !== false) break;
		}

		// Calculate summary
		const summary = calculateSummary(results);
		const totalDuration = Date.now() - startTime;

		const scenariosFailed = summary.failedScenarios > 0 || summary.errorScenarios > 0;
		const parseFailed = Boolean(options.failOnParseError && parseErrors.length > 0);
		const failed = scenariosFailed || parseFailed;

		// Output final report
		if (json) {
			const report: TestReport & Pick<LoadedScenarios, 'parseErrors'> = {
				title: `Scenario Run: ${path}`,
				durationMs: totalDuration,
				scenarios: results,
				summary,
				parseErrors,
				generatedAt: new Date(),
				environment: {
					nodeVersion: process.version,
					platform: process.platform,
					cwd,
					afdVersion: CLI_VERSION,
				},
			};
			const failureInfo = scenariosFailed
				? {
						code: 'SCENARIO_FAILED',
						message: parseFailed
							? `${summary.failedScenarios + summary.errorScenarios} of ${results.length} scenario(s) run did not pass, and ${parseErrors.length} scenario file(s) failed to parse`
							: `${summary.failedScenarios + summary.errorScenarios} of ${results.length} scenario(s) run did not pass`,
						suggestion: parseFailed
							? 'Read the steps that failed in error.details.scenarios and fix the files in error.details.parseErrors, then run again'
							: 'Read the steps that failed in error.details.scenarios, fix the command or the scenario, then run again',
					}
				: parseFailed
					? {
							code: 'PARSE_ERROR',
							message: `${parseErrors.length} scenario file(s) failed to parse`,
							suggestion: 'Fix the files listed in error.details.parseErrors, then run again',
						}
					: undefined;
			printJsonReport(
				options,
				report,
				failureInfo,
				parseErrors.map(({ path: file, error }) => ({
					code: 'SCENARIO_SKIPPED',
					message: `${file} did not parse, so it was skipped: ${error}`,
				}))
			);
		} else {
			console.log();
			reporter?.reportAll(sanitizeDeep(results));
			if (parseFailed) {
				const message = `${parseErrors.length} scenario file(s) failed to parse`;
				printError(
					message,
					Object.assign(new Error(message), {
						suggestion: 'Fix the scenario file(s) warned above, then run again',
					})
				);
			}
		}

		await client.disconnect();
		setClient(null);

		if (failed) {
			// exitCode, not exit(): a large report piped to stdout must be written in full first.
			if (json) process.exitCode = exitCodes().failure;
			else process.exit(exitCodes().failure);
		}
	} catch (error) {
		exitWithoutReport(
			{ ora: spinner, text: 'Scenario execution failed' },
			errorFromException(
				'Unexpected error during scenario execution',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check that the scenario files can be read and the server is still running, then run again'
			),
			exitCodes().failure,
			{ message: 'Unexpected error during scenario execution', cause: error }
		);
	}
}

async function validateScenariosCommand(
	path: string,
	options: ValidateScenarioOptions
): Promise<void> {
	if (options.requireCoverage && !options.commands) {
		exitWithUsageError(
			'--require-coverage requires --commands <list-or-file>',
			scenarioFormat(options),
			'Pass --commands <list-or-file> with --require-coverage'
		);
		return;
	}

	const cwd = process.cwd();
	const json = scenarioFormat(options) === 'json';
	const spinner = json ? null : ora('Validating scenarios...').start();

	try {
		const { commands } = options;
		const expectedCommands = commands
			? await expectedCommandsOrExit(() => loadExpectedCommands(commands, cwd), {
					ora: spinner,
					text: 'Validation failed',
				})
			: undefined;

		const summary = await evaluateScenarioValidation(path, {
			cwd,
			expectedCommands,
			requireCoverage: options.requireCoverage,
		});

		spinner?.stop();

		if (json) {
			printJsonReport(
				options,
				{
					passed: summary.passed,
					validCount: summary.validCount,
					invalidCount: summary.invalidCount,
					entries: summary.entries.map(({ path: entryPath, valid, errors }) => ({
						path: entryPath,
						valid,
						errors,
					})),
					...(summary.coverage ? { coverage: summary.coverage } : {}),
					failureReasons: summary.failureReasons,
				},
				summary.passed
					? undefined
					: {
							code: 'VALIDATION_FAILED',
							message: summary.failureReasons.join('; '),
							suggestion:
								summary.entries.length === 0
									? NO_FILES_SUGGESTION
									: 'Fix the files in error.details.entries, or the coverage gaps in error.details.coverage, then validate again',
						}
			);
			if (!summary.passed) {
				process.exitCode = exitCodes().failure;
			}
			return;
		}

		if (summary.entries.length === 0) {
			printError('No scenario files found');
			process.exit(1);
			return;
		}

		for (const entry of summary.entries) {
			const relPath = terminalText(entry.path);
			if (entry.valid) {
				console.log(chalk.green('✓'), relPath);
			} else {
				console.log(chalk.red('✗'), relPath);
				for (const err of entry.errors) {
					console.log(chalk.dim(`  ${terminalText(err)}`));
				}
			}
		}

		if (summary.coverage) {
			const cov = summary.coverage;
			console.log();
			console.log(
				chalk.bold('Command Coverage:'),
				`${cov.covered.length}/${cov.totalExpected} (${cov.coveragePercent}%) across ${cov.totalSteps} step(s)`
			);
			if (cov.uncovered.length > 0) {
				printWarning(`Uncovered commands (${cov.uncovered.length}): ${cov.uncovered.join(', ')}`);
			}
			if (cov.unknown.length > 0) {
				printWarning(
					`Unknown commands referenced (${cov.unknown.length}): ${cov.unknown.join(', ')}`
				);
			}
		}

		console.log();
		if (!summary.passed) {
			for (const reason of summary.failureReasons) {
				printWarning(terminalText(reason));
			}
			process.exit(1);
		} else {
			printSuccess(`All ${summary.validCount} scenario(s) are valid!`);
		}
	} catch (error) {
		exitWithoutReport(
			{ ora: spinner, text: 'Validation failed' },
			errorFromException(
				'Unexpected error during validation',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check that the scenario files can be read, then validate again'
			),
			exitCodes().failure,
			{
				message: error instanceof Error ? error.message : 'Unexpected error during validation',
				cause: error,
			}
		);
	}
}

async function coverageScenariosCommand(
	path: string,
	options: CoverageScenarioOptions
): Promise<void> {
	if (options.commands && options.server) {
		exitWithUsageError(
			'Cannot combine --commands and --server',
			scenarioFormat(options),
			'Choose one source of expected commands: --commands or --server'
		);
		return;
	}
	if (
		(options.failUnder !== undefined || options.requireFull) &&
		!options.commands &&
		!options.server
	) {
		exitWithUsageError(
			'--fail-under and --require-full require --commands <list-or-file> or --server <url>',
			scenarioFormat(options),
			'Pass --commands <list-or-file> or --server <url>'
		);
		return;
	}

	let failUnder: number | undefined;
	if (options.failUnder !== undefined) {
		try {
			failUnder = parseFailUnder(options.failUnder);
		} catch (error) {
			exitWithUsageError(
				error instanceof Error ? error.message : String(error),
				scenarioFormat(options),
				'Pass --fail-under a percentage from 0 to 100'
			);
			return;
		}
	}

	if (options.server && urlHasUserinfo(options.server)) {
		return exitWithUrlUserinfoError(options.server, scenarioFormat(options));
	}
	const headers = headersOrExit(options.header);
	const cwd = process.cwd();
	const json = scenarioFormat(options) === 'json';
	const spinner = json ? null : ora('Analyzing scenario coverage...').start();
	const failedSpinner = { ora: spinner, text: 'Coverage analysis failed' };

	try {
		let expectedCommands: string[] | undefined;
		let discoveryWarnings: string[] = [];
		const { commands } = options;
		if (commands) {
			expectedCommands = await expectedCommandsOrExit(
				() => loadExpectedCommands(commands, cwd),
				failedSpinner
			);
		} else if (options.server) {
			if (spinner) spinner.text = 'Fetching command list from MCP server...';
			let client: McpClient;
			try {
				const connected = await connectWithAuth({
					url: options.server,
					transport: options.transport ?? inferTransport(options.server),
					timeout: Number.parseInt(options.timeout, 10),
					autoReconnect: false,
					headers,
				});
				client = connected.client;
			} catch (error) {
				return exitWithoutReport(
					failedSpinner,
					connectionFailure(error),
					exitCodes().notConnected,
					{
						message:
							error instanceof Error ? error.message : 'Unexpected error during coverage analysis',
						cause: error,
					}
				);
			}
			setClient(client);
			try {
				const tools = await client.refreshTools();
				const surface = await collectSurfaceCommands(tools, client);
				expectedCommands = surface.commands.map((c) => c.name);
				discoveryWarnings = surface.warnings;
			} finally {
				await client.disconnect();
				setClient(null);
			}
		}

		const result = await evaluateScenarioCoverage(path, {
			cwd,
			expectedCommands,
			failUnder,
			requireFull: options.requireFull,
			discoveryWarnings,
		});

		spinner?.stop();

		if (json) {
			printJsonReport(
				options,
				result,
				result.passed
					? undefined
					: {
							code: 'COVERAGE_FAILED',
							message: result.failureReasons.join('; '),
							suggestion:
								result.scenarioCount === 0 && result.parseErrors.length === 0
									? NO_FILES_SUGGESTION
									: discoveryWarnings.length > 0
										? 'Fix the command discovery named in warnings, or pass --commands instead of --server, then run again'
										: 'Fix the files in error.details.parseErrors, or the commands in error.details.coverage.uncovered and .unknown, then run again',
						},
				discoveryWarnings.map((message) => ({ code: 'DISCOVERY_INCOMPLETE', message }))
			);
			if (!result.passed) {
				process.exitCode = exitCodes().failure;
			}
			return;
		}

		if (discoveryWarnings.length > 0) {
			for (const warning of discoveryWarnings) {
				printWarning(terminalText(warning));
			}
		}

		if (result.parseErrors.length > 0) {
			for (const err of result.parseErrors) {
				printWarning(`${terminalText(err.path)}: ${terminalText(err.error)}`);
			}
		}

		const cov = result.coverage;
		console.log(chalk.bold('Scenario Coverage Report'));
		console.log(`  Scenarios: ${cov.totalScenarios}`);
		console.log(`  Steps:     ${cov.totalSteps}`);
		if (result.hasExpectedCommands) {
			console.log(
				`  Commands:  ${cov.covered.length}/${cov.totalExpected} covered (${cov.coveragePercent}%)`
			);
		} else {
			console.log(`  Commands:  ${cov.commands.length} unique command(s) exercised`);
		}

		if (cov.commands.length > 0) {
			console.log();
			console.log(chalk.bold('Per-Command Step Counts:'));
			for (const entry of cov.commands) {
				const errFlag = entry.hasErrorTests ? chalk.dim(' (includes error tests)') : '';
				console.log(
					`  ${terminalText(entry.command)}: ${entry.stepCount} step(s) across ${entry.scenarioCount} scenario(s)${errFlag}`
				);
			}
		}

		if (result.hasExpectedCommands && cov.uncovered.length > 0) {
			console.log();
			printWarning(`Uncovered commands (${cov.uncovered.length}): ${cov.uncovered.join(', ')}`);
		}
		if (result.hasExpectedCommands && cov.unknown.length > 0) {
			console.log();
			printWarning(
				`Unknown commands referenced (${cov.unknown.length}): ${cov.unknown.join(', ')}`
			);
		}

		console.log();
		if (!result.passed) {
			for (const reason of result.failureReasons) {
				printWarning(terminalText(reason));
			}
			process.exit(1);
		} else {
			printSuccess('Coverage check passed!');
		}
	} catch (error) {
		exitWithoutReport(
			failedSpinner,
			errorFromException(
				'Unexpected error during coverage analysis',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check that the scenario files can be read and the server is still running, then run again'
			),
			exitCodes().failure,
			{
				message:
					error instanceof Error ? error.message : 'Unexpected error during coverage analysis',
				cause: error,
			}
		);
	}
}
