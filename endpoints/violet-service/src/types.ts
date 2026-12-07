/**
 * API-specific types for Violet API server
 */

import type { KeyStore } from '@lushly-dev/violet-afd/worker';
import type { SeedIssue } from '@lushly-dev/violet-core/keys/seeds';
import type { LookupFn, PinnedWebhookTransport } from '@lushly-dev/violet-core/webhooks';

export interface ApiKeyStore {
	getByToken(token: string): Promise<ApiKeyData | null>;
}

export interface RateLimitWindow {
	count: number;
	resetAt: number;
}

export interface RateLimitStore {
	increment(identifier: string, windowMs: number): Promise<RateLimitWindow>;
	reset?(identifier: string): Promise<void>;
	getStatus?(identifier: string, windowMs: number): Promise<RateLimitWindow | null>;
}

export interface ApiKeySeed {
	token: string;
	data: ApiKeyData;
	/** Position in VIOLET_API_KEYS_JSON (1-based), for reporting failures without the token. */
	entry?: number;
}

/**
 * Runtime environment bindings
 */
export interface Bindings {
	/** Connection string for Neon/Postgres runtimes like Vercel Node */
	DATABASE_URL?: string;
	VIOLET_NEON_DATABASE_URL?: string;

	/** Key-value store for API keys */
	API_KEYS?: ApiKeyStore;
	/**
	 * The key store the key commands write, when there is no database connection string (tests
	 * and embedded use). With a connection string the service uses the api_keys table instead.
	 * Keys in it also authenticate requests, and a revoked one is refused.
	 */
	KEY_STORE?: KeyStore;
	API_KEY_BOOTSTRAP?: ApiKeySeed[];
	/** Errors found in VIOLET_API_KEYS_JSON; those entries are not seeded. Reported on health. */
	API_KEY_SEED_ISSUES?: SeedIssue[];

	/** Allow the built-in dev key outside local development */
	ALLOW_DEV_API_KEY?: string;

	/** Environment name */
	ENVIRONMENT?: string;
	VERCEL_ENV?: string;

	/** Exact browser origins allowed by CORS, separated by commas or whitespace */
	VIOLET_CORS_ORIGINS?: string;

	/**
	 * Requests a minute one visitor's address may make with a page's key (`theme:read`), under the
	 * key's own ceiling. A positive integer; default 60 (rate-limit.ts).
	 */
	VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT?: string;

	/** Public base URL of this deployment, listed in the OpenAPI servers when set */
	VIOLET_API_URL?: string;

	/**
	 * Deliberately use the in-memory database outside development and test.
	 * For tests and embedded use only: the process-env adapter never sets it.
	 */
	USE_MEMORY_DATABASE?: boolean;

	/** Injectable pinned webhook transport (tests only; never set by process env). */
	WEBHOOK_TRANSPORT?: PinnedWebhookTransport;

	/** Injectable DNS resolver for webhook SSRF checks (tests only; never set by process env). */
	WEBHOOK_LOOKUP?: LookupFn;

	/** Opt in to private/internal webhook targets (tests/dev; env uses VIOLET_WEBHOOK_ALLOW_PRIVATE=1). */
	WEBHOOK_ALLOW_PRIVATE?: boolean;

	/** Per-attempt webhook delivery timeout in ms (default: 10000). */
	WEBHOOK_TIMEOUT_MS?: number;

	/** Overall deadline in ms for all webhook deliveries triggered by one write (default: 5000). */
	WEBHOOK_DISPATCH_DEADLINE_MS?: number;
}

/**
 * Variables set in request context
 */
export interface Variables {
	/** Authenticated API key metadata */
	apiKey?: ApiKeyData;

	/** Request ID for tracing */
	requestId: string;
}

/**
 * API key metadata stored in KV
 */
export interface ApiKeyData {
	id: string;
	name: string;
	createdAt: string;
	scopes: string[];
	/** The node the key is bound to; null or absent for an unbound key (recorded from #3716). */
	node?: string | null;
	/** Origins a page's key may be used from (recorded from #3716, enforced from phase B3, page-key.ts). */
	origins?: string[];
	rateLimit?: number;
	/** Optional ISO-8601 expiry timestamp; requests at or after this time are refused (#3785). */
	expiresAt?: string;
	lastUsedAt?: string;
	revokedAt?: string;
}

/**
 * API response wrapper
 */
export interface ApiResponse<T> {
	success: boolean;
	data?: T;
	error?: {
		code: string;
		message: string;
		suggestion?: string;
	};
	meta?: {
		requestId: string;
		duration?: number;
	};
}

/**
 * Pagination parameters
 */
export interface PaginationParams {
	limit?: number;
	offset?: number;
	cursor?: string;
}

/**
 * Paginated response
 */
export interface PaginatedResponse<T> extends ApiResponse<T[]> {
	pagination?: {
		total: number;
		limit: number;
		offset: number;
		hasMore: boolean;
	};
}
