/**
 * Request Context Middleware
 *
 * Sets up request-level context including:
 * - Request ID for tracing
 * - Database instance
 */

import {
	type CallScope,
	type CommandContext,
	type KeyStore,
	createMemoryKeyStore,
} from '@lushly-dev/violet-afd/worker';
import { type Database, createMemoryDatabase } from '@lushly-dev/violet-core/worker';
import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { hashApiKey } from '../api-keys.js';
import { getNeonConnectionString, resolveStorageKind } from '../config.js';
import { createNeonKeyStore } from '../storage/key-store.js';
import { createNeonDatabase, resetNeonDatabases } from '../storage/neon.js';
import type { ApiKeyData, Bindings, Variables } from '../types.js';
import { resetRateLimits } from './rate-limit.js';

/** In-memory database singleton for local development and tests */
let memoryDb: Database | null = null;

/**
 * Revocable in-memory key stores created from `API_KEY_BOOTSTRAP` for memory-backed environments,
 * keyed by the `Bindings` object so seeded keys participate in `violet-node-delete` / `violet-key-revoke`
 * just as Postgres-backed seeds do.
 */
let memorySeededKeyStores = new WeakMap<Bindings, KeyStore>();
let memoryBootstrapSeeding = new WeakMap<Bindings, Promise<void>>();

const STORAGE_UNAVAILABLE_MESSAGE =
	'Persistent storage is not configured for this environment. Set VIOLET_NEON_DATABASE_URL.';

/**
 * Get or create database instance.
 *
 * Returns null when the environment needs Neon but no connection string is
 * set: preview, production, and unset or unknown environments never fall
 * back to memory.
 */
async function getDatabase(env?: Bindings): Promise<Database | null> {
	const storage = resolveStorageKind(env);

	if (storage === 'neon') {
		return createNeonDatabase(getNeonConnectionString(env) as string);
	}

	if (storage === 'unavailable') {
		return null;
	}

	if (!memoryDb) {
		memoryDb = createMemoryDatabase();
	}
	return memoryDb;
}

/**
 * Reset database for testing
 * Call this between test suites to ensure isolation
 */
export async function resetDatabase(): Promise<void> {
	resetRateLimits();
	memoryDb = null;
	memorySeededKeyStores = new WeakMap<Bindings, KeyStore>();
	memoryBootstrapSeeding = new WeakMap<Bindings, Promise<void>>();
	await resetNeonDatabases();
}

/**
 * Create request context middleware
 */
export async function createContext(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	next: Next,
) {
	// Generate request ID
	const requestId = crypto.randomUUID();
	c.set('requestId', requestId);
	c.header('X-Request-Id', requestId);

	// Attach database to context (for use in routes)
	// Note: We use a custom property since Hono doesn't have built-in db support
	(c as unknown as { db: Database | null }).db = await getDatabase(c.env);

	// Seed any API_KEY_BOOTSTRAP keys in memory mode before route/dev-key paths execute, so
	// `violet-node-delete` through a dev key still revokes seeded bound keys.
	if (c.env && resolveStorageKind(c.env) === 'memory') {
		await ensureMemoryKeyStore(c.env);
	}

	await next();
}

/**
 * Get database from context.
 *
 * Throws 503 when storage is not configured, so misconfigured deployments
 * reject persistence requests instead of silently using memory. Routes call
 * this after auth and rate limiting, so unauthenticated callers still get 401.
 */
export function getDb(c: Context<{ Bindings: Bindings; Variables: Variables }>): Database {
	const db = (c as unknown as { db: Database | null }).db;
	if (!db) {
		throw new HTTPException(503, { message: STORAGE_UNAVAILABLE_MESSAGE });
	}
	return db;
}

/**
 * The request's store as `createContext` opened it, without the 503 `getDb` answers when storage
 * is not configured, or null.
 */
export function peekDb(c: Context<{ Bindings: Bindings; Variables: Variables }>): Database | null {
	return (c as unknown as { db: Database | null }).db;
}

