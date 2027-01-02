import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	type CommandContext,
	type CommandResult,
	LOCAL_ROOT_SCOPE,
	canonicalCommandName,
	failure,
	initializeCore,
	registry,
	success,
} from '@lushly-dev/violet-afd';
import { type Database, createMemoryDatabase, createSQLiteDatabase } from '@lushly-dev/violet-core';
import { Command } from 'commander';
import { nanoid } from 'nanoid';
import { addHostCommands } from './host-commands.js';
import { HOSTED_API_KEY_ENV, callHosted, resolveHostedTarget } from './hosted.js';
import {
	type AuditData,
	type CatalogData,
	type CompareData,
	type GraphData,
	type HealthData,
	type ImpactData,
	type MatrixData,
	type SpecimenData,
	type TrendsData,
	type ViolationsData,
	formatAudit,
	formatCatalog,
	formatCompare,
	formatError,
	formatHealth,
	formatImpact,
	formatMatrix,
	formatOutput,
	formatSpecimen,
	formatSuccess,
	formatTree,
	formatTrends,
	formatViolations,
	formatWarning,
} from './output.js';
import {
	type ActionResultContext,
	type CommandCliOverride,
	type DatabaseAccess,
	type GlobalCliOptions,
	parseJsonOrFile,
	registerRegistryCommands,
	resolveCommandCliPath,
} from './schema-cli.js';
import { PACKAGE_VERSION } from './version.js';

export { parseServerUrl, renderOpenApiSpec } from './host-commands.js';

const GROUP_DESCRIPTIONS: Record<string, string> = {
	node: 'Node management commands',
	token: 'Token management commands',
	export: 'Export tokens to various formats',
	import: 'Import tokens from various formats',
	constraints: 'Constraint management commands',
	analyze: 'Analysis and reporting commands',
	specimen:
		'Which tokens draw the component specimens (button, input, card, text, link, checkbox, focus)',
	apikeys: 'Generate and check hosted API keys (offline; nothing is stored)',
	webhooks: 'Webhook management commands',
	interface: 'Component token interface checks',
};

const clearableNone = (value: unknown) => (value === 'none' ? null : value);

function humanFormatter<T>(
	render: (data: T) => string,
	includeReasoning = true,
): CommandCliOverride['formatResult'] {
	return (result, { globalOpts, outputResult: emit }) => {
		if (result.success && !globalOpts.json && !globalOpts.agent) {
			console.log(render(result.data as T));
			if (includeReasoning && result.reasoning) {
				console.log(`\n${result.reasoning}`);
			}
			return;
		}
		emit(result, globalOpts);
	};
}

/**
 * Presentation, alias, and positional overrides for schema-generated Violet commands.
 * Every command and every schema field is still registered automatically from the
 * registry's JSON Schema — this table only preserves legacy paths, short flags,
 * positional shortcuts, and terminal output formatters.
 */
