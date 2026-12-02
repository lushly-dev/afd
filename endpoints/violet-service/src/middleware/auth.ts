/**
 * Authentication Middleware
 *
 * Validates API keys for protected routes.
 */

import { type KeyStore, type StoredApiKey, scopesAllow } from '@lushly-dev/violet-afd/worker';
import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { DEV_API_KEY, hashApiKey, isTruthyEnvValue } from '../api-keys.js';
import { isDevelopmentEnvironment, isPreviewEnvironment } from '../env.js';
import { createNeonApiKeyStore } from '../storage/neon.js';
import type { ApiKeyData, ApiKeyStore, Bindings, Variables } from '../types.js';

const DEV_API_KEY_DATA: ApiKeyData = {
	id: 'dev-key',
	name: 'Development Key',
	createdAt: new Date().toISOString(),
	scopes: ['*'],
	rateLimit: 1000,
};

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
		c.set('apiKey', DEV_API_KEY_DATA);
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

		if (!keyData || keyData.revokedAt) {
			throw new HTTPException(401, {
				message: 'Invalid API key',
			});
		}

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

	// Without a database: the keys the key commands made (KEY_STORE), then the seeded ones
	const commandKeys = env?.KEY_STORE;
	const seeded = env?.API_KEYS;
	if (!commandKeys) return seeded;
	return {
		async getByToken(token) {
			const key = await commandKeys.findByTokenHash(hashApiKey(token));
			// A token the key store knows is decided there: a revoked key never falls through
			if (key) return key.revokedAt ? null : await authenticated(commandKeys, key);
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

export function requireScope(scope: string) {
	return async (c: Context<{ Bindings: Bindings; Variables: Variables }>, next: Next) => {
		if (!hasScope(c, scope)) {
			throw new HTTPException(403, {
				message: `API key is missing required scope: ${scope}`,
			});
		}

		await next();
	};
}
