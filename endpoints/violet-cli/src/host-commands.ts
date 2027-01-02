/**
 * CLI-only host, transport, and scaffolding commands for Violet CLI.
 *
 * These commands have no standalone AFD command definition: they run MCP/REST
 * servers, generate CI/CD workflows, seed demo databases, inspect the registry,
 * or invoke any registered command by raw JSON (`call`).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	type CommandContext,
	type CommandResult,
	registry,
	seedRealisticSystem,
} from '@lushly-dev/violet-afd';
import { type Database, buildOpenApiSpec } from '@lushly-dev/violet-core';
import type { Command } from 'commander';
import { stringify as stringifyYaml } from 'yaml';
import {
	CICD_TEMPLATES,
	CLI_INSTALL_SPEC,
	CLI_PREVIEW_NOTE,
	type CicdTemplate,
	type CicdTemplateOptions,
	RECORD_BRANCH,
	RECORD_SCHEDULE_UTC,
	SAFE_NODE_ID,
	SAFE_TOKENS_DIR,
	SYNC_SCHEDULE_UTC,
	getWorkflowTemplate,
	isCicdTemplate,
	isInstalledDir,
	tokensDirs,
	workflowFilename,
} from './cicd-templates.js';
import { formatError, formatSuccess } from './output.js';
import type { DatabaseAccess, GlobalCliOptions } from './schema-cli.js';
import { PACKAGE_VERSION } from './version.js';

export interface HostCommandDeps {
	getDatabase: (opts: GlobalCliOptions, request: DatabaseAccess) => Promise<Database | undefined>;
	createContext: (db: Database) => CommandContext;
	outputResult: (result: CommandResult<unknown>, opts: GlobalCliOptions) => void;
	writeOutputFile: (outputPath: string, content: string) => boolean;
	/** As RegisterCommandsDeps.runHosted: the hosted service `--service` names runs `call`. */
	runHosted?: (
		commandName: string,
		input: Record<string, unknown>,
		opts: GlobalCliOptions,
	) => Promise<CommandResult<unknown>> | undefined;
}

/** Register all CLI-only host/transport/scaffolding commands on `program`. */
export function addHostCommands(program: Command, deps: HostCommandDeps): void {
	addMcpCommands(program, deps);
	addApiCommands(program, deps);
	addCicdCommands(program, deps);
	addDemoCommands(program, deps);
	addUtilityCommands(program, deps);
	addCallCommand(program, deps);
}

function addCallCommand(program: Command, deps: HostCommandDeps): void {
	program
		.command('call <command>')
		.description('Call any registered command by name')
		.option('--schema', 'Show the command schema instead of executing')
		.option('-i, --input <json>', 'Input as JSON string')
		.action(async (commandName, options) => {
			const globalOpts = program.opts<GlobalCliOptions>();

			if (options.schema) {
				const schema = registry.getInputJsonSchema(commandName);
				if (schema) {
					console.log(JSON.stringify(schema, null, 2));
				} else {
					console.error(formatError(`Command '${commandName}' not found`));
					process.exit(1);
				}
				return;
			}

			let input: Record<string, unknown>;
			try {
				input = options.input ? JSON.parse(options.input) : {};
			} catch {
				// The input is not repeated: it can hold anything, a key included
				deps.outputResult(
					{
						success: false,
						error: {
							code: 'INVALID_INPUT',
							message: '--input is not valid JSON',
							suggestion: `Pass the command's input as one JSON object; 'violet call ${commandName} --schema' shows its fields`,
						},
					},
					globalOpts,
				);
				return;
			}
			const hosted = deps.runHosted?.(commandName, input, globalOpts);
			if (hosted) {
				deps.outputResult(await hosted, globalOpts);
				return;
			}
			const cmdDef = registry.get(commandName);
			const access: DatabaseAccess =
				!cmdDef || cmdDef.mutation === false
					? { access: 'read' }
					: { access: 'write', commandName };
			const db = await deps.getDatabase(globalOpts, access);
			if (!db) return;
			const context = deps.createContext(db);
			const result = await registry.execute(commandName, input, context);
			deps.outputResult(result, globalOpts);
		});
}

