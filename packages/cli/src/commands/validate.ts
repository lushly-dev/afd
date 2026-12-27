/**
 * @fileoverview Validate command
 */

import type { McpClient } from '@lushly-dev/afd-client';
import { failure, type McpTool, success } from '@lushly-dev/afd-core';
import {
	type ValidationError,
	type ValidationResult,
	type ValidationWarning,
	validateResult,
} from '@lushly-dev/afd-testing';
import chalk from 'chalk';
import type { Command } from 'commander';
import { type ConnectFlags, requireClient } from '../connection.js';
import {
	errorFromException,
	exitCodes,
	exitWithFailure,
	exitWithUsageError,
	type OutputFormat,
	printInfo,
	printResult,
	printSuccess,
	printWarning,
	progress,
} from '../output.js';
import { terminalText } from '../terminal.js';
import { matchesCategory } from '../tool-category.js';
import { collectValues, formatOption, headerOption, numberInRange } from './options.js';
import { runSurfaceValidation } from './validate-surface.js';

/**
 * Register the validate command.
 */
export function registerValidateCommand(program: Command): void {
	program
		.command('validate')
		.description(
			"Validate the server's tool listing against AFD standards (calls tools only with --execute)"
		)
		.option(
			'-c, --category <name>',
			'Validate only tools in this category (_meta.category, or "<name>-" name prefix)'
		)
		.option(
			'--execute',
			'Also call read-only tools and validate their CommandResult; skips mutation/destructive and unmarked tools'
		)
		.option('--strict', 'Treat warnings as errors')
		.option('-v, --verbose', 'Show detailed validation results')
		.option('--surface', 'Run surface (cross-command) validation')
		.option(
			'--similarity-threshold <n>',
			'Similarity threshold for surface validation (0-1)',
			numberInRange(0, 1),
			0.7
		)
		.option(
			'--skip-category <name>',
			'Skip category during surface validation (repeatable)',
			collectValues,
			[]
		)
		.option(
			'--suppress <rule>',
			'Suppress a surface validation rule, a rule:cmdA:cmdB pair or a skill rule:skill (repeatable)',
			collectValues,
			[]
		)
		.addOption(headerOption())
		.addOption(formatOption())
		.addHelpText(
			'after',
			`
By default, validate only inspects tools/list: names, descriptions, input
schemas and _meta.examples. No tool is executed. A mutation or destructive
tool whose _meta has no approval policy gets a MISSING_APPROVAL_POLICY warning.

With --execute, only tools positively marked read-only (annotations.readOnlyHint: true
or _meta.mutation: false) are called and their CommandResult validated. Tools marked
mutation: true or destructive: true, or carrying no read-only marker, are never called;
they are reported as skipped. Each call uses _meta.examples[0].input when the server
advertises one, otherwise {}.`
		)
		.action(async (options) => {
			if (options.surface && options.execute) {
				exitWithUsageError(
					'--surface and --execute cannot be used together',
					options.format,
					'Run afd validate --surface to lint the surface, or afd validate --execute to call read-only tools'
				);
				return;
			}
			if (options.surface) {
				await runSurfaceValidation(options);
			} else {
				await runPerCommandValidation(options);
			}
		});
}

// ═══════════════════════════════════════════════════════════════════════════════
// PER-COMMAND VALIDATION
// ═══════════════════════════════════════════════════════════════════════════════

