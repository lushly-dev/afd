/**
 * Violet Design MCP Server
 *
 * Creates an MCP server that exposes the Violet commands as AI tools, all but the
 * host-only `violet-system-validate` and `violet-system-doctor` (tools/generator.ts).
 * Uses the official @modelcontextprotocol/sdk for protocol compliance.
 */

import {
	LOCAL_ROOT_SCOPE,
	canonicalCommandName,
	initializeCore,
	registry,
} from '@lushly-dev/violet-afd';
import { type Database, MemoryDatabase, SQLiteDatabase } from '@lushly-dev/violet-core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { generateTools } from './tools/generator.js';
import { PACKAGE_VERSION } from './version.js';

/**
 * Server configuration options
 */
export interface ServerOptions {
	/** Path to SQLite database (or ':memory:' for in-memory) */
	dbPath?: string;

	/** Use in-memory database instead of SQLite */
	useMemory?: boolean;

	/** Server name */
	name?: string;

	/** Server version */
	version?: string;

	/** Skip initializing core (use when core is already initialized) */
	skipInit?: boolean;
}

/**
 * Create and configure the Violet MCP server
 *
 * Every tool call runs as the local root (`LOCAL_ROOT_SCOPE`), as the Violet CLI does, so the
 * root-only commands (`violet-key-seed`, `violet-key-check`) work. Connect it only to a transport the
 * launching process owns, such as stdio; never to one a network caller can reach.
 *
 * @param options Server configuration
 * @returns Configured McpServer instance
 */