function addMcpCommands(program: Command, deps: HostCommandDeps): void {
	const mcp = program.command('mcp').description('MCP (Model Context Protocol) server commands');

	mcp
		.command('start')
		.description('Start MCP server (stdio transport)')
		.action(async () => {
			const globalOpts = program.opts<GlobalCliOptions>();
			const { startStdioServer } = await import('@lushly-dev/violet-server');
			await startStdioServer({
				name: 'violet-mcp',
				version: PACKAGE_VERSION,
				dbPath: globalOpts.memory ? undefined : globalOpts.db,
				useMemory: globalOpts.memory,
			});
		});

	mcp
		.command('tools')
		.description('List all available MCP tools')
		.action(async () => {
			const { generateTools } = await import('@lushly-dev/violet-server');
			const tools = generateTools();

			console.log('\nAvailable MCP Tools:\n');
			console.log('─'.repeat(60));

			for (const tool of tools) {
				console.log(`\n  📦 ${tool.name}`);
				console.log(`     ${tool.description}`);
				const schema = tool.inputSchema as {
					properties?: Record<string, { description?: string }>;
				};
				if (schema.properties) {
					const props = Object.keys(schema.properties);
					if (props.length > 0) {
						console.log(`     Parameters: ${props.join(', ')}`);
					}
				}
			}

			console.log(`\n${'─'.repeat(60)}`);
			console.log(`\nTotal: ${tools.length} tools available`);
			console.log('\nTo use with an MCP client:');
			console.log('  violet mcp start\n');
		});

	mcp
		.command('call <tool>')
		.description('Call an MCP tool directly')
		.option('-a, --args <json>', 'Tool arguments as JSON', '{}')
		.action(async (toolName, options) => {
			const globalOpts = program.opts<GlobalCliOptions>();
			const cmdDef = registry.get(toolName);
			const access: DatabaseAccess =
				!cmdDef || cmdDef.mutation === false
					? { access: 'read' }
					: { access: 'write', commandName: toolName };
			const db = await deps.getDatabase(globalOpts, access);
			if (!db) return;
			const context = deps.createContext(db);

			let args: unknown;
			try {
				args = JSON.parse(options.args);
			} catch {
				console.error(formatError(`Invalid JSON arguments: ${options.args}`));
				process.exit(1);
			}

			const result = await registry.execute(toolName, args, context);
			deps.outputResult(result, globalOpts);
		});
}

function addApiCommands(program: Command, deps: HostCommandDeps): void {
	const api = program.command('api').description('REST API server commands');

	api
		.command('start')
		.description('Start the REST API server (local development)')
		.option('-p, --port <port>', 'Port to listen on', '3000')
		.option('--host <host>', 'Host to bind to', 'localhost')
		.action(async (options) => {
			const globalOpts = program.opts<GlobalCliOptions>();
			console.log('\n🚀 Starting Violet API server...');
			console.log(`   URL: http://${options.host}:${options.port}`);
			console.log(`   Database: ${globalOpts.memory ? 'memory' : globalOpts.db}`);
			console.log(`   OpenAPI: http://${options.host}:${options.port}/api/v1/openapi\n`);

			const { spawn } = await import('node:child_process');
			const devServer = spawn(
				'npx',
				['vercel', 'dev', '--listen', `${options.host}:${options.port}`],
				{ cwd: process.cwd(), stdio: 'inherit', shell: true },
			);
			devServer.on('error', (err) => {
				console.error(`Failed to start API server: ${err.message}`);
				process.exit(1);
			});
		});

	api
		.command('deploy')
		.description('Deploy API to Vercel')
		.option('--prod', 'Deploy to production instead of preview')
		.action(async (options) => {
			console.log(
				`\n▲ Deploying Violet API to Vercel${options.prod ? ' (production)' : ' (preview)'}...`,
			);
			const { spawn } = await import('node:child_process');
			const args = ['vercel'];
			if (options.prod) args.push('--prod');

			const deploy = spawn('npx', args, { cwd: process.cwd(), stdio: 'inherit', shell: true });
			deploy.on('error', (err) => {
				console.error(`Failed to deploy: ${err.message}`);
				process.exit(1);
			});
		});

	api
		.command('spec')
		.description('Print the hosted API OpenAPI spec (same document as GET /api/v1/openapi)')
		.option('-o, --output <file>', 'Output file path')
		.option('--yaml', 'Output as YAML (default is JSON)')
		.option(
			'--server <url>',
			'Deployment URL to list as a server (default: $VIOLET_API_URL; otherwise only local vercel dev)',
		)
		.action(async (options) => {
			const deploymentUrl = parseServerUrl(options.server ?? process.env.VIOLET_API_URL);
			if (deploymentUrl === null) {
				console.error(formatError('--server / VIOLET_API_URL must be an http(s) URL'));
				process.exit(1);
			}

			const output = renderOpenApiSpec(
				buildOpenApiSpec({ deploymentUrl, deploymentDescription: 'Deployment' }),
				options.yaml ? 'yaml' : 'json',
			);

			if (options.output) {
				if (!deps.writeOutputFile(options.output, output)) return;
				console.log(formatSuccess(`OpenAPI spec written to ${options.output}`));
			} else {
				console.log(output.trimEnd());
			}
		});
}

