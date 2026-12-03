/**
 * The key store of the hosted service: violet-afd's `KeyStore` over the `api_keys` table, so the
 * key commands write the same rows the auth middleware reads. Needs migrations 0006 (node_id,
 * origins) and 0007 (expires_at). Key creation and revocation commit atomically with their
 * `audit_events` rows in one Postgres transaction (#3819).
 */

import type { KeyStore, StoredApiKey } from '@lushly-dev/violet-afd/worker';
import type { AuditEvent } from '@lushly-dev/violet-core/types';
import { getActiveRootKeyIds, getOrCreateClient } from './neon.js';

type Client = ReturnType<typeof getOrCreateClient>;

interface KeyRow {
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

const COLUMNS =
	'key_id, name, scopes, node_id, origins, rate_limit, created_at, expires_at, last_used_at, revoked_at';

function iso(value: string | Date): string {
	return (value instanceof Date ? value : new Date(value)).toISOString();
}

function fromRow(row: KeyRow): StoredApiKey {
	return {
		id: row.key_id,
		name: row.name,
		scopes: row.scopes,
		node: row.node_id,
		origins: row.origins ?? [],
		...(row.rate_limit !== null ? { rateLimit: row.rate_limit } : {}),
		createdAt: iso(row.created_at),
		...(row.expires_at !== null ? { expiresAt: iso(row.expires_at) } : {}),
		...(row.last_used_at !== null ? { lastUsedAt: iso(row.last_used_at) } : {}),
		...(row.revoked_at !== null ? { revokedAt: iso(row.revoked_at) } : {}),
	};
}

class PostgresKeyStore implements KeyStore {
	constructor(private readonly client: Client) {}

	async insert(key: StoredApiKey, tokenHash: string): Promise<'created' | 'exists'> {
		const rows = await this.client.query<{ key_id: string }>(
			`INSERT INTO api_keys (key_id, token_hash, name, scopes, node_id, origins, rate_limit, created_at, expires_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9, NOW())
       ON CONFLICT (key_id) DO NOTHING
       RETURNING key_id`,
			[
				key.id,
				tokenHash,
				key.name,
				JSON.stringify(key.scopes),
				key.node,
				JSON.stringify(key.origins),
				key.rateLimit ?? null,
				key.createdAt,
				key.expiresAt ?? null,
			],
		);
		return rows.length > 0 ? 'created' : 'exists';
	}

	async list(query: { nodes?: readonly string[]; limit: number; offset: number }) {
		const nodes = query.nodes ? [...query.nodes] : null;
		// One statement, so the page and its total come from the same snapshot
		const rows = await this.client.query<KeyRow & { total: string | number }>(
			`SELECT ${COLUMNS}, COUNT(*) OVER () AS total FROM api_keys
       WHERE ($1::text[] IS NULL OR node_id = ANY($1::text[]))
       ORDER BY key_id
       LIMIT $2 OFFSET $3`,
			[nodes, query.limit, query.offset],
		);
		if (rows.length > 0) {
			return { keys: rows.map(fromRow), total: Number(rows[0]?.total ?? 0) };
		}
		// A page past the end has no row to carry the total
		const [count] = await this.client.query<{ total: string | number }>(
			'SELECT COUNT(*) AS total FROM api_keys WHERE ($1::text[] IS NULL OR node_id = ANY($1::text[]))',
			[nodes],
		);
		return { keys: [], total: Number(count?.total ?? 0) };
	}

	async revoke(id: string, at: string) {
		// Only one caller's update can match `revoked_at IS NULL`, so only one is told it revoked
		const updated = await this.client.query<KeyRow>(
			`UPDATE api_keys SET revoked_at = $2::timestamptz, updated_at = NOW()
       WHERE key_id = $1 AND revoked_at IS NULL
       RETURNING ${COLUMNS}`,
			[id, at],
		);
		if (updated[0]) return { key: fromRow(updated[0]), revokedNow: true };
		const existing = await this.client.query<KeyRow>(
			`SELECT ${COLUMNS} FROM api_keys WHERE key_id = $1`,
			[id],
		);
		return existing[0] ? { key: fromRow(existing[0]), revokedNow: false } : null;
	}

	async revokeByNodes(nodes: readonly string[], at: string): Promise<string[]> {
		if (nodes.length === 0) return [];
		const rows = await this.client.query<{ key_id: string }>(
			`UPDATE api_keys SET revoked_at = $2::timestamptz, updated_at = NOW()
       WHERE node_id = ANY($1::text[]) AND revoked_at IS NULL
       RETURNING key_id`,
			[[...nodes], at],
		);
		return rows.map((row) => row.key_id).sort();
	}

	async findByTokenHash(tokenHash: string): Promise<StoredApiKey | null> {
		const rows = await this.client.query<KeyRow>(
			`SELECT ${COLUMNS} FROM api_keys WHERE token_hash = $1`,
			[tokenHash],
		);
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async insertWithAudit(
		key: StoredApiKey,
		tokenHash: string,
		auditEvent: AuditEvent,
	): Promise<'created' | 'exists'> {
		return this.client.transaction(async (tx) => {
			const rows = await tx.query<{ key_id: string }>(
				`INSERT INTO api_keys (key_id, token_hash, name, scopes, node_id, origins, rate_limit, created_at, expires_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9, NOW())
         ON CONFLICT (key_id) DO NOTHING
         RETURNING key_id`,
				[
					key.id,
					tokenHash,
					key.name,
					JSON.stringify(key.scopes),
					key.node,
					JSON.stringify(key.origins),
					key.rateLimit ?? null,
					key.createdAt,
					key.expiresAt ?? null,
				],
			);
			if (rows.length === 0) return 'exists';
			await insertAuditRow(tx, auditEvent);
			return 'created';
		});
	}

	async revokeWithAudit(
		id: string,
		at: string,
		buildAuditEvent: (revokedKey: StoredApiKey) => AuditEvent,
	): Promise<{ key: StoredApiKey; revokedNow: boolean } | null> {
		return this.client.transaction(async (tx) => {
			const updated = await tx.query<KeyRow>(
				`UPDATE api_keys SET revoked_at = $2::timestamptz, updated_at = NOW()
         WHERE key_id = $1 AND revoked_at IS NULL
         RETURNING ${COLUMNS}`,
				[id, at],
			);
			if (updated[0]) {
				const revokedKey = fromRow(updated[0]);
				await insertAuditRow(tx, buildAuditEvent(revokedKey));
				return { key: revokedKey, revokedNow: true };
			}
			const existing = await tx.query<KeyRow>(`SELECT ${COLUMNS} FROM api_keys WHERE key_id = $1`, [
				id,
			]);
			return existing[0] ? { key: fromRow(existing[0]), revokedNow: false } : null;
		});
	}

	async activeRootKeyIds(): Promise<string[]> {
		return getActiveRootKeyIds(this.client);
	}
}

async function insertAuditRow(tx: { query: Client['query'] }, event: AuditEvent): Promise<void> {
	await tx.query(
		`INSERT INTO audit_events (
       id, timestamp, event_type, actor, target_node, target_token,
       old_value, new_value, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		[
			event.id,
			event.timestamp,
			event.eventType,
			event.actor,
			event.targetNode,
			event.targetToken,
			event.oldValue,
			event.newValue,
			event.metadata,
		],
	);
}

/** The service's key store for the database at `connectionString`. */
export function createNeonKeyStore(connectionString: string): KeyStore {
	return new PostgresKeyStore(getOrCreateClient(connectionString));
}
