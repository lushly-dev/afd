/**
 * @fileoverview The shared MCP authorization cases (`spec/vectors/authorization.json`) that verification
 * covers (`spec/authorization.md`, M2, M3, M3.1, M3.2, M3.3, M4, M5 and M7): `bearer`, `challenges`,
 * `metadataUrls`, `metadataDocuments`, `audience`, `scopeClaims`, `jwtHeaders`, `keys` and
 * `claims`. `principal-binding.test.ts` loads `principalBindings`; scopes (M6) load
 * `staticScopes` and `batches`. `toolMetadata` runs here through the server's tool list.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { canonicalJson, sha256Base64url } from './approval-crypto.js';
import { inputDigest } from './human-relay.js';
import { extractBearer } from './mcp-auth-bearer.js';
import { audienceAccepts, createProtectedResource } from './mcp-auth-resource.js';
import {
	type ClaimProfileOptions,
	checkClaims,
	checkJwsHeader,
	checkKeyFit,
	createTokenRules,
	parseScopeClaim,
	type TokenRulesOptions,
} from './mcp-auth-rules.js';
import { defineCommand } from './schema.js';
import { getToolsList } from './tools.js';

type Expected<T> = T | { refused: string };

interface ToolMetadataCase {
	description: string;
	scopes: string[];
	scopeQualifier?: string;
	expected: string[];
}

interface Cases {
	toolMetadata: ToolMetadataCase[];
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
	readFileSync(new URL('../../../spec/vectors/authorization.json', import.meta.url), 'utf8')
) as Cases;

/** A rule outcome in the cases' shape: the value, or `{ refused }`. */
function outcome<T>(result: { ok: true; value: T } | { ok: false; rule: string }) {
	return result.ok ? result.value : { refused: result.rule };
}

describe('P3-E9: spec/vectors/authorization.json: bearer (M2)', () => {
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
			// The fastest of several runs: one scheduler preemption under parallel test load can
			// exceed 20 ms on its own (#3804), while superlinear backtracking would be slow every time.
			let fastest = Number.POSITIVE_INFINITY;
			for (let run = 0; run < 5; run += 1) {
				const started = performance.now();
				const result = extractBearer([value]);
				fastest = Math.min(fastest, performance.now() - started);
				expect(result).toEqual({ refused: 'token-malformed' });
			}
			expect(fastest).toBeLessThan(20);
		}
	});
});

describe('P3-E9: spec/vectors/authorization.json: challenges (M5)', () => {
	it.each(cases.challenges)('$description', (entry) => {
		const metadata = createProtectedResource({
			resource: entry.resource,
			authorizationServers: ['https://auth.example.com'],
			scopesSupported: entry.scopesSupported ?? [],
			...(entry.scopeQualifier !== undefined ? { scopeQualifier: entry.scopeQualifier } : {}),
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

describe('P3-E9: spec/vectors/authorization.json: metadataUrls (M7)', () => {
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

describe('P3-E9: spec/vectors/authorization.json: metadataDocuments (M7)', () => {
	it.each(cases.metadataDocuments)('$description', ({ options, expected }) => {
		expect(createProtectedResource(options).document()).toEqual(expected);
	});
});

describe('P3-E9: spec/vectors/authorization.json: audience (M3.1)', () => {
	it.each(cases.audience)('$description', ({ resource, aud, accepted }) => {
		expect(audienceAccepts(aud, resource)).toBe(accepted);
	});
});

describe('P3-E9: spec/vectors/authorization.json: scopeClaims (M3.2)', () => {
	it.each(cases.scopeClaims)('$description', (entry) => {
		const parsed = parseScopeClaim(
			entry.scope,
			entry.prefix ?? undefined,
			entry.limit,
			entry.qualifier
		);
		expect(outcome(parsed)).toEqual(
			entry.refused === undefined ? entry.scopes : { refused: entry.refused }
		);
	});
});

describe('P3-E9: spec/vectors/authorization.json: jwtHeaders (M3 rule 2)', () => {
	it.each(cases.jwtHeaders)('$description', ({ header, algorithms, profile, expected }) => {
		const result = checkJwsHeader(header, algorithms, profile as ClaimProfileOptions | undefined);
		expect(result.ok ? 'accepted' : { refused: result.rule }).toEqual(expected);
	});
});

describe('P3-E9: spec/vectors/authorization.json: keys (M3 rule 3)', () => {
	it.each(cases.keys)('$description', ({ header, key, expected }) => {
		const result = checkKeyFit(header, key ?? undefined);
		expect(result.ok ? 'accepted' : { refused: result.rule }).toEqual(expected);
	});
});

/** The top-level `config`, with a case's over it, as token rules (its `profile` aside). */
function rulesOf(config: Record<string, unknown>) {
	const { scopePrefix, profile: _profile, ...rest } = config;
	return createTokenRules({
		...(rest as unknown as TokenRulesOptions),
		...(typeof scopePrefix === 'string' ? { scopePrefix } : {}),
	});
}

describe('P3-E9: spec/vectors/authorization.json: claims (M3 rules 5 to 10, M4)', () => {
	it.each(cases.claims)('$description', (entry) => {
		const config = { ...cases.config, ...entry.config };
		const result = checkClaims(
			entry.claims,
			config.issuer as string,
			rulesOf(config),
			cases.now,
			entry.certificate ?? undefined,
			config.profile as ClaimProfileOptions | undefined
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

	it('loads every case of the eleven sections', () => {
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
				cases.toolMetadata,
				cases.inputDigests,
			].map((section) => section.length)
		).toEqual([19, 7, 4, 4, 20, 28, 30, 17, 61, 3, 5]);
		// Every case runs: none is skipped by name, claim profiles and the qualifier included.
		expect(cases.jwtHeaders.filter((entry) => entry.profile !== undefined)).toHaveLength(6);
		expect(
			cases.claims.filter(
				(entry) =>
					entry.config !== undefined &&
					('profile' in entry.config || 'scopeQualifier' in entry.config)
			)
		).toHaveLength(17);
	});
});

describe('spec/vectors/authorization.json: toolMetadata (M6, #3995)', () => {
	it.each(cases.toolMetadata)('$description', ({ scopes, scopeQualifier, expected }) => {
		const command = defineCommand({
			name: 'todo-purge',
			description: 'Purge todos',
			expose: { mcp: true },
			scopes,
			input: z.object({}),
			handler: async () => ({ success: true, data: {} }),
		});
		const options = scopeQualifier !== undefined ? { scopeQualifier } : {};
		const tool = getToolsList([command], 'individual', undefined, undefined, options).find(
			(entry) => entry.name === 'todo-purge'
		);
		expect(tool?._meta?.scopes).toEqual(expected);
		// The declaration stays bare.
		expect(command.scopes).toEqual(scopes);
	});
});

describe('spec/vectors/authorization.json: inputDigests (Host-verified confirmation)', () => {
	it.each(cases.inputDigests)(
		'$description',
		async ({ input, canonical, inputDigest: expected }) => {
			expect(canonicalJson(input)).toBe(canonical);
			expect(inputDigest(input)).toBe(expected);
			expect(await sha256Base64url(canonical)).toBe(expected);
		}
	);
});