/** Serialize the OpenAPI document as JSON or YAML, ending in a newline. */
export function renderOpenApiSpec(spec: object, format: 'json' | 'yaml'): string {
	return format === 'yaml' ? stringifyYaml(spec) : `${JSON.stringify(spec, null, 2)}\n`;
}

/**
 * Normalize a deployment URL for the OpenAPI servers list: undefined when
 * unset, null when it is not an http(s) URL without credentials.
 */
export function parseServerUrl(raw: string | undefined): string | undefined | null {
	const value = raw?.trim();
	if (!value) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		if (url.username || url.password || url.search || url.hash) return null;
		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
	} catch {
		return null;
	}
}

function addCicdCommands(program: Command, deps: HostCommandDeps): void {
	const cicd = program.command('cicd').description('CI/CD integration commands');

	cicd
		.command('setup')
		.description(
			'Generate GitHub workflows that validate, release, sync, snapshot or record design tokens',
		)
		.option('-p, --platform <platform>', 'CI platform (only github is supported)', 'github')
		.option(
			'-t, --templates <templates>',
			`Workflow templates, comma-separated: ${CICD_TEMPLATES.join(', ')}`,
			'sync,validate',
		)
		.option(
			'-n, --node <id>',
			'Node the workflows validate, export, fetch, snapshot or record',
			'global-base',
		)
		.option(
			'--tokens-dir <dirs>',
			'Directory of DTCG node files for --from, or several separated by commas',
			'tokens',
		)
		.option('-o, --output <dir>', 'Output directory for workflows', '.github/workflows')
		.option('--force', 'Overwrite existing files')
		.action((options) => runCicdSetup(options, program.opts<GlobalCliOptions>(), deps));

	cicd
		.command('validate')
		.description('Validate tokens for CI')
		.requiredOption('-n, --node <id>', 'Node ID to validate')
		.option('--fail-on-warning', 'Exit with error on warnings')
		.option('-f, --filter <pattern>', 'Filter tokens by pattern')
		.action((options) => runCicdValidate(options, program.opts<GlobalCliOptions>(), deps));

	cicd
		.command('export')
		.description('Export tokens for CI pipeline')
		.requiredOption('-n, --node <id>', 'Node ID')
		.option('-f, --formats <formats>', 'Export formats (comma-separated)', 'json,css,typescript')
		.option('-o, --output <dir>', 'Output directory', 'dist')
		.action((options) => runCicdExport(options, program.opts<GlobalCliOptions>(), deps));

	cicd
		.command('diff')
		.description('Generate token diff for PR description')
		.requiredOption('-n, --node <id>', 'Node ID')
		.option('-b, --base <file>', 'Base tokens file (JSON)')
		.option('-f, --format <format>', 'Output format (markdown, json)', 'markdown')
		.action((options) => runCicdDiff(options, program.opts<GlobalCliOptions>(), deps));
}

