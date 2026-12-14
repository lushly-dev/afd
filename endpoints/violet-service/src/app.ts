/**
 * Violet API - Hono Application Setup
 *
 * Edge-native REST API using Hono.js that wraps Violet core commands.
 */

import { type Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { prettyJSON } from 'hono/pretty-json';
import { secureHeaders } from 'hono/secure-headers';
import { timing } from 'hono/timing';

import { resolveCorsOrigins } from './config.js';
import { initializeApiCore } from './core.js';
import { authMiddleware } from './middleware/auth.js';
import { createContext } from './middleware/context.js';
import { pagePreflightOrigin } from './middleware/page-key.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { webhookDelivery } from './middleware/webhook-delivery.js';
import {
	INTERNAL_ERROR_MESSAGE,
	codeForHttpStatus,
	exposeInternalErrors,
	suggestionForHttpStatus,
} from './respond.js';
import { analyze } from './routes/analyze.js';
import { audit } from './routes/audit.js';
import { command } from './routes/command.js';
import { exportRoutes } from './routes/export.js';
import { health } from './routes/health.js';
import { nodes } from './routes/nodes.js';
import { openapi } from './routes/openapi.js';
import { tokens } from './routes/tokens.js';
import type { Bindings, Variables } from './types.js';

type ApiContext = Context<{ Bindings: Bindings; Variables: Variables }>;

export function isPublicApiPath(path: string) {
	return (
		path === '/api/v1/health' ||
		path.startsWith('/api/v1/health/') ||
		path === '/api/v1/openapi' ||
		path.startsWith('/api/v1/openapi/')
	);
}

/**
 * Create the Hono application
 */
export function createApp() {
	initializeApiCore();
	const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

	// ─────────────────────────────────────────────────────────────────────────────
	// Global Middleware
	// ─────────────────────────────────────────────────────────────────────────────

	// Security headers
	app.use('*', secureHeaders());

	// CORS for browser access. Origins come from VIOLET_CORS_ORIGINS (exact
	// matches only); unapproved origins get no Access-Control-Allow-Origin.
	// Credentials stay off: auth is the X-API-Key header, not cookies.
	// A page's key (phase B3) is the exception, on its one route: the preflight of a GET of a
	// node's tokens is answered alike for any origin, since it carries no key to check, and the
	// request itself is answered for an origin only when its key lists it (middleware/page-key.ts).
	const listedOrigin = (origin: string, c: Context): boolean =>
		Boolean(origin) && resolveCorsOrigins(c.env as Bindings | undefined).origins.includes(origin);
	app.use(
		'*',
		cors({
			origin: (origin, c) =>
				listedOrigin(origin, c) ? origin : pagePreflightOrigin(c as ApiContext, origin),
			allowMethods: (origin, c) =>
				!listedOrigin(origin, c) && pagePreflightOrigin(c as ApiContext, origin)
					? ['GET']
					: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
			allowHeaders: ['Content-Type', 'X-API-Key', 'If-None-Match'],
			exposeHeaders: [
				'ETag',
				'X-Request-Id',
				'X-RateLimit-Limit',
				'X-RateLimit-Remaining',
				'X-RateLimit-Reset',
				'Retry-After',
			],
			maxAge: 86400,
		}),
	);

	// Request timing
	app.use('*', timing());

	// Pretty JSON in development
	app.use('*', prettyJSON());

	// Request context (ID, database)
	app.use('*', createContext);

	// ─────────────────────────────────────────────────────────────────────────────
	// Public Routes (no auth)
	// ─────────────────────────────────────────────────────────────────────────────

	// Health check (no auth required)
	app.route('/api/v1/health', health);

	// OpenAPI spec (no auth required)
	app.route('/api/v1/openapi', openapi);

	// ─────────────────────────────────────────────────────────────────────────────
	// Protected Routes (auth required)
	// ─────────────────────────────────────────────────────────────────────────────

	// Apply auth and rate limiting to all protected API routes.
	app.use('/api/v1/*', async (c, next) => {
		if (isPublicApiPath(c.req.path)) {
			await next();
			return;
		}

		// The auth middleware answers a key used from an origin it does not list (page-key.ts)
		return authMiddleware(c, async () => {
			await rateLimitMiddleware(c, next);
		});
	});

	// Every write a request applies, by REST route or command, delivers its webhook events here
	app.use('/api/v1/*', async (c, next) => {
		if (isPublicApiPath(c.req.path)) {
			await next();
			return;
		}
		await webhookDelivery(c, next);
	});

	// Node management
	app.route('/api/v1/nodes', nodes);

	// Token operations
	app.route('/api/v1/tokens', tokens);

	// Export endpoints
	app.route('/api/v1/export', exportRoutes);

	// Analysis endpoints
	app.route('/api/v1/analyze', analyze);

	// Audit log
	app.route('/api/v1/audit', audit);

	// Any violet-afd command by name, under the scopes command-policy.ts gives it
	app.route('/api/v1', command);

	// ─────────────────────────────────────────────────────────────────────────────
	// Error Handling
	// ─────────────────────────────────────────────────────────────────────────────

	app.onError((err, c) => {
		console.error(`[Error] ${err.message}`, err.stack);

		const requestId = c.get('requestId') || 'unknown';
		const status = err instanceof HTTPException ? err.status : 500;
		const code = codeForHttpStatus(status);
		// Client errors (4xx) and deliberate 503s carry intentional messages.
		// Anything else is an internal error and is masked unless explicitly
		// running in development.
		const isIntentional =
			err instanceof HTTPException && ((status >= 400 && status < 500) || status === 503);
		const message = isIntentional || exposeInternalErrors(c) ? err.message : INTERNAL_ERROR_MESSAGE;

		return c.json(
			{
				success: false,
				error: {
					code,
					message,
					suggestion: suggestionForHttpStatus(status),
				},
				meta: { requestId },
			},
			status,
		);
	});

	app.notFound((c) => {
		return c.json(
			{
				success: false,
				error: {
					code: 'NOT_FOUND',
					message: `Route ${c.req.method} ${c.req.path} not found`,
					suggestion: 'Check /api/v1/openapi for available endpoints',
				},
				meta: { requestId: c.get('requestId') || 'unknown' },
			},
			404,
		);
	});

	return app;
}

export type AppType = ReturnType<typeof createApp>;