export const VIOLET_COMMAND_OVERRIDES: Record<string, CommandCliOverride> = {
	'violet-node-create': {
		fields: {
			name: { short: '-n' },
			parentId: { short: '-p', alias: '--parent' },
			type: { short: '-t' },
			owner: { short: '-o' },
			status: { short: '-s' },
			sunsetAt: { alias: '--sunset' },
		},
	},
	'violet-node-get': {
		positionals: [{ arg: '[id]', field: 'id' }],
		fields: {
			includeAncestry: { short: '-a', alias: '--ancestry' },
			includeOperations: { alias: '--ops' },
		},
	},
	'violet-node-list': {
		fields: {
			parentId: { short: '-p', alias: '--parent' },
			view: { short: '-v' },
		},
		extraOptions: [{ flags: '-t, --type <type>', description: 'Filter by node type' }],
		beforeExecute: ({ input, options, cmd }) => {
			if (cmd.getOptionValueSource('type') === 'cli') {
				const filter = (input.filter as Record<string, unknown> | undefined) ?? {};
				input.filter = { ...filter, type: options.type };
			}
		},
	},
	'violet-node-update': {
		positionals: [{ arg: '[id]', field: 'id' }],
		expandObjectField: 'updates',
		fields: {
			name: { short: '-n' },
			type: { short: '-t' },
			status: { short: '-s' },
			sunsetAt: { alias: '--sunset', transform: clearableNone },
			replacedBy: { transform: clearableNone },
		},
		beforeExecute: ({ input }) => {
			if (input.updates === undefined) {
				input.updates = {};
			}
		},
	},
	'violet-node-delete': {
		positionals: [{ arg: '[id]', field: 'id' }],
		fields: {
			reason: { short: '-r' },
			force: { short: '-f' },
		},
	},
	'violet-node-graph': {
		path: ['tree'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			token: { short: '-t' },
			includeOperations: { alias: '--ops' },
		},
		formatResult: humanFormatter<GraphData>(formatTree),
	},
	'violet-token-add': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			value: { short: '-v' },
			reason: { short: '-r' },
		},
		extraOptions: [{ flags: '-c, --category <category>', description: 'Token category' }],
		beforeExecute: ({ input, options, cmd }) => {
			if (cmd.getOptionValueSource('category') === 'cli') {
				const metadata = (input.metadata as Record<string, unknown> | undefined) ?? {};
				input.metadata = { ...metadata, category: options.category };
			}
		},
	},
	'violet-token-override': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			value: { short: '-v' },
			reason: { short: '-r' },
		},
	},
	'violet-token-subtract': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			reason: { short: '-r' },
		},
	},
	'violet-token-reset': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			toAncestor: { short: '-a', alias: '--ancestor' },
			reason: { short: '-r' },
		},
	},
	'violet-token-copy': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			// No --from alias: it is the global option that reads token files (#3820)
			fromNode: { short: '-f' },
			asTokenId: { short: '-a', alias: '--as' },
			reason: { short: '-r' },
		},
	},
	'violet-token-lineage': {
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
		},
	},
	'violet-token-resolve': {
		path: ['tokens'],
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			filter: { short: '-f' },
			includeLineage: { short: '-l', alias: '--lineage' },
		},
	},
	'violet-token-matrix': {
		path: ['matrix'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			nodeIds: { short: '-n', alias: '--nodes' },
			filter: { short: '-f' },
			category: { short: '-c' },
			onlyVarying: { alias: '--varying' },
			includeViolations: { alias: '--violations' },
			onlyViolating: { alias: '--only-violations' },
			groupBy: { short: '-g', alias: '--group' },
			sort: { short: '-s' },
			summaryOnly: { alias: '--summary' },
			limit: { short: '-l' },
		},
		formatResult: humanFormatter<MatrixData>(formatMatrix),
	},
	'violet-token-compare': {
		path: ['compare'],
		positionals: [{ arg: '[nodes...]', field: 'nodeIds' }],
		fields: {
			filter: { short: '-f' },
			category: { short: '-c' },
			onlyDifferent: { negatedAlias: '-a, --all' },
		},
		formatResult: humanFormatter<CompareData>(formatCompare, false),
	},
	'violet-token-catalog': {
		path: ['catalog'],
		positionals: [{ arg: '[query...]', field: 'query', join: ' ' }],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			category: { short: '-c' },
			limit: { short: '-l' },
		},
		extraOptions: [
			{
				flags: '-m, --most-customized',
				description: 'Sort by how many nodes customize or remove each token',
			},
		],
		beforeExecute: ({ input, cmd }) => {
			if (input.limit === undefined) {
				input.limit = 50;
			}
			if (cmd.getOptionValueSource('mostCustomized') === 'cli' && input.sort === undefined) {
				input.sort = 'customized';
			}
		},
		formatResult: humanFormatter<CatalogData>(formatCatalog),
	},
	'violet-node-export': {
		path: ['export'],
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		enumSubcommands: {
			field: 'format',
			primaryNames: { typescript: 'ts' },
			aliases: { typescript: 'typescript' },
			defaultsByValue: {
				css: { selector: ':root' },
				typescript: { exportType: 'named' },
				lua: { className: 'DesignTokens', includeComments: true },
			},
		},
		fields: {
			filter: { short: '-f' },
			prefix: { short: '-p' },
			selector: { short: '-s' },
			output: { short: '-o' },
			includeComments: { alias: '--comments', negatedAlias: '--no-comments' },
			groupByCategory: { short: '-g', alias: '--group' },
			exportStyle: { alias: '--style' },
			exportType: { alias: '--type' },
			className: { short: '-n', alias: '--name' },
			outputReferences: { alias: '--references' },
			themeMap: { parse: (raw) => parseJsonOrFile(raw, '--theme-map') },
		},
		formatResult: (result, { input, globalOpts }) => {
			handleExportResult(result, input.output as string | undefined, globalOpts);
		},
	},
	'violet-import-json': {
		positionals: [{ arg: '[nodeId]', field: 'targetNode' }, { arg: '[file]' }],
		fields: {
			prefix: { short: '-p' },
		},
		extraOptions: [{ flags: '-m, --mode <mode>', description: 'Merge mode: replace or merge' }],
		beforeExecute: ({ input, options, cmd, positionals, globalOpts }) => {
			const modeProvided = cmd.getOptionValueSource('mode') === 'cli';
			if (modeProvided) {
				const mode = options.mode;
				if (mode !== 'merge' && mode !== 'replace') {
					outputResult(
						failure({
							code: 'VALIDATION_ERROR',
							message: `Invalid --mode '${String(mode)}': expected 'merge' or 'replace'`,
							suggestion:
								"Pass --mode merge or --mode replace, or omit --mode to default to 'merge'",
						}),
						globalOpts,
					);
					return false;
				}
			}
			const file = positionals[1] as string | undefined;
			if (file && input.content === undefined) {
				input.content = readFileOrExit(file, 'file');
			}
			if (input.merge === undefined) {
				const mode = modeProvided ? options.mode : 'merge';
				input.merge = mode === 'merge';
			}
			return true;
		},
	},
	'violet-import-validate': {
		positionals: [{ arg: '[file]' }],
		fields: {
			prefix: { short: '-p' },
		},
		beforeExecute: ({ input, positionals }) => {
			const file = positionals[0] as string | undefined;
			if (file && input.content === undefined) {
				input.content = readFileOrExit(file, 'file');
			}
		},
	},
	'violet-constraint-set': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			constraints: { short: '-c' },
			merge: { short: '-m' },
		},
	},
	'violet-constraint-list': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			includeInherited: { short: '-i', alias: '--inherited' },
			enabledOnly: { short: '-e' },
		},
	},
	'violet-constraint-validate': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			filter: { short: '-f' },
		},
	},
	'violet-analyze-deviations': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			filter: { short: '-f' },
			fromAncestor: { short: '-a' },
		},
	},
	'violet-analyze-compliance': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		fields: {
			filter: { short: '-f' },
			format: { short: '-o' },
		},
	},
	'violet-node-compare': {
		path: ['compare-nodes'],
	},
	'violet-analyze-violations': {
		path: ['violations'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			severity: { short: '-s' },
		},
		formatResult: humanFormatter<ViolationsData>(formatViolations),
	},
	'violet-analyze-health': {
		path: ['health'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			baseline: { short: '-b' },
			sort: { short: '-s' },
			includeViolations: { negatedAlias: '--no-violations' },
		},
		formatResult: humanFormatter<HealthData>(formatHealth),
	},
	'violet-analyze-trends': {
		path: ['trends'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
			includeViolations: { negatedAlias: '--no-violations' },
			includeHistory: { negatedAlias: '--no-history' },
		},
		formatResult: humanFormatter<TrendsData>(formatTrends),
	},
	'violet-analyze-snapshot': {
		path: ['snapshot'],
		fields: {
			rootId: { short: '-r', alias: '--root' },
		},
	},
	'violet-change-impact': {
		path: ['impact'],
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			includeViolations: { negatedAlias: '--no-violations' },
		},
		extraOptions: [
			{ flags: '--add <token=value>', description: 'Add a token (repeatable)', repeatable: true },
			{
				flags: '--override <token=value>',
				description: 'Override a token (repeatable)',
				repeatable: true,
			},
			{
				flags: '--reset <token[=ancestor]>',
				description: 'Reset a token to an ancestor (repeatable)',
				repeatable: true,
			},
			{
				flags: '--subtract <token>',
				description: 'Remove a token (repeatable)',
				repeatable: true,
			},
		],
		beforeExecute: ({ input, options }) => {
			if (input.changes !== undefined) return;
			const changes = impactChanges({
				add: (options.add as string[]) ?? [],
				override: (options.override as string[]) ?? [],
				reset: (options.reset as string[]) ?? [],
				subtract: (options.subtract as string[]) ?? [],
			});
			if (typeof changes === 'string') {
				console.error(formatError(changes));
				process.exit(1);
			}
			input.changes = changes;
		},
		formatResult: humanFormatter<ImpactData>(formatImpact),
	},
	'violet-audit-list': {
		path: ['audit'],
		fields: {
			nodeId: { short: '-n', alias: '--node' },
			tokenId: { short: '-t', alias: '--token' },
			eventTypes: { alias: '--type' },
			actor: { short: '-a' },
			limit: { short: '-l' },
		},
		formatResult: humanFormatter<AuditData>(formatAudit),
	},
	'violet-specimen-get': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }],
		formatResult: humanFormatter<SpecimenData>(formatSpecimen),
	},
	'violet-specimen-set': {
		positionals: [{ arg: '[nodeId]', field: 'nodeId' }, { arg: '[assignments...]' }],
		extraOptions: [
			{
				flags: '-f, --file <path>',
				description: 'A JSON map, { "button": { "background": "btn.bg" } }',
			},
		],
		beforeExecute: ({ input, options, positionals, globalOpts }) => {
			const assignments = (positionals[1] as string[] | undefined) ?? [];
			if (!options.file && assignments.length === 0 && input.map !== undefined) return;
			const map: Record<string, Record<string, string | null>> = {
				...((input.map as Record<string, Record<string, string | null>> | undefined) ?? {}),
			};
			try {
				if (options.file) {
					Object.assign(map, JSON.parse(fs.readFileSync(String(options.file), 'utf8')));
				}
				for (const assignment of assignments) {
					const [component, role, tokenId] = parseSpecimenAssignment(assignment);
					map[component] = { ...(map[component] ?? {}), [role]: tokenId };
				}
			} catch (error) {
				outputResult(
					{
						success: false,
						error: {
							code: 'VALIDATION_ERROR',
							message: error instanceof Error ? error.message : String(error),
						},
					},
					globalOpts,
				);
				return false;
			}
			input.map = map;
			return true;
		},
	},
	'violet-system-doctor': {
		fields: { verbose: { short: '-v' } },
		formatResult: formatDoctorResult,
	},
	'violet-system-validate': {
		fields: {
			coverage: { short: '-c' },
			filter: { short: '-f' },
			bail: { short: '-b' },
		},
		formatResult: formatValidateResult,
	},
	'violet-docs-generate': {
		path: ['docs'],
		fields: {
			format: { short: '-f' },
			includeSchemas: { negatedAlias: '--no-schemas' },
			includeExamples: { negatedAlias: '--no-examples' },
		},
		extraOptions: [{ flags: '-o, --output <path>', description: 'Write output to file' }],
		formatResult: formatDocsResult,
	},
	'violet-key-seed': {
		offline: true,
		formatResult: formatApiKeyCreateResult,
	},
	'violet-key-check': {
		offline: true,
		positionals: [{ arg: '[file]' }],
		beforeExecute: ({ input, positionals }) => {
			if (input.seeds === undefined) {
				input.seeds = readSeedsArgument(positionals[0] as string | undefined);
			}
		},
		formatResult: formatApiKeyCheckResult,
	},
};