function runCicdSetup(
	options: {
		platform: string;
		templates: string;
		node: string;
		tokensDir: string;
		output: string;
		force?: boolean;
	},
	globalOpts: GlobalCliOptions,
	deps: HostCommandDeps,
): void {
	const fail = (message: string, suggestion: string) =>
		deps.outputResult(
			{ success: false, error: { code: 'VALIDATION_ERROR', message, suggestion } },
			globalOpts,
		);

	if (options.platform !== 'github') {
		fail(
			`Unsupported platform '${options.platform}'. Only github is supported.`,
			'Run violet cicd setup with --platform github, or leave --platform out.',
		);
		return;
	}

	const templates = options.templates
		.split(',')
		.map((t) => t.trim())
		.filter(Boolean);
	const unknown = templates.filter((t) => !isCicdTemplate(t));
	if (templates.length === 0 || unknown.length > 0) {
		fail(
			`Unknown template(s): ${unknown.join(', ') || '(none)'}. Available: ${CICD_TEMPLATES.join(', ')}`,
			`Pass --templates as a comma-separated list of ${CICD_TEMPLATES.join(', ')}, such as --templates sync,validate.`,
		);
		return;
	}
	if (!SAFE_NODE_ID.test(options.node)) {
		fail(
			`Invalid --node '${options.node}': use letters, digits, '.', '_' and '-'`,
			'Pass the node ID as its file name without .tokens.json, or its $extensions node, such as --node brand-dark.',
		);
		return;
	}
	const dirs = tokensDirs(options.tokensDir);
	const unsafeDir = dirs.find((dir) => !SAFE_TOKENS_DIR.test(dir));
	if (dirs.length === 0 || unsafeDir !== undefined) {
		fail(
			`Invalid --tokens-dir '${unsafeDir ?? options.tokensDir}': use relative paths of letters, digits, '.', '_', '-' and '/' (a later segment may start with '@'), separated by commas`,
			'Name each tokens directory relative to the repository root, for example --tokens-dir tokens,node_modules/@acme/base/tokens',
		);
		return;
	}

	const outputDir = options.output;
	const templateOptions = { node: options.node, tokensDir: dirs.join(',') };
	fs.mkdirSync(outputDir, { recursive: true });

	const createdFiles: string[] = [];
	const skippedFiles: string[] = [];
	for (const template of templates as CicdTemplate[]) {
		const filepath = path.join(outputDir, workflowFilename(template));
		if (fs.existsSync(filepath) && !options.force) {
			skippedFiles.push(filepath);
			continue;
		}
		fs.writeFileSync(filepath, getWorkflowTemplate(template, templateOptions));
		createdFiles.push(filepath);
	}

	const nextSteps = cicdNextSteps(templates as CicdTemplate[], templateOptions);
	if (globalOpts.json || globalOpts.agent) {
		deps.outputResult(
			{
				success: true,
				data: {
					platform: options.platform,
					templates,
					outputDir,
					...templateOptions,
					createdFiles,
					skippedFiles,
					nextSteps,
				},
			},
			globalOpts,
		);
		return;
	}

	console.log(formatSuccess('CI/CD setup complete'));
	console.log(`\n  Output: ${outputDir}/`);
	if (createdFiles.length > 0) {
		console.log('\n  Created files:');
		for (const file of createdFiles) console.log(`    ✓ ${file}`);
	}
	if (skippedFiles.length > 0) {
		console.log('\n  Skipped (use --force to overwrite):');
		for (const file of skippedFiles) console.log(`    - ${file}`);
	}
	console.log('\n  Next steps:');
	nextSteps.forEach((step, i) => {
		console.log(`    ${i + 1}. ${step}`);
	});
}

