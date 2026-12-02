/**
 * @fileoverview The shared MCP authorization cases (`spec/authorization.json`) that verification
 * covers (`spec/authorization.md`, M2, M3, M3.1, M3.2, M4, M5 and M7): `bearer`, `challenges`,
 * `metadataUrls`, `metadataDocuments`, `audience`, `scopeClaims`, `jwtHeaders`, `keys` and
 * `claims`. `principal-binding.test.ts` loads `principalBindings`; scopes (M6) load
 * `staticScopes` and `batches`.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Base64url } from './approval-crypto.js';
import { inputDigest } from './human-relay.js';
import { extractBearer } from './mcp-auth-bearer.js';
import { audienceAccepts, createProtectedResource } from './mcp-auth-resource.js';
import {
	checkClaims,
	checkJwsHeader,
	checkKeyFit,
	createTokenRules,
	parseScopeClaim,
	type TokenRulesOptions,
} from './mcp-auth-rules.js';

type Expected<T> = T | { refused: string };

interface Cases {
	resource: string;
	now: number;
	config: Record<string, unknown>;
	bearer: {
		description: string;
		authorization: string[];
		query?: string;
		formBody?: string;
		expected: Expected<{ token: string }>;
	}[];
	challenges: {
		description: string;
		resource: string;
		resourceMetadata: string;
		status: 401 | 403;
		tokenSent?: boolean;
		scopesSupported?: string[];
		scopeQualifier?: string;
		missing?: string[];
		header: string;
		body: unknown;
	}[];
	metadataUrls: { resource: string; urls: string[] }[];
	metadataDocuments: {
		description: string;
		options: {
			resource: string;
			authorizationServers: string[];
			scopesSupported: string[];
			scopeQualifier?: string;
			resourceName?: string;
			requireBoundTokens: boolean;
		};
		expected: unknown;
	}[];
	audience: { description: string; resource: string; aud?: unknown; accepted: boolean }[];
	scopeClaims: {
		description: string;
		scope?: unknown;
		limit: number;
		prefix: string | null;
		qualifier?: string;
		scopes?: string[];
		refused?: string;
	}[];
	jwtHeaders: {
		description: string;
		header: unknown;
		algorithms: string[];
		profile?: Record<string, unknown>;
		expected: Expected<'accepted'>;
	}[];
	keys: { description: string; header: unknown; key: unknown; expected: Expected<'accepted'> }[];
	claims: {
		description: string;
		claims: Record<string, unknown>;
		certificate: string | null;
		config?: Record<string, unknown>;
		expected: Expected<{ credentials: unknown }>;
	}[];
	inputDigests: {
		description: string;
		input: unknown;
		canonical: string;
		inputDigest: string;
	}[];
}

const cases = JSON.parse(
	readFileSync(new URL('../../../spec/authorization.json', import.meta.url), 'utf8')
) as Cases;

/**
 * Claim-profile and scope-qualifier cases added by step A1 (#3623) and skipped by name until
 * step A3 implements them in TypeScript. The section-count test below verifies every listed
 * description is present in `spec/authorization.json`.
 */
const PENDING_A3 = {
	challenges: [
		'401, no token, with scopeQualifier',
		'403, two missing scopes, with scopeQualifier',
	],
	metadataDocuments: ['qualified scopes_supported'],
	scopeClaims: [
		'with qualifier, qualified scopes are read as bare',
		'with qualifier, bare scopes are read as bare',
		'with qualifier, qualified and bare duplicate counts once at first place',
		'with qualifier, a token equal to the qualifier alone is dropped',
		'with qualifier and prefix todo, qualified scope outside the prefix is not counted',
		'with qualifier and prefix todo, limit is counted after stripping the qualifier',
	],
	jwtHeaders: [
		'typ JWT admitted by a JWT profile',
		'typ jwt in lower case admitted by a JWT profile',
		'typ at+jwt refused by a JWT-only profile',
		'typ application/at+jwt admitted by a profile listing at+jwt and JWT',
		'typ JWT admitted by a profile listing at+jwt and JWT',
		'no typ refused under a JWT profile',
	],
	claims: [
		'profile audience: GUID accepted byte-equal, credentials.resource stays the resource',
		'profile audience: GUID in another case refused',
		'profile audience: array of one matching string accepted',
		'profile audience: array of two strings refused',
		'profile tokenIdClaim uti and clientIdClaim azp read',
		'profile clientIdClaim appid read',
		'profile tokenIdClaim uti: missing jti accepted',
		'profile tokenIdClaim uti: missing uti refused with claims even when jti is present',
		'profile scopeClaims scp and roles joined in order with repeats counted once',
		'profile scopeClaims roles: non-array is scope-malformed',
		'profile scopeClaims roles: bad scope token element is scope-malformed',
		'JWT profile: no scope claim present is refused with claims',
		'JWT profile: roles with nonce is refused with claims',
		'JWT profile: roles with at_hash is refused with claims',
		'JWT profile: roles with c_hash is refused with claims',
		'JWT profile: empty scp passes with no scopes',
		'Entra-shaped profile with scopeQualifier strips and deduplicates across scp and roles',
	],
} as const;

