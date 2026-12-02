/**
 * API-specific types for Violet API server
 */

import type { SeedIssue } from '@lushly-dev/violet-afd';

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

	/** Public base URL of this deployment, listed in the OpenAPI servers when set */
	VIOLET_API_URL?: string;

	/**
	 * Deliberately use the in-memory database outside development and test.
	 * For tests and embedded use only: the process-env adapter never sets it.
	 */
	USE_MEMORY_DATABASE?: boolean;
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
	rateLimit?: number;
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