async function runCicdValidate(
	options: { node: string; failOnWarning?: boolean; filter?: string },
	globalOpts: GlobalCliOptions,
	deps: HostCommandDeps,
): Promise<void> {
	const db = await deps.getDatabase(globalOpts, { access: 'read' });
	if (!db) return;
	const result = await registry.execute(
		'violet-constraint-validate',
		{ nodeId: options.node, filter: options.filter },
		deps.createContext(db),
	);

	if (!result.success) {
		if (globalOpts.json || globalOpts.agent) {
			console.log(JSON.stringify(result, null, globalOpts.agent ? 0 : 2));
		} else {
			console.error(formatError(result.error?.message || 'Validation failed'));
		}
		process.exit(1);
	}

	const data = result.data as {
		results: Array<{
			tokenId: string;
			violations: Array<{ message: string }>;
		}>;
		summary: { totalTokens: number; validTokens: number; errors: number; warnings: number };
	};

	if (globalOpts.json || globalOpts.agent) {
		console.log(JSON.stringify(result, null, globalOpts.agent ? 0 : 2));
	} else {
		console.log(`\nValidation Results for ${options.node}:`);
		console.log(`  ✓ Valid: ${data.summary.validTokens}/${data.summary.totalTokens}`);
		console.log(`  ⚠ Warnings: ${data.summary.warnings}`);
		console.log(`  ✗ Errors: ${data.summary.errors}`);
		if (data.summary.errors > 0 || data.summary.warnings > 0) {
			console.log('\nViolations:');
			for (const item of data.results) {
				for (const v of item.violations ?? []) {
					console.log(`  - ${item.tokenId}: ${v.message}`);
				}
			}
		}
	}

	if (data.summary.errors > 0 || (options.failOnWarning && data.summary.warnings > 0)) {
		process.exit(1);
	}
}

async function runCicdExport(
	options: { node: string; formats: string; output: string },
	globalOpts: GlobalCliOptions,
	deps: HostCommandDeps,
): Promise<void> {
	const formats = options.formats.split(',').map((f) => f.trim());
	if (formats.length === 0 || formats.some((f) => f.length === 0)) {
		deps.outputResult(
			{
				success: false,
				error: {
					code: 'VALIDATION_ERROR',
					message: `Invalid --formats '${options.formats}': empty format segment is not allowed`,
					suggestion:
						'Pass a comma-separated list of non-empty export formats, such as --formats json,css,typescript',
				},
			},
			globalOpts,
		);
		return;
	}

	const db = await deps.getDatabase(globalOpts, { access: 'read' });
	if (!db) return;
	const context = deps.createContext(db);
	const outputDir = options.output;

	const pendingWrites: Array<{ outputFile: string; content: string }> = [];
	const errors: string[] = [];
	for (const format of formats) {
		const result = await registry.execute(
			'violet-node-export',
			{ nodeId: options.node, format },
			context,
		);
		if (result.success && result.data) {
			pendingWrites.push({
				outputFile: getExportFilename(format, outputDir),
				content: (result.data as { content: string }).content,
			});
		} else {
			errors.push(`${format}: ${result.error?.message || 'Export failed'}`);
		}
	}

	const exportedFiles: string[] = [];
	if (errors.length === 0) {
		fs.mkdirSync(outputDir, { recursive: true });
		for (const { outputFile, content } of pendingWrites) {
			fs.writeFileSync(outputFile, content);
			exportedFiles.push(outputFile);
		}
	}

	if (globalOpts.json || globalOpts.agent) {
		console.log(
			JSON.stringify(
				{
					success: errors.length === 0,
					data: { nodeId: options.node, formats, outputDir, exportedFiles, errors },
				},
				null,
				globalOpts.agent ? 0 : 2,
			),
		);
	} else {
		if (exportedFiles.length > 0) {
			console.log(formatSuccess(`Exported ${exportedFiles.length} files`));
			for (const file of exportedFiles) console.log(`  ✓ ${file}`);
		}
		if (errors.length > 0) {
			console.log('\n  Errors:');
			for (const err of errors) console.log(`  ✗ ${err}`);
		}
	}

	if (errors.length > 0) process.exit(1);
}

