import { isApiKeyExpired } from '@lushly-dev/violet-afd/worker';
import { type Database as VioletDatabase, createPostgresDatabase } from '@lushly-dev/violet-core';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { hashApiKey, normalizeApiKeyData } from '../api-keys.js';
import type {
	ApiKeyData,
	ApiKeySeed,
	ApiKeyStore,
	RateLimitStore,
	RateLimitWindow,
} from '../types.js';
import { type MigrationStatus, getClientMigrationStatus } from './migrations.js';

const databasePromises = new Map<string, Promise<VioletDatabase>>();
const apiKeyStorePromises = new Map<string, Promise<ApiKeyStore>>();
const rateLimitStorePromises = new Map<string, Promise<RateLimitStore>>();
const apiKeySeedSignatures = new Map<string, string>();
const clients = new Map<string, ReturnType<typeof createNeonPostgresClient>>();

interface ApiKeyRow {
	key_id: string;
	name: string;
	scopes: string[];
	node_id: string | null;
	origins: string[] | null;
	rate_limit: number | null;
	created_at: string | Date;
	expires_at: string | Date | null;
	last_used_at: string | Date | null;
	revoked_at: string | Date | null;
}

function toIsoString(value: string | Date): string {
	return (value instanceof Date ? value : new Date(value)).toISOString();
}

/** How finely a key's `last_used_at` is kept: the store writes it at most this often. */
const LAST_USED_RESOLUTION_MS = 60_000;

class NeonApiKeyStore implements ApiKeyStore {
	private readonly client: ReturnType<typeof createNeonPostgresClient>;

	constructor(client: ReturnType<typeof createNeonPostgresClient>) {
		this.client = client;
	}

	async getByToken(token: string): Promise<ApiKeyData | null> {
		const tokenHash = hashApiKey(token);
		const rows = await this.client.query<ApiKeyRow>(
			`SELECT key_id, name, scopes, node_id, origins, rate_limit, created_at, expires_at, last_used_at, revoked_at
       FROM api_keys
       WHERE token_hash = $1`,
			[tokenHash],
		);

		const row = rows[0];
		if (!row || row.revoked_at || isApiKeyExpired(row.expires_at)) {
			return null;
		}

		// Recorded at most once a minute: a page's key is sent by every visitor, and by anyone who
		// copies it, before the origin check and the rate limit, so a write per request is unbounded
		const now = Date.now();
		const previous = row.last_used_at ? new Date(row.last_used_at).getTime() : Number.NaN;
		let lastUsedAt = Number.isNaN(previous) ? undefined : new Date(previous).toISOString();
		if (Number.isNaN(previous) || now - previous >= LAST_USED_RESOLUTION_MS) {
			lastUsedAt = new Date(now).toISOString();
			await this.client.query(
				`UPDATE api_keys
       SET last_used_at = $2, updated_at = NOW()
       WHERE key_id = $1`,
				[row.key_id, lastUsedAt],
			);
		}

		return normalizeApiKeyData({
			id: row.key_id,
			name: row.name,
			createdAt: toIsoString(row.created_at),
			scopes: row.scopes,
			node: row.node_id,
			origins: row.origins ?? [],
			rateLimit: row.rate_limit ?? undefined,
			expiresAt: row.expires_at ? toIsoString(row.expires_at) : undefined,
			lastUsedAt,
			revokedAt: row.revoked_at ? toIsoString(row.revoked_at) : undefined,
		});
	}
}

class NeonRateLimitStore implements RateLimitStore {
	private readonly client: ReturnType<typeof createNeonPostgresClient>;

	constructor(client: ReturnType<typeof createNeonPostgresClient>) {
		this.client = client;
	}

	async increment(identifier: string, windowMs: number): Promise<RateLimitWindow> {
		const now = Date.now();
		const windowStartMs = now - (now % windowMs);
		const resetAt = windowStartMs + windowMs;

		const rows = await this.client.query<{ count: number }>(
			`INSERT INTO api_rate_limits (identifier, window_start, count, updated_at)
       VALUES ($1, to_timestamp($2 / 1000.0), 1, NOW())
       ON CONFLICT (identifier, window_start)
       DO UPDATE SET
         count = api_rate_limits.count + 1,
         updated_at = NOW()
       RETURNING count`,
			[identifier, windowStartMs],
		);

		if (Math.random() < 0.01) {
			await this.client.query(
				`DELETE FROM api_rate_limits
         WHERE window_start < NOW() - INTERVAL '1 day'`,
			);
		}

		return {
			count: rows[0]?.count ?? 1,
			resetAt,
		};
	}