/**
 * Create the Violet CLI.
 * @param skipInit - Skip initializing core (for tests that init separately)
 */
export function createCLI(skipInit = false): Command {
	if (!skipInit) {
		initializeCore();
	}

	const program = new Command();
	program
		.name('violet')
		.description('Violet Design - Hierarchical design token management')
		.version(PACKAGE_VERSION)
		.option('--db <path>', 'Database file path', getDefaultDbPath())
		.option('--memory', 'Use in-memory database (for testing)')
		.option(
			'--from <dirs>',
			'Build an in-memory node tree from DTCG token files in <dirs> (one node per file; no database). Repeat it or separate directories with commas to read several into one tree',
			collectFromDirs,
		)
		.option(
			'--service <url>',
			`Send each command to a hosted Violet service at <url> instead of a database, with the API key in ${HOSTED_API_KEY_ENV} or --api-key-file`,
		)
		.option(
			'--api-key-file <path>',
			`With --service: read the API key from <path> (- for stdin) instead of ${HOSTED_API_KEY_ENV}`,
		)
		.option('--json', 'Output as JSON')
		.option('--agent', 'Agent-optimized output (JSON, no colors)');

	// --service sends commands to a service, so a local database option alongside it is a mistake
	program.hook('preAction', (_program, actionCommand) => {
		const opts = program.opts<GlobalCliOptions>();
		// token copy's --from alias was dropped because the global --from captured it (#3820). Its
		// old users land here with a --from value and no source node: tell them the new flag.
		if (
			actionCommand.name() === 'copy' &&
			actionCommand.parent?.name() === 'token' &&
			actionCommand.opts().fromNode === undefined &&
			// Commander keeps the parsed argv as rawArgs but leaves it out of its types
			fromAfterSubcommand(
				(program as unknown as { rawArgs?: string[] }).rawArgs ?? [],
				'token',
				'copy',
			)
		) {
			outputResult(
				failure({
					code: 'INVALID_INPUT',
					message:
						"--from is the global option that reads token files from a directory; it does not name token copy's source node",
					suggestion:
						'Name the node to copy from with --from-node <node> (or -f <node>) instead of --from',
				}),
				opts,
			);
			return;
		}
		const conflict =
			opts.service !== undefined
				? (['memory', 'from', 'db'] as const).find(
						(name) => program.getOptionValueSource(name) === 'cli',
					)
				: opts.apiKeyFile !== undefined
					? 'api-key-file'
					: undefined;
		if (!conflict) return;
		outputResult(
			failure(
				opts.service !== undefined
					? {
							code: 'INVALID_INPUT',
							message: `--service sends commands to a hosted service, so --${conflict} has nothing to open`,
							suggestion: `Drop --${conflict} to run on the service, or drop --service to run on a local database`,
						}
					: {
							code: 'INVALID_INPUT',
							message: '--api-key-file is used only with --service',
							suggestion:
								'Add --service <url> to send the command to a hosted service, or drop --api-key-file',
						},
			),
			opts,
		);
	});

	// Release the SQLite file once a command finishes so -wal/-shm are checkpointed (Windows).
	program.hook('postAction', () => {
		closeDatabases();
	});

	registerRegistryCommands({
		program,
		registry,
		overrides: VIOLET_COMMAND_OVERRIDES,
		groupDescriptions: GROUP_DESCRIPTIONS,
		getDatabase,
		createContext,
		outputResult,
		formatError,
		rejectFileMutation,
		runHosted,
	});

	addHostCommands(program, {
		getDatabase,
		createContext,
		outputResult,
		writeOutputFile,
		runHosted,
	});

	return program;
}

