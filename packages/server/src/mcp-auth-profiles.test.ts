/**
 * @fileoverview A JWT issuer's claim profile and the scope qualifier (`spec/authorization.md`,
 * M3.2 and M3.3): the settings construction refuses, naming each, and the rules on signed tokens
 * through `JwtVerifier` and on introspection responses, beyond what `spec/vectors/authorization.json`'s
 * decoded cases cover. The qualifier on the wire (M5 to M7) is in `mcp-auth-host.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	startTestAuthorizationServer,
	type TestAuthorizationServer,
} from '../test-support/authorization-server.js';
import {
	createIntrospectionVerifier,
	type JwtIssuer,
	JwtVerifier,
	jwksKeySource,
	type TokenVerification,
} from './mcp-auth-jwt.js';
import {
	createProtectedResource,
	type ProtectedResource,
	qualifyScopes,
} from './mcp-auth-resource.js';
import {
	type ClaimProfileOptions,
	checkClaims,
	checkJwsHeader,
	createClaimProfile,
	createTokenRules,
	DEFAULT_CLAIM_PROFILE,
	type TokenRulesOptions,
} from './mcp-auth-rules.js';

const RESOURCE = 'https://mcp.test.example/mcp';
const QUALIFIER = 'https://mcp.test.example/mcp/';
const GUID = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const ENTRA_ISSUER = 'https://entra.test.example/v2.0';

/** The profile the `entra` preset gives an issuer (Umbel's auth profiles, 7.2). */
const ENTRA: ClaimProfileOptions = {
	tokenTypes: ['JWT'],
	audience: GUID,
	tokenIdClaim: 'uti',
	clientIdClaim: 'azp',
	scopeClaims: ['scp', 'roles'],
};

let as: TestAuthorizationServer;
let entra: TestAuthorizationServer;
beforeAll(async () => {
	as = await startTestAuthorizationServer();
	entra = await startTestAuthorizationServer({ issuer: ENTRA_ISSUER });
});
afterAll(async () => {
	await Promise.all([as.close(), entra.close()]);
});

function issuerOf(
	server: TestAuthorizationServer,
	alias: string,
	profile?: JwtIssuer['profile']
): JwtIssuer {
	return {
		issuer: server.issuer,
		alias,
		algorithms: ['RS256'],
		keys: jwksKeySource(server.jwks()),
		...(profile !== undefined ? { profile } : {}),
	};
}

function verifier(profile?: JwtIssuer['profile'], rules: Partial<TokenRulesOptions> = {}) {
	return new JwtVerifier({
		rules: { resource: RESOURCE, ...rules },
		issuers: [issuerOf(as, 'test-as', profile)],
	});
}

/** An Entra-shaped token's claims over the fixture's defaults (`undefined` removes one). */
const entraClaims = (extra: Record<string, unknown> = {}) => ({
	aud: GUID,
	jti: undefined,
	client_id: undefined,
	scope: undefined,
	uti: 'u-1',
	azp: 'entra-client',
	scp: 'todo:read',
	...extra,
});

const outcome = (result: TokenVerification) =>
	result.ok ? 'accepted' : { rule: result.rule, issuer: result.issuer };

