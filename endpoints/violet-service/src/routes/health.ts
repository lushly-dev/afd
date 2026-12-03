/**
 * Health Check Routes
 */

import { registry } from '@lushly-dev/violet-afd/worker';
import { Hono } from 'hono';
import { type ConfigIssue, getNeonConnectionString, resolveRuntimeConfig } from '../config.js';
import { getRequestId } from '../middleware/context.js';
import { checkNeonActiveRootKeys, checkNeonMigrations } from '../storage/neon.js';
import type { Bindings, Variables } from '../types.js';

export const health = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * GET /api/v1/health
 *
 * Health check endpoint (no authentication required).
 *
 * Returns 503 with `status: "misconfigured"` when required hosted
 * configuration is missing, VIOLET_API_KEYS_JSON cannot be read, or Neon
 * database migrations are pending/unreachable (#3785), and `degraded` when
 * entries were skipped, so deploy checks fail before consumers do. Issues name
 * the variable to fix (and, for key seeds, the entry position and key id) and
 * never include values or tokens.
 */
health.get('/', async (c) => {
	const requestId = getRequestId(c);
	const commands = registry.list();
	const config = resolveRuntimeConfig(c.env);
	const errors: ConfigIssue[] = [...config.errors];
	const warnings: ConfigIssue[] = [...config.warnings];

	let migrations: { applied: number; pending: string[] } | undefined;
	const connectionString = config.storage === 'neon' ? getNeonConnectionString(c.env) : undefined;
	if (connectionString) {
		const check = await checkNeonMigrations(connectionString);
		if ('unreachable' in check) {
			errors.push({
				variable: 'VIOLET_NEON_DATABASE_URL',
				code: 'DATABASE_UNREACHABLE',
				message: 'Unable to verify database migrations: database is unreachable.',
			});
		} else {
			migrations = {
				applied: check.status.applied.length,
				pending: check.status.pending,
			};
			if (check.status.pending.length > 0) {
				errors.push({
					variable: 'DATABASE_MIGRATIONS',
					code: 'PENDING_MIGRATIONS',
					message: `${check.status.pending.length} pending database migration(s): ${check.status.pending.join(', ')}. Run pnpm -F @lushly-dev/violet-api migrate before serving traffic.`,
				});
			} else {
				const roots = await checkNeonActiveRootKeys(connectionString);
				if ('unreachable' in roots) {
					errors.push({
						variable: 'VIOLET_NEON_DATABASE_URL',
						code: 'DATABASE_UNREACHABLE',
						message: 'Unable to verify active root keys: database is unreachable.',
					});
				} else if (roots.rootKeyIds.length > 1) {
					errors.push({
						variable: 'VIOLET_API_KEYS_JSON',
						code: 'MULTIPLE_ROOT_KEYS',
						message: `Database has ${roots.rootKeyIds.length} active root ('*') keys (${roots.rootKeyIds.join(', ')}). A deployment must have one root key; revoke extra root keys with violet-key-revoke.`,
					});
				}
			}
		}
	}

	const status = errors.length > 0 ? 'misconfigured' : warnings.length > 0 ? 'degraded' : 'healthy';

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
				...(migrations ? { migrations } : {}),
				issues: [
					...errors.map((issue) => ({ severity: 'error', ...issue })),
					...warnings.map((issue) => ({ severity: 'warning', ...issue })),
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