async function runCicdDiff(
	options: { node: string; base?: string; format: string },
	globalOpts: GlobalCliOptions,
	deps: HostCommandDeps,
): Promise<void> {
	const db = await deps.getDatabase(globalOpts, { access: 'read' });
	if (!db) return;
	const currentResult = await registry.execute(
		'violet-token-resolve',
		{ nodeId: options.node },
		deps.createContext(db),
	);

	if (!currentResult.success) {
		if (globalOpts.json || globalOpts.agent) {
			console.log(JSON.stringify(currentResult, null, globalOpts.agent ? 0 : 2));
		} else {
			console.error(formatError(currentResult.error?.message || 'Failed to resolve tokens'));
		}
		process.exit(1);
	}

	const currentTokens = tokensToRecord((currentResult.data as { tokens: unknown }).tokens);
	let baseTokens: Record<string, unknown> = {};
	if (options.base) {
		if (fs.existsSync(options.base)) {
			baseTokens = tokensToRecord(JSON.parse(fs.readFileSync(options.base, 'utf-8')));
		} else {
			console.error(formatError(`Base file not found: ${options.base}`));
			process.exit(1);
		}
	}

	const diff = calculateTokenDiff(baseTokens, currentTokens);
	if (options.format === 'json' || globalOpts.json || globalOpts.agent) {
		console.log(JSON.stringify({ success: true, data: diff }, null, globalOpts.agent ? 0 : 2));
	} else {
		console.log(formatDiffAsMarkdown(diff));
	}
}

function addDemoCommands(program: Command, deps: HostCommandDeps): void {
	const demo = program.command('demo').description('Demo data for trying Violet and the web UI');

	demo
		.command('seed')
		.description(
			'Seed a realistic multi-product design system (~37 nodes, ~1,150 tokens) into an empty database',
		)
		.option('-s, --seed <number>', 'Seed for the deterministic choices', '20261016')
		.action(async (options) => {
			const globalOpts = program.opts<GlobalCliOptions>();
			const db = await deps.getDatabase(globalOpts, {
				access: 'write',
				commandName: 'demo.seed',
			});
			if (!db) return;
			const existing = await db.listNodes();
			if (existing.length > 0) {
				deps.outputResult(
					{
						success: false,
						error: {
							code: 'VALIDATION_ERROR',
							message: `The database already has ${existing.length} node(s); demo data only seeds an empty database`,
							suggestion: 'Point --db at a new file, e.g. violet --db ./demo.db demo seed',
						},
					},
					globalOpts,
				);
				return;
			}

			const started = Date.now();
			const summary = await seedRealisticSystem(deps.createContext(db), {
				seed: Number.parseInt(options.seed, 10),
			});
			const result: CommandResult<unknown> = {
				success: true,
				data: {
					...summary,
					durationMs: Date.now() - started,
					db: globalOpts.memory ? 'memory' : globalOpts.db,
				},
			};
			if (globalOpts.json || globalOpts.agent) {
				deps.outputResult(result, globalOpts);
				return;
			}
			console.log(
				formatSuccess(
					`Seeded ${summary.nodes} nodes, ${summary.tokens} tokens, ${summary.operations} operations and ${summary.constraints} constraints in ${Date.now() - started}ms`,
				),
			);
			console.log('\nTry:');
			console.log('  violet tree --root xbox');
			console.log('  violet tree --token color.accent.primary');
			console.log("  violet matrix --root office --filter 'color.text.*' --violations");
			console.log('  violet health --sort drift');
		});
}

