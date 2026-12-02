/**
 * Node Routes
 *
 * REST endpoints for node management (wraps node.* commands)
 */

import { zValidator } from '@hono/zod-validator';
import { registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { z } from 'zod';
import { API_SCOPES } from '../api-keys.js';
import { TOKENS_CACHE_CONTROL, computeTokensEtag, ifNoneMatchMatches } from '../etag.js';
import { requireScope } from '../middleware/auth.js';
import { commandContext, getDb, getRequestId } from '../middleware/context.js';
import { respond, validationErrorHook } from '../respond.js';
import type { Bindings, Variables } from '../types.js';
import {
	type AffectedGraph,
	computeAffectedGraph,
	hasActiveWebhooksForEvent,
	safeDispatchChangeWebhooks,
} from '../webhooks.js';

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
	type: NodeTypeEnum.optional(),
	owner: z.string().optional(),
	status: z.enum(['active', 'deprecated', 'experimental']).optional(),
	// Deprecation plan; null clears it
	sunsetAt: z.string().nullable().optional(),
	replacedBy: z.string().nullable().optional(),
	includes: z.array(z.string()).optional(),
	includePolicy: z.enum(['merge', 'override']).optional(),
	tags: z.array(z.string()).optional(),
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
		const result = await registry.execute('node.create', input, context);

		if (result.success && result.data) {
			const created = (
				result.data as {
					node?: { id: string; name: string; parentId?: string | null; type: string };
				}
			).node;
			if (created) {
				await safeDispatchChangeWebhooks({
					db,
					eventType: 'node.created',
					nodeId: created.id,
					data: {
						node: {
							id: created.id,
							name: created.name,
							...(created.parentId ? { parentId: created.parentId } : {}),
							type: created.type,
						},
					},
					env: c.env,
				});
			}
		}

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
	const result = await registry.execute('node.list', input, context);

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
		'nodes.graph',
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
		'node.get',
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
	requireScope(API_SCOPES.nodesWrite),
	zValidator('json', UpdateNodeSchema, validationErrorHook),
	async (c) => {
		const id = c.req.param('id');
		const updates = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		let beforeNode: Record<string, unknown> | null = null;
		try {
			if (await hasActiveWebhooksForEvent(db, 'node.updated')) {
				beforeNode = ((await db.getNode(id)) as unknown as Record<string, unknown>) ?? null;
			}
		} catch {
			// Best-effort snapshot for webhook payload; never block the write
		}

		const context = commandContext(c, db);
		const result = await registry.execute('node.update', { id, updates }, context);

		if (result.success && result.data) {
			const data = result.data as {
				node?: Record<string, unknown>;
				changedFields?: string[];
			};
			const changedFields = data.changedFields ?? [];
			if (changedFields.length > 0 && data.node) {
				const changes: Record<string, { old: unknown; new: unknown }> = {};
				for (const field of changedFields) {
					changes[field] = {
						old: beforeNode?.[field],
						new: data.node[field],
					};
				}
				await safeDispatchChangeWebhooks({
					db,
					eventType: 'node.updated',
					nodeId: id,
					data: { nodeId: id, changes },
					env: c.env,
				});
			}
		}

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

	let preDeleteGraph: AffectedGraph | undefined;
	if (id) {
		try {
			if (await hasActiveWebhooksForEvent(db, 'node.deleted')) {
				preDeleteGraph = await computeAffectedGraph(db, id);
			}
		} catch {
			// Best-effort pre-delete snapshot; never block the write
		}
	}

	const context = commandContext(c, db);
	const result = await registry.execute('node.delete', { id, reason, force }, context);

	if (result.success && id) {
		await safeDispatchChangeWebhooks({
			db,
			eventType: 'node.deleted',
			nodeId: id,
			data: { nodeId: id },
			affectedGraph: preDeleteGraph,
			env: c.env,
		});
	}

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/nodes/:id/tokens
 * Get resolved tokens for a node
 */
nodes.get('/:id/tokens', requireScope(API_SCOPES.tokensRead), async (c) => {
	const nodeId = c.req.param('id');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const filter = c.req.query('filter');

	const context = commandContext(c, db);
	const result = await registry.execute('tokens.resolve', { nodeId, filter }, context);

	if (result.success) {
		const etag = computeTokensEtag(
			result.data,
			(result as { warnings?: unknown }).warnings,
			(result as { sources?: unknown }).sources,
		);
		c.header('ETag', etag);
		c.header('Cache-Control', TOKENS_CACHE_CONTROL);
		c.header('Vary', 'X-API-Key', { append: true });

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
	const result = await registry.execute('specimen.get', { nodeId }, context);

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
		const result = await registry.execute('specimen.set', { nodeId, ...input }, context);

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
			value: z.union([z.string(), z.number(), z.record(z.string(), z.unknown())]),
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
			'token.add',
			{
				nodeId,
				tokenId: input.token,
				value: input.value,
				...(input.description !== undefined && { metadata: { description: input.description } }),
				...(input.reason !== undefined && { reason: input.reason }),
			},
			context,
		);

		if (result.success) {
			await safeDispatchChangeWebhooks({
				db,
				eventType: 'token.added',
				nodeId,
				data: {
					nodeId,
					tokenId: input.token,
					value: input.value,
				},
				env: c.env,
			});
		}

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
			value: z.union([z.string(), z.number(), z.record(z.string(), z.unknown())]),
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
			'token.override',
			{ nodeId, tokenId: token, value: input.value, reason: input.reason },
			context,
		);

		if (result.success) {
			const data = result.data as { oldValue?: unknown; newValue?: unknown } | undefined;
			await safeDispatchChangeWebhooks({
				db,
				eventType: 'token.updated',
				nodeId,
				data: {
					nodeId,
					tokenId: token,
					oldValue: data?.oldValue,
					newValue: data?.newValue ?? input.value,
				},
				env: c.env,
			});
		}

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
		'token.subtract',
		{ nodeId, tokenId: token, reason },
		context,
	);

	if (result.success && nodeId && token) {
		await safeDispatchChangeWebhooks({
			db,
			eventType: 'token.removed',
			nodeId,
			data: {
				nodeId,
				tokenId: token,
			},
			env: c.env,
		});
	}

	return respond(c, result, requestId);
});
