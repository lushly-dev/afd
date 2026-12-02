/**
 * Where a host keeps API keys, for the store-backed key commands. The hosted service implements it
 * over its `api_keys` table; `createMemoryKeyStore` serves tests and in-process hosts. Uses Web
 * Crypto only, so it runs in a worker.
 */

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
	/** Set by the service when the key authenticates a request. */
	lastUsedAt?: string;
	revokedAt?: string;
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

/** A new random token: 32 bytes as 64 hex characters (what `apikeys.create` makes offline). */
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
	};
}
