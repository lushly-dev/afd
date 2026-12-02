/**
 * Health Check Routes
 */

import { registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { resolveRuntimeConfig } from '../config.js';
import { getRequestId } from '../middleware/context.js';
import type { Bindings, Variables } from '../types.js';

export const health = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * GET /api/v1/health
 *
 * Health check endpoint (no authentication required).
 *
 * Returns 503 with `status: "misconfigured"` when required hosted
 * configuration is missing or VIOLET_API_KEYS_JSON cannot be read, and
 * `degraded` when entries were skipped, so deploy checks fail before
 * consumers do. Issues name the variable to fix (and, for key seeds, the entry
 * position and key id) and never include values or tokens.
 */
health.get('/', async (c) => {
	const requestId = getRequestId(c);
	const commands = registry.list();
	const config = resolveRuntimeConfig(c.env);
	const status =
		config.errors.length > 0
			? 'misconfigured'
			: config.warnings.length > 0
				? 'degraded'
				: 'healthy';

	return c.json(
		{
			success: true,
			data: {
				status,
				version: '0.1.0',
				commands: commands.length,
				timestamp: new Date().toISOString(),
				environment: config.environment || 'unset',
				storage: config.storage,
				corsOrigins: config.corsOrigins.length,
				...(config.apiKeySeeds ? { apiKeySeeds: config.apiKeySeeds } : {}),
				issues: [
					...config.errors.map((issue) => ({ severity: 'error', ...issue })),
					...config.warnings.map((issue) => ({ severity: 'warning', ...issue })),
				],
			},
			meta: { requestId },
		},
		status === 'misconfigured' ? 503 : 200,
	);
});

/**
 * GET /api/v1/health/commands
 *
 * List all available commands
 */
health.get('/commands', async (c) => {
	const requestId = getRequestId(c);
	const commands = registry.list();

	return c.json({
		success: true,
		data: {
			total: commands.length,
			commands: commands.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
				category: cmd.category,
			})),
		},
		meta: { requestId },
	});
});