export async function createMcpServer(options: ServerOptions = {}): Promise<McpServer> {
	const {
		dbPath = './violet.db',
		useMemory = false,
		name = 'violet-design',
		version = PACKAGE_VERSION,
		skipInit = false,
	} = options;

	// Initialize core and register all commands (unless skipped)
	if (!skipInit) {
		initializeCore();
	}

	// Create database instance
	const db: Database = useMemory ? new MemoryDatabase() : new SQLiteDatabase(dbPath);

	// Create MCP server
	const server = new McpServer(
		{
			name,
			version,
		},
		{
			capabilities: {
				tools: {},
			},
			instructions: `Violet Design is a hierarchical design token management platform.

Available command categories:
- violet-node-*: Manage nodes in the design token tree. A deprecated node can carry sunsetAt (YYYY-MM-DD, the day it goes away) and replacedBy (the node that replaces it); null clears either. A date without a replacement, or a deprecated replacement, comes back as a warning.
- violet-node-graph: The hierarchy as a graph (parent, include, copy edges, change counts, optional token trace)
- violet-token-add, -override, -subtract, -reset, -remove, -copy: Add, override, subtract, reset, remove and copy tokens
- violet-token-resolve: Get all resolved tokens for a node (use excludePrefixes: ['ref.'] to omit private Stage 1 ramp steps while keeping resolved values)
- violet-token-matrix: Resolve tokens across many nodes and show how each value got there
- violet-token-compare: Put 2–4 nodes side by side and get only the tokens that differ (onlyDifferent: false for all), each cell flagged when it differs from the first node, with per-category counts and a similarity per pair. Use it for "why does X look different from Y?"
- violet-token-catalog: Find tokens by words, category, tier or status, and see where they are customized
- violet-node-export: Export tokens to JSON, CSS, SCSS, or TypeScript (use excludePrefixes: ['ref.'] to keep private ramp steps out of public exports)
- violet-import-*: Import tokens from JSON files and DTCG trees
- violet-constraint-*: Define and validate design constraints, including type: 'ramp' for two-stage ref.* ramp governance and pattern.target: 'id'. Pass merge: true to violet-constraint-set so new rules add to existing constraints instead of replacing them. Pass onlyViolating: true to violet-constraint-validate to omit passing tokens.
- violet-analyze-violations: Preferred multi-node check — lists every constraint violation across a subtree in one call, with node, rule, values, source and owner
- violet-analyze-health: Health per node for managers: own customizations by category, drift against a baseline ('parent' by default, 'root', or a node id), violations by severity, owner, status, coupling (mix-ins, borrows, borrowers), subtree totals, deprecation plans (sunset date, days left, replacement, usage), and flags for redundant overrides, sibling borrows, deprecated nodes with children, sunsets without a replacement, deprecated replacements and nodes kept past their sunset. Sort by drift, violations or customizations.
- violet-analyze-trends: Is it getting better or worse? Changes per UTC day for a node and its descendants (since defaults to 90d), and the rule issues open now spread over the days their failing values were last set, with a running count. Issues fixed since are not counted on earlier days; days with a check recorded by violet-analyze-snapshot carry the true count (recorded), and summary.history counts the issues that appeared and were fixed from one recorded check to the next.
- violet-analyze-snapshot: Check the rules on a subtree (rootId) or every tree and store the results, for rule-check history in violet-analyze-trends. Run it on a schedule, not on every read.
- violet-specimen-get: The specimen role map of a node's tree and, for each component specimen (button, input, card, text, link, checkbox, focus), which token draws each role on the node (the map's, else the id the component reads from the violet-elements token interface), whether it resolves and whether it passes the CSS validator.
- violet-specimen-set: Map component roles to tokens ({ button: { background: 'btn.bg' } }) on the root of a node's tree, for systems that do not use the interface ids. Merges by default; a null token removes a role; replace: true replaces the map. Only known components, roles and tokens defined in the tree.
- violet-audit-list: Query the audit log by node (optionally its subtree), token, event types, actor and time range (ISO dates or spans like 30d), newest first with limit/offset paging and counts per day across every match
- violet-change-impact: Preview add/override/subtract/reset changes on a node without writing them: which nodes change, which are shielded by their own customization, how the change reaches them (inheritance, include, copy), violations introduced or resolved, and the commands to apply it. Use it before any violet-token-* write.
- violet-analyze-*: Compliance reports and deviation analysis

Commands renamed in 0.3.0 (node.create is now violet-node-create, and so on) still run under their old names until @lushly-dev/violet-afd 0.5.0, with a COMMAND_RENAMED warning; use the names tools/list shows.

All commands return structured results with 'success', 'data', and 'error' fields.
Error responses include 'code', 'message', and 'suggestion' for recovery guidance.`,
		},
	);

	// Register all commands as tools.
	//
	// We serve the tool list and handle calls via the low-level protocol handlers
	// so that clients see each command's real JSON input schema and the command
	// receives the caller's actual arguments (the high-level `server.tool(name,
	// description, cb)` overload has no input schema and hands the callback its
	// `extra` object instead of the arguments).
	const tools = generateTools();
	const toolNames = new Set(tools.map((tool) => tool.name));

	server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.inputSchema as { type: 'object'; [key: string]: unknown },
		})),
	}));

	server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const toolName = request.params.name;
		const args = request.params.arguments ?? {};

		// An old name (#1781) runs as the tool it was renamed to, if that tool is listed.
		if (!toolNames.has(canonicalCommandName(toolName))) {
			return {
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify(
							{
								success: false,
								error: {
									code: 'COMMAND_NOT_FOUND',
									message: `Unknown tool '${toolName}'`,
									suggestion: 'List available tools with tools/list',
								},
							},
							null,
							2,
						),
					},
				],
				isError: true,
			};
		}

		// Execute command through registry (validates input against the zod schema). The stdio
		// server holds its own database for the one agent that launched it, as the CLI does, so it
		// runs as the local root and keeps the root-only commands (violet-key-seed, violet-key-check)
		const result = await registry.execute(toolName, args, { db, scope: LOCAL_ROOT_SCOPE });

		// Format as MCP tool result
		if (result.success) {
			return {
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify(
							{
								success: true,
								data: result.data,
								confidence: result.confidence,
								reasoning: result.reasoning,
								warnings: result.warnings,
								metadata: result.metadata,
							},
							null,
							2,
						),
					},
				],
			};
		}

		// Return error response
		return {
			content: [
				{
					type: 'text' as const,
					text: JSON.stringify(
						{
							success: false,
							error: result.error,
							// An old name's COMMAND_RENAMED warning comes with a failure too (#1781)
							warnings: result.warnings,
							metadata: result.metadata,
						},
						null,
						2,
					),
				},
			],
			isError: true,
		};
	});

	return server;
}