describe('#3623: M3.3, the claim profile construction refuses', () => {
	it('defaults to RFC 9068’s rules, frozen, and returns a profile it built as it is', () => {
		const profile = createClaimProfile();
		expect(profile).toEqual({
			tokenTypes: ['at+jwt'],
			audience: undefined,
			tokenIdClaim: 'jti',
			clientIdClaim: 'client_id',
			scopeClaims: ['scope'],
		});
		expect(DEFAULT_CLAIM_PROFILE).toEqual(profile);
		expect(Object.isFrozen(profile)).toBe(true);
		expect(Object.isFrozen(profile.tokenTypes)).toBe(true);
		expect(Object.isFrozen(profile.scopeClaims)).toBe(true);
		const entraProfile = createClaimProfile(ENTRA);
		expect(createClaimProfile(entraProfile)).toBe(entraProfile);
		expect(entraProfile).toEqual({ ...ENTRA });
	});

	it.each([
		[{ tokenTypes: [] }, /claim profile tokenTypes must be a non-empty list/],
		[{ tokenTypes: ['JWT', 'jwt'] }, /claim profile tokenTypes lists "jwt"; expected one of/],
		[{ tokenTypes: ['JWT', 'JWT'] }, /claim profile tokenTypes lists "JWT" more than once/],
		[{ tokenTypes: 'JWT' }, /claim profile tokenTypes must be a non-empty list/],
		[{ scopeClaims: [] }, /claim profile scopeClaims must be a non-empty list/],
		[{ scopeClaims: ['scope', 'groups'] }, /claim profile scopeClaims lists "groups"/],
		[
			{ scopeClaims: ['scp', 'roles', 'scp'] },
			/claim profile scopeClaims lists "scp" more than once/,
		],
		[{ tokenIdClaim: 'sid' }, /claim profile tokenIdClaim is "sid"; expected one of "jti", "uti"/],
		[{ clientIdClaim: 'cid' }, /claim profile clientIdClaim is "cid"/],
		[{ audience: '' }, /claim profile audience "" must be 1 to 255 visible ASCII characters/],
		[{ audience: 'a'.repeat(256) }, /claim profile audience/],
		[{ audience: 'api audience' }, /claim profile audience/],
		[{ audience: 'api-é' }, /claim profile audience/],
		[{ audience: 42 }, /claim profile audience/],
	])('%j', (options, message) => {
		expect(() => createClaimProfile(options as unknown as ClaimProfileOptions)).toThrow(message);
	});

	it('accepts an audience of 255 visible ASCII characters, quotes included', () => {
		expect(createClaimProfile({ audience: 'a'.repeat(255) }).audience).toHaveLength(255);
		expect(createClaimProfile({ audience: 'api://"x"\\y' }).audience).toBe('api://"x"\\y');
	});

	it('refuses an invalid profile on an issuer, and in a rule function', () => {
		expect(() => verifier({ tokenTypes: [] })).toThrow(/claim profile tokenTypes/);
		expect(() =>
			checkJwsHeader({ typ: 'JWT', alg: 'RS256', kid: 'k' }, ['RS256'], {
				tokenTypes: ['id+jwt' as never],
			})
		).toThrow(/claim profile tokenTypes/);
		const rules = createTokenRules({ resource: RESOURCE });
		expect(() => checkClaims({}, as.issuer, rules, 0, undefined, { scopeClaims: [] })).toThrow(
			/claim profile scopeClaims/
		);
	});
});

describe('#3623: M3.2, the scope qualifier construction refuses', () => {
	it.each([
		['', /scopeQualifier "" must be 1 to 255 OAuth scope token characters/],
		['a'.repeat(256), /scopeQualifier/],
		['api scope/', /scopeQualifier/],
		['api"/', /scopeQualifier/],
		['api\\/', /scopeQualifier/],
		['api-é/', /scopeQualifier/],
	])('%j on the token rules and the protected resource', (scopeQualifier, message) => {
		expect(() => createTokenRules({ resource: RESOURCE, scopeQualifier })).toThrow(message);
		expect(() =>
			createProtectedResource({
				resource: RESOURCE,
				authorizationServers: [as.issuer],
				scopeQualifier,
			})
		).toThrow(message);
	});

	it('leaves the rules and the resource as they were without one', () => {
		const rules = createTokenRules({ resource: RESOURCE });
		expect('scopeQualifier' in rules).toBe(false);
		const resource = createProtectedResource({
			resource: RESOURCE,
			authorizationServers: [as.issuer],
		});
		expect('scopeQualifier' in resource).toBe(false);
		expect(createTokenRules({ resource: RESOURCE, scopeQualifier: 'a'.repeat(255) })).toMatchObject(
			{ scopeQualifier: 'a'.repeat(255) }
		);
	});

	it('keeps ProtectedResource additive: one written by hand without the new members still type-checks', () => {
		// A typed double from before the qualifier: `scopeQualifier` is optional, and
		// `qualifyScopes` is a function of the module, not a member.
		const handWritten: ProtectedResource = {
			resource: RESOURCE,
			metadataUrls: [],
			metadataPaths: [],
			scopesSupported: [],
			requireBoundTokens: false,
			document: () => ({}),
			unauthorizedChallenge: () => 'Bearer',
			unauthorizedBody: () => ({ error: 'UNAUTHORIZED', suggestion: '' }),
			forbiddenChallenge: () => 'Bearer',
			forbiddenBody: () => ({ error: 'INSUFFICIENT_SCOPE', suggestion: '' }),
		};
		expect(qualifyScopes(handWritten, ['todo:read', 'not a token'])).toEqual(['todo:read']);
		const built = createProtectedResource({
			resource: RESOURCE,
			authorizationServers: [as.issuer],
			scopeQualifier: QUALIFIER,
		});
		expect(qualifyScopes(built, ['todo:read', 'not a token'])).toEqual([`${QUALIFIER}todo:read`]);
	});

	it('refuses an introspection verifier that strips another qualifier than the JWT verifier', () => {
		const introspection = (scopeQualifier?: string) =>
			createIntrospectionVerifier({
				issuer: entra.issuer,
				rules: { resource: RESOURCE, ...(scopeQualifier ? { scopeQualifier } : {}) },
				introspect: async () => ({}),
			});
		const make = (jwt: string | undefined, inner: string | undefined) =>
			new JwtVerifier({
				rules: { resource: RESOURCE, ...(jwt ? { scopeQualifier: jwt } : {}) },
				issuers: [issuerOf(as, 'test-as')],
				introspection: introspection(inner),
			});
		expect(() => make(QUALIFIER, undefined)).toThrow(/scope qualifier/);
		expect(() => make(undefined, QUALIFIER)).toThrow(/scope qualifier/);
		expect(() => make(QUALIFIER, 'https://other.example/')).toThrow(/scope qualifier/);
		expect(make(QUALIFIER, QUALIFIER).rules.scopeQualifier).toBe(QUALIFIER);
	});
});