function addUtilityCommands(program: Command, deps: HostCommandDeps): void {
	program
		.command('commands')
		.description('List all available commands')
		.option('-c, --category <category>', 'Filter by category')
		.action((options) => {
			const globalOpts = program.opts<GlobalCliOptions>();
			const commands = options.category
				? registry.list().filter((c) => c.category === options.category)
				: registry.list();

			if (globalOpts.json || globalOpts.agent) {
				const data = commands.map((c) => ({
					...c,
					inputSchema: registry.getInputJsonSchema(c.name),
				}));
				deps.outputResult(
					{ success: true, data: { total: data.length, commands: data } },
					globalOpts,
				);
				return;
			}

			console.log(
				options.category
					? `\nCommands in category '${options.category}':\n`
					: '\nAll available commands:\n',
			);
			for (const cmd of commands) {
				console.log(`  ${cmd.name.padEnd(20)} ${cmd.description}`);
			}
			console.log();
		});

	program
		.command('init')
		.description('Initialize a new Violet Design project')
		.option('-n, --name <name>', 'Root node name', 'global-base')
		.action(async (options) => {
			const globalOpts = program.opts<GlobalCliOptions>();
			const db = await deps.getDatabase(globalOpts, { access: 'write', commandName: 'init' });
			if (!db) return;
			const result = await registry.execute(
				'violet-node-create',
				{ name: options.name, type: 'root', parentId: null },
				deps.createContext(db),
			);

			if (globalOpts.json || globalOpts.agent) {
				deps.outputResult(result, globalOpts);
				return;
			}
			if (result.success) {
				console.log(formatSuccess(`Initialized Violet Design with root node '${options.name}'`));
				console.log('\nNext steps:');
				console.log(`  violet node create --name my-product --parent ${options.name}`);
				console.log(
					`  violet token add --node ${options.name} --token color.brand.primary --value "#0078D4"`,
				);
			} else {
				console.error(formatError(result.error?.message || 'Failed to initialize'));
				process.exit(1);
			}
		});
}

/** Where the project keeps its own node files: the tokens directories outside an installed package */
function keptDirs(dirs: string[]): string {
	const own = dirs.filter((dir) => !isInstalledDir(dir));
	return (own.length > 0 ? own : dirs).map((dir) => `${dir}/`).join(', ');
}

function cicdNextSteps(templates: CicdTemplate[], options: CicdTemplateOptions): string[] {
	const steps: string[] = [];
	const dirs = tokensDirs(options.tokensDir);
	if (templates.includes('validate') || templates.includes('release')) {
		steps.push(
			`Install the CLI: npm install --save-dev ${CLI_INSTALL_SPEC}. ${CLI_PREVIEW_NOTE}`,
			`Keep one DTCG file per node in ${keptDirs(dirs)}, each naming its parent under $extensions["dev.lushly.violet"]${dirs.length > 1 ? ' (a parent may be in any of the tokens directories)' : ''}, including node '${options.node}'`,
			`Try it locally: npx --no -- violet --from ${dirs.join(',')} cicd validate --node ${options.node}`,
		);
	}
	if (templates.includes('sync')) {
		steps.push(
			'Set the VIOLET_API_URL repository variable to your Violet deployment URL (there is no default)',
			'Add the VIOLET_API_KEY repository secret: a hosted API key with the export:read scope (violet apikeys create)',
			'Allow GitHub Actions to create pull requests (Settings > Actions > General)',
			`After committing the workflow to the default branch it syncs node '${options.node}' daily at ${SYNC_SCHEDULE_UTC}; run Sync Design Tokens manually in Actions to sync sooner`,
		);
	}
	if (templates.includes('snapshot')) {
		steps.push(
			`Provision a dedicated self-hosted Linux runner labelled violet with Node >=24, ${CLI_INSTALL_SPEC} and better-sqlite3; put violet on the runner service's PATH`,
			'Set the VIOLET_DB_PATH repository variable to the absolute path of the existing live SQLite database on that runner, outside its workspace; --from is not supported',
			`After committing the workflow to the default branch, run Snapshot Design Token Rules manually in Actions, then check violet --db <path> trends --root ${options.node} --since 7d; it also runs daily at 03:17 UTC`,
			'Snapshots are kept indefinitely in the database; back it up and monitor its size',
		);
	}
	if (templates.includes('record')) {
		steps.push(
			'Set the VIOLET_API_URL repository variable to your Violet deployment URL (there is no default)',
			'Add the VIOLET_API_KEY repository secret: a hosted API key with the export:read scope (violet apikeys create); a key bound to a node records only its branch',
			`After committing the workflow to the default branch it records node '${options.node}' daily at ${RECORD_SCHEDULE_UTC} on the ${RECORD_BRANCH} branch; run Record Design Token Tree manually in Actions to record sooner`,
		);
	}
	steps.push('Commit and push the workflow files');
	return steps;
}

