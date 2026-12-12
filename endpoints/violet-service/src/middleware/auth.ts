/**
 * Authentication Middleware
 *
 * Validates API keys for protected routes.
 */

import {
	type KeyStore,
	type StoredApiKey,
	isApiKeyExpired,
	scopesAllow,
} from '@lushly-dev/violet-afd/worker';
import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { DEV_API_KEY, hashApiKey, isTruthyEnvValue } from '../api-keys.js';
import { isDevelopmentEnvironment, isPreviewEnvironment } from '../env.js';
import { createNeonApiKeyStore } from '../storage/neon.js';
import type { ApiKeyData, ApiKeyStore, Bindings, Variables } from '../types.js';
import { ensureMemoryKeyStore } from './context.js';
import { originRefusal } from './page-key.js';

/**
 * The built-in dev key. Its token is public (`DEV_API_KEY`), so it is never the root key: it holds
 * the broad `read` and `write` scopes, which cover every route and every command but the root-only
 * key commands, and not `*`. With `*` it would pass the registry's root check (call-scope.ts), and a preview
 * with ALLOW_DEV_API_KEY on would let anyone make keys that outlast the flag (#3785, point 2).
 */
export const DEV_API_KEY_SCOPES: readonly string[] = ['read', 'write'];

const DEV_KEY_CREATED_AT = new Date().toISOString();

/** The dev key's data, made fresh for each request so no route can change it for the next. */
function devApiKeyData(): ApiKeyData {
	return {
		id: 'dev-key',
		name: 'Development Key',
		createdAt: DEV_KEY_CREATED_AT,
		scopes: [...DEV_API_KEY_SCOPES],
		rateLimit: 1000,
	};
}

/**
 * API key authentication middleware
 *
 * Validates X-API-Key header and attaches key metadata to context.
 * In development, accepts a special dev key.
 */
export async function authMiddleware(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	next: Next,
) {
	const apiKey = c.req.header('X-API-Key');
	// Fail closed: the dev bypass applies ONLY in explicit "development", and
	// ALLOW_DEV_API_KEY applies ONLY in explicit "preview" (with a production
	// VERCEL_ENV veto). Unset, unknown, and production environments always reject
	// the built-in dev key.
	const isDevelopment = isDevelopmentEnvironment(c.env);
	const allowDevApiKey =
		isDevelopment || (isPreviewEnvironment(c.env) && isTruthyEnvValue(c.env?.ALLOW_DEV_API_KEY));

	if ((isDevelopment && !apiKey) || (allowDevApiKey && apiKey === DEV_API_KEY)) {
		c.set('apiKey', devApiKeyData());
		await next();
		return;
	}

	// Require API key in production
	if (!apiKey) {
		throw new HTTPException(401, {
			message: 'API key required. Include X-API-Key header.',
		});
	}

	const keyStore = await getApiKeyStore(c.env);

	if (keyStore) {
		const keyData = await keyStore.getByToken(apiKey);

		if (!keyData || keyData.revokedAt || isApiKeyExpired(keyData.expiresAt)) {
			throw new HTTPException(401, {
				message: 'Invalid API key',
			});
		}

		// A key that lists origins (a page's key) is refused from any other, before any route runs
		const refused = originRefusal(c, keyData);
		if (refused) return refused;

		c.set('apiKey', keyData);
		await next();
		return;
	}

	throw new HTTPException(500, {
		message: 'API key store not configured for this environment',
	});
}

async function getApiKeyStore(env?: Bindings): Promise<ApiKeyStore | undefined> {
	const connectionString = env?.VIOLET_NEON_DATABASE_URL || env?.DATABASE_URL;

	if (connectionString) {
		return createNeonApiKeyStore(connectionString, env?.API_KEY_BOOTSTRAP);
	}

	// Without a database: keys in KEY_STORE (or seeded from API_KEY_BOOTSTRAP into a revocable
	// memory store), then any custom read-only API_KEYS override.
	const commandKeys = await ensureMemoryKeyStore(env);
	const seeded = env?.API_KEYS;
	if (!commandKeys) return seeded;
	return {
		async getByToken(token) {
			const key = await commandKeys.findByTokenHash(hashApiKey(token));
			// A token the key store knows is decided there: a revoked or expired key never falls through
			if (key) {
				return key.revokedAt || isApiKeyExpired(key.expiresAt)
					? null
					: await authenticated(commandKeys, key);
			}
			return seeded ? seeded.getByToken(token) : null;
		},
	};
}

/** The request's key data for a live key from the key store, recording its use. */
async function authenticated(store: KeyStore, key: StoredApiKey): Promise<ApiKeyData> {
	const lastUsedAt = new Date().toISOString();
	await store.touch?.(key.id, lastUsedAt);
	return {
		id: key.id,
		name: key.name,
		createdAt: key.createdAt,
		scopes: [...new Set(key.scopes)],
		node: key.node,
		origins: key.origins,
		...(key.rateLimit !== undefined ? { rateLimit: key.rateLimit } : {}),
		...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
		lastUsedAt,
	};
}

/**
 * Check if key has required scope
 */
export function hasScope(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	scope: string,
): boolean {
	const apiKey = c.get('apiKey');
	if (!apiKey || !Array.isArray(apiKey.scopes)) return false;

	// `*` allows everything, and broad read/write keys cover every resource scope (call-scope.ts)
	return scopesAllow(apiKey.scopes, scope);
}

/**
 * The refusal for a key that lacks `missing`: 403 with the registry's code for the same refusal,
 * `INSUFFICIENT_SCOPE` (call-scope.ts, spec/authorization.md M6), the scopes it needs and how to
 * get them (#3785, point 3). The REST routes and the command route both answer with it.
 */
export function insufficientScope(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	missing: readonly string[],
	options?: { anyOf?: boolean },
): Response {
	const anyOf = options?.anyOf === true && missing.length > 1;
	const joiner = anyOf ? ' or ' : ', ';
	const list = missing.map((scope) => `'${scope}'`).join(joiner);
	const needsApprove = missing.includes('changes:approve');
	const suggestion = needsApprove
		? `Use a key with ${list} ('changes:approve' is not covered by 'write', and a key cannot hold both); the holder of the root key can make one with violet-key-create`
		: `Use a key with ${list} (the broad 'read' or 'write' scope covers every resource scope of that kind); the holder of the root key can make one with violet-key-create`;
	return c.json(
		{
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				message: anyOf
					? `API key is missing one of the required scopes: ${missing.join(' or ')}`
					: `API key is missing required scope${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`,
				suggestion,
				retryable: false,
				details: { scopes: [...missing], ...(anyOf ? { anyOf: true } : {}) },
			},
			meta: { requestId: c.get('requestId') || 'unknown' },
		},
		403,
	);
}

export function requireScope(scope: string) {
	return async (c: Context<{ Bindings: Bindings; Variables: Variables }>, next: Next) => {
		if (!hasScope(c, scope)) {
			return insufficientScope(c, [scope]);
		}

		await next();
		return undefined;
	};
}