describe('#3623: M3.3, a claim profile on signed tokens', () => {
	it('admits typ JWT only under a profile that lists it, ignoring ASCII case', async () => {
		const jwt = await as.issue({ header: { typ: 'JWT' }, claims: { scp: 'todo:read' } });
		const lower = await as.issue({ header: { typ: 'jwt' }, claims: { scp: 'todo:read' } });
		expect(outcome(await verifier().verify(jwt))).toEqual({ rule: 'typ', issuer: 'test-as' });
		const profiled = verifier({ tokenTypes: ['JWT'], scopeClaims: ['scope', 'scp'] });
		expect(outcome(await profiled.verify(jwt))).toBe('accepted');
		expect(outcome(await profiled.verify(lower))).toBe('accepted');
		expect(outcome(await profiled.verify(await as.issue()))).toEqual({
			rule: 'typ',
			issuer: 'test-as',
		});
	});

	it('compares a profile’s audience byte for byte, and keeps the resource in the credentials', async () => {
		const v = verifier({ audience: GUID });
		const accepted = await v.verify(await as.issue({ claims: { aud: [GUID] } }));
		expect(accepted.ok && accepted.credentials.resource).toBe(RESOURCE);
		for (const aud of [GUID.toUpperCase(), RESOURCE, [GUID, GUID], `${GUID} `]) {
			expect(outcome(await v.verify(await as.issue({ claims: { aud } }))), String(aud)).toEqual({
				rule: 'audience',
				issuer: 'test-as',
			});
		}
	});

	it('reads the token id and client id claims the profile names', async () => {
		const v = verifier({ tokenIdClaim: 'uti', clientIdClaim: 'appid' });
		const result = await v.verify(
			await as.issue({ claims: { jti: undefined, client_id: undefined, uti: 'u', appid: 'app' } })
		);
		expect(result.ok && result.credentials.clientId).toBe('app');
		expect(result.ok && Object.keys(result.credentials)).not.toContain('appid');
		// `client_id` is ignored under the profile, and the token id claim is under rule 7's limits.
		for (const claims of [
			{ uti: 'u', client_id: 'agent-1' },
			{ uti: '', appid: 'app' },
			{ uti: 'u\u0007', appid: 'app' },
			{ uti: 'u'.repeat(256), appid: 'app' },
		]) {
			const token = await as.issue({ claims: { jti: undefined, client_id: undefined, ...claims } });
			expect(outcome(await v.verify(token)), JSON.stringify(claims)).toEqual({
				rule: 'claims',
				issuer: 'test-as',
			});
		}
	});

	it('routes each token to its issuer’s own profile', async () => {
		const multi = new JwtVerifier({
			rules: { resource: RESOURCE },
			issuers: [issuerOf(as, 'default'), issuerOf(entra, 'entra', ENTRA)],
		});
		const standard = await multi.verify(await as.issue());
		expect(standard.ok && standard.credentials.clientId).toBe('agent-1');
		expect(outcome(await multi.verify(await as.issue({ header: { typ: 'JWT' } })))).toEqual({
			rule: 'typ',
			issuer: 'default',
		});
		const entraToken = await entra.issue({ header: { typ: 'JWT' }, claims: entraClaims() });
		const fromEntra = await multi.verify(entraToken);
		expect(fromEntra.ok && fromEntra.credentials).toMatchObject({
			issuer: ENTRA_ISSUER,
			clientId: 'entra-client',
			resource: RESOURCE,
			scopes: ['todo:read'],
		});
		expect(outcome(await multi.verify(await entra.issue({ claims: entraClaims() })))).toEqual({
			rule: 'typ',
			issuer: 'entra',
		});
	});

	it('guards against ID tokens whenever the profile admits JWT, at+jwt tokens included', async () => {
		const dual = verifier({ tokenTypes: ['at+jwt', 'JWT'] });
		expect(outcome(await dual.verify(await as.issue()))).toBe('accepted');
		for (const claims of [
			{ nonce: 'n-1' },
			{ at_hash: 'h' },
			{ c_hash: 'c' },
			{ nonce: null },
			{ scope: undefined },
		]) {
			const token = await as.issue({ claims });
			expect(outcome(await dual.verify(token)), JSON.stringify(claims)).toEqual({
				rule: 'claims',
				issuer: 'test-as',
			});
		}
		// Under the default profile those claims are ignored, as before.
		const plain = await verifier().verify(
			await as.issue({ claims: { nonce: 'n-1', scope: undefined } })
		);
		expect(plain.ok && plain.credentials.scopes).toEqual([]);
	});

	it('refuses a malformed scope claim of the profile’s, and ignores one it does not name', async () => {
		const v = verifier({ scopeClaims: ['scp', 'roles'] });
		for (const claims of [{ scp: ['todo:read'] }, { roles: 'todo:read' }, { roles: [1] }]) {
			expect(outcome(await v.verify(await as.issue({ claims }))), JSON.stringify(claims)).toEqual({
				rule: 'scope-malformed',
				issuer: 'test-as',
			});
		}
		const ignored = await v.verify(
			await as.issue({ claims: { scope: 'not  well formed', roles: [] } })
		);
		expect(ignored.ok && ignored.credentials.scopes).toEqual([]);
	});
});