function activeCases<T extends { description: string }>(
	items: T[],
	pending: readonly string[]
): T[] {
	return items.filter((entry) => !pending.includes(entry.description));
}

/** A rule outcome in the cases' shape: the value, or `{ refused }`. */
function outcome<T>(result: { ok: true; value: T } | { ok: false; rule: string }) {
	return result.ok ? result.value : { refused: result.rule };
}

describe('P3-E9: spec/authorization.json: bearer (M2)', () => {
	it.each(cases.bearer)('$description', ({ authorization, query, formBody, expected }) => {
		expect(extractBearer(authorization, query, formBody)).toEqual(expected);
	});
});

describe('P3-E9: M2, the bearer parser runs in linear time', () => {
	it.each([
		['spaces', ' '],
		['tabs', '\t'],
	])('refuses 15,000 inner %s within 20 ms', (_name, blank) => {
		for (const value of [
			`Bearer abc${blank.repeat(15_000)}def`,
			`Bearer${blank.repeat(15_000)}x y`,
			`${blank.repeat(15_000)}x`,
		]) {
			const started = performance.now();
			const result = extractBearer([value]);
			const elapsed = performance.now() - started;
			expect(result).toEqual({ refused: 'token-malformed' });
			expect(elapsed).toBeLessThan(20);
		}
	});
});

describe('P3-E9: spec/authorization.json: challenges (M5)', () => {
	it.each(activeCases(cases.challenges, PENDING_A3.challenges))('$description', (entry) => {
		const metadata = createProtectedResource({
			resource: entry.resource,
			authorizationServers: ['https://auth.example.com'],
			scopesSupported: entry.scopesSupported ?? [],
		});
		expect(metadata.metadataUrls[0]).toBe(entry.resourceMetadata);
		if (entry.status === 401) {
			expect(metadata.unauthorizedChallenge(entry.tokenSent === true)).toBe(entry.header);
			expect(metadata.unauthorizedBody()).toEqual(entry.body);
		} else {
			expect(metadata.forbiddenChallenge(entry.missing ?? [])).toBe(entry.header);
			expect(metadata.forbiddenBody(entry.missing ?? [])).toEqual(entry.body);
		}
	});
});

describe('P3-E9: spec/authorization.json: metadataUrls (M7)', () => {
	it.each(cases.metadataUrls)('$resource', ({ resource, urls }) => {
		const metadata = createProtectedResource({
			resource,
			authorizationServers: ['https://auth.example.com'],
		});
		expect(metadata.metadataUrls).toEqual(urls);
		// The paths the handler serves are the URLs' paths.
		expect(metadata.metadataPaths).toEqual(urls.map((url) => new URL(url).pathname));
	});
});

describe('P3-E9: spec/authorization.json: metadataDocuments (M7)', () => {
	it.each(activeCases(cases.metadataDocuments, PENDING_A3.metadataDocuments))(
		'$description',
		({ options, expected }) => {
			expect(createProtectedResource(options).document()).toEqual(expected);
		}
	);
});

describe('P3-E9: spec/authorization.json: audience (M3.1)', () => {
	it.each(cases.audience)('$description', ({ resource, aud, accepted }) => {
		expect(audienceAccepts(aud, resource)).toBe(accepted);
	});
});