function getExportFilename(format: string, outputDir: string): string {
	const filenames: Record<string, string> = {
		json: 'tokens.json',
		css: 'tokens.css',
		scss: 'tokens.scss',
		typescript: 'tokens.ts',
		swift: 'VioletTokens.swift',
		kotlin: 'VioletTokens.kt',
		dart: 'violet_tokens.dart',
		tailwind: 'tailwind.config.js',
	};
	const filename = Object.hasOwn(filenames, format) ? filenames[format] : `tokens.${format}`;
	return path.join(outputDir, filename);
}

function tokensToRecord(input: unknown): Record<string, unknown> {
	if (Array.isArray(input)) {
		const record: Record<string, unknown> = {};
		for (const item of input) {
			const token = item as { id?: unknown; resolvedValue?: unknown; value?: unknown } | null;
			if (token && typeof token.id === 'string') {
				record[token.id] = token.resolvedValue !== undefined ? token.resolvedValue : token.value;
			}
		}
		return record;
	}
	if (!input || typeof input !== 'object') return {};
	const obj = input as Record<string, unknown>;
	const data = obj.data as Record<string, unknown> | undefined;
	if (data && typeof data === 'object' && 'tokens' in data) return tokensToRecord(data.tokens);
	if ('tokens' in obj) return tokensToRecord(obj.tokens);
	return obj;
}

interface TokenChange {
	id: string;
	oldValue?: unknown;
	newValue?: unknown;
}

interface TokenDiff {
	added: TokenChange[];
	changed: TokenChange[];
	removed: TokenChange[];
	summary: { added: number; changed: number; removed: number; total: number };
}

function calculateTokenDiff(
	base: Record<string, unknown>,
	current: Record<string, unknown>,
): TokenDiff {
	const added: TokenChange[] = [];
	const changed: TokenChange[] = [];
	const removed: TokenChange[] = [];
	const baseKeys = new Set(Object.keys(base));
	const currentKeys = new Set(Object.keys(current));

	for (const key of currentKeys) {
		if (!baseKeys.has(key)) {
			added.push({ id: key, newValue: current[key] });
		} else if (JSON.stringify(base[key]) !== JSON.stringify(current[key])) {
			changed.push({ id: key, oldValue: base[key], newValue: current[key] });
		}
	}
	for (const key of baseKeys) {
		if (!currentKeys.has(key)) removed.push({ id: key, oldValue: base[key] });
	}

	return {
		added,
		changed,
		removed,
		summary: {
			added: added.length,
			changed: changed.length,
			removed: removed.length,
			total: added.length + changed.length + removed.length,
		},
	};
}

function formatDiffAsMarkdown(diff: TokenDiff): string {
	const lines: string[] = [
		'## Token Changes\n',
		`**Summary:** ${diff.summary.added} added, ${diff.summary.changed} changed, ${diff.summary.removed} removed\n`,
	];
	const stringify = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
	if (diff.added.length > 0) {
		lines.push('### Added Tokens\n');
		for (const token of diff.added)
			lines.push(`- \`${token.id}\`: \`${stringify(token.newValue)}\``);
		lines.push('');
	}
	if (diff.changed.length > 0) {
		lines.push('### Changed Tokens\n');
		for (const token of diff.changed) {
			lines.push(
				`- \`${token.id}\`: \`${stringify(token.oldValue)}\` → \`${stringify(token.newValue)}\``,
			);
		}
		lines.push('');
	}
	if (diff.removed.length > 0) {
		lines.push('### Removed Tokens\n');
		for (const token of diff.removed) lines.push(`- \`${token.id}\``);
		lines.push('');
	}
	if (diff.summary.total === 0) lines.push('*No changes detected*\n');
	return lines.join('\n');
}