describe('#3623: M3.2, the scope qualifier on verification', () => {
	it('strips it across the profile’s claims, then removes repeats and counts the limit', async () => {
		const v = new JwtVerifier({
			rules: { resource: RESOURCE, scopeQualifier: QUALIFIER, scopePrefix: 'todo', scopeLimit: 3 },
			issuers: [issuerOf(entra, 'entra', ENTRA)],
		});
		const claims = entraClaims({
			scp: `${QUALIFIER} ${QUALIFIER}todo:read todo:write ${QUALIFIER}other:ext`,
			roles: ['todo:write', `${QUALIFIER}todo:admin`],
		});
		const result = await v.verify(await entra.issue({ header: { typ: 'JWT' }, claims }));
		expect(result.ok && result.credentials.scopes).toEqual([
			'todo:read',
			'todo:write',
			'other:ext',
			'todo:admin',
		]);
		const over = entraClaims({ ...claims, roles: ['todo:admin', `${QUALIFIER}todo:delete`] });
		expect(
			outcome(await v.verify(await entra.issue({ header: { typ: 'JWT' }, claims: over })))
		).toEqual({ rule: 'scopes-too-many', issuer: 'entra' });
	});

	it('applies to introspection under the default profile', async () => {
		const introspection = createIntrospectionVerifier({
			issuer: as.issuer,
			rules: { resource: RESOURCE, scopeQualifier: QUALIFIER },
			introspect: async () => ({
				active: true,
				...as.claims(),
				scope: `${QUALIFIER}todo:read todo:write ${QUALIFIER}todo:read`,
				// Introspection takes no profile: these are not read.
				scp: `${QUALIFIER}todo:admin`,
				nonce: 'n-1',
			}),
		});
		const result = await introspection.verify('opaque', {});
		expect(result.ok && result.credentials.scopes).toEqual(['todo:read', 'todo:write']);
	});
});
