/**
 * @fileoverview `afd validate --surface`: cross-command validation of the
 * server's tool listing.
 */

import { failure, success } from '@lushly-dev/afd-core';
import { type SurfaceFinding, validateCommandSurface } from '@lushly-dev/afd-testing';
import chalk from 'chalk';
import { type ConnectFlags, requireClient } from '../connection.js';
import {
	errorFromException,
	exitCodes,
	exitWithFailure,
	type OutputFormat,
	printInfo,
	printResult,
	printSuccess,
	printWarning,
	progress,
} from '../output.js';
import { terminalText } from '../terminal.js';
import { collectSurfaceCommands, type SurfaceCommandSet } from './surface-commands.js';
import { checkSkillCatalog, type SkillCatalogCheck } from './surface-skills.js';

export { mapToolsToSurfaceCommands } from './surface-commands.js';

export interface SurfaceOptions extends ConnectFlags {
	strict?: boolean;
	verbose?: boolean;
	similarityThreshold: string;
	skipCategory: string[];
	suppress: string[];
	format: OutputFormat;
}

/** Say where the validated commands came from; names come from the server. */
function printSource(set: SurfaceCommandSet): void {
	const lines: string[] = [];
	if (set.discovered) {
		lines.push(`Commands listed with afd-discover and afd-detail (${set.commands.length})`);
	}
	if (set.expandedGroups.length > 0) {
		lines.push(`Grouped tools expanded into their commands: ${set.expandedGroups.join(', ')}`);
	}
	if (set.skippedBuiltins.length > 0) {
		lines.push(`Built-in AFD tools skipped: ${set.skippedBuiltins.join(', ')}`);
	}
	for (const line of lines) console.log(chalk.dim(`  ${terminalText(line)}`));
	if (lines.length > 0) console.log();
	for (const warning of set.warnings) printWarning(warning);
}

/** Print findings grouped by severity; finding text comes from server tool names and metadata. */
function printFindings(findings: SurfaceFinding[], verbose: boolean): void {
	const bySeverity: Record<string, SurfaceFinding[]> = {
		error: [],
		warning: [],
		info: [],
	};

	for (const finding of findings) {
		if (finding.suppressed) continue;
		bySeverity[finding.severity]?.push(finding);
	}

	for (const [severity, group] of Object.entries(bySeverity)) {
		if (group.length === 0) continue;

		const color =
			severity === 'error' ? chalk.red : severity === 'warning' ? chalk.yellow : chalk.blue;
		const icon = severity === 'error' ? '✗' : severity === 'warning' ? '△' : 'ℹ';

		console.log(color.bold(`${icon} ${severity.toUpperCase()} (${group.length}):`));

		for (const f of group) {
			console.log(color(`  ${terminalText(`${f.rule}: ${f.message}`)}`));
			console.log(chalk.dim(`    Commands: ${terminalText(f.commands.join(', '))}`));
			if (verbose) {
				console.log(chalk.dim(`    Fix: ${terminalText(f.suggestion)}`));
				if (f.evidence) {
					console.log(chalk.dim(`    Evidence: ${terminalText(JSON.stringify(f.evidence))}`));
				}
			}
		}
		console.log();
	}
}

/**
 * Print the skill catalog's findings against Claude Code's limits. They are warnings: a server may
 * serve other clients. Finding text comes from the server's skill names and file paths.
 */
function printSkillFindings(check: SkillCatalogCheck, verbose: boolean): void {
	if (check.warning) printWarning(check.warning);
	if (check.skillCount === undefined) return;
	const shown = check.findings.filter((finding) => !finding.suppressed);
	console.log(
		chalk.dim(`  Skill catalog: ${check.skillCount} skill(s) checked against Claude Code's limits`)
	);
	console.log();
	if (shown.length === 0) return;
	console.log(chalk.yellow.bold(`△ SKILLS (${shown.length}):`));
	for (const finding of shown) {
		console.log(chalk.yellow(`  ${terminalText(`${finding.rule}: ${finding.message}`)}`));
		if (verbose) {
			console.log(chalk.dim(`    Fix: ${terminalText(finding.suggestion)}`));
			console.log(chalk.dim(`    Evidence: ${terminalText(JSON.stringify(finding.evidence))}`));
		}
	}
	console.log();
}

