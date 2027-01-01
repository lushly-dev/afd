/**
 * Node Routes
 *
 * REST endpoints for node management (wraps node.* commands)
 */

import { zValidator } from '@hono/zod-validator';
import { registry } from '@lushly-dev/violet-afd/worker';
import { TokenValueSchema } from '@lushly-dev/violet-core/types';
import { Hono } from 'hono';
import { z } from 'zod';
import { API_SCOPES } from '../api-keys.js';
import { TOKENS_CACHE_CONTROL, computeTokensEtag, ifNoneMatchMatches } from '../etag.js';
import { hasScope, insufficientScope, requireScope } from '../middleware/auth.js';
import { commandContext, getDb, getRequestId } from '../middleware/context.js';
import { respond, validationErrorHook } from '../respond.js';
import type { Bindings, Variables } from '../types.js';

export const nodes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ─────────────────────────────────────────────────────────────────────────────
// Schemas
// ─────────────────────────────────────────────────────────────────────────────

const NodeTypeEnum = z.enum([
	'root',
	'product',
	'platform',
	'device',
	'locale',
	'theme',
	'experiment',
	'shared',
	'custom',
]);

const CreateNodeSchema = z.object({
	name: z.string().min(1).max(100),
	parentId: z.string().optional(),
	type: NodeTypeEnum.optional().default('custom'),
	description: z.string().optional(),
	tags: z.array(z.string()).optional(),
	includes: z.array(z.string()).optional(),
	status: z.enum(['active', 'deprecated', 'experimental']).optional(),
	// Deprecation plan; node.create checks the date and that the replacement exists
	sunsetAt: z.string().optional(),
	replacedBy: z.string().optional(),
});

/** Fields accepted by node.update (its `updates` object) */
const UpdateNodeSchema = z.object({
	name: z.string().min(1).max(100).optional(),
	// Previously ignored on PATCH, including non-string values.
	description: z.string().optional().catch(undefined),
	type: NodeTypeEnum.optional(),
	owner: z.string().optional(),
	status: z.enum(['active', 'deprecated', 'experimental']).optional(),
	// Deprecation plan; null clears it
	sunsetAt: z.string().nullable().optional(),
	replacedBy: z.string().nullable().optional(),
	includes: z.array(z.string()).optional(),
	includePolicy: z.enum(['merge', 'override']).optional(),
	tags: z.array(z.string()).optional(),
	protected: z.boolean().optional(),
});

