/**
 * Where a host keeps API keys, for the store-backed key commands. The hosted service implements it
 * over its `api_keys` table; `createMemoryKeyStore` serves tests and in-process hosts. Uses Web
 * Crypto only, so it runs in a worker.
 */

import type { AuditEvent } from '@lushly-dev/violet-core/types';
import { ROOT_SCOPE } from '../call-scope.js';

/** A stored key as the key commands see it. Never holds the token or its hash. */
export interface StoredApiKey {
	id: string;
	name: string;
	scopes: string[];
	/** The node the key is bound to; null for an unbound key. Recorded, enforced from phase B2. */
	node: string | null;
	/** Origins a page's key may be used from. Recorded, enforced from phase B3. */
	origins: string[];
	rateLimit?: number;
	createdAt: string;
	/** Optional ISO-8601 expiry timestamp; requests at or after this time are refused (#3785). */
	expiresAt?: string;
	/** Set by the service when the key authenticates a request. */
	lastUsedAt?: string;
	revokedAt?: string;
}

/**
 * ISO-8601 timestamp with an explicit timezone suffix (`Z`, `z`, `+HH:MM`, `-HH:MM`, `+HHMM`,
 * or `-HHMM`). Rejecting timezone-less timestamps prevents Node and Postgres from interpreting the
 * same string in different local timezones (#3785).
 */
const EXPLICIT_TZ_ISO_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:[Zz]|[+-](\d{2}):?(\d{2}))$/;

/**
 * Parse a timestamp that MUST declare an explicit timezone and a real calendar date, returning
 * its canonical UTC ISO-8601 string (`...Z`), or `null` if invalid or missing a timezone.
 */
export function parseExplicitUtcTimestamp(value: string): string | null {
	const trimmed = value.trim();
	const match = EXPLICIT_TZ_ISO_PATTERN.exec(trimmed);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = match[6] === undefined ? 0 : Number(match[6]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	if (hour > 23 || minute > 59 || second > 59) return null;
	if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) return null;
	const checkDate = new Date(Date.UTC(year, month - 1, day));
	if (
		checkDate.getUTCFullYear() !== year ||
		checkDate.getUTCMonth() !== month - 1 ||
		checkDate.getUTCDate() !== day
	) {
		return null;
	}
	const ms = Date.parse(trimmed);
	if (Number.isNaN(ms)) return null;
	return new Date(ms).toISOString();
}

/**
 * True when an optional `expiresAt` timestamp has elapsed (at or before `nowMs`), or is
 * unparseable (fail-closed). Keys without `expiresAt` do not expire.
 */
export function isApiKeyExpired(
	expiresAt: string | Date | null | undefined,
	nowMs: number = Date.now(),
): boolean {
	if (expiresAt === undefined || expiresAt === null) return false;
	const ms = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(expiresAt);
	if (Number.isNaN(ms)) return true;
	return ms <= nowMs;
}

export interface KeyListQuery {
	/** Only keys bound to one of these nodes. Absent lists every key. */
	nodes?: readonly string[];
	limit: number;
	offset: number;
}

export interface KeyListPage {
	keys: StoredApiKey[];
	/** Keys matching the query across all pages. */
	total: number;
}

export interface KeyStore {
	/**
	 * Store a new key under the hash of its token. `exists` when the id is taken, a revoked key's
	 * included: a key id is never used twice.
	 */
	insert(key: StoredApiKey, tokenHash: string): Promise<'created' | 'exists'>;
	/** Keys in id order, a page at a time. */
	list(query: KeyListQuery): Promise<KeyListPage>;
	/**
	 * Mark a key revoked at `at`, or keep the time it was first revoked. Returns the key and whether
	 * this call revoked it, or null when no key has the id.
	 */
	revoke(id: string, at: string): Promise<{ key: StoredApiKey; revokedNow: boolean } | null>;
	/**
	 * Mark every live key bound to any node in `nodes` revoked at `at`. Returns the sorted ids of
	 * keys revoked by this call (already-revoked keys are left unchanged and omitted).
	 */
	revokeByNodes?(nodes: readonly string[], at: string): Promise<string[]>;
	/** The key whose token hashes to `tokenHash`, revoked or not; null when there is none. */
	findByTokenHash(tokenHash: string): Promise<StoredApiKey | null>;
	/** Record that the key authenticated a request at `at`, for a store that keeps it itself. */
	touch?(id: string, at: string): Promise<void> | void;
	/**
	 * Atomically insert `key` and persist its creation `auditEvent` in one transaction.
	 * Implemented by database-backed stores (e.g. PostgresKeyStore) so an audit write failure
	 * rolls back the key creation (#3819).
	 */
	insertWithAudit?(
		key: StoredApiKey,
		tokenHash: string,
		auditEvent: AuditEvent,
	): Promise<'created' | 'exists'>;
	/**
	 * Atomically revoke `id` at `at` and persist its revocation audit event in one transaction.
	 * Only persists the audit event when this call actually transitions `revokedAt` from unset.
	 */
	revokeWithAudit?(
		id: string,
		at: string,
		buildAuditEvent: (revokedKey: StoredApiKey) => AuditEvent,
	): Promise<{ key: StoredApiKey; revokedNow: boolean } | null>;
	/** Compensating rollback for stores without `insertWithAudit` when an audit write fails. */
	rollbackInsert?(id: string): Promise<void> | void;
	/** Compensating rollback for stores without `revokeWithAudit` when an audit write fails. */
	rollbackRevoke?(id: string): Promise<void> | void;
	/**
	 * Sorted ids of currently active unbound root (`*`) keys (not revoked and not expired).
	 * Used to fail closed on ambiguous multi-root deployments (#3785).
	 */
	activeRootKeyIds?(): Promise<string[]>;
}