interface PerCommandOptions extends ConnectFlags {
	category?: string;
	execute?: boolean;
	strict?: boolean;
	verbose?: boolean;
	format: OutputFormat;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Why `--execute` must not call a tool, or undefined when calling it is safe.
 *
 * Under MCP, a tool without annotations may mutate state, so only tools positively
 * marked read-only (`annotations.readOnlyHint === true` or `_meta.mutation === false`)
 * are executed. Explicit mutation, destructive, or non-read-only markers always win.
 */
export function getExecutionSkipReason(tool: McpTool): string | undefined {
	if (tool._meta?.mutation === true) return 'mutation: true';
	if (tool._meta?.destructive === true) return 'destructive: true';
	if (tool.annotations?.destructiveHint === true) return 'destructiveHint: true';
	if (tool.annotations?.readOnlyHint === false) return 'readOnlyHint: false';
	if (tool._meta?.mutation === false || tool.annotations?.readOnlyHint === true) {
		return undefined;
	}
	return 'not marked read-only';
}

/** Input for an executed tool: its first advertised example, otherwise `{}`. */
export function getExecutionInput(tool: McpTool): Record<string, unknown> {
	const input = tool._meta?.examples?.[0]?.input;
	return isRecord(input) ? input : {};
}

/** Validate one tools/list entry without calling it. */
export function validateToolListing(tool: McpTool): ValidationResult {
	const errors: ValidationError[] = [];
	const warnings: ValidationWarning[] = [];

	if (typeof tool.name !== 'string' || !tool.name.trim()) {
		errors.push({ path: 'name', message: 'Tool must have a name', code: 'MISSING_NAME' });
	}

	const description = typeof tool.description === 'string' ? tool.description.trim() : '';
	if (!description) {
		errors.push({
			path: 'description',
			message: 'Tool must have a description',
			code: 'MISSING_DESCRIPTION',
		});
	} else if (description.length < 10) {
		warnings.push({
			path: 'description',
			message: 'Description should be more detailed',
			code: 'SHORT_DESCRIPTION',
		});
	}

	if (!isRecord(tool.inputSchema) || tool.inputSchema.type !== 'object') {
		errors.push({
			path: 'inputSchema',
			message: 'inputSchema must be a JSON Schema with type "object"',
			code: 'INVALID_INPUT_SCHEMA',
		});
	}

	const examples: unknown = tool._meta?.examples;
	if (examples !== undefined && !Array.isArray(examples)) {
		errors.push({
			path: '_meta.examples',
			message: '_meta.examples must be an array',
			code: 'INVALID_EXAMPLES',
		});
	} else if (Array.isArray(examples)) {
		examples.forEach((example: unknown, index) => {
			if (!isRecord(example) || !isRecord(example.input)) {
				errors.push({
					path: `_meta.examples[${index}].input`,
					message: 'Example input must be an object',
					code: 'INVALID_EXAMPLE_INPUT',
				});
			}
		});
	}

	warnings.push(...approvalPolicyWarnings(tool));

	return { valid: errors.length === 0, errors, warnings };
}

/**
 * A warning for each command in the listing that is `mutation: true` or `destructive: true`
 * but declares no `_meta.approval` policy. For a grouped tool, each `_meta.actions` entry is a
 * command of its own.
 */
export function approvalPolicyWarnings(tool: McpTool): ValidationWarning[] {
	type PolicyFields = { mutation?: unknown; destructive?: unknown; approval?: unknown };
	const entries: Array<{ path: string; meta: PolicyFields | undefined }> = [
		{ path: '_meta', meta: tool._meta },
	];
	const actions: unknown = tool._meta?.actions;
	if (Array.isArray(actions)) {
		actions.forEach((action: unknown, index) => {
			if (isRecord(action)) entries.push({ path: `_meta.actions[${index}]`, meta: action });
		});
	}
	return entries
		.filter(
			({ meta }) =>
				(meta?.mutation === true || meta?.destructive === true) && meta.approval === undefined
		)
		.map(({ path, meta }) => ({
			path: `${path}.approval`,
			message: `${meta?.destructive === true ? 'Destructive' : 'Mutating'} command declares no approval policy; set approval: 'required' or 'not-required' (or a function) on its definition`,
			code: 'MISSING_APPROVAL_POLICY',
		}));
}

interface ToolValidation {
	name: string;
	validation: ValidationResult;
	/** Why --execute deliberately did not call this tool. */
	skipped?: string;
	error?: string;
}

async function validateTool(
	client: McpClient,
	tool: McpTool,
	execute: boolean
): Promise<ToolValidation> {
	const listing = validateToolListing(tool);
	if (!execute) return { name: tool.name, validation: listing };

	const skipped = getExecutionSkipReason(tool);
	if (skipped) return { name: tool.name, validation: listing, skipped };

	try {
		const result = await client.call(tool.name, getExecutionInput(tool));
		// Example inputs can be minimal, so a success without data is acceptable.
		const called = validateResult(result, { requireData: false });
		return {
			name: tool.name,
			validation: {
				valid: listing.valid && called.valid,
				errors: [...listing.errors, ...called.errors],
				warnings: [...listing.warnings, ...called.warnings],
			},
		};
	} catch (error) {
		return {
			name: tool.name,
			validation: listing,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

interface CommandValidationEntry {
	name: string;
	valid: boolean;
	errors: ValidationError[];
	warnings: ValidationWarning[];
	skipped?: string;
	error?: string;
}

interface CommandValidationReport {
	mode: 'commands';
	valid: boolean;
	executed: boolean;
	strict: boolean;
	category?: string;
	summary: {
		total: number;
		passed: number;
		warnings: number;
		failed: number;
		skipped: number;
	};
	results: CommandValidationEntry[];
}

function summarizePerCommand(
	results: ToolValidation[],
	strict: boolean
): {
	passCount: number;
	warnCount: number;
	failCount: number;
	skipCount: number;
	valid: boolean;
} {
	let passCount = 0;
	let warnCount = 0;
	let failCount = 0;
	const skipCount = results.filter((result) => result.skipped).length;

	for (const result of results) {
		if (result.error || !result.validation.valid) {
			failCount++;
		} else if (result.validation.warnings.length > 0) {
			if (strict) failCount++;
			else warnCount++;
		} else if (!result.skipped) {
			passCount++;
		}
	}

	return {
		passCount,
		warnCount,
		failCount,
		skipCount,
		valid: failCount === 0 && !(strict && warnCount > 0),
	};
}

async function runPerCommandValidation(options: PerCommandOptions): Promise<void> {
	const client = await requireClient(options, { format: options.format });

	const spinner = progress('Fetching tools...', options.format);
	const execute = options.execute === true;
	const strict = options.strict === true;

	try {
		let tools = await client.refreshTools();

		// Filter by category
		const { category } = options;
		if (category) {
			tools = tools.filter((t) => matchesCategory(t, category));
		}

		spinner.text = `Validating ${tools.length} commands...`;

		const results: ToolValidation[] = [];
		for (const tool of tools) {
			spinner.text = `Validating ${terminalText(tool.name)}...`;
			results.push(await validateTool(client, tool, execute));
		}

		spinner.stop();

		const { passCount, warnCount, failCount, skipCount, valid } = summarizePerCommand(
			results,
			strict
		);

		if (options.format === 'json') {
			const report: CommandValidationReport = {
				mode: 'commands',
				valid,
				executed: execute,
				strict,
				...(category !== undefined ? { category } : {}),
				summary: {
					total: results.length,
					passed: passCount,
					warnings: warnCount,
					failed: failCount,
					skipped: skipCount,
				},
				results: results.map((result) => ({
					name: result.name,
					valid:
						!result.error &&
						result.validation.valid &&
						!(strict && result.validation.warnings.length > 0),
					errors: result.validation.errors,
					warnings: result.validation.warnings,
					...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
					...(result.error !== undefined ? { error: result.error } : {}),
				})),
			};
			if (valid) {
				printResult(success(report), { format: 'json' });
			} else {
				printResult(
					failure({
						code: 'VALIDATION_FAILED',
						message: `Validation failed: ${failCount} failed${warnCount > 0 ? `, ${warnCount} warnings` : ''}`,
						suggestion:
							'Inspect error.details.results for the failing tools and fix the reported issues',
						retryable: false,
						details: report as unknown as Record<string, unknown>,
					}),
					{ format: 'json' }
				);
				process.exitCode = exitCodes().failure;
			}
			return;
		}

		// Print results
		console.log();
		console.log(chalk.bold('Validation Results:'));
		console.log();

		for (const result of results) {
			// Report every skip on the tool's own line, whatever its listing status.
			// Tool names and error text come from the server.
			const name = terminalText(result.name);
			const label = result.skipped ? `${name} ${chalk.dim(`skipped (${result.skipped})`)}` : name;
			if (result.error) {
				console.log(chalk.red('✗'), label);
				if (options.verbose) {
					console.log(chalk.dim(`  Error: ${terminalText(result.error)}`));
				}
			} else if (!result.validation.valid) {
				console.log(chalk.red('✗'), label);
				if (options.verbose) {
					for (const err of result.validation.errors) {
						console.log(chalk.red(`  - ${terminalText(`${err.path}: ${err.message}`)}`));
					}
				}
			} else if (result.validation.warnings.length > 0) {
				if (strict) {
					console.log(chalk.red('✗'), label);
				} else {
					console.log(chalk.yellow('△'), label);
				}
				if (options.verbose) {
					for (const warn of result.validation.warnings) {
						console.log(chalk.yellow(`  - ${terminalText(`${warn.path}: ${warn.message}`)}`));
					}
				}
			} else if (result.skipped) {
				console.log(chalk.dim('○'), label);
			} else {
				console.log(chalk.green('✓'), label);
			}
		}

		// Summary
		console.log();
		console.log(chalk.bold('Summary:'));
		console.log(`  ${chalk.green(passCount)} passed`);
		if (warnCount > 0) {
			console.log(`  ${chalk.yellow(warnCount)} warnings`);
		}
		if (failCount > 0) {
			console.log(`  ${chalk.red(failCount)} failed`);
		}
		if (skipCount > 0) {
			console.log(
				`  ${chalk.dim(skipCount)} not executed (mutation, destructive, or not marked read-only)`
			);
		}
		console.log();
		printInfo(
			execute
				? 'Called read-only tools with _meta.examples[0].input, or {} when none is advertised.'
				: 'Checked the tool listing only; no tools were executed. Use --execute to call them.'
		);

		if (!valid) {
			console.log();
			printWarning('Validation failed. Fix the issues above.');
			process.exit(1);
		} else if (warnCount > 0) {
			console.log();
			printInfo('Validation passed with warnings. Consider addressing them.');
		} else {
			console.log();
			printSuccess('All commands validated successfully!');
		}
	} catch (error) {
		spinner.fail('Validation failed');
		exitWithFailure(
			errorFromException(
				'Could not complete validation',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check the connection with "afd status", then run "afd validate" again'
			),
			exitCodes().failure,
			options.format
		);
	}
}