describe('P3-E9: spec/authorization.json: scopeClaims (M3.2)', () => {
	it.each(activeCases(cases.scopeClaims, PENDING_A3.scopeClaims))('$description', (entry) => {
		const parsed = parseScopeClaim(entry.scope, entry.prefix ?? undefined, entry.limit);
		expect(outcome(parsed)).toEqual(
			entry.refused === undefined ? entry.scopes : { refused: entry.refused }
		);
	});
});

describe('P3-E9: spec/authorization.json: jwtHeaders (M3 rule 2)', () => {
	it.each(activeCases(cases.jwtHeaders, PENDING_A3.jwtHeaders))(
		'$description',
		({ header, algorithms, expected }) => {
			const result = checkJwsHeader(header, algorithms);
			expect(result.ok ? 'accepted' : { refused: result.rule }).toEqual(expected);
		}
	);
});

describe('P3-E9: spec/authorization.json: keys (M3 rule 3)', () => {
	it.each(cases.keys)('$description', ({ header, key, expected }) => {
		const result = checkKeyFit(header, key ?? undefined);
		expect(result.ok ? 'accepted' : { refused: result.rule }).toEqual(expected);
	});
});

/** The top-level `config`, with a case's over it, as token rules. */
function rulesOf(config: Record<string, unknown>) {
	const { scopePrefix, ...rest } = config;
	return createTokenRules({
		...(rest as unknown as TokenRulesOptions),
		...(typeof scopePrefix === 'string' ? { scopePrefix } : {}),
	});
}

describe('P3-E9: spec/authorization.json: claims (M3 rules 5 to 10, M4)', () => {
	it.each(activeCases(cases.claims, PENDING_A3.claims))('$description', (entry) => {
		const config = { ...cases.config, ...entry.config };
		const result = checkClaims(
			entry.claims,
			config.issuer as string,
			rulesOf(config),
			cases.now,
			entry.certificate ?? undefined
		);
		if ('refused' in entry.expected) {
			expect(result).toEqual({ ok: false, rule: entry.expected.refused });
		} else {
			// Compared as JSON: the credentials' debug form is not part of them.
			expect(result.ok && JSON.parse(JSON.stringify(result.value))).toEqual(
				entry.expected.credentials
			);
		}
	});

	it('loads every case of the ten sections', () => {
		expect(cases.bearer.length).toBeGreaterThan(0);
		expect(
			[
				cases.bearer,
				cases.challenges,
				cases.metadataUrls,
				cases.metadataDocuments,
				cases.audience,
				cases.scopeClaims,
				cases.jwtHeaders,
				cases.keys,
				cases.claims,
				cases.inputDigests,
			].map((section) => section.length)
		).toEqual([19, 7, 4, 4, 20, 28, 30, 17, 61, 5]);
		const derived: Record<keyof typeof PENDING_A3, string[]> = {
			challenges: cases.challenges
				.filter((entry) => entry.scopeQualifier !== undefined)
				.map((entry) => entry.description),
			metadataDocuments: cases.metadataDocuments
				.filter((entry) => entry.options.scopeQualifier !== undefined)
				.map((entry) => entry.description),
			scopeClaims: cases.scopeClaims
				.filter((entry) => entry.qualifier !== undefined)
				.map((entry) => entry.description),
			jwtHeaders: cases.jwtHeaders
				.filter((entry) => entry.profile !== undefined)
				.map((entry) => entry.description),
			claims: cases.claims
				.filter(
					(entry) =>
						entry.config !== undefined &&
						('profile' in entry.config || 'scopeQualifier' in entry.config)
				)
				.map((entry) => entry.description),
		};
		for (const [section, pending] of Object.entries(PENDING_A3) as [
			keyof typeof PENDING_A3,
			readonly string[],
		][]) {
			expect(derived[section], `pending A3 skip list in ${section}`).toEqual([...pending]);
		}
	});
});

describe('spec/authorization.json: inputDigests (Host-verified confirmation)', () => {
	it.each(cases.inputDigests)(
		'$description',
		async ({ input, canonical, inputDigest: expected }) => {
			expect(canonicalJson(input)).toBe(canonical);
			expect(inputDigest(input)).toBe(expected);
			expect(await sha256Base64url(canonical)).toBe(expected);
		}
	);
});