	async reset(identifier: string): Promise<void> {
		await this.client.query('DELETE FROM api_rate_limits WHERE identifier = $1', [identifier]);
	}

	async getStatus(identifier: string, windowMs: number): Promise<RateLimitWindow | null> {
		const now = Date.now();
		const windowStartMs = now - (now % windowMs);
		const resetAt = windowStartMs + windowMs;

		const rows = await this.client.query<{ count: number }>(
			`SELECT count
       FROM api_rate_limits
       WHERE identifier = $1 AND window_start = to_timestamp($2 / 1000.0)`,
			[identifier, windowStartMs],
		);

		const row = rows[0];
		if (!row) {
			return null;
		}

		return {
			count: row.count,
			resetAt,
		};
	}
}

/** The one Neon client this process keeps for a connection string. */
export function getOrCreateClient(connectionString: string) {
	const cached = clients.get(connectionString);
	if (cached) {
		return cached;
	}

	const client = createNeonPostgresClient(connectionString);
	clients.set(connectionString, client);
	return client;
}

/** A seed entry the database rejected. Names the entry and key id, never the token. */
export interface ApiKeySeedFailure {
	entry?: number;
	keyId?: string;
	/** Postgres SQLSTATE, for example 23505 for a unique violation. */
	sqlState: string;
	constraint?: string;
}

const apiKeySeedFailures = new Map<string, ApiKeySeedFailure[]>();

/** Seed entries this process could not upsert into the database at `connectionString`. */
export function getApiKeySeedFailures(connectionString: string | undefined): ApiKeySeedFailure[] {
	return connectionString ? (apiKeySeedFailures.get(connectionString) ?? []) : [];
}

/**
 * SQLSTATE of an error caused by the row itself: class 22 (data exception) or
 * 23 (integrity constraint violation). Connection and other errors return
 * undefined and are rethrown, so a database outage still fails the request.
 */
function rowErrorState(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === 'string' && /^2[23]/.test(code) ? code : undefined;
}

async function upsertApiKeySeed(
	client: ReturnType<typeof createNeonPostgresClient>,
	seed: ApiKeySeed,
): Promise<void> {
	const normalized = normalizeApiKeyData(seed.data);
	await client.query(
		`INSERT INTO api_keys (
       key_id,
       token_hash,
       name,
       scopes,
       rate_limit,
       created_at,
       updated_at,
       last_used_at,
       revoked_at,
       node_id,
       origins,
       expires_at
     )
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW(), $7, $8, $9, $10::jsonb, $11)
     ON CONFLICT (key_id)
     DO UPDATE SET
       token_hash = EXCLUDED.token_hash,
       name = EXCLUDED.name,
       scopes = EXCLUDED.scopes,
       rate_limit = EXCLUDED.rate_limit,
       node_id = EXCLUDED.node_id,
       origins = EXCLUDED.origins,
       expires_at = EXCLUDED.expires_at,
       updated_at = NOW()`,
		[
			normalized.id,
			hashApiKey(seed.token),
			normalized.name,
			JSON.stringify(normalized.scopes),
			normalized.rateLimit ?? null,
			normalized.createdAt,
			normalized.lastUsedAt ?? null,
			normalized.revokedAt ?? null,
			normalized.node ?? null,
			JSON.stringify(normalized.origins ?? []),
			normalized.expiresAt ?? null,
		],
	);
}

/** Describe a rejected seed by entry, key id and SQLSTATE, and log it without the token. */
function recordSeedFailure(seed: ApiKeySeed, sqlState: string, error: unknown): ApiKeySeedFailure {
	const constraint = (error as { constraint?: unknown }).constraint;
	const failure: ApiKeySeedFailure = {
		entry: seed.entry,
		keyId: typeof seed.data.id === 'string' ? seed.data.id : undefined,
		sqlState,
		constraint: typeof constraint === 'string' ? constraint : undefined,
	};
	const key = failure.keyId ? ` (key '${failure.keyId}')` : '';
	const detail = failure.constraint ? ` (${failure.constraint})` : '';
	console.warn(
		`[violet-api] VIOLET_API_KEYS_JSON entry ${failure.entry ?? '?'}${key} rejected by the database: SQLSTATE ${sqlState}${detail}`,
	);
	return failure;
}

