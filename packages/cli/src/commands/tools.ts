/**
 * @fileoverview Tools command
 */

import type { Command } from 'commander';
import { type ConnectFlags, requireClient } from '../connection.js';
import {
	errorFromException,
	exitCodes,
	exitWithFailure,
	type OutputFormat,
	printTools,
	progress,
} from '../output.js';
import { matchesCategory } from '../tool-category.js';
import { formatOption, headerOption } from './options.js';

interface ToolsOptions extends ConnectFlags {
	category?: string;
	format: OutputFormat;
	refresh?: boolean;
}

/**
 * Register the tools command.
 */
export function registerToolsCommand(program: Command): void {
	program
		.command('tools')
		.description('List available tools from the connected server')
		.option('-c, --category <name>', 'Filter by _meta.category (or "<name>-" name prefix)')
		.addOption(formatOption())
		.option('--refresh', 'Force refresh from server')
		.addOption(headerOption())
		.action(async (options: ToolsOptions) => {
			const client = await requireClient(options, { format: options.format });

			const spinner = progress('Fetching tools...', options.format);

			try {
				let tools = options.refresh ? await client.refreshTools() : client.getTools();

				// Refresh if empty (first time)
				if (tools.length === 0) {
					tools = await client.refreshTools();
				}

				// Filter by category if specified
				const { category } = options;
				if (category) {
					tools = tools.filter((t) => matchesCategory(t, category));
				}

				spinner.stop();
				printTools(tools, { format: options.format });
			} catch (error) {
				spinner.fail('Failed to fetch tools');
				exitWithFailure(
					errorFromException(
						'Could not retrieve tools',
						error,
						'COMMAND_EXECUTION_ERROR',
						'Check the connection with "afd status", then run "afd tools --refresh"'
					),
					exitCodes().failure,
					options.format
				);
			}
		});
}
