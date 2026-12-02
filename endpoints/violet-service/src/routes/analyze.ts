/**
 * Analysis Routes
 *
 * REST endpoints for compliance, deviation, violation, health, trend and impact
 * analysis, and for recording rule check snapshots
 */

import { type CommandContext, registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { API_SCOPES } from '../api-keys.js';
import { requireScope } from '../middleware/auth.js';
import { getDb, getRequestId } from '../middleware/context.js';
import { respond } from '../respond.js';
import type { Bindings, Variables } from '../types.js';

export const analyze = new Hono<{ Bindings: Bindings; Variables: Variables }>();
analyze.use('*', requireScope(API_SCOPES.analyzeRead));

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/analyze/:nodeId/compliance
 * Get compliance report for a node
 */
/**
 * GET /api/v1/analyze/violations
 * Every constraint violation across a subtree (`?root`, `?severity`)
 */
analyze.get('/violations', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute(
		'analyze.violations',
		{ rootId: c.req.query('root') || undefined, severity: c.req.query('severity') || undefined },
		context,
	);
	return respond(c, result, requestId);
});

/**
 * GET /api/v1/analyze/health
 * Health per node (`?root`, `?baseline=parent|root|<nodeId>`,
 * `?sort=tree|drift|violations|customizations`, `?violations=false`)
 */
analyze.get('/health', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute(
		'analyze.health',
		{
			rootId: c.req.query('root') || undefined,
			baseline: c.req.query('baseline') || undefined,
			sort: c.req.query('sort') || undefined,
			includeViolations: c.req.query('violations') !== 'false',
		},
		context,
	);
	return respond(c, result, requestId);
});

/**
 * GET /api/v1/analyze/trends
 * Changes per day, open issues by the day their value was set and recorded
 * rule checks (`?root`, `?since`, `?until`, `?violations=false`, `?history=false`)
 */
analyze.get('/trends', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute(
		'analyze.trends',
		{
			rootId: c.req.query('root') || undefined,
			since: c.req.query('since') || undefined,
			until: c.req.query('until') || undefined,
			includeViolations: c.req.query('violations') !== 'false',
			includeHistory: c.req.query('history') !== 'false',
		},
		context,
	);
	return respond(c, result, requestId);
});

/**
 * POST /api/v1/analyze/snapshots
 * Check the rules on a subtree (`?root`) or every tree and store the results,
 * for rule-check history in /analyze/trends. A write, so it also needs
 * analyze:write.
 */
analyze.post('/snapshots', requireScope(API_SCOPES.analyzeWrite), async (c) => {
	const requestId = getRequestId(c);
	const context: CommandContext = { db: getDb(c), traceId: requestId };
	const result = await registry.execute(
		'analyze.snapshot',
		{ rootId: c.req.query('root') || undefined },
		context,
	);
	return respond(c, result, requestId, 201);
});

/**
 * POST /api/v1/analyze/impact
 * Preview token changes on a node without writing them (changes.impact).
 * Body: { nodeId, changes: [{ type, tokenId, value?, toAncestor? }], includeViolations? }
 */
analyze.post('/impact', async (c) => {
	const requestId = getRequestId(c);
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{
				success: false,
				error: { code: 'VALIDATION_ERROR', message: 'Request body must be JSON' },
				meta: { requestId },
			},
			400,
		);
	}
	const context: CommandContext = { db: getDb(c), traceId: requestId };
	// changes.impact validates the body and stages the changes on a read-only overlay
	const result = await registry.execute('changes.impact', body, context);
	return respond(c, result, requestId);
});

analyze.get('/:nodeId/compliance', async (c) => {
	const nodeId = c.req.param('nodeId');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const format = c.req.query('format') || 'summary';

	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute('analyze.compliance', { nodeId, format }, context);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/analyze/:nodeId/deviations
 * Get deviations from ancestor
 */
analyze.get('/:nodeId/deviations', async (c) => {
	const nodeId = c.req.param('nodeId');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const fromAncestor = c.req.query('from');
	const filter = c.req.query('filter');

	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute(
		'analyze.deviations',
		{ nodeId, fromAncestor, filter },
		context,
	);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/analyze/compare/:nodeA/:nodeB
 * Compare two nodes
 */
analyze.get('/compare/:nodeA/:nodeB', async (c) => {
	const nodeA = c.req.param('nodeA');
	const nodeB = c.req.param('nodeB');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const filter = c.req.query('filter');

	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute('compare.nodes', { nodeA, nodeB, filter }, context);

	return respond(c, result, requestId);
});

/**
 * GET /api/v1/analyze/:nodeId/constraints
 * List constraints for a node
 */
analyze.get('/:nodeId/constraints', async (c) => {
	const nodeId = c.req.param('nodeId');
	const db = getDb(c);
	const requestId = getRequestId(c);

	const includeInherited = c.req.query('includeInherited') !== 'false';

	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute('constraints.list', { nodeId, includeInherited }, context);

	return respond(c, result, requestId);
});