/**
 * `button.background=btn.bg` → ['button', 'background', 'btn.bg']; an empty
 * token (`button.border=`) removes the role. Roles may contain dots.
 */
export function parseSpecimenAssignment(text: string): [string, string, string | null] {
	const match = /^([^.=\s]+)\.([^=\s]+)=(\S*)$/.exec(text);
	if (!match) {
		throw new Error(
			`Can't read '${text}': write component.role=tokenId (button.background=btn.bg), or component.role= to remove it`,
		);
	}
	return [match[1], match[2], match[3] || null];
}

function readFileOrExit(filePath: string, label: string): string {
	try {
		return fs.readFileSync(filePath, 'utf-8');
	} catch (err) {
		console.error(
			formatError(`Failed to read ${label}: ${err instanceof Error ? err.message : String(err)}`),
		);
		process.exit(1);
	}
}

function readSeedsArgument(file: string | undefined): string {
	let seeds: string | undefined;
	try {
		seeds =
			file === '-'
				? fs.readFileSync(0, 'utf-8')
				: file
					? fs.readFileSync(file, 'utf-8')
					: process.env.VIOLET_API_KEYS_JSON;
	} catch (err) {
		console.error(
			formatError(`Failed to read ${file}: ${err instanceof Error ? err.message : String(err)}`),
		);
		process.exit(1);
	}
	if (seeds === undefined) {
		console.error(formatError('Pass a file, - for stdin, or set VIOLET_API_KEYS_JSON to check it'));
		process.exit(1);
	}
	return seeds;
}

