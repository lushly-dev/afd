/**
 * Audit Routes
 *
 * REST endpoint for querying the audit log that write commands record
 */

import { type CommandContext, registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { API_SCOPES } from '../api-keys.js';
import { requireScope } from '../middleware/auth.js';
import { getDb, getRequestId } from '../middleware/context.js';
import { respond } from '../respond.js';
import type { Bindings, Variables } from '../types.js';

export const audit = new Hono<{ Bindings: Bindings; Variables: Variables }>();
audit.use('*', requireScope(API_SCOPES.auditRead));

/** A numeric query parameter; anything else is left for the command to reject */
function numberParam(value: string | undefined): number | undefined {
	return value === undefined || value === '' ? undefined : Number(value);
}

/**
 * GET /api/v1/audit
 * Audit events, newest first, with counts per day (`?node`, `?subtree=true`,
 * `?token`, `?type=a,b`, `?actor`, `?since`, `?until`, `?limit`, `?offset`)
 */
audit.get('/', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	const types = c.req.query('type');
	const context: CommandContext = { db, traceId: requestId };
	const result = await registry.execute(
		'audit.list',
		{
			nodeId: c.req.query('node') || undefined,
			subtree: c.req.query('subtree') === 'true',
			tokenId: c.req.query('token') || undefined,
			eventTypes: types
				? types
						.split(',')
						.map((type) => type.trim())
						.filter(Boolean)
				: undefined,
			actor: c.req.query('actor') || undefined,
			since: c.req.query('since') || undefined,
			until: c.req.query('until') || undefined,
			limit: numberParam(c.req.query('limit')),
			offset: numberParam(c.req.query('offset')),
		},
		context,
	);
	return respond(c, result, requestId);
});
