import { isApiKeyExpired } from '@lushly-dev/violet-core/keys';
import { type SeedIssue, selectApiKeySeeds } from '@lushly-dev/violet-core/keys/seeds';
import { hashApiKey, normalizeApiKeyData } from './api-keys.js';
import type { ApiKeyData, ApiKeySeed, ApiKeyStore, Bindings } from './types.js';

class InMemoryApiKeyStore implements ApiKeyStore {
	private readonly values: Map<string, ApiKeyData>;

	constructor(values: Map<string, ApiKeyData>) {
		this.values = values;
	}

	async getByToken(token: string): Promise<ApiKeyData | null> {
		const tokenHash = hashApiKey(token);
		const value = this.values.get(tokenHash);

		if (!value || value.revokedAt || isApiKeyExpired(value.expiresAt)) {
			return null;
		}

		const updated = normalizeApiKeyData({
			...value,
			lastUsedAt: new Date().toISOString(),
		});
		this.values.set(tokenHash, updated);
		return updated;
	}
}

export interface ApiKeySeedConfig {
	/** Entries without errors, in order: the only ones seeded. */
	seeds: ApiKeySeed[];
	/** Errors from checkApiKeySeeds: skipped entries, or an unreadable value. */
	issues: SeedIssue[];
}

let lastSeedConfig: { raw: string; config: ApiKeySeedConfig } | undefined;

/**
 * Check VIOLET_API_KEYS_JSON with the shared `checkApiKeySeeds` rules and keep
 * only the entries without errors, so one bad entry cannot block the others.
 *
 * Never throws: invalid JSON yields no seeds and an INVALID_JSON issue. The
 * result is cached per value, and issues are logged once per value by entry
 * position, code and key id, never by token.
 */
export function resolveApiKeySeeds(raw: string | undefined): ApiKeySeedConfig {
	if (!raw?.trim()) {
		return { seeds: [], issues: [] };
	}
	if (lastSeedConfig?.raw === raw) {
		return lastSeedConfig.config;
	}

	const selection = selectApiKeySeeds(raw);
	const config: ApiKeySeedConfig = {
		seeds: selection.accepted.map(({ entry, token, data }) => ({
			entry,
			token,
			data: data as unknown as ApiKeyData,
		})),
		issues: selection.issues.filter((issue) => issue.severity === 'error'),
	};

	for (const issue of config.issues) {
		const where = issue.entry === undefined ? 'value' : `entry ${issue.entry}`;
		const key = issue.keyId ? ` (key '${issue.keyId}')` : '';
		console.warn(`[violet-api] VIOLET_API_KEYS_JSON ${where}${key} skipped: ${issue.code}`);
	}

	lastSeedConfig = { raw, config };
	return config;
}

function createApiKeyStore(seeds: ApiKeySeed[]): ApiKeyStore | undefined {
	const records = new Map<string, ApiKeyData>();

	for (const seed of seeds) {
		records.set(hashApiKey(seed.token), normalizeApiKeyData(seed.data));
	}

	return records.size > 0 ? new InMemoryApiKeyStore(records) : undefined;
}

function clean(value: string | undefined): string {
	return value?.trim().toLowerCase() ?? '';
}

/**
 * Resolve the runtime environment name from bindings.
 *
 * ENVIRONMENT wins over VERCEL_ENV (production | preview | development).
 * Returns an empty string when neither is set, which callers must treat as
 * production-strict (fail closed).
 */
export function resolveEnvironment(env?: Pick<Bindings, 'ENVIRONMENT' | 'VERCEL_ENV'>): string {
	return clean(env?.ENVIRONMENT) || clean(env?.VERCEL_ENV);
}

/**
 * True only when the environment is explicitly "development".
 *
 * Unset, empty, or unknown values are NOT development. A VERCEL_ENV that
 * names a different environment also vetoes an ENVIRONMENT=development
 * misconfiguration.
 */
export function isDevelopmentEnvironment(
	env?: Pick<Bindings, 'ENVIRONMENT' | 'VERCEL_ENV'>,
): boolean {
	if (resolveEnvironment(env) !== 'development') {
		return false;
	}

	const vercelEnv = clean(env?.VERCEL_ENV);
	return vercelEnv === '' || vercelEnv === 'development';
}

/**
 * True only when the environment is explicitly "preview" and VERCEL_ENV does
 * not veto it (for example VERCEL_ENV=production).
 */
export function isPreviewEnvironment(env?: Pick<Bindings, 'ENVIRONMENT' | 'VERCEL_ENV'>): boolean {
	if (resolveEnvironment(env) !== 'preview') {
		return false;
	}

	const vercelEnv = clean(env?.VERCEL_ENV);
	return vercelEnv === '' || vercelEnv === 'preview';
}

export function getProcessEnvBindings(): Bindings {
	const apiKeySeeds = resolveApiKeySeeds(process.env.VIOLET_API_KEYS_JSON);

	return {
		// Falls back to NODE_ENV; if nothing is set the result is empty/undefined,
		// which resolves to production-strict behavior (never development).
		ENVIRONMENT:
			clean(process.env.ENVIRONMENT) ||
			clean(process.env.VERCEL_ENV) ||
			clean(process.env.NODE_ENV) ||
			undefined,
		VERCEL_ENV: process.env.VERCEL_ENV,
		DATABASE_URL: process.env.DATABASE_URL,
		VIOLET_NEON_DATABASE_URL: process.env.VIOLET_NEON_DATABASE_URL,
		ALLOW_DEV_API_KEY: process.env.ALLOW_DEV_API_KEY,
		VIOLET_CORS_ORIGINS: process.env.VIOLET_CORS_ORIGINS,
		VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT: process.env.VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT,
		VIOLET_API_URL: process.env.VIOLET_API_URL,
		API_KEYS: createApiKeyStore(apiKeySeeds.seeds),
		API_KEY_BOOTSTRAP: apiKeySeeds.seeds.length > 0 ? apiKeySeeds.seeds : undefined,
		API_KEY_SEED_ISSUES: apiKeySeeds.issues.length > 0 ? apiKeySeeds.issues : undefined,
	};
}