/** specimen.set's map and mode; the node comes from the path */
const SpecimenMapBodySchema = z.object({
	map: z.record(z.string(), z.record(z.string(), z.string().min(1).nullable())),
	replace: z.boolean().optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/nodes
 * Create a new node
 */
nodes.post(
	'/',
	requireScope(API_SCOPES.nodesWrite),
	zValidator('json', CreateNodeSchema, validationErrorHook),
	async (c) => {
		const input = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		const result = await registry.execute('violet-node-create', input, context);

		return respond(c, result, requestId, 201);
	},
);

/**
 * GET /api/v1/nodes
 * List all nodes
 */
nodes.get('/', requireScope(API_SCOPES.nodesRead), async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);

	const parentId = c.req.query('parent');
	const type = c.req.query('type');
	const status = c.req.query('status');
	const view = c.req.query('view') || 'flat';

	// node.list takes type/status under `filter`
	const filter: { type?: string; status?: string } = {};
	if (type) filter.type = type;
	if (status) filter.status = status;

	const input: Record<string, unknown> = { view };
	if (parentId) input.parentId = parentId;
	if (Object.keys(filter).length > 0) input.filter = filter;

	const context = commandContext(c, db);
	const result = await registry.execute('violet-node-list', input, context);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/nodes/graph
 * The hierarchy as a graph with parent, include and copy edges and change counts.
 * Query: root (subtree), token (trace one token), ops=true (each node's operations)
 * Registered before /:id so "graph" is not read as a node id.
 */
nodes.get('/graph', requireScope(API_SCOPES.tokensRead), async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);

	const context = commandContext(c, db);
	const result = await registry.execute(
		'violet-node-graph',
		{
			rootId: c.req.query('root') || undefined,
			token: c.req.query('token') || undefined,
			includeOperations: c.req.query('ops') === 'true',
		},
		context,
	);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/nodes/:id
 * Get a node by ID
 * Query: ancestry=true (ancestry chain), ops=true (the node's own operations, as /nodes/graph lists them)
 */
nodes.get('/:id', requireScope(API_SCOPES.nodesRead), async (c) => {
	const id = c.req.param('id');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const includeAncestry = c.req.query('ancestry') === 'true';
	const includeOperations = c.req.query('ops') === 'true';

	const context = commandContext(c, db);
	const result = await registry.execute(
		'violet-node-get',
		{ id, includeAncestry, includeOperations },
		context,
	);

	return respond(c, result, requestId);
});

/**
 * PATCH /api/v1/nodes/:id
 * Update a node
 */
nodes.patch(
	'/:id',
	async (c, next) => {
		if (!hasScope(c, API_SCOPES.nodesWrite) && !hasScope(c, API_SCOPES.changesApprove)) {
			const contentLength = c.req.header('content-length');
			const withinPeekCap =
				contentLength === undefined ||
				(Number.isFinite(Number(contentLength)) && Number(contentLength) <= 4096);
			const body = withinPeekCap ? await c.req.json().catch(() => null) : null;
			if (body && typeof body === 'object' && !Array.isArray(body)) {
				const keys = Object.keys(body as Record<string, unknown>);
				if (keys.length === 1 && keys[0] === 'protected') {
					return insufficientScope(c, [API_SCOPES.changesApprove]);
				}
				if (keys.length > 0 && !keys.includes('protected')) {
					return insufficientScope(c, [API_SCOPES.nodesWrite]);
				}
				if (keys.includes('protected') && keys.length > 1) {
					return insufficientScope(c, [API_SCOPES.nodesWrite, API_SCOPES.changesApprove]);
				}
			}
			return insufficientScope(c, [API_SCOPES.nodesWrite, API_SCOPES.changesApprove], {
				anyOf: true,
			});
		}
		await next();
		return undefined;
	},
	zValidator('json', UpdateNodeSchema, validationErrorHook),
	async (c) => {
		const id = c.req.param('id');
		const updates = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		const result = await registry.execute('violet-node-update', { id, updates }, context);

		return respond(c, result, requestId);
	},
);

/**
 * DELETE /api/v1/nodes/:id
 * Delete a node
 */
nodes.delete('/:id', requireScope(API_SCOPES.nodesWrite), async (c) => {
	const id = c.req.param('id');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const reason = c.req.query('reason');
	const force = c.req.query('force') === 'true';

	const context = commandContext(c, db);
	const result = await registry.execute('violet-node-delete', { id, reason, force }, context);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/nodes/:id/tokens
 * Get resolved tokens for a node. The one route a page's key (`theme:read`, which `tokens:read`
 * covers) reaches; tokens.resolve cuts its answer to ids and values for it.
 */
nodes.get('/:id/tokens', requireScope(API_SCOPES.themeRead), async (c) => {
	const nodeId = c.req.param('id');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const filter = c.req.query('filter');

	const context = commandContext(c, db);
	const result = await registry.execute('violet-token-resolve', { nodeId, filter }, context);

	// On every answer, a refusal too: one key's "not found" for a node outside its branch must not
	// be cached and given to a key that may read it
	c.header('Cache-Control', TOKENS_CACHE_CONTROL);
	c.header('Vary', 'X-API-Key', { append: true });

	if (result.success) {
		const etag = computeTokensEtag(
			result.data,
			(result as { warnings?: unknown }).warnings,
			(result as { sources?: unknown }).sources,
		);
		c.header('ETag', etag);

		if (ifNoneMatchMatches(c.req.header('If-None-Match'), etag)) {
			return c.body(null, 304);
		}
	}

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/nodes/:id/specimen
 * The specimen role map of the node's tree and which component roles draw on the node
 */
nodes.get('/:id/specimen', requireScope(API_SCOPES.tokensRead), async (c) => {
	const nodeId = c.req.param('id');
	const requestId = getRequestId(c);

	const context = commandContext(c);
	const result = await registry.execute('violet-specimen-get', { nodeId }, context);

	return respond(c, result, requestId);
});

/**
 * PUT /api/v1/nodes/:id/specimen
 * Map component roles to tokens on the root of the node's tree (specimen.set)
 */
nodes.put(
	'/:id/specimen',
	requireScope(API_SCOPES.tokensWrite),
	zValidator('json', SpecimenMapBodySchema, validationErrorHook),
	async (c) => {
		const nodeId = c.req.param('id');
		const input = c.req.valid('json');
		const requestId = getRequestId(c);

		const context = commandContext(c);
		const result = await registry.execute('violet-specimen-set', { nodeId, ...input }, context);

		return respond(c, result, requestId);
	},
);

/**
 * POST /api/v1/nodes/:id/tokens
 * Add a token to a node
 */
nodes.post(
	'/:id/tokens',
	requireScope(API_SCOPES.tokensWrite),
	zValidator(
		'json',
		z.object({
			token: z.string().min(1),
			value: TokenValueSchema,
			description: z.string().optional(),
			reason: z.string().optional(),
		}),
		validationErrorHook,
	),
	async (c) => {
		const nodeId = c.req.param('id');
		const input = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		// Map API 'token' to command 'tokenId'; description lives in token metadata
		const result = await registry.execute(
			'violet-token-add',
			{
				nodeId,
				tokenId: input.token,
				value: input.value,
				...(input.description !== undefined && { metadata: { description: input.description } }),
				...(input.reason !== undefined && { reason: input.reason }),
			},
			context,
		);

		return respond(c, result, requestId, 201);
	},
);

/**
 * PUT /api/v1/nodes/:id/tokens/:token
 * Override a token value
 */
nodes.put(
	'/:id/tokens/:token',
	requireScope(API_SCOPES.tokensWrite),
	zValidator(
		'json',
		z.object({
			value: TokenValueSchema,
			reason: z.string().optional(),
		}),
		validationErrorHook,
	),
	async (c) => {
		const nodeId = c.req.param('id');
		const token = c.req.param('token');
		const input = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		// token.override expects 'tokenId' (the URL's :token segment)
		const result = await registry.execute(
			'violet-token-override',
			{ nodeId, tokenId: token, value: input.value, reason: input.reason },
			context,
		);

		return respond(c, result, requestId);
	},
);

/**
 * DELETE /api/v1/nodes/:id/tokens/:token
 * Subtract (remove) a token from a node
 */
nodes.delete('/:id/tokens/:token', requireScope(API_SCOPES.tokensWrite), async (c) => {
	const nodeId = c.req.param('id');
	const token = c.req.param('token');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const reason = c.req.query('reason');

	const context = commandContext(c, db);
	// token.subtract expects 'tokenId' (the URL's :token segment)
	const result = await registry.execute(
		'violet-token-subtract',
		{ nodeId, tokenId: token, reason },
		context,
	);

	return respond(c, result, requestId);
});
