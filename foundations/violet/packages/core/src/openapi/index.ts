/**
 * @module openapi
 * The hosted API's OpenAPI document, shared by the API (`packages/api`) and
 * `violet api spec` so the two cannot drift.
 */

import { openApiComponents } from './components.js';

/**
 * Formats served by GET /api/v1/export/{nodeId}/{format} (`ts` is an alias of
 * typescript). The API routes, the OpenAPI spec and the CLI's sync workflow
 * template all read this list.
 */
export const HOSTED_EXPORT_FORMATS = [
	'json',
	'css',
	'scss',
	'typescript',
	'swift',
	'kotlin',
	'dart',
] as const;

export type HostedExportFormat = (typeof HOSTED_EXPORT_FORMATS)[number];

/** Where `pnpm api:dev` (`vercel dev`) serves the /api/v1 routes. */
export const LOCAL_API_SERVER = {
	url: 'http://localhost:3000',
	description: 'Local development (vercel dev)',
} as const;

export interface OpenApiServer {
	url: string;
	description: string;
}

export interface OpenApiSpecOptions {
	/** A deployment serving these routes, listed before the local server. Pass a normalized URL. */
	deploymentUrl?: string;
	/** Description of the deployment entry. */
	deploymentDescription?: string;
}

/** The local `vercel dev` server, plus the deployment when one is given. */
function servers(options: OpenApiSpecOptions): OpenApiServer[] {
	const list: OpenApiServer[] = [{ ...LOCAL_API_SERVER }];
	if (options.deploymentUrl) {
		list.unshift({
			url: options.deploymentUrl,
			description: options.deploymentDescription ?? 'Deployment',
		});
	}
	return list;
}

/** Paths outside auth and rate limiting. */
const PUBLIC_PATHS = new Set([
	'/api/v1/health',
	'/api/v1/health/commands',
	'/api/v1/openapi',
	'/api/v1/openapi/spec.json',
	'/api/v1/openapi/spec.yaml',
]);

/**
 * OpenAPI specification for the hosted Violet API (`/api/v1`). The API serves
 * it at /api/v1/openapi and `violet api spec` prints it. Every authenticated
 * operation is rate limited, so each one lists the shared 429 response.
 */
export function buildOpenApiSpec(options: OpenApiSpecOptions = {}) {
	const spec = baseSpec(options);
	for (const [path, operations] of Object.entries(spec.paths)) {
		if (PUBLIC_PATHS.has(path)) continue;
		for (const operation of Object.values(operations) as { responses: object }[]) {
			operation.responses = {
				...operation.responses,
				'429': { $ref: '#/components/responses/RateLimited' },
			};
		}
	}
	return spec;
}