/**
 * Replace the store every later `getDb(c)` returns for this request. The webhook middleware uses it
 * to put its journal in front of the store, so every route and command runs on the journal.
 */
export function replaceDb(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	db: Database,
): void {
	(c as unknown as { db: Database | null }).db = db;
}

/**
 * Get request ID from context
 */
export function getRequestId(c: Context<{ Bindings: Bindings; Variables: Variables }>): string {
	return c.get('requestId') || 'unknown';
}

/**
 * The call scope of an authenticated key: its id, the node it is bound to and its scopes. The
 * command layer reads the caller from this alone (violet-afd's call-scope.ts).
 */
export function callScopeOf(apiKey: ApiKeyData): CallScope {
	return { key: apiKey.id, node: apiKey.node ?? null, scopes: [...apiKey.scopes] };
}

/**
 * Ensure any `API_KEY_BOOTSTRAP` seeds in a non-Neon environment are loaded into a revocable
 * `KeyStore` (either `env.KEY_STORE` or a per-`env` memory key store), so seeded bound keys
 * can be revoked by `violet-node-delete` and `violet-key-revoke` with parity to Postgres.
 */
export async function ensureMemoryKeyStore(env?: Bindings): Promise<KeyStore | undefined> {
	if (!env) return undefined;
	const connectionString = getNeonConnectionString(env);
	if (resolveStorageKind(env) === 'neon' && connectionString) {
		return createNeonKeyStore(connectionString);
	}
	const seeds = env.API_KEY_BOOTSTRAP;
	const store =
		env.KEY_STORE ??
		(seeds && seeds.length > 0
			? (memorySeededKeyStores.get(env) ??
				(() => {
					const created = createMemoryKeyStore();
					memorySeededKeyStores.set(env, created);
					return created;
				})())
			: undefined);
	if (!store) return undefined;
	if (seeds && seeds.length > 0) {
		let pending = memoryBootstrapSeeding.get(env);
		if (!pending) {
			pending = (async () => {
				for (const seed of seeds) {
					await store.insert(
						{
							id: seed.data.id,
							name: seed.data.name,
							scopes: [...seed.data.scopes],
							node: seed.data.node ?? null,
							origins: [...(seed.data.origins ?? [])],
							createdAt: seed.data.createdAt,
							...(seed.data.rateLimit !== undefined ? { rateLimit: seed.data.rateLimit } : {}),
							...(seed.data.expiresAt !== undefined ? { expiresAt: seed.data.expiresAt } : {}),
							...(seed.data.revokedAt !== undefined ? { revokedAt: seed.data.revokedAt } : {}),
						},
						hashApiKey(seed.token),
					);
				}
			})().catch((err) => {
				memoryBootstrapSeeding.delete(env);
				throw err;
			});
			memoryBootstrapSeeding.set(env, pending);
		}
		await pending;
	}
	return store;
}

/** The key store the key commands use: the api_keys table, KEY_STORE, or the memory-seeded store. */
function getKeyStore(env?: Bindings): KeyStore | undefined {
	const connectionString = getNeonConnectionString(env);
	if (resolveStorageKind(env) === 'neon' && connectionString) {
		return createNeonKeyStore(connectionString);
	}
	if (env?.KEY_STORE) return env.KEY_STORE;
	return env ? memorySeededKeyStores.get(env) : undefined;
}

/**
 * The context every route runs a command with: the database, the caller's key id as the actor, the
 * trace id, the key store and the caller's call scope. Every command a request runs gets its context
 * here, so none runs without the caller's scope. Call it after auth; a request with no authenticated
 * key is refused.
 */
export function commandContext(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	db: Database = getDb(c),
): CommandContext {
	const apiKey = c.get('apiKey');
	if (!apiKey) {
		throw new HTTPException(401, { message: 'API key required. Include X-API-Key header.' });
	}
	const keys = getKeyStore(c.env);
	return {
		db,
		// Writes record the key that made them in the audit log and the operation's author
		actor: apiKey.id,
		traceId: getRequestId(c),
		scope: callScopeOf(apiKey),
		...(keys ? { keys } : {}),
	};
}
