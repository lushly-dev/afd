/**
 * @fileoverview Scenario command - run JTBD test scenarios
 */

import { relative, resolve } from 'node:path';
import type { McpClient } from '@lushly-dev/afd-client';
import type { CommandResult } from '@lushly-dev/afd-core';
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
	errorFromException,
	exitCodes,
	exitWithFailure,
	exitWithUsageError,
	type OutputFormat,
	printError,
	printInfo,
	printSuccess,
	printWarning,
	progress,
	safeJson,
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
import { collectSurfaceCommands } from './surface-commands.js';

interface RunOptions extends ConnectFlags {
	server?: string;
	transport?: CliTransport;
	verbose?: boolean;
	json?: boolean;
	color: boolean;
	stopOnFailure: boolean;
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
				printSuccess(`Created sample scenario: ${options.output}`);
				printInfo('Edit the file to match your API commands, then run:');
				console.log(chalk.cyan(`  afd scenario run ${options.output}`));
			} catch (error) {
				// mkdir also fails with EEXIST, when a parent of the path is a file.
				const { code, syscall } = error as NodeJS.ErrnoException;
				if (code === 'EEXIST' && syscall === 'open') {
					return exitWithFailure(
						{
							code: 'ALREADY_EXISTS',
							message: `${options.output} already exists, so it was left as it is`,
							suggestion: 'Choose another path with --output, or move the existing file first',
							retryable: false,
						},
						exitCodes().failure,
						'text'
					);
				}
				printError('Failed to create scenario file', error instanceof Error ? error : undefined);
				process.exit(1);
			}
		});
}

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
	format: OutputFormat
): Promise<LoadedScenarios> {
	const files = await findScenarioFiles(resolve(cwd, path));

	if (files.length === 0) {
		spinner.fail('No scenario files found');
		printError(`No .scenario.yaml files found matching: ${path}`);
		return process.exit(1);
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
		const { scenarios, parseErrors } = await loadScenarios(
			path,
			cwd,
			spinner,
			scenarioFormat(options)
		);

		// Human output prints server text (error messages, assertion details), so
		// the reporter gets sanitized copies. JSON output uses `safeJson` directly
		// so DEL and C1 control characters are escaped.
		const reporter = options.json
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
				errorFromException(
					'Could not connect to MCP server',
					error,
					'CONNECTION_ERROR',
					'Check --server, --transport and any --header the server needs'
				),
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

		// Output final report
		if (options.json) {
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
			console.log(safeJson(report, 2));
		} else {
			console.log();
			reporter?.reportAll(sanitizeDeep(results));
		}

		await client.disconnect();
		setClient(null);

		if (summary.failedScenarios > 0 || summary.errorScenarios > 0) {
			process.exit(1);
		}
	} catch (error) {
		spinner.fail('Scenario execution failed');
		printError(
			'Unexpected error during scenario execution',
			error instanceof Error ? error : undefined
		);
		process.exit(1);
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
	const spinner = options.json ? null : ora('Validating scenarios...').start();

	try {
		const expectedCommands = options.commands
			? await loadExpectedCommands(options.commands, cwd)
			: undefined;

		const summary = await evaluateScenarioValidation(path, {
			cwd,
			expectedCommands,
			requireCoverage: options.requireCoverage,
		});

		spinner?.stop();

		if (options.json) {
			console.log(
				safeJson(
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
					2
				)
			);
			if (!summary.passed) {
				process.exitCode = 1;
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
		spinner?.fail('Validation failed');
		printError(
			error instanceof Error ? error.message : 'Unexpected error during validation',
			error instanceof Error ? error : undefined
		);
		process.exit(1);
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
	const spinner = options.json ? null : ora('Analyzing scenario coverage...').start();

	try {
		let expectedCommands: string[] | undefined;
		let discoveryWarnings: string[] = [];
		if (options.commands) {
			expectedCommands = await loadExpectedCommands(options.commands, cwd);
		} else if (options.server) {
			if (spinner) spinner.text = 'Fetching command list from MCP server...';
			const connected = await connectWithAuth({
				url: options.server,
				transport: options.transport ?? inferTransport(options.server),
				timeout: Number.parseInt(options.timeout, 10),
				autoReconnect: false,
				headers,
			});
			const client = connected.client;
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

		if (options.json) {
			console.log(safeJson(result, 2));
			if (!result.passed) {
				process.exitCode = 1;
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
		spinner?.fail('Coverage analysis failed');
		printError(
			error instanceof Error ? error.message : 'Unexpected error during coverage analysis',
			error instanceof Error ? error : undefined
		);
		process.exit(1);
	}
}

/** A scenario command prints JSON only with its own --json flag, its failures included. */
function scenarioFormat(options: { json?: boolean }): OutputFormat {
	return options.json ? 'json' : 'text';
}
