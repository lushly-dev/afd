/**
 * Token Routes
 *
 * Additional token endpoints (beyond those nested under nodes)
 */

import { zValidator } from '@hono/zod-validator';
import { registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { z } from 'zod';
import { API_SCOPES } from '../api-keys.js';
import { requireScope } from '../middleware/auth.js';
import { commandContext, getDb, getRequestId } from '../middleware/context.js';
import { respond, validationErrorHook } from '../respond.js';
import type { Bindings, Variables } from '../types.js';
import { safeDispatchChangeWebhooks } from '../webhooks.js';

export const tokens = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/tokens/matrix
 * Resolve tokens across many nodes and report how each value got there.
 * Query: root (subtree), nodes (comma-separated ids), filter, category, varying=true,
 * violations=true, issues=true, group=category|tier, sort=token-asc|token-desc, summary=true,
 * limit, cursor (page.nextCursor or page.prevCursor), around (with limit: the page holding a token)
 */
tokens.use('/matrix', requireScope(API_SCOPES.tokensRead));
tokens.get('/matrix', async (c) => {
	const rootId = c.req.query('root') || undefined;
	const nodes = c.req.query('nodes');
	const filter = c.req.query('filter') || undefined;
	const category = c.req.query('category') || undefined;
	const onlyVarying = c.req.query('varying') === 'true';
	const includeViolations = c.req.query('violations') === 'true';
	const onlyViolating = c.req.query('issues') === 'true';
	const limit = c.req.query('limit');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const nodeIds = nodes
		?.split(',')
		.map((id) => id.trim())
		.filter(Boolean);

	const context = commandContext(c, db);
	// tokens.matrix rejects rootId + nodeIds together with VALIDATION_ERROR
	const result = await registry.execute(
		'tokens.matrix',
		{
			rootId,
			nodeIds: nodeIds?.length ? nodeIds : undefined,
			filter,
			category,
			onlyVarying,
			includeViolations,
			onlyViolating,
			groupBy: c.req.query('group') || undefined,
			sort: c.req.query('sort') || undefined,
			summaryOnly: c.req.query('summary') === 'true',
			limit: limit ? Number(limit) : undefined,
			cursor: c.req.query('cursor') || undefined,
			around: c.req.query('around') || undefined,
		},
		context,
	);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/tokens/compare
 * Compare 2–4 nodes token by token; the first node is the baseline.
 * Query: nodes (comma-separated ids, required), filter, category, all=true (equal tokens too)
 */
tokens.use('/compare', requireScope(API_SCOPES.tokensRead));
tokens.get('/compare', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const nodeIds = (c.req.query('nodes') ?? '')
		.split(',')
		.map((id) => id.trim())
		.filter(Boolean);

	const context = commandContext(c, db);
	// tokens.compare rejects fewer than 2 or more than 4 nodes with VALIDATION_ERROR
	const result = await registry.execute(
		'tokens.compare',
		{
			nodeIds,
			filter: c.req.query('filter') || undefined,
			category: c.req.query('category') || undefined,
			onlyDifferent: c.req.query('all') !== 'true',
		},
		context,
	);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/tokens/:token/lineage
 * Get the lineage of a token across the ancestry chain
 */
tokens.use('/:token/lineage', requireScope(API_SCOPES.tokensRead));
tokens.get('/:token/lineage', async (c) => {
	const token = c.req.param('token');
	const nodeId = c.req.query('node');
	const db = getDb(c);
	const requestId = getRequestId(c);

	if (!nodeId) {
		return c.json(
			{
				success: false,
				error: {
					code: 'VALIDATION_ERROR',
					message: 'Node ID required. Use ?node=<nodeId>',
				},
				meta: { requestId },
			},
			400,
		);
	}

	const context = commandContext(c, db);
	// token.lineage expects 'tokenId'
	const result = await registry.execute('token.lineage', { nodeId, tokenId: token }, context);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/tokens/catalog
 * Find tokens by words, category, tier or status, with where each is customized
 */
tokens.use('/catalog', requireScope(API_SCOPES.tokensRead));
tokens.get('/catalog', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const limit = c.req.query('limit');

	const context = commandContext(c, db);
	const result = await registry.execute(
		'tokens.catalog',
		{
			rootId: c.req.query('root'),
			query: c.req.query('q'),
			category: c.req.query('category'),
			tier: c.req.query('tier'),
			status: c.req.query('status'),
			sort: c.req.query('sort'),
			limit: limit ? Number(limit) : undefined,
		},
		context,
	);

	return respond(c, result, requestId);
});

/**
 * POST /api/v1/tokens/copy
 * Copy a token from one node to another
 */
tokens.use('/copy', requireScope(API_SCOPES.tokensWrite));
tokens.post(
	'/copy',
	zValidator(
		'json',
		z.object({
			nodeId: z.string().min(1),
			token: z.string().min(1),
			fromNodeId: z.string().min(1),
			asTokenId: z.string().min(1).optional(),
			reason: z.string().optional(),
		}),
		validationErrorHook,
	),
	async (c) => {
		const input = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		// token.copy expects { nodeId, tokenId, fromNode, asTokenId?, reason? }
		const result = await registry.execute(
			'token.copy',
			{
				nodeId: input.nodeId,
				tokenId: input.token,
				fromNode: input.fromNodeId,
				asTokenId: input.asTokenId,
				reason: input.reason,
			},
			context,
		);

		if (result.success) {
			const data = result.data as
				| { nodeId?: string; tokenId?: string; fromNode?: string; fromTokenId?: string }
				| undefined;
			await safeDispatchChangeWebhooks({
				db,
				eventType: 'token.added',
				nodeId: input.nodeId,
				data: {
					nodeId: data?.nodeId ?? input.nodeId,
					tokenId: data?.tokenId ?? input.asTokenId ?? input.token,
					value: {
						copy: true,
						fromNode: data?.fromNode ?? input.fromNodeId,
						fromTokenId: data?.fromTokenId ?? input.token,
					},
				},
				env: c.env,
			});
		}

		return respond(c, result, requestId, 201);
	},
);

/**
 * POST /api/v1/tokens/reset
 * Reset a token to its ancestor value
 */
tokens.use('/reset', requireScope(API_SCOPES.tokensWrite));
tokens.post(
	'/reset',
	zValidator(
		'json',
		z.object({
			nodeId: z.string().min(1),
			token: z.string().min(1),
			ancestorId: z.string().optional(),
			reason: z.string().optional(),
		}),
		validationErrorHook,
	),
	async (c) => {
		const input = c.req.valid('json');
		const db = getDb(c);
		const requestId = getRequestId(c);

		const context = commandContext(c, db);
		// token.reset expects { nodeId, tokenId, toAncestor?, reason? }
		const result = await registry.execute(
			'token.reset',
			{
				nodeId: input.nodeId,
				tokenId: input.token,
				toAncestor: input.ancestorId,
				reason: input.reason,
			},
			context,
		);

		if (result.success) {
			const data = result.data as { toAncestor?: string } | undefined;
			await safeDispatchChangeWebhooks({
				db,
				eventType: 'token.updated',
				nodeId: input.nodeId,
				data: {
					nodeId: input.nodeId,
					tokenId: input.token,
					oldValue: undefined,
					newValue: {
						reset: true,
						toAncestor: data?.toAncestor ?? input.ancestorId,
					},
				},
				env: c.env,
			});
		}

		return respond(c, result, requestId);
	},
);