/**
 * Revoke every live key bound to any node in `nodes` at `at`, returning the sorted ids of keys
 * revoked by this call. Uses `store.revokeByNodes` when present, else pages `list` and calls `revoke`.
 */
export async function revokeKeysForNodes(
	store: KeyStore,
	nodes: readonly string[],
	at: string,
): Promise<string[]> {
	if (nodes.length === 0) return [];
	if (store.revokeByNodes) {
		return [...(await store.revokeByNodes(nodes, at))].sort();
	}
	const revoked: string[] = [];
	const pageSize = 200;
	let offset = 0;
	for (;;) {
		const page = await store.list({ nodes, limit: pageSize, offset });
		for (const key of page.keys) {
			if (key.revokedAt !== undefined) continue;
			const result = await store.revoke(key.id, at);
			if (result?.revokedNow) revoked.push(key.id);
		}
		offset += page.keys.length;
		if (page.keys.length < pageSize || offset >= page.total) break;
	}
	return revoked.sort();
}

/** A new random token: 32 bytes as 64 hex characters (what `violet-key-seed` makes offline). */
export function generateKeyToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return toHex(bytes);
}

/** Hex SHA-256 of a token: the same `token_hash` as `hashApiKeyToken`, without Node built-ins. */
export async function hashKeyToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
	return toHex(new Uint8Array(digest));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function copy(key: StoredApiKey): StoredApiKey {
	return { ...key, scopes: [...key.scopes], origins: [...key.origins] };
}

/** A key store in memory, for tests and in-process hosts. */
export function createMemoryKeyStore(): KeyStore {
	const byId = new Map<string, { key: StoredApiKey; tokenHash: string }>();

	return {
		async insert(key, tokenHash) {
			if (byId.has(key.id)) return 'exists';
			for (const entry of byId.values()) {
				if (entry.tokenHash === tokenHash) {
					throw new Error('Token hash already stored for another key');
				}
			}
			byId.set(key.id, { key: copy(key), tokenHash });
			return 'created';
		},

		async list({ nodes, limit, offset }) {
			const wanted = nodes ? new Set(nodes) : null;
			const matching = [...byId.values()]
				.map((entry) => entry.key)
				.filter((key) => !wanted || (key.node !== null && wanted.has(key.node)))
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			return {
				keys: matching.slice(offset, offset + limit).map(copy),
				total: matching.length,
			};
		},

		async revoke(id, at) {
			const entry = byId.get(id);
			if (!entry) return null;
			const revokedNow = entry.key.revokedAt === undefined;
			entry.key.revokedAt ??= at;
			return { key: copy(entry.key), revokedNow };
		},

		async revokeByNodes(nodes, at) {
			const wanted = new Set(nodes);
			const revoked: string[] = [];
			for (const entry of byId.values()) {
				if (
					entry.key.node !== null &&
					wanted.has(entry.key.node) &&
					entry.key.revokedAt === undefined
				) {
					entry.key.revokedAt = at;
					revoked.push(entry.key.id);
				}
			}
			return revoked.sort();
		},

		async findByTokenHash(tokenHash) {
			for (const entry of byId.values()) {
				if (entry.tokenHash === tokenHash) return copy(entry.key);
			}
			return null;
		},

		touch(id, at) {
			const entry = byId.get(id);
			if (entry) entry.key.lastUsedAt = at;
		},

		rollbackInsert(id) {
			byId.delete(id);
		},

		rollbackRevoke(id) {
			const entry = byId.get(id);
			if (entry) {
				delete entry.key.revokedAt;
			}
		},

		async activeRootKeyIds() {
			return [...byId.values()]
				.map((entry) => entry.key)
				.filter(
					(key) =>
						key.node === null &&
						key.scopes.includes(ROOT_SCOPE) &&
						!key.revokedAt &&
						!isApiKeyExpired(key.expiresAt),
				)
				.map((key) => key.id)
				.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		},
	};
}