/**
 * Upsert seeds one at a time, so a row the database rejects (for example a
 * token already used by another key id) skips only that entry. Each statement
 * commits on its own; rejected entries are logged and kept for health.
 */
async function seedApiKeys(
	connectionString: string,
	client: ReturnType<typeof createNeonPostgresClient>,
	seeds: ApiKeySeed[] | undefined,
): Promise<void> {
	if (!seeds || seeds.length === 0) {
		return;
	}

	const signature = JSON.stringify(seeds);
	if (apiKeySeedSignatures.get(connectionString) === signature) {
		return;
	}

	const failures: ApiKeySeedFailure[] = [];
	for (const seed of seeds) {
		try {
			await upsertApiKeySeed(client, seed);
		} catch (error) {
			const sqlState = rowErrorState(error);
			if (!sqlState) {
				throw error;
			}
			failures.push(recordSeedFailure(seed, sqlState, error));
		}
	}

	apiKeySeedFailures.set(connectionString, failures);
	apiKeySeedSignatures.set(connectionString, signature);
}

export async function createNeonDatabase(connectionString: string): Promise<VioletDatabase> {
	const cached = databasePromises.get(connectionString);
	if (cached) {
		return cached;
	}

	const pending = (async () => {
		const client = getOrCreateClient(connectionString);
		return createPostgresDatabase(client);
	})();

	databasePromises.set(connectionString, pending);

	try {
		return await pending;
	} catch (error) {
		databasePromises.delete(connectionString);
		clients.delete(connectionString);
		throw error;
	}
}

export async function createNeonApiKeyStore(
	connectionString: string,
	seeds?: ApiKeySeed[],
): Promise<ApiKeyStore> {
	const client = getOrCreateClient(connectionString);
	const cached = apiKeyStorePromises.get(connectionString);

	if (cached) {
		const store = await cached;
		await seedApiKeys(connectionString, client, seeds);
		return store;
	}

	const pending = (async () => {
		await seedApiKeys(connectionString, client, seeds);
		return new NeonApiKeyStore(client);
	})();

	apiKeyStorePromises.set(connectionString, pending);

	try {
		return await pending;
	} catch (error) {
		apiKeyStorePromises.delete(connectionString);
		throw error;
	}
}

export async function createNeonRateLimitStore(connectionString: string): Promise<RateLimitStore> {
	const client = getOrCreateClient(connectionString);
	const cached = rateLimitStorePromises.get(connectionString);
	if (cached) {
		return cached;
	}

	const pending = Promise.resolve(new NeonRateLimitStore(client));
	rateLimitStorePromises.set(connectionString, pending);
	return pending;
}

/**
 * Live read-only check of whether all migrations in `migrations/` are applied on
 * `connectionString` (#3785). Always consults Neon so a warm process catches both database
 * outages and restores to an older schema.
 */
export async function checkNeonMigrations(
	connectionString: string,
): Promise<{ status: MigrationStatus } | { unreachable: true }> {
	try {
		const client = getOrCreateClient(connectionString);
		const status = await getClientMigrationStatus(client);
		return { status };
	} catch {
		return { unreachable: true };
	}
}

/**
 * Sorted ids of currently active unbound root (`*`) keys in `api_keys` (not revoked and not
 * expired). Used by health checks and `violet-key-create` to fail closed on multi-root ambiguity
 * (#3785).
 */
export async function getActiveRootKeyIds(
	client: ReturnType<typeof createNeonPostgresClient>,
): Promise<string[]> {
	const rows = await client.query<{ key_id: string }>(
		`SELECT key_id
     FROM api_keys
     WHERE scopes @> '["*"]'::jsonb
       AND node_id IS NULL
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY key_id`,
	);
	return rows.map((row) => row.key_id);
}

/** Live read-only check of active unbound root keys on `connectionString` (#3785). */
export async function checkNeonActiveRootKeys(
	connectionString: string,
): Promise<{ rootKeyIds: string[] } | { unreachable: true }> {
	try {
		const client = getOrCreateClient(connectionString);
		const rootKeyIds = await getActiveRootKeyIds(client);
		return { rootKeyIds };
	} catch {
		return { unreachable: true };
	}
}

export async function resetNeonDatabases(): Promise<void> {
	const activeClients = Array.from(clients.values());
	databasePromises.clear();
	apiKeyStorePromises.clear();
	rateLimitStorePromises.clear();
	apiKeySeedSignatures.clear();
	apiKeySeedFailures.clear();
	clients.clear();

	await Promise.all(activeClients.map((client) => client.close()));
}