function impactChanges(options: {
	add: string[];
	override: string[];
	reset: string[];
	subtract: string[];
}): Array<Record<string, unknown>> | string {
	const changes: Array<Record<string, unknown>> = [];
	for (const [type, specs] of [
		['add', options.add],
		['override', options.override],
	] as const) {
		for (const spec of specs) {
			const [tokenId, raw] = splitAssignment(spec);
			if (raw === undefined) return `--${type} expects token=value, got '${spec}'`;
			changes.push({ type, tokenId, value: parseCliValue(raw) });
		}
	}
	for (const spec of options.reset) {
		const [tokenId, toAncestor] = splitAssignment(spec);
		changes.push({ type: 'reset', tokenId, ...(toAncestor ? { toAncestor } : {}) });
	}
	for (const tokenId of options.subtract) {
		changes.push({ type: 'subtract', tokenId });
	}
	return changes.length > 0
		? changes
		: 'Nothing to preview: pass at least one of --add, --override, --reset or --subtract';
}

function splitAssignment(spec: string): [string, string | undefined] {
	const index = spec.indexOf('=');
	return index < 0 ? [spec, undefined] : [spec.slice(0, index), spec.slice(index + 1)];
}

function parseCliValue(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

function writeOutputFile(outputPath: string, content: string): boolean {
	try {
		fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
		fs.writeFileSync(outputPath, content);
		return true;
	} catch (err) {
		console.error(
			formatError(`Failed to write file: ${err instanceof Error ? err.message : String(err)}`),
		);
		process.exitCode = 1;
		return false;
	}
}

function handleExportResult(
	result: CommandResult<unknown>,
	outputPath: string | undefined,
	globalOpts: GlobalCliOptions,
): void {
	if (!result.success || !result.data) {
		outputResult(result, globalOpts);
		return;
	}
	const data = result.data as { content: string; tokenCount?: number; format?: string };
	if (!outputPath) {
		if (globalOpts.json || globalOpts.agent) {
			outputResult(result, globalOpts);
		} else {
			console.log(data.content);
		}
		return;
	}
	if (!writeOutputFile(outputPath, data.content)) return;
	if (globalOpts.json || globalOpts.agent) {
		outputResult(
			{ ...result, data: { ...data, outputPath } } as CommandResult<unknown>,
			globalOpts,
		);
	} else {
		console.log(
			formatSuccess(
				`Exported ${data.tokenCount ?? 0} tokens${data.format ? ` as ${data.format}` : ''} to ${outputPath}`,
			),
		);
	}
}

function formatDoctorResult(result: CommandResult<unknown>, ctx: ActionResultContext): void {
	if (ctx.globalOpts.json || ctx.globalOpts.agent) {
		ctx.outputResult(result, ctx.globalOpts);
		if (result.success && (result.data as { healthy?: boolean } | undefined)?.healthy === false) {
			process.exitCode = 1;
		}
		return;
	}
	if (!result.success || !result.data) {
		console.error(formatError(result.error?.message || 'Health check failed'));
		process.exit(1);
	}
	const data = result.data as {
		healthy: boolean;
		checks: Array<{
			name: string;
			status: 'pass' | 'warn' | 'fail';
			message: string;
			detail?: string;
		}>;
		summary: { passed: number; warnings: number; failed: number; total: number };
		environment?: {
			nodeVersion: string;
			platform: string;
			arch: string;
			cwd: string;
			packageVersion: string;
		};
	};
	console.log('\n🔍 Violet Design System Health Check\n');
	for (const check of data.checks) {
		const icon = check.status === 'pass' ? '✓' : check.status === 'warn' ? '⚠' : '✗';
		const color =
			check.status === 'pass' ? '\x1b[32m' : check.status === 'warn' ? '\x1b[33m' : '\x1b[31m';
		console.log(`  ${color}${icon}\x1b[0m ${check.name}: ${check.message}`);
		if (check.detail) console.log(`      ${check.detail}`);
	}
	console.log('\n  Summary:');
	console.log(`    Passed:   ${data.summary.passed}`);
	if (data.summary.warnings > 0) console.log(`    Warnings: ${data.summary.warnings}`);
	if (data.summary.failed > 0) console.log(`    Failed:   ${data.summary.failed}`);
	console.log(`    Total:    ${data.summary.total}`);
	if (data.environment) {
		console.log('\n  Environment:');
		console.log(`    Node.js:  ${data.environment.nodeVersion}`);
		console.log(`    Platform: ${data.environment.platform} (${data.environment.arch})`);
		console.log(`    CWD:      ${data.environment.cwd}`);
		console.log(`    Version:  ${data.environment.packageVersion}`);
	}
	console.log();
	if (!data.healthy) process.exit(1);
}

function formatValidateResult(result: CommandResult<unknown>, ctx: ActionResultContext): void {
	if (ctx.globalOpts.json || ctx.globalOpts.agent) {
		ctx.outputResult(result, ctx.globalOpts);
		if (result.success && (result.data as { passed?: boolean } | undefined)?.passed === false) {
			process.exitCode = 1;
		}
		return;
	}
	if (!result.success || !result.data) {
		console.error(formatError(result.error?.message || 'Test run failed'));
		process.exit(1);
	}
	const { passed, testResults, coverage } = result.data as {
		passed: boolean;
		testResults: {
			total: number;
			passed: number;
			failed: number;
			skipped: number;
			duration: number;
		};
		coverage?: { statements: number; branches: number; functions: number; lines: number };
	};
	console.log('\n🧪 Violet Design Test Results\n');
	console.log(
		`  ${passed ? '\x1b[32m✓' : '\x1b[31m✗'}\x1b[0m Tests: ${testResults.passed}/${testResults.total} passed`,
	);
	if (testResults.failed > 0) console.log(`  \x1b[31m✗\x1b[0m Failed: ${testResults.failed}`);
	if (testResults.skipped > 0) console.log(`  ⊘ Skipped: ${testResults.skipped}`);
	if (coverage) {
		console.log('\n  Coverage:');
		console.log(`    Statements: ${coverage.statements.toFixed(1)}%`);
		console.log(`    Branches:   ${coverage.branches.toFixed(1)}%`);
		console.log(`    Functions:  ${coverage.functions.toFixed(1)}%`);
		console.log(`    Lines:      ${coverage.lines.toFixed(1)}%`);
	}
	console.log(`\n  Duration: ${(testResults.duration / 1000).toFixed(2)}s\n`);
	if (!passed) process.exit(1);
}

interface DocsData {
	commandCount: number;
	categories: string[];
	markdown?: string;
	errorCodes: Array<{ code: string }>;
}

function formatDocsResult(result: CommandResult<unknown>, ctx: ActionResultContext): void {
	const data = result.data as DocsData | undefined;
	const format = (ctx.input.format as string | undefined) ?? 'markdown';
	const output = ctx.options.output as string | undefined;
	let reported = result;
	if (result.success && data && output) {
		const content =
			format === 'markdown' ? data.markdown || '' : JSON.stringify(result.data, null, 2);
		if (!writeOutputFile(output, content)) return;
		reported = { ...result, data: { ...data, outputPath: output } };
	}
	if (ctx.globalOpts.json || ctx.globalOpts.agent) {
		ctx.outputResult(reported, ctx.globalOpts);
		return;
	}
	if (!result.success || !data) {
		console.error(formatError(result.error?.message || 'Failed to generate docs'));
		process.exit(1);
	}
	printDocs(data, format, output);
}

function printDocs(data: DocsData, format: string, output?: string): void {
	if (output) {
		console.log(formatSuccess(`Documentation written to ${output}`));
		console.log(`\n  Commands: ${data.commandCount}`);
		console.log(`  Categories: ${data.categories.join(', ')}`);
	} else if (format === 'markdown' && data.markdown) {
		console.log(data.markdown);
	} else {
		console.log(formatSuccess('Documentation generated'));
		console.log(`\n  Commands: ${data.commandCount}`);
		console.log(`  Categories: ${data.categories.join(', ')}`);
		console.log(`  Error Codes: ${data.errorCodes.length}`);
		console.log('\nUse --output <file> to save, or --format json for raw output');
	}
}

function formatApiKeyCreateResult(result: CommandResult<unknown>, ctx: ActionResultContext): void {
	if (ctx.globalOpts.json || ctx.globalOpts.agent || !result.success) {
		ctx.outputResult(result, ctx.globalOpts);
		return;
	}
	const data = result.data as {
		keyId: string;
		token: string;
		seed: unknown;
		sql: { insert: string; revoke: string };
	};
	console.log(formatSuccess(`Generated key '${data.keyId}'. Nothing was stored.`));
	for (const warning of result.warnings ?? []) {
		console.log(formatWarning(warning.message));
	}
	console.log('\nToken (shown once; put it in the consumer’s secret store):');
	console.log(`  ${data.token}`);
	console.log('\nSeed entry for that environment’s VIOLET_API_KEYS_JSON array:');
	console.log(`  ${JSON.stringify(data.seed)}`);
	console.log('\nOr insert it directly on that environment’s database (hash only):');
	console.log(`  ${data.sql.insert}`);
	console.log('\nRevoke it later with:');
	console.log(`  ${data.sql.revoke}`);
	console.log(
		'\nNext: violet apikeys check <file> on the whole array before saving it, then redeploy.',
	);
}

interface SeedCheckData {
	valid?: boolean;
	keys: Array<{ entry: number; id?: string; scopes: string[]; rateLimit?: number }>;
	issues: Array<{
		severity: 'error' | 'warning';
		code: string;
		message: string;
		entry?: number;
		keyId?: string;
	}>;
}

function formatApiKeyCheckResult(result: CommandResult<unknown>, ctx: ActionResultContext): void {
	const data = result.data as SeedCheckData | undefined;
	if (ctx.globalOpts.json || ctx.globalOpts.agent || !result.success) {
		ctx.outputResult(result, ctx.globalOpts);
	} else if (data) {
		for (const key of data.keys) {
			const scopes = key.scopes.join(', ') || '(no scopes)';
			const rate = key.rateLimit ? `  ${key.rateLimit}/min` : '';
			console.log(`  ${String(key.entry).padStart(2)}. ${key.id ?? '(no id)'}  ${scopes}${rate}`);
		}
		for (const issue of data.issues) {
			const keyId = issue.keyId ? ` (${issue.keyId})` : '';
			const where = issue.entry ? `entry ${issue.entry}${keyId}: ` : '';
			const line = `${issue.code} ${where}${issue.message}`;
			console.log(issue.severity === 'error' ? formatError(line) : formatWarning(line));
		}
		console.log(
			data.valid
				? formatSuccess(result.reasoning ?? 'Seeds are valid')
				: formatError(result.reasoning ?? 'Seeds have errors'),
		);
	}
	if (data?.valid === false) process.exitCode = 1;
}

const openDatabases = new Set<ReturnType<typeof createSQLiteDatabase>>();

/**
 * With --service, run the command on the hosted service (hosted.ts); otherwise undefined, and it runs on
 * the local database. Offline commands (key seeds) stay local: what they read never leaves the machine.
 */
function runHosted(
	commandName: string,
	input: Record<string, unknown>,
	options: GlobalCliOptions,
): Promise<CommandResult<unknown>> | undefined {
	// An old name (#1781) is checked as the command it now names, so a key seed stays local under either
	if (
		options.service === undefined ||
		VIOLET_COMMAND_OVERRIDES[canonicalCommandName(commandName)]?.offline
	)
		return undefined;
	const target = resolveHostedTarget(options);
	if (!('endpoint' in target)) return Promise.resolve(target);
	return callHosted(target, commandName, input, {
		mutation: registry.get(commandName)?.mutation !== false,
	});
}

async function getDatabase(
	options: GlobalCliOptions,
	request: DatabaseAccess,
): Promise<Database | undefined> {
	if (options.service !== undefined) {
		// Only the registry's commands and `call` go to a service; the rest need a local database
		outputResult(
			failure({
				code: 'UNSUPPORTED_OPTION',
				message: `${request.access === 'write' ? `'${request.commandName}'` : 'This command'} runs on a local database and cannot be sent to a hosted service with --service`,
				suggestion:
					"Drop --service to run it locally, or send the service the registry command it uses, such as 'violet --service <service> call <command> -i <json>'",
			}),
			options,
		);
		return undefined;
	}
	if (options.from) {
		if (request.access === 'write') {
			rejectFileMutation(request.commandName, options);
			return undefined;
		}
		return loadTreeFromFiles(options.from, options);
	}
	if (options.memory) return createMemoryDatabase();

	const dbPath = options.db || getDefaultDbPath();
	const dir = path.dirname(dbPath);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

	const db = createSQLiteDatabase(dbPath);
	openDatabases.add(db);
	return db;
}

/**
 * Close every SQLite database a command opened. Runs after each action; a command that
 * exits through `process.exit` skips it, which an embedding host (or a test that stubs
 * `process.exit`) can make up for by calling this itself.
 */
export function closeDatabases(): void {
	for (const db of openDatabases) db.close();
	openDatabases.clear();
}

/**
 * Commander collector for `--from`: each use adds its directories, so the option may be
 * repeated or take a comma-separated list. A value that names an existing path is one
 * directory even if it contains a comma, so a single `--from <dir>` reads as it always has.
 */
export function collectFromDirs(value: string, previous: string[] = []): string[] {
	const dirs = fs.existsSync(value)
		? [value]
		: value
				.split(',')
				.map((dir) => dir.trim())
				.filter(Boolean);
	return [...previous, ...dirs];
}

/**
 * The DTCG files under every `--from` directory, as `violet-import-tree` input. Each file is named
 * by the directory as it was given joined with its path inside it, so an error names it
 * relative to the working directory (or absolutely, for an absolute directory). A file
 * reached twice, through a repeated directory or one inside another, is read once, under
 * the first directory that reaches it.
 */
export function readFromDirs(
	dirs: string[],
): CommandResult<Array<{ name: string; content: string }>> {
	if (dirs.length === 0) {
		return failure({
			code: 'VALIDATION_ERROR',
			message: '--from was given no directory',
			suggestion:
				'Pass a directory of DTCG node files: --from <dir>, repeated or comma-separated for several.',
		});
	}
	const files: Array<{ name: string; content: string }> = [];
	const seen = new Set<string>();
	for (const dir of dirs) {
		let found = 0;
		try {
			const names = fs
				.readdirSync(dir, { recursive: true, encoding: 'utf-8' })
				.filter((name) => name.endsWith('.json'))
				.sort();
			for (const name of names) {
				const file = path.join(dir, name);
				found++;
				const real = fs.realpathSync(file);
				if (seen.has(real)) continue;
				seen.add(real);
				files.push({ name: file, content: fs.readFileSync(file, 'utf-8') });
			}
		} catch (err) {
			return failure({
				code: 'VALIDATION_ERROR',
				message: `Failed to read --from ${dir}: ${err instanceof Error ? err.message : String(err)}`,
				suggestion:
					'Check that each --from directory exists and is readable; separate several with commas or repeat --from.',
			});
		}
		if (found === 0) {
			return failure({
				code: 'VALIDATION_ERROR',
				message: `No *.json token files found in ${dir}`,
				suggestion:
					'Point --from at a directory holding one DTCG *.tokens.json file per node, or drop that directory from the list.',
			});
		}
	}
	return success(files);
}

async function loadTreeFromFiles(dirs: string[], options: GlobalCliOptions): Promise<Database> {
	const read = readFromDirs(dirs);
	if (!read.success || !read.data) return failFromFiles(read, options);
	const db = createMemoryDatabase();
	const result = await registry.execute(
		'violet-import-tree',
		{ files: read.data },
		createContext(db),
	);
	if (!result.success) return failFromFiles(result, options);
	return db;
}

/** Report a `--from` read or build failure: the CommandResult under --json or --agent, else the formatted error on stderr. */
function failFromFiles(result: CommandResult<unknown>, options: GlobalCliOptions): never {
	if (options.json || options.agent) {
		console.log(JSON.stringify(result, null, options.agent ? 0 : 2));
	} else {
		console.error(formatOutput(result));
	}
	process.exit(1);
}

/** Whether a --from flag follows `<group> <name>` on the command line, where the dropped alias sat */
function fromAfterSubcommand(rawArgs: readonly string[], group: string, name: string): boolean {
	const at = rawArgs.findIndex((arg, index) => arg === group && rawArgs[index + 1] === name);
	return (
		at >= 0 && rawArgs.slice(at + 2).some((arg) => arg === '--from' || arg.startsWith('--from='))
	);
}

function getDefaultDbPath(): string {
	return path.join(os.homedir(), '.violet', 'violet.db');
}

function createContext(db: Database): CommandContext {
	return {
		db,
		actor: process.env.USER || 'cli',
		traceId: nanoid(),
		// The CLI holds its database itself, so it runs as the root key (call-scope.ts)
		scope: LOCAL_ROOT_SCOPE,
	};
}

function rejectFileMutation(requested: string, options: GlobalCliOptions): void {
	const commandName = canonicalCommandName(requested);
	if (commandName === 'violet-analyze-snapshot') {
		rejectFileSnapshot(options);
		return;
	}
	const cliPath = resolveCommandCliPath(commandName, VIOLET_COMMAND_OVERRIDES).join(' ');
	const suggestion =
		commandName === 'violet-import-tree'
			? 'Import the DTCG tree into a persistent SQLite database without --from using violet --db <path> call violet-import-tree -i <json>.'
			: `Import the DTCG tree into a persistent SQLite database with violet --db <path> call violet-import-tree -i <json>, then run violet --db <path> ${cliPath} without --from. Or edit the DTCG JSON files in --from directly.`;
	outputResult(
		failure({
			code: 'MUTATION_REQUIRES_PERSISTENT_DATABASE',
			message: `Cannot run mutating command '${commandName}' with --from: its in-memory database is discarded when the command exits.`,
			suggestion,
		}),
		options,
	);
}

function rejectFileSnapshot(options: GlobalCliOptions): void {
	outputResult(
		failure({
			code: 'SNAPSHOT_REQUIRES_PERSISTENT_DATABASE',
			message:
				'Cannot record rule-check history with --from: its in-memory database is discarded when the command exits.',
			suggestion:
				'Import the DTCG tree into a persistent SQLite database with violet --db <path> call violet-import-tree -i <json>, then run violet --db <path> snapshot without --from. See the CLI README for the violet-import-tree files input and daily schedule setup.',
		}),
		options,
	);
}

function outputResult(result: CommandResult<unknown>, options: GlobalCliOptions): void {
	if (options.json || options.agent) {
		console.log(JSON.stringify(result, null, options.agent ? 0 : 2));
	} else {
		console.log(formatOutput(result));
	}
	if (!result.success) {
		process.exit(1);
	}
}
