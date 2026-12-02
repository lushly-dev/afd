/**
 * Hosted runtime configuration: environment name, storage target, the CORS
 * allowlist, and API key seed problems. Resolved from bindings on each request
 * so the Vercel process-env adapter and tests share one set of rules.
 */

import { resolveEnvironment } from './env.js';
import { getApiKeySeedFailures } from './storage/neon.js';
import type { Bindings } from './types.js';

const KNOWN_ENVIRONMENTS = ['development', 'test', 'preview', 'production'] as const;

/** Origins allowed when VIOLET_CORS_ORIGINS is unset in development or test. */
export const DEFAULT_DEV_CORS_ORIGINS = ['http://localhost:3000', 'http://localhost:5173'];

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export type StorageKind = 'neon' | 'memory' | 'unavailable';

export interface ConfigIssue {
	/** Environment variable the operator should fix. Never includes its value. */
	variable: string;
	message: string;
	/** Machine-readable reason, for example a `checkApiKeySeeds` issue code. */
	code?: string;
	/** Position of the VIOLET_API_KEYS_JSON entry (1-based). */
	entry?: number;
	/** Key id of that entry. Tokens are never reported. */
	keyId?: string;
}

export interface ApiKeySeedSummary {
	/** Entries that passed the check and were not rejected by the database. */
	accepted: number;
	/** Entries skipped because of an error in the value or a database rejection. */
	skipped: number;
}

export interface RuntimeConfig {
	/** Resolved environment name, or '' when nothing is set. */
	environment: string;
	storage: StorageKind;
	corsOrigins: string[];
	/** Present when key seeds are configured. */
	apiKeySeeds?: ApiKeySeedSummary;
	/** Problems that make the deployment unsafe to use; health reports 503. */
	errors: ConfigIssue[];
	/** Problems the API works around safely (for example ignored CORS entries). */
	warnings: ConfigIssue[];
}

function clean(value: string | undefined): string {
	return value?.trim().toLowerCase() ?? '';
}

/**
 * True when the in-memory database is an acceptable store.
 *
 * Only explicit development or test environments qualify, and a hosted
 * VERCEL_ENV vetoes them. `USE_MEMORY_DATABASE` is a binding the process-env
 * adapter never sets, so deployments cannot opt in through env vars.
 */
function allowsMemoryDatabase(env?: Bindings): boolean {
	if (env?.USE_MEMORY_DATABASE === true) {
		return true;
	}

	const environment = resolveEnvironment(env);
	const vercelEnv = clean(env?.VERCEL_ENV);
	return (
		(environment === 'development' || environment === 'test') &&
		(vercelEnv === '' || vercelEnv === 'development')
	);
}

export function getNeonConnectionString(env?: Bindings): string | undefined {
	return env?.VIOLET_NEON_DATABASE_URL || env?.DATABASE_URL || undefined;
}

export function resolveStorageKind(env?: Bindings): StorageKind {
	if (getNeonConnectionString(env)) {
		return 'neon';
	}

	return allowsMemoryDatabase(env) ? 'memory' : 'unavailable';
}

function isLocalOrigin(url: URL): boolean {
	return LOCAL_HOSTNAMES.has(url.hostname);
}

/**
 * Parse VIOLET_CORS_ORIGINS into exact origins.
 *
 * Entries are separated by commas or whitespace. Each must be a bare
 * `scheme://host[:port]` origin; wildcards, paths, and credentials are
 * rejected. Outside development and test, plain http is only accepted for
 * localhost. Rejected entries are dropped and reported by position, never by
 * value.
 */
export function parseCorsOrigins(
	raw: string,
	environment: string,
): { origins: string[]; warnings: ConfigIssue[] } {
	const origins: string[] = [];
	const warnings: ConfigIssue[] = [];
	const requireHttps = environment !== 'development' && environment !== 'test';
	const entries = raw.split(/[\s,]+/).filter(Boolean);

	entries.forEach((entry, index) => {
		const result = checkOriginEntry(entry, requireHttps, environment);
		if ('problem' in result) {
			warnings.push({
				variable: 'VIOLET_CORS_ORIGINS',
				message: `Entry ${index + 1} was ignored: ${result.problem}.`,
			});
		} else if (!origins.includes(result.origin)) {
			origins.push(result.origin);
		}
	});

	return { origins, warnings };
}

function checkOriginEntry(
	entry: string,
	requireHttps: boolean,
	environment: string,
): { origin: string } | { problem: string } {
	if (entry.includes('*')) {
		return { problem: 'wildcards are not allowed' };
	}

	let url: URL;
	try {
		url = new URL(entry);
	} catch {
		return { problem: 'it is not a scheme://host origin' };
	}

	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return { problem: 'only http and https origins are allowed' };
	}
	if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
		return { problem: 'it must be a bare origin without a path, query, or credentials' };
	}
	if (requireHttps && url.protocol === 'http:' && !isLocalOrigin(url)) {
		return {
			problem: `plain http is only allowed for localhost in ${environment || 'unset'} environments`,
		};
	}
	return { origin: url.origin };
}

/**
 * Resolve the CORS allowlist for a request.
 *
 * An explicit VIOLET_CORS_ORIGINS always wins. Without it, development and
 * test allow the local web dev servers; every other environment (preview,
 * production, unset, unknown) allows no browser origins.
 */