function baseSpec(options: OpenApiSpecOptions) {
	return {
		openapi: '3.1.0',
		info: {
			title: 'Violet Design API',
			version: '1.0.0',
			description:
				'Hierarchical design token management API. Wraps Violet core commands as REST endpoints.',
			contact: {
				name: 'Violet Design Team',
			},
			license: {
				name: 'MIT',
			},
		},
		servers: servers(options),
		tags: [
			{ name: 'nodes', description: 'Node management' },
			{ name: 'tokens', description: 'Token operations' },
			{ name: 'export', description: 'Token export' },
			{ name: 'analyze', description: 'Analysis and compliance' },
			{ name: 'audit', description: 'Audit log of changes' },
			{ name: 'commands', description: 'Any Violet command by name, under its scopes' },
			{ name: 'system', description: 'Health and metadata' },
		],
		paths: {
			'/api/v1/health': {
				get: {
					tags: ['system'],
					security: [] as Array<Record<string, string[]>>,
					summary: 'Health check',
					responses: {
						'200': {
							description: 'API is healthy, or degraded with configuration warnings',
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/HealthResponse',
									},
								},
							},
						},
						'503': {
							description: 'Required hosted configuration is missing (status: misconfigured)',
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/HealthResponse',
									},
								},
							},
						},
					},
				},
			},
			'/api/v1/health/commands': {
				get: {
					tags: ['system'],
					security: [] as Array<Record<string, string[]>>,
					summary: 'List registered commands',
					description:
						'Returns the count and metadata (`name`, `description`, `category`) of every registered core command. Public; no API key or rate limit applies.',
					responses: {
						'200': {
							description: 'Registered command list (`data.total`, `data.commands`)',
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/HealthCommandsResponse',
									},
								},
							},
						},
					},
				},
			},
			'/api/v1/openapi': {
				get: {
					tags: ['system'],
					security: [] as Array<Record<string, string[]>>,
					summary: 'Get OpenAPI specification (enveloped)',
					description:
						'Returns the hosted OpenAPI 3.1.0 document inside the standard `{ success, data, meta }` command result envelope. Public; no API key or rate limit applies.',
					responses: {
						'200': {
							description: 'OpenAPI 3.1.0 document wrapped in the command result envelope',
							content: {
								'application/json': {
									schema: {
										type: 'object',
										required: ['success', 'data'],
										properties: {
											success: { type: 'boolean' },
											data: { $ref: '#/components/schemas/OpenApiDocument' },
											meta: {
												type: 'object',
												properties: {
													requestId: { type: 'string' },
												},
											},
										},
									},
								},
							},
						},
					},
				},
			},
			'/api/v1/openapi/spec.json': {
				get: {
					tags: ['system'],
					security: [] as Array<Record<string, string[]>>,
					summary: 'Get raw OpenAPI JSON specification',
					description:
						'Returns the raw OpenAPI 3.1.0 JSON object directly (not wrapped in the response envelope) for OpenAPI tooling. Public; no API key or rate limit applies.',
					responses: {
						'200': {
							description: 'Raw OpenAPI 3.1.0 JSON document',
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/OpenApiDocument',
									},
								},
							},
						},
					},
				},
			},
			'/api/v1/openapi/spec.yaml': {
				get: {
					tags: ['system'],
					security: [] as Array<Record<string, string[]>>,
					summary: 'Get OpenAPI YAML specification (not implemented)',
					description:
						'Placeholder YAML spec route. Currently returns 501 `NOT_IMPLEMENTED` directing callers to `/api/v1/openapi/spec.json`. Public; no API key or rate limit applies.',
					responses: {
						'501': {
							description:
								'NOT_IMPLEMENTED: YAML export is not implemented; use `/api/v1/openapi/spec.json` instead',
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/CommandResult',
									},
								},
							},
						},
					},
				},
			},
			'/api/v1/nodes': {
				get: {
					tags: ['nodes'],
					summary: 'List all nodes',
					parameters: [
						{ name: 'parent', in: 'query', schema: { type: 'string' } },
						{ name: 'type', in: 'query', schema: { type: 'string' } },
						{ name: 'status', in: 'query', schema: { type: 'string' } },
						{
							name: 'view',
							in: 'query',
							schema: { type: 'string', enum: ['flat', 'tree'] },
						},
					],
					responses: {
						'200': { description: 'List of nodes' },
					},
				},
				post: {
					tags: ['nodes'],
					summary: 'Create a node',
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/CreateNodeInput' },
							},
						},
					},
					responses: {
						'201': { description: 'Node created' },
						'400': { description: 'Validation error' },
					},
				},
			},
			'/api/v1/nodes/graph': {
				get: {
					tags: ['nodes'],
					summary: 'The node hierarchy as a graph',
					description:
						"Nodes with parent, include and copy edges, per-node change counts by operation type and category, the token ids each node subtracts (subtractedTokens), and owners. Include and copy sources outside a root subtree are returned as external nodes. For one node's operations, use /api/v1/nodes/{id}?ops=true.",
					parameters: [
						{
							name: 'root',
							in: 'query',
							description: 'Subtree root (inclusive); defaults to every tree',
							schema: { type: 'string' },
						},
						{
							name: 'token',
							in: 'query',
							description: 'Exact token ID to trace: where it is set, overridden or removed',
							schema: { type: 'string' },
						},
						{
							name: 'ops',
							in: 'query',
							description:
								"Include each node's own operations (large on a big system; /api/v1/nodes/{id}?ops=true fetches one node's)",
							schema: { type: 'boolean' },
						},
					],
					responses: {
						'200': { description: 'Node graph' },
						'404': { description: 'Root node not found' },
					},
				},
			},
			'/api/v1/nodes/{id}': {
				get: {
					tags: ['nodes'],
					summary: 'Get a node by ID',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
						{ name: 'ancestry', in: 'query', schema: { type: 'boolean' } },
						{
							name: 'ops',
							in: 'query',
							description:
								"Include the node's own operations in data.operations, in the same shape as /api/v1/nodes/graph?ops=true",
							schema: { type: 'boolean' },
						},
					],
					responses: {
						'200': { description: 'Node details' },
						'404': { description: 'Node not found' },
					},
				},
				patch: {
					tags: ['nodes'],
					summary: 'Update a node',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
					],
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/UpdateNodeInput' },
							},
						},
					},
					responses: {
						'200': { description: 'Node updated' },
						'404': { description: 'Node not found' },
					},
				},
				delete: {
					tags: ['nodes'],
					summary: 'Delete a node',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
						{ name: 'reason', in: 'query', schema: { type: 'string' } },
						{ name: 'force', in: 'query', schema: { type: 'boolean' } },
					],
					responses: {
						'200': { description: 'Node deleted' },
						'404': { description: 'Node not found' },
						'409': { description: 'Node has children' },
					},
				},
			},
			'/api/v1/nodes/{id}/tokens': {
				get: {
					tags: ['tokens'],
					summary: 'Get resolved tokens for a node',
					description:
						"Runs `violet-token-resolve`. Needs the `theme:read` scope, which `tokens:read`, `read` and `*` cover. A page's key (`theme:read` alone, bound to a node, with origins) reads the tree here and nowhere else (it can also list the command catalogue at `/api/v1/commands`, and every other route and command refuses it): it gets each token's id and value with `resolvedAt` set to the node asked for, less any whose reference does not resolve, and must send an `Origin` the key lists, or the request is refused with 403 ORIGIN_NOT_ALLOWED. The origin check keeps other sites' pages from using the key; it is not authentication.",
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
						{ name: 'filter', in: 'query', schema: { type: 'string' } },
						{
							name: 'If-None-Match',
							in: 'header',
							description: 'Previously returned ETag for conditional revalidation',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': {
							description: 'Resolved tokens (includes ETag and Cache-Control headers)',
						},
						'304': {
							description: 'Not Modified (resolved tokens match If-None-Match ETag)',
						},
						'403': {
							description:
								'INSUFFICIENT_SCOPE: the key lacks theme:read; ORIGIN_NOT_ALLOWED: a key that lists origins, used without one of them as Origin',
						},
						'404': { description: 'Node not found' },
					},
				},
				post: {
					tags: ['tokens'],
					summary: 'Add a token to a node',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
					],
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/AddTokenInput' },
							},
						},
					},
					responses: {
						'201': { description: 'Token added' },
						'400': { description: 'Validation error' },
					},
				},
			},
			'/api/v1/nodes/{id}/tokens/{token}': {
				put: {
					tags: ['tokens'],
					summary: 'Override a token value at a node',
					description:
						'Runs `violet-token-override` to override an existing token resolved at the node (inherited, included, copied, or added). Needs the `tokens:write` scope.',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							description: 'Node ID',
							schema: { type: 'string' },
						},
						{
							name: 'token',
							in: 'path',
							required: true,
							description: 'Token ID to override',
							schema: { type: 'string' },
						},
					],
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/OverrideTokenInput' },
							},
						},
					},
					responses: {
						'200': {
							description:
								'Token overridden (`nodeId`, `tokenId`, `oldValue`, `newValue`, `operationId`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'BAD_REQUEST / VALIDATION_ERROR / INVALID_TOKEN_VALUE / CIRCULAR_REFERENCE / OPERATION_NOT_ALLOWED: invalid request body, unsafe token ID or value, circular inheritance reference, or protected node refusal',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `tokens:write`' },
						'404': {
							description:
								'NODE_NOT_FOUND / TOKEN_NOT_FOUND: node not found (or deleted), or token does not exist on the node or its ancestors',
						},
					},
				},
				delete: {
					tags: ['tokens'],
					summary: 'Subtract (remove) a token from a node',
					description:
						'Runs `violet-token-subtract` to remove a resolved token from the node and its descendants. Needs the `tokens:write` scope.',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							description: 'Node ID',
							schema: { type: 'string' },
						},
						{
							name: 'token',
							in: 'path',
							required: true,
							description: 'Token ID to subtract',
							schema: { type: 'string' },
						},
						{
							name: 'reason',
							in: 'query',
							description: 'Optional explanation recorded on the operation and audit event',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': {
							description: 'Token subtracted (`nodeId`, `tokenId`, `operationId`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'CIRCULAR_REFERENCE / OPERATION_NOT_ALLOWED: circular inheritance reference or protected node refusal',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `tokens:write`' },
						'404': {
							description:
								'NODE_NOT_FOUND / TOKEN_NOT_FOUND: node not found (or deleted), or token does not exist on the node or its ancestors',
						},
					},
				},
			},
			'/api/v1/nodes/{id}/specimen': {
				get: {
					tags: ['tokens'],
					summary: "The specimen role map of a node's tree, and which roles draw on the node",
					description:
						"Runs `violet-specimen-get`. The map (`{ component: { role: tokenId } }`) is stored once per tree, on its root; `stored` is false when there is none, and a role the map leaves out draws from the id its component reads in `@lushly-dev/violet-elements`' token interface (`interface`). For each component the Specimens view draws (button, input, card, text, link, checkbox, focus), each of its roles lists the token that draws it on this node (null when neither names one), whether it comes from the `map`, the `interface` or is `unmapped`, the interface id (`interfaceTokenId`), whether it `resolves` here and whether its value passes the role's CSS validator (`valid`). Needs the `tokens:read` scope.",
					parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
					responses: {
						'200': { description: 'The map and each component role on the node' },
						'404': { description: 'Node not found' },
					},
				},
				put: {
					tags: ['tokens'],
					summary: "Map component roles to tokens on the root of a node's tree",
					description:
						'Runs `violet-specimen-set`. Merges into the stored map unless `replace` is true; a null token removes a role, and an empty map removes the record. Components and roles must be ones the Specimens view draws, and every token must be defined in the tree or a node it mixes in. Needs the `tokens:write` scope.',
					parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/SpecimenMapInput' },
							},
						},
					},
					responses: {
						'200': { description: 'The stored map and the roles that changed' },
						'400': { description: 'Unknown component or role' },
						'404': { description: 'Node or token not found' },
					},
				},
			},
			'/api/v1/tokens/catalog': {
				get: {
					tags: ['tokens'],
					summary: 'Find tokens and see where each is customized or removed',
					parameters: [
						{ name: 'q', in: 'query', schema: { type: 'string' } },
						{ name: 'root', in: 'query', schema: { type: 'string' } },
						{
							name: 'category',
							in: 'query',
							schema: {
								type: 'string',
								enum: [
									'color',
									'spacing',
									'typography',
									'shadow',
									'motion',
									'radius',
									'opacity',
									'z-index',
									'custom',
								],
							},
						},
						{
							name: 'tier',
							in: 'query',
							schema: { type: 'string', enum: ['global', 'semantic', 'component'] },
						},
						{
							name: 'status',
							in: 'query',
							schema: { type: 'string', enum: ['stable', 'beta', 'deprecated'] },
						},
						{ name: 'sort', in: 'query', schema: { type: 'string', enum: ['id', 'customized'] } },
						{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 5000 } },
					],
					responses: {
						'200': { description: 'Matching tokens with metadata and customization counts' },
						'400': { description: 'Validation error' },
						'404': { description: 'Root node not found' },
					},
				},
			},
			'/api/v1/tokens/matrix': {
				get: {
					tags: ['tokens'],
					summary: 'Resolve tokens across many nodes (token × node matrix)',
					description:
						'Each cell reports the value, state (add, override, copy, reset, include, inherited, subtracted, absent, unresolved) and source node. Use either root or nodes, not both; with neither, every node is included.',
					parameters: [
						{
							name: 'root',
							in: 'query',
							description: 'Subtree root (inclusive)',
							schema: { type: 'string' },
						},
						{
							name: 'nodes',
							in: 'query',
							description: 'Comma-separated node IDs, in column order',
							schema: { type: 'string' },
						},
						{
							name: 'filter',
							in: 'query',
							description: 'Glob pattern like "color.*"',
							schema: { type: 'string' },
						},
						{
							name: 'category',
							in: 'query',
							description: 'Only tokens of this category (from their metadata)',
							schema: {
								type: 'string',
								enum: [
									'color',
									'spacing',
									'typography',
									'shadow',
									'motion',
									'radius',
									'opacity',
									'z-index',
									'custom',
								],
							},
						},
						{
							name: 'varying',
							in: 'query',
							description: 'Only tokens whose value differs across nodes',
							schema: { type: 'boolean' },
						},
						{
							name: 'violations',
							in: 'query',
							description: 'Include constraint violations per cell',
							schema: { type: 'boolean' },
						},
						{
							name: 'issues',
							in: 'query',
							description: 'Only tokens with a constraint violation (implies violations)',
							schema: { type: 'boolean' },
						},
						{
							name: 'group',
							in: 'query',
							description:
								'Order rows by category or tier and return per-group counts in data.groups',
							schema: { type: 'string', enum: ['category', 'tier'] },
						},
						{
							name: 'sort',
							in: 'query',
							description:
								'Token id order, within each group when grouping (groups stay ascending)',
							schema: { type: 'string', enum: ['token-asc', 'token-desc'], default: 'token-asc' },
						},
						{
							name: 'summary',
							in: 'query',
							description:
								'Leave out rows: return nodes, summary and (with group) groups, to load one category at a time',
							schema: { type: 'boolean' },
						},
						{
							name: 'limit',
							in: 'query',
							description:
								'Rows per page; data.page.nextCursor continues, data.page.prevCursor goes back and data.page.offset counts the rows before the page. summary and groups count every matching row; cells are built only for the page',
							schema: { type: 'integer', minimum: 1, maximum: 5000 },
						},
						{
							name: 'cursor',
							in: 'query',
							description:
								'data.page.nextCursor (or prevCursor) from another page, with the same group and sort',
							schema: { type: 'string' },
						},
						{
							name: 'around',
							in: 'query',
							description:
								'With limit (and no cursor): return the page holding this token id, at the offset paging from the first page reaches it. 404 TOKEN_NOT_FOUND when it is not among the matching rows',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': { description: 'Token matrix' },
						'400': {
							description:
								'Validation error (e.g. both root and nodes, a bad cursor, or around without limit)',
						},
						'404': { description: 'Node not found, or the around token has no matching row' },
					},
				},
			},
			'/api/v1/tokens/compare': {
				get: {
					tags: ['tokens'],
					summary: 'Compare 2–4 nodes token by token',
					description:
						"One row per token with each node's cell (value with references followed, state and source) and `differs` against the first node, the baseline. Without all, only tokens that differ are returned; data.summary counts every compared token per category and gives each pair of nodes a similarity (0–100).",
					parameters: [
						{
							name: 'nodes',
							in: 'query',
							required: true,
							description:
								'Comma-separated node IDs (2–4), in column order; the first is the baseline',
							schema: { type: 'string' },
						},
						{
							name: 'filter',
							in: 'query',
							description: 'Glob pattern like "color.*"',
							schema: { type: 'string' },
						},
						{
							name: 'category',
							in: 'query',
							description: 'Only tokens of this category (from their metadata)',
							schema: {
								type: 'string',
								enum: [
									'color',
									'spacing',
									'typography',
									'shadow',
									'motion',
									'radius',
									'opacity',
									'z-index',
									'custom',
								],
							},
						},
						{
							name: 'all',
							in: 'query',
							description: 'Include tokens that are the same on every node',
							schema: { type: 'boolean' },
						},
					],
					responses: {
						'200': { description: 'Tokens side by side, with what differs' },
						'400': {
							description: 'Validation error (fewer than 2, more than 4 or repeated nodes)',
						},
						'404': { description: 'Node not found' },
					},
				},
			},
			'/api/v1/tokens/{token}/lineage': {
				get: {
					tags: ['tokens'],
					summary: 'Trace a token through the inheritance chain',
					description:
						'Runs `violet-token-lineage` to show how a token resolved at the given node, including source nodes for copies, includes, and resets. Needs the `tokens:read` scope.',
					parameters: [
						{
							name: 'token',
							in: 'path',
							required: true,
							description: 'Token ID to trace',
							schema: { type: 'string' },
						},
						{
							name: 'node',
							in: 'query',
							required: true,
							description: 'Target node ID to trace the token at',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': {
							description: 'Lineage trace (`tokenId`, `currentValue`, `resolvedAt`, `chain`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'VALIDATION_ERROR / CIRCULAR_REFERENCE: missing required `node` query parameter or circular inheritance reference',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `tokens:read`' },
						'404': {
							description:
								'NODE_NOT_FOUND / TOKEN_NOT_FOUND: node not found (or deleted), or token does not resolve at the node',
						},
					},
				},
			},
			'/api/v1/tokens/copy': {
				post: {
					tags: ['tokens'],
					summary: 'Copy a token from another node',
					description:
						'Runs `violet-token-copy` to create a live copy link from `fromNodeId` onto `nodeId`, optionally renamed to `asTokenId`. Needs the `tokens:write` scope.',
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/CopyTokenInput' },
							},
						},
					},
					responses: {
						'201': {
							description:
								'Token copied (`nodeId`, `tokenId`, `fromNode`, `fromTokenId`, `operationId`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'BAD_REQUEST / VALIDATION_ERROR / CIRCULAR_REFERENCE / OPERATION_NOT_ALLOWED: invalid request body, self-copy, unsafe token ID, circular dependency, or protected node refusal',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `tokens:write`' },
						'404': {
							description: 'NODE_NOT_FOUND: target node or source node not found (or deleted)',
						},
					},
				},
			},
			'/api/v1/tokens/reset': {
				post: {
					tags: ['tokens'],
					summary: 'Reset a token to an ancestor value',
					description:
						'Runs `violet-token-reset` to revert local overrides at `nodeId` back to the parent (or a named `ancestorId`). Needs the `tokens:write` scope.',
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/ResetTokenInput' },
							},
						},
					},
					responses: {
						'200': {
							description: 'Token reset (`nodeId`, `tokenId`, `toAncestor`, `operationId`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'BAD_REQUEST / VALIDATION_ERROR / INVALID_PARENT / OPERATION_NOT_ALLOWED: invalid request body, root node with no ancestor, `ancestorId` is not an ancestor, or protected node refusal',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `tokens:write`' },
						'404': { description: 'NODE_NOT_FOUND: node not found (or deleted)' },
					},
				},
			},
			'/api/v1/analyze/violations': {
				get: {
					tags: ['analyze'],
					summary: 'Every constraint violation across a subtree',
					parameters: [
						{ name: 'root', in: 'query', schema: { type: 'string' } },
						{
							name: 'severity',
							in: 'query',
							schema: { type: 'string', enum: ['error', 'warning', 'info'] },
						},
					],
					responses: {
						'200': { description: 'Violations with node, token, rule, values, source and owner' },
						'400': { description: 'Validation error' },
						'404': { description: 'Root node not found' },
					},
				},
			},
			'/api/v1/analyze/health': {
				get: {
					tags: ['analyze'],
					summary:
						'Health per node: customizations, drift, violations, owner, coupling and risk flags',
					description:
						"For each node in a subtree: its own customizations by category, drift (share of resolved tokens that differ from a baseline), violations by severity, owner, status, coupling (mix-ins, borrows and borrowers) and subtree totals, with flags for redundant overrides, sibling borrows and deprecated nodes that still have children. Deprecated nodes report their plan (`deprecation`: sunset date, days left, replacement and its status, usage), flagged when a date has no replacement, the replacement is deprecated or gone, or the node is kept past its sunset; `summary.sunsets` lists the dates soonest first. The baseline is 'parent' (default), 'root', or a node id.",
					parameters: [
						{ name: 'root', in: 'query', schema: { type: 'string' } },
						{
							name: 'baseline',
							in: 'query',
							description: "'parent' (default), 'root', or a node id to measure drift against",
							schema: { type: 'string' },
						},
						{
							name: 'sort',
							in: 'query',
							schema: {
								type: 'string',
								enum: ['tree', 'drift', 'violations', 'customizations'],
							},
						},
						{
							name: 'violations',
							in: 'query',
							description: 'false skips the constraint checks',
							schema: { type: 'boolean' },
						},
					],
					responses: {
						'200': { description: 'Health rows per node, flags and per-owner totals' },
						'400': { description: 'Validation error' },
						'404': { description: 'Root or baseline node not found' },
					},
				},
			},
			'/api/v1/analyze/trends': {
				get: {
					tags: ['analyze'],
					summary: 'Changes per day and open rule issues by the day their value was set',
					description:
						'For a node and its descendants (or every node): audit events per UTC day, token changes among them, and the rule issues open now spread over the days their failing values were last set, with a running count. The audit log records changes, not past check results, so an issue fixed since is not counted on earlier days. Days with a rule check recorded by POST /analyze/snapshots carry its true count (`recorded`, cut to the subtree), and `summary.history` counts the issues that appeared and were fixed from one recorded check to the next. The range is 1–366 days and defaults to the last 90.',
					parameters: [
						{ name: 'root', in: 'query', schema: { type: 'string' } },
						{
							name: 'since',
							in: 'query',
							description: 'ISO date or time, or a span back from now (30d, 12h, 2w); default 90d',
							schema: { type: 'string' },
						},
						{
							name: 'until',
							in: 'query',
							description: 'Same forms, exclusive; default now',
							schema: { type: 'string' },
						},
						{
							name: 'violations',
							in: 'query',
							description: 'false skips dating the open rule issues',
							schema: { type: 'boolean' },
						},
						{
							name: 'history',
							in: 'query',
							description: 'false skips the rule checks recorded with POST /analyze/snapshots',
							schema: { type: 'boolean' },
						},
					],
					responses: {
						'200': { description: 'Every day in the range with changes and open issues' },
						'400': { description: 'Unreadable time, or a range outside 1–366 days' },
						'404': { description: 'Root node not found' },
					},
				},
			},
			'/api/v1/analyze/snapshots': {
				post: {
					tags: ['analyze'],
					summary: 'Check the rules on a subtree and store the results',
					description:
						'Runs `violet-analyze-snapshot` on the node and its descendants (`?root`), or every tree, and stores the open rule issues with the time. `/analyze/trends` reads them back as `recorded` per day and `summary.history`, so issues fixed since are counted on the days they were open. Run it on a schedule. Returns the stored counts and, against the previous snapshot of the same subtree, how many issues are new and how many were fixed. Needs the `analyze:read` and `analyze:write` scopes.',
					parameters: [{ name: 'root', in: 'query', schema: { type: 'string' } }],
					responses: {
						'201': { description: 'The snapshot and the change since the previous one' },
						'403': { description: 'The key lacks analyze:write' },
						'404': { description: 'Root node not found' },
					},
				},
			},
			'/api/v1/analyze/impact': {
				post: {
					tags: ['analyze'],
					summary: 'Preview token changes on a node without writing them',
					description:
						'Dry-runs add, override, subtract and reset changes on a read-only overlay. Summary covers every affected node in the tree (or bound branch), while `nodes` returns a page of up to 200 affected nodes (controlled by `limit` and `offset`, with `page: { total, offset, limit, hasMore }` when paged), each with before → after cells, its effect (changes, added, removed, shielded, unaffected, unresolved), introduced and resolved constraint violations, and the CLI commands that would apply the change. Nothing is written.',
					requestBody: {
						required: true,
						content: {
							'application/json': { schema: { $ref: '#/components/schemas/ImpactInput' } },
						},
					},
					responses: {
						'200': { description: 'Affected nodes, effects, violations and apply commands' },
						'400': { description: 'Validation error, or a change the mutation command rejects' },
						'404': { description: 'Node or token not found' },
					},
				},
			},
			'/api/v1/analyze/{nodeId}/compliance': {
				get: {
					tags: ['analyze'],
					summary: 'Get compliance report for a node',
					description:
						'Runs `violet-analyze-compliance` on a single node, returning compliance score, issues, summary counts, and recommendations. Needs the `analyze:read` scope.',
					parameters: [
						{
							name: 'nodeId',
							in: 'path',
							required: true,
							description: 'Node ID to evaluate',
							schema: { type: 'string' },
						},
						{
							name: 'format',
							in: 'query',
							description: 'Compliance report format',
							schema: {
								type: 'string',
								enum: ['summary', 'detailed', 'json'],
								default: 'summary',
							},
						},
					],
					responses: {
						'200': {
							description:
								'Compliance report (`nodeId`, `compliant`, `score`, `issues`, `summary`, `recommendations`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'VALIDATION_ERROR / VALIDATION_FAILED: invalid `format` query value or token validation failure',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `analyze:read`' },
						'404': { description: 'NODE_NOT_FOUND: node not found' },
					},
				},
			},
			'/api/v1/analyze/{nodeId}/deviations': {
				get: {
					tags: ['analyze'],
					summary: 'List token deviations from an ancestor',
					description:
						'Runs `violet-analyze-deviations` to list overrides and subtractions between an ancestor (root by default, or `?from`) and `nodeId`. Needs the `analyze:read` scope.',
					parameters: [
						{
							name: 'nodeId',
							in: 'path',
							required: true,
							description: 'Node ID to inspect',
							schema: { type: 'string' },
						},
						{
							name: 'from',
							in: 'query',
							description:
								'Specific ancestor node ID to compare against (mapped to `fromAncestor`)',
							schema: { type: 'string' },
						},
						{
							name: 'filter',
							in: 'query',
							description: 'Glob pattern to filter token IDs (e.g. `color.*`)',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': {
							description:
								'Deviations report (`nodeId`, `comparedTo`, `deviations`, `totalDeviations`, `breakdown`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': {
							description:
								'INVALID_ANCESTOR / CIRCULAR_REFERENCE: `from` is not an ancestor of `nodeId`, or circular inheritance reference',
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `analyze:read`' },
						'404': { description: 'NODE_NOT_FOUND: node or `from` ancestor node not found' },
					},
				},
			},
			'/api/v1/analyze/compare/{nodeA}/{nodeB}': {
				get: {
					tags: ['analyze'],
					deprecated: true,
					summary: 'Compare two nodes side by side',
					description:
						'Runs `violet-node-compare` for a two-node diff and similarity percentage. New callers should prefer `GET /api/v1/tokens/compare?nodes=a,b`. Needs the `analyze:read` scope.',
					parameters: [
						{
							name: 'nodeA',
							in: 'path',
							required: true,
							description: 'First node ID (baseline)',
							schema: { type: 'string' },
						},
						{
							name: 'nodeB',
							in: 'path',
							required: true,
							description: 'Second node ID to compare against `nodeA`',
							schema: { type: 'string' },
						},
						{
							name: 'filter',
							in: 'query',
							description: 'Glob pattern to filter token IDs (e.g. `color.*`)',
							schema: { type: 'string' },
						},
					],
					responses: {
						'200': {
							description:
								'Two-node diff (`nodeA`, `nodeB`, `differences`, `summary`, `similarity`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'400': { description: 'RESOLUTION_FAILED: token resolution failure' },
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `analyze:read`' },
						'404': { description: 'NODE_NOT_FOUND: either `nodeA` or `nodeB` not found' },
					},
				},
			},
			'/api/v1/analyze/{nodeId}/constraints': {
				get: {
					tags: ['analyze'],
					summary: 'List constraints for a node',
					description:
						'Runs `violet-constraint-list` for a node, including inherited constraints unless `includeInherited=false`. Needs the `analyze:read` scope.',
					parameters: [
						{
							name: 'nodeId',
							in: 'path',
							required: true,
							description: 'Node ID',
							schema: { type: 'string' },
						},
						{
							name: 'includeInherited',
							in: 'query',
							description:
								'Include constraints inherited from ancestors (`false` returns local constraints only)',
							schema: { type: 'boolean', default: true },
						},
					],
					responses: {
						'200': {
							description:
								'Node constraints (`nodeId`, `constraints`, `inheritedCount`, `localCount`)',
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/CommandResult' },
								},
							},
						},
						'401': { description: 'UNAUTHORIZED: missing or invalid API key' },
						'403': { description: 'INSUFFICIENT_SCOPE: API key lacks `analyze:read`' },
						'404': { description: 'NODE_NOT_FOUND: node not found' },
					},
				},
			},
			'/api/v1/audit': {
				get: {
					tags: ['audit'],
					summary: 'Query the audit log, with counts per day',
					description:
						'Events newest first, filtered by node (optionally with its descendants), token, event type, actor and time range, paged with limit and offset. `days` counts every match per UTC day, not only the page. Needs the `audit:read` scope.',
					parameters: [
						{ name: 'node', in: 'query', schema: { type: 'string' } },
						{
							name: 'subtree',
							in: 'query',
							description: "Also events on the node's descendants",
							schema: { type: 'boolean' },
						},
						{ name: 'token', in: 'query', schema: { type: 'string' } },
						{
							name: 'type',
							in: 'query',
							description: 'Event types, comma-separated (e.g. token_updated,token_deleted)',
							schema: { type: 'string' },
						},
						{ name: 'actor', in: 'query', schema: { type: 'string' } },
						{
							name: 'since',
							in: 'query',
							description: 'Inclusive: an ISO date or time, or a span back from now (30d, 12h, 2w)',
							schema: { type: 'string' },
						},
						{
							name: 'until',
							in: 'query',
							description: 'Exclusive, in the same forms as since',
							schema: { type: 'string' },
						},
						{
							name: 'limit',
							in: 'query',
							schema: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
						},
						{ name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
					],
					responses: {
						'200': { description: 'Events, per-day counts, totals and the next page offset' },
						'400': { description: 'Validation error (e.g. an unreadable since)' },
						'403': { description: 'API key lacks audit:read' },
						'404': { description: 'Node not found (with subtree=true)' },
					},
				},
			},
			'/api/v1/command': {
				post: {
					tags: ['commands'],
					summary: 'Run a Violet command by name',
					description:
						"Runs one violet-afd command, as `violet --service <url> <command>` sends it, and answers with the command's own CommandResult. Each command needs the scopes GET /api/v1/commands lists for it (a tree import needs nodes:write and tokens:write; the key commands need the root key); a command the service has no scope rule for, or one that runs on the host (doctor, validate, webhooks), is refused with COMMAND_NOT_ALLOWED. A failure carries the HTTP status of its code. Bodies over 4 MiB are refused with 413.",
					requestBody: {
						required: true,
						content: {
							'application/json': { schema: { $ref: '#/components/schemas/CommandRequest' } },
						},
					},
					responses: {
						'200': {
							description: "The command's result",
							content: {
								'application/json': { schema: { $ref: '#/components/schemas/CommandResult' } },
							},
						},
						'400': { description: 'Validation error, from the body or from the command' },
						'403': {
							description:
								'INSUFFICIENT_SCOPE: the key lacks a scope the command needs (error.details.scopes); COMMAND_NOT_ALLOWED: not run over HTTP',
						},
						'404': { description: 'COMMAND_NOT_FOUND, or a record the command did not find' },
						'409': { description: 'The command found a conflict, such as an id in use' },
						'413': { description: 'PAYLOAD_TOO_LARGE: the body is over 4 MiB' },
					},
				},
			},
			'/api/v1/commands': {
				get: {
					tags: ['commands'],
					summary: 'List the commands POST /api/v1/command runs',
					description:
						"Each command with its description, whether it writes, the scopes it needs and whether the caller's key has them. Commands the route refuses are left out.",
					responses: {
						'200': { description: 'The commands, with their scopes and `allowed` for this key' },
					},
				},
			},
			'/api/v1/export/{nodeId}/{format}': {
				get: {
					tags: ['export'],
					summary: 'Export tokens in specified format',
					description:
						'Runs the same core `export` command as `violet cicd export` and returns `{ success, data: { format, content, tokenCount, nodeId } }`. `ts` is an alias of `typescript`. Needs the `export:read` scope.',
					parameters: [
						{
							name: 'nodeId',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
						{
							name: 'format',
							in: 'path',
							required: true,
							schema: {
								type: 'string',
								enum: [...HOSTED_EXPORT_FORMATS],
							},
						},
						{ name: 'filter', in: 'query', schema: { type: 'string' } },
						{ name: 'prefix', in: 'query', schema: { type: 'string' } },
						{
							name: 'selector',
							in: 'query',
							description: 'CSS selector wrapping exported custom properties',
							schema: { type: 'string' },
						},
						{
							name: 'groupByCategory',
							in: 'query',
							description: 'Group exported tokens by category',
							schema: { type: 'boolean' },
						},
						{
							name: 'exportStyle',
							in: 'query',
							description: 'Export style variant for formats that support multiple styles',
							schema: { type: 'string', enum: ['flat', 'nested'], default: 'nested' },
						},
					],
					responses: {
						'200': { description: 'Exported tokens in data.content' },
						'403': { description: 'API key lacks export:read' },
						'404': { description: 'Node not found, or a format the API does not serve' },
					},
				},
			},
		},
		components: openApiComponents(),
		security: [{ ApiKeyAuth: [] }],
	};
}