export async function runSurfaceValidation(options: SurfaceOptions): Promise<void> {
	const client = await requireClient(options, { format: options.format });

	const spinner = progress('Fetching tools for surface validation...', options.format);

	try {
		const tools = await client.refreshTools();
		spinner.text = 'Collecting commands...';

		// Validate the server's commands: grouped tools expanded, lazy servers
		// enumerated, AFD's built-in tools skipped.
		const surface = await collectSurfaceCommands(tools, client);
		const { commands } = surface;
		spinner.text = `Analyzing ${commands.length} commands...`;
		const configuredContexts = [...new Set(commands.flatMap((command) => command.contexts ?? []))];

		const result = validateCommandSurface(commands, {
			similarityThreshold: Number.parseFloat(options.similarityThreshold),
			strict: options.strict,
			skipCategories: options.skipCategory,
			suppressions: options.suppress,
			configuredContexts,
		});

		spinner.text = 'Checking the skill catalog...';
		const skills = await checkSkillCatalog(client, options.suppress);
		// A catalog that could not be read in full is a warning too, so the run never reads as clean.
		const skillWarnings =
			skills.findings.filter((finding) => !finding.suppressed).length + (skills.warning ? 1 : 0);
		const skillSuppressed = skills.findings.filter((finding) => finding.suppressed).length;

		spinner.stop();

		// --strict treats warnings as errors, the skill catalog's included.
		const valid = result.valid && !(options.strict === true && skillWarnings > 0);
		const totalWarnings = result.summary.warningCount + skillWarnings;
		const suppressedCount = result.summary.suppressedCount + skillSuppressed;

		if (options.format === 'json') {
			const report = {
				mode: 'surface' as const,
				valid,
				strict: options.strict === true,
				summary: {
					commandCount: result.summary.commandCount,
					rulesEvaluated: result.summary.rulesEvaluated,
					durationMs: result.summary.durationMs,
					errorCount: result.summary.errorCount,
					warningCount: totalWarnings,
					infoCount: result.summary.infoCount,
					suppressedCount,
				},
				source: {
					discovered: surface.discovered,
					expandedGroups: surface.expandedGroups,
					skippedBuiltins: surface.skippedBuiltins,
					warnings: surface.warnings,
				},
				findings: result.findings,
				skills,
			};
			if (valid) {
				printResult(success(report), { format: 'json' });
			} else {
				printResult(
					failure({
						code: 'VALIDATION_FAILED',
						message: `Surface validation failed: ${report.summary.errorCount} errors, ${report.summary.warningCount} warnings`,
						suggestion:
							'Inspect error.details.findings and error.details.skills for the issues to fix',
						retryable: false,
						details: report as unknown as Record<string, unknown>,
					}),
					{ format: 'json' }
				);
				process.exitCode = exitCodes().failure;
			}
			return;
		}

		console.log();
		console.log(chalk.bold('Surface Validation Results:'));
		console.log();
		printSource(surface);

		printFindings(result.findings, options.verbose === true);
		printSkillFindings(skills, options.verbose === true);

		// Suppressed count
		if (suppressedCount > 0) {
			console.log(chalk.dim(`  ${suppressedCount} finding(s) suppressed`));
		}

		// Summary
		console.log(chalk.bold('Summary:'));
		console.log(`  ${result.summary.commandCount} commands analyzed`);
		console.log(
			`  ${result.summary.rulesEvaluated.length} rules evaluated in ${result.summary.durationMs}ms`
		);
		console.log(`  ${chalk.red(result.summary.errorCount)} errors`);
		console.log(`  ${chalk.yellow(totalWarnings)} warnings`);
		console.log(`  ${chalk.blue(result.summary.infoCount)} info`);

		if (!valid) {
			console.log();
			printWarning('Surface validation failed. Fix the issues above.');
			process.exit(1);
		} else if (totalWarnings > 0) {
			console.log();
			printInfo('Surface validation passed with warnings. Consider addressing them.');
		} else {
			console.log();
			printSuccess('Surface validation passed!');
		}
	} catch (error) {
		spinner.fail('Surface validation failed');
		exitWithFailure(
			errorFromException(
				'Could not complete surface validation',
				error,
				'COMMAND_EXECUTION_ERROR',
				'Check the connection with "afd status", then run "afd validate --surface" again'
			),
			exitCodes().failure,
			options.format
		);
	}
}