export function resolveCorsOrigins(env?: Bindings): { origins: string[]; warnings: ConfigIssue[] } {
	const environment = resolveEnvironment(env);
	const raw = env?.VIOLET_CORS_ORIGINS?.trim();

	if (raw) {
		return parseCorsOrigins(raw, environment);
	}

	const isLocal =
		(environment === 'development' || environment === 'test') &&
		['', 'development'].includes(clean(env?.VERCEL_ENV));
	return { origins: isLocal ? [...DEFAULT_DEV_CORS_ORIGINS] : [], warnings: [] };
}

/**
 * The deployment's public base URL from VIOLET_API_URL, for the OpenAPI
 * `servers` list. Only an http(s) URL without credentials, query or fragment is
 * used; anything else is ignored so the spec never advertises a host nobody
 * configured.
 */
export function resolvePublicApiUrl(env?: Bindings): string | undefined {
	const raw = env?.VIOLET_API_URL?.trim();
	if (!raw) return undefined;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
	if (url.username || url.password || url.search || url.hash) return undefined;
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function describeSeedEntry(entry: number | undefined, keyId: string | undefined): string {
	const key = keyId ? ` (key '${keyId}')` : '';
	return entry === undefined ? `An entry${key}` : `Entry ${entry}${key}`;
}

/**
 * VIOLET_API_KEYS_JSON problems: checkApiKeySeeds errors from the bindings and
 * entries this process's database rejected. An unreadable value seeds nothing
 * and is an error; skipped entries are warnings, because the other keys keep
 * working. Check warnings (such as broad scopes) are not reported.
 */
function resolveApiKeySeedIssues(env?: Bindings): {
	summary?: ApiKeySeedSummary;
	errors: ConfigIssue[];
	warnings: ConfigIssue[];
} {
	const variable = 'VIOLET_API_KEYS_JSON';
	const errors: ConfigIssue[] = [];
	const warnings: ConfigIssue[] = [];
	const skippedEntries = new Set<number>();

	for (const issue of env?.API_KEY_SEED_ISSUES ?? []) {
		if (issue.entry === undefined) {
			errors.push({ variable, code: issue.code, message: issue.message });
			continue;
		}
		skippedEntries.add(issue.entry);
		warnings.push({
			variable,
			code: issue.code,
			entry: issue.entry,
			keyId: issue.keyId,
			message: `${describeSeedEntry(issue.entry, issue.keyId)}: ${issue.message}`,
		});
	}

	let rejected = 0;
	for (const failure of getApiKeySeedFailures(getNeonConnectionString(env))) {
		rejected++;
		const constraint = failure.constraint ? ` (${failure.constraint})` : '';
		const hint = failure.constraint?.includes('token_hash')
			? ' Another key id already uses its token; give it a new token.'
			: '';
		warnings.push({
			variable,
			code: 'SEED_REJECTED',
			entry: failure.entry,
			keyId: failure.keyId,
			message: `${describeSeedEntry(failure.entry, failure.keyId)} was rejected by the database with SQLSTATE ${failure.sqlState}${constraint}, so it was not seeded. Other keys are unaffected.${hint}`,
		});
	}

	const configured =
		(env?.API_KEY_BOOTSTRAP?.length ?? 0) > 0 || errors.length + warnings.length > 0;
	const summary = configured
		? {
				accepted: (env?.API_KEY_BOOTSTRAP?.length ?? 0) - rejected,
				skipped: skippedEntries.size + rejected,
			}
		: undefined;
	return { summary, errors, warnings };
}

/**
 * Validate the configuration a deployment needs before it serves requests.
 */
export function resolveRuntimeConfig(env?: Bindings): RuntimeConfig {
	const environment = resolveEnvironment(env);
	const vercelEnv = clean(env?.VERCEL_ENV);
	const storage = resolveStorageKind(env);
	const cors = resolveCorsOrigins(env);
	const seeds = resolveApiKeySeedIssues(env);
	const errors: ConfigIssue[] = [];
	const warnings: ConfigIssue[] = [...cors.warnings];

	if (!environment) {
		errors.push({
			variable: 'ENVIRONMENT',
			message:
				'No environment is set. Set ENVIRONMENT (or deploy on Vercel, which sets VERCEL_ENV).',
		});
	} else if (!(KNOWN_ENVIRONMENTS as readonly string[]).includes(environment)) {
		errors.push({
			variable: 'ENVIRONMENT',
			message: `Unknown environment "${environment}". Use one of: ${KNOWN_ENVIRONMENTS.join(', ')}.`,
		});
	}

	if (vercelEnv && environment && vercelEnv !== environment) {
		const vercelIsHosted = vercelEnv === 'preview' || vercelEnv === 'production';
		const issue = {
			variable: 'ENVIRONMENT',
			message: `ENVIRONMENT=${environment} does not match VERCEL_ENV=${vercelEnv}. Set ENVIRONMENT per Vercel environment rather than sharing one value.`,
		};
		if (vercelIsHosted && (environment === 'development' || environment === 'test')) {
			errors.push(issue);
		} else {
			warnings.push(issue);
		}
	}

	if (storage === 'unavailable') {
		errors.push({
			variable: 'VIOLET_NEON_DATABASE_URL',
			message: `A Neon connection string is required in ${environment || 'an unset'} environment. Requests that need storage are rejected until VIOLET_NEON_DATABASE_URL (or DATABASE_URL) is set.`,
		});
	}

	errors.push(...seeds.errors);
	warnings.push(...seeds.warnings);

	return {
		environment,
		storage,
		corsOrigins: cors.origins,
		apiKeySeeds: seeds.summary,
		errors,
		warnings,
	};
}
