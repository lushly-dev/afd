/**
 * Export Routes
 *
 * REST endpoints for token export in various formats
 */

import {
	type Database,
	HOSTED_EXPORT_FORMATS,
	type HostedExportFormat,
	registry,
} from '@lushly-dev/violet-afd/worker';
import { type Context, Hono } from 'hono';
import { API_SCOPES } from '../api-keys.js';
import { requireScope } from '../middleware/auth.js';
import { commandContext, getDb, getRequestId } from '../middleware/context.js';
import { respond } from '../respond.js';
import type { Bindings, Variables } from '../types.js';

export const exportRoutes = new Hono<{
	Bindings: Bindings;
	Variables: Variables;
}>();
exportRoutes.use('*', requireScope(API_SCOPES.exportRead));

// ─────────────────────────────────────────────────────────────────────────────
// Helper
// ─────────────────────────────────────────────────────────────────────────────

interface ExportOptions {
	nodeId: string;
	filter?: string;
	prefix?: string;
	selector?: string;
	groupByCategory?: boolean;
	exportStyle?: string;
}

async function handleExport(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	db: Database,
	requestId: string,
	format: HostedExportFormat,
): Promise<Response> {
	const nodeId = c.req.param('nodeId') as string;
	const filter = c.req.query('filter');
	const prefix = c.req.query('prefix');
	const selector = c.req.query('selector');
	const groupByCategory = c.req.query('groupByCategory') === 'true';
	const exportStyle = c.req.query('exportStyle');

	const input: ExportOptions & { format: HostedExportFormat } = { nodeId, format };
	if (filter) input.filter = filter;
	if (prefix) input.prefix = prefix;
	// An empty selector is refused, as the command refuses it, not read as absent (#5556)
	if (selector !== undefined) input.selector = selector;
	if (groupByCategory) input.groupByCategory = true;
	if (exportStyle) input.exportStyle = exportStyle;

	const context = commandContext(c, db);
	const result = await registry.execute('violet-node-export', input, context);

	return respond(c, result, requestId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/export/:nodeId/<format>
 * One route per hosted format (json, css, scss, typescript, swift, kotlin,
 * dart), the same list the OpenAPI spec and `violet cicd setup` use
 */
for (const format of HOSTED_EXPORT_FORMATS) {
	exportRoutes.get(`/:nodeId/${format}`, async (c) => {
		const db = getDb(c);
		const requestId = getRequestId(c);
		return handleExport(c, db, requestId, format);
	});
}

/**
 * GET /api/v1/export/:nodeId/ts
 * Alias for TypeScript export
 */
exportRoutes.get('/:nodeId/ts', async (c) => {
	const db = getDb(c);
	const requestId = getRequestId(c);
	return handleExport(c, db, requestId, 'typescript');
});
