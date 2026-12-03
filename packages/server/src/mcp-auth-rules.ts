/**
 * @fileoverview Token rules that need no key and no network (`spec/authorization.md`, M3 rules 2,
 * 3 and 5 to 10, M3.2, M3.3 and M4), shared by AFD's JWT verifier and a host's introspection
 * verifier. Each rule is checked here explicitly, in the specification's order: no library
 * default is relied on.
 */

import {
	assertHttpsUrl,
	audienceAccepts,
	checkScopeQualifier,
	isScopeToken,
} from './mcp-auth-resource.js';

/** The rule a refused token or request broke (`spec/authorization.md`, M5). Logged, never sent. */
export type AuthRuleCode =
	| 'no-token'
	| 'token-location'
	| 'token-malformed'
	| 'unknown-issuer'
	| 'typ'
	| 'alg'
	| 'kid'
	| 'crit'
	| 'key-reference'
	| 'key'
	| 'signature'
	| 'issuer'
	| 'audience'
	| 'claims'
	| 'expired'
	| 'not-yet-valid'
	| 'lifetime'
	| 'scope-malformed'
	| 'scopes-too-many'
	| 'dpop-unsupported'
	| 'binding'
	| 'inactive'
	| 'unavailable';

/** Every rule code, in the specification's order. */
export const AUTH_RULE_CODES: readonly AuthRuleCode[] = Object.freeze([
	'no-token',
	'token-location',
	'token-malformed',
	'unknown-issuer',
	'typ',
	'alg',
	'kid',
	'crit',
	'key-reference',
	'key',
	'signature',
	'issuer',
	'audience',
	'claims',
	'expired',
	'not-yet-valid',
	'lifetime',
	'scope-malformed',
	'scopes-too-many',
	'dpop-unsupported',
	'binding',
	'inactive',
	'unavailable',
]);

/**
 * The verified claims of one request's access token (`spec/authorization.md`, M4): what a command
 * sees as `context.credentials` on a call the server verified. Never the token.
 */
export interface Credentials {
	/** `iss`: the issuer, exactly as configured. */
	readonly issuer: string;
	/** `sub`: the subject. */
	readonly subject: string;
	/**
	 * The OAuth client the token was issued to: the issuer's client id claim (`client_id` unless
	 * its claim profile names `azp` or `appid`).
	 */
	readonly clientId: string;
	/**
	 * The issuer's scope claims (`scope` unless its claim profile names others), parsed and joined
	 * (M3.2), the scope qualifier stripped: each scope once, in token order.
	 */
	readonly scopes: readonly string[];
	/** The server's configured resource, as configured (not the token's spelling of `aud`). */
	readonly resource: string;
	/** `exp`, in whole seconds since the epoch, rounded down. */
	readonly expiresAt: number;
	/** `iat`, in whole seconds since the epoch, rounded down. */
	readonly issuedAt: number;
	/** `auth_time`, in whole seconds since the epoch, rounded down, when present. */
	readonly authTime?: number;
	/** `acr`, when present. */
	readonly acr?: string;
	/** The TLS client certificate the token is bound to (RFC 8705 3.1), when it is bound. */
	readonly cnf?: { readonly 'x5t#S256': string };
}

/** The largest clock skew a verifier may allow, in seconds. */
export const MAX_CLOCK_SKEW_S = 300;
/** The default clock skew, in seconds. */
export const DEFAULT_CLOCK_SKEW_S = 60;
/** The default longest token lifetime (`exp - iat`), in seconds. */
export const DEFAULT_MAX_TOKEN_LIFETIME_S = 3600;
/** The default scope limit. */
export const DEFAULT_SCOPE_LIMIT = 64;
/**
 * The most Unicode code points a `jti`, `sub`, `client_id` or `acr` may hold, and the most
 * characters of a claim profile's `audience` or a scope qualifier.
 */
export const MAX_CLAIM_CHARS = 255;

/** What {@link createTokenRules} takes. */
export interface TokenRulesOptions {
	/** The resource: the only audience accepted, and the credentials' `resource`. */
	resource: string;
	/** The clock skew allowed on `exp`, `iat` and `nbf`, in seconds. Default 60, at most 300. */
	clockSkewS?: number;
	/** The longest `exp - iat` accepted, in seconds. Default 3600, at least 1. */
	maxTokenLifetimeS?: number;
	/** Count only scopes starting with `<prefix>:` against the limit. Default: every scope. */
	scopePrefix?: string;
	/** The most scopes a token may hold (under the prefix, when set). Default 64, at least 1. */
	scopeLimit?: number;
	/** Refuse every token that is not bound to the TLS client certificate. Default `false`. */
	requireBoundTokens?: boolean;
	/**
	 * Stripped from the start of each scope token before repeats are removed and the limit counted
	 * (M3.2): a token equal to it alone is dropped, and bare tokens are read as they are. 1 to 255
	 * characters, each `%x21 / %x23-5B / %x5D-7E`. Default: none. The protected resource publishes
	 * scopes with the same qualifier.
	 */
	scopeQualifier?: string;
}

/** The rules a verified token's claims must pass (M3 rules 6 to 10), checked and frozen. */
export interface TokenRules {
	readonly resource: string;
	readonly clockSkewS: number;
	readonly maxTokenLifetimeS: number;
	readonly scopePrefix: string | undefined;
	readonly scopeLimit: number;
	readonly requireBoundTokens: boolean;
	/** The scope qualifier stripped on verification; absent when none is configured. */
	readonly scopeQualifier?: string;
}

function wholeNumber(what: string, value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`[AFD] ${what} must be a whole number from ${min} to ${max}`);
	}
	return value;
}

/**
 * The claim rules for tokens whose audience is `options.resource`.
 *
 * @throws Error when the resource is not an absolute `https` URL without user information, query
 *   or fragment, the skew is over 300 seconds, the lifetime or limit is under 1, the prefix is
 *   not a scope token, or the scope qualifier is not 1 to 255 scope token characters
 */
export function createTokenRules(options: TokenRulesOptions): TokenRules {
	assertHttpsUrl('resource', options.resource);
	const prefix = options.scopePrefix;
	if (prefix !== undefined && !isScopeToken(prefix)) {
		throw new Error(`[AFD] scope prefix ${JSON.stringify(prefix)} is not an OAuth scope token`);
	}
	const qualifier = checkScopeQualifier(options.scopeQualifier);
	return Object.freeze({
		resource: options.resource,
		clockSkewS: wholeNumber(
			'clockSkewS',
			options.clockSkewS ?? DEFAULT_CLOCK_SKEW_S,
			0,
			MAX_CLOCK_SKEW_S
		),
		maxTokenLifetimeS: wholeNumber(
			'maxTokenLifetimeS',
			options.maxTokenLifetimeS ?? DEFAULT_MAX_TOKEN_LIFETIME_S,
			1
		),
		scopePrefix: prefix,
		scopeLimit: wholeNumber('scopeLimit', options.scopeLimit ?? DEFAULT_SCOPE_LIMIT, 1),
		requireBoundTokens: options.requireBoundTokens === true,
		...(qualifier !== undefined ? { scopeQualifier: qualifier } : {}),
	});
}

/** A JWS header `typ` family a {@link ClaimProfile} admits (M3 rule 2). */
export type TokenType = 'at+jwt' | 'JWT';
/** The claim holding an access token's id (M3 rule 7). */
export type TokenIdClaim = 'jti' | 'uti';
/** The claim holding the OAuth client's id (M3 rule 7, M4 `clientId`). */
export type ClientIdClaim = 'client_id' | 'azp' | 'appid';
/** A claim holding granted scopes (M3 rule 9, M3.2): `scope` and `scp` strings, `roles` an array. */
export type ScopeClaim = 'scope' | 'scp' | 'roles';

const TOKEN_TYPES: readonly TokenType[] = ['at+jwt', 'JWT'];
const TOKEN_ID_CLAIMS: readonly TokenIdClaim[] = ['jti', 'uti'];
const CLIENT_ID_CLAIMS: readonly ClientIdClaim[] = ['client_id', 'azp', 'appid'];
const SCOPE_CLAIMS: readonly ScopeClaim[] = ['scope', 'scp', 'roles'];
const DEFAULT_TOKEN_TYPES: readonly TokenType[] = Object.freeze(['at+jwt']);
const DEFAULT_SCOPE_CLAIMS: readonly ScopeClaim[] = Object.freeze(['scope']);

/** What {@link createClaimProfile} takes; every setting left out is RFC 9068's rule. */
export interface ClaimProfileOptions {
	/** The header `typ` families admitted; a non-empty set. Default `['at+jwt']`. */
	tokenTypes?: readonly TokenType[];
	/**
	 * The one `aud` accepted, compared byte for byte (no URL comparison), instead of the resource
	 * by M3.1; `credentials.resource` stays the resource. 1 to 255 characters in `%x21-7E`.
	 * Default: none.
	 */
	audience?: string;
	/** The token id claim. Default `'jti'`. */
	tokenIdClaim?: TokenIdClaim;
	/** The client id claim, also `credentials.clientId`. Default `'client_id'`. */
	clientIdClaim?: ClientIdClaim;
	/** The scope claims, read and joined in this order; a non-empty set. Default `['scope']`. */
	scopeClaims?: readonly ScopeClaim[];
}

/**
 * The claim rules of one JWT issuer (`spec/authorization.md`, M3.3), checked and frozen: what
 * replaces RFC 9068's `typ`, audience, token id, client id and scope claim rules for its tokens.
 * Introspection takes none.
 */
export interface ClaimProfile {
	readonly tokenTypes: readonly TokenType[];
	readonly audience: string | undefined;
	readonly tokenIdClaim: TokenIdClaim;
	readonly clientIdClaim: ClientIdClaim;
	readonly scopeClaims: readonly ScopeClaim[];
}

/** Profiles {@link createClaimProfile} built, so a rule function need not check them again. */
const checkedProfiles = new WeakSet<ClaimProfile>();

/** A non-empty set of `allowed` values, in the order given, or an error naming `setting`. */
function profileSet<T extends string>(
	setting: string,
	value: readonly T[] | undefined,
	allowed: readonly T[],
	fallback: readonly T[]
): readonly T[] {
	if (value === undefined) return fallback;
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`[AFD] claim profile ${setting} must be a non-empty list`);
	}
	const kept: T[] = [];
	for (const entry of value as readonly T[]) {
		if (!allowed.includes(entry)) {
			throw new Error(
				`[AFD] claim profile ${setting} lists ${JSON.stringify(entry)}; expected one of ${allowed.map((name) => JSON.stringify(name)).join(', ')}`
			);
		}
		if (kept.includes(entry)) {
			throw new Error(
				`[AFD] claim profile ${setting} lists ${JSON.stringify(entry)} more than once`
			);
		}
		kept.push(entry);
	}
	return Object.freeze(kept);
}

/** One of `allowed`, or an error naming `setting`. */
function profileClaim<T extends string>(
	setting: string,
	value: T | undefined,
	allowed: readonly T[]
): T {
	if (value === undefined) return allowed[0] as T;
	if (!allowed.includes(value)) {
		throw new Error(
			`[AFD] claim profile ${setting} is ${JSON.stringify(value)}; expected one of ${allowed.map((name) => JSON.stringify(name)).join(', ')}`
		);
	}
	return value;
}

/** A profile's `audience`: 1 to {@link MAX_CLAIM_CHARS} characters in `%x21-7E`. */
const PROFILE_AUDIENCE = /^[\x21-\x7E]{1,255}$/;

/**
 * A JWT issuer's claim profile (`spec/authorization.md`, M3.3). Every setting left out is RFC
 * 9068's rule, so `createClaimProfile()` verifies exactly as an issuer without a profile.
 *
 * @throws Error naming the setting for an empty set, a value not listed, a repeat, or an
 *   `audience` that is not 1 to 255 characters in `%x21-7E`
 */
export function createClaimProfile(options: ClaimProfileOptions = {}): ClaimProfile {
	if (checkedProfiles.has(options as ClaimProfile)) return options as ClaimProfile;
	const given: unknown = options;
	if (!isRecord(given)) throw new Error('[AFD] a claim profile must be an object');
	const { audience } = options;
	if (
		audience !== undefined &&
		(typeof audience !== 'string' || !PROFILE_AUDIENCE.test(audience))
	) {
		throw new Error(
			`[AFD] claim profile audience ${JSON.stringify(audience)} must be 1 to ${MAX_CLAIM_CHARS} visible ASCII characters`
		);
	}
	const profile: ClaimProfile = Object.freeze({
		tokenTypes: profileSet('tokenTypes', options.tokenTypes, TOKEN_TYPES, DEFAULT_TOKEN_TYPES),
		audience,
		tokenIdClaim: profileClaim('tokenIdClaim', options.tokenIdClaim, TOKEN_ID_CLAIMS),
		clientIdClaim: profileClaim('clientIdClaim', options.clientIdClaim, CLIENT_ID_CLAIMS),
		scopeClaims: profileSet('scopeClaims', options.scopeClaims, SCOPE_CLAIMS, DEFAULT_SCOPE_CLAIMS),
	});
	checkedProfiles.add(profile);
	return profile;
}

/** RFC 9068's rules: the profile of an issuer configured without one. */
export const DEFAULT_CLAIM_PROFILE: ClaimProfile = createClaimProfile();

/** A rule's outcome: a value, or the code of the rule that refused. */
export type RuleResult<T> = { ok: true; value: T } | { ok: false; rule: AuthRuleCode };

const pass = <T>(value: T): RuleResult<T> => ({ ok: true, value });
const refuse = <T = never>(rule: AuthRuleCode): RuleResult<T> => ({ ok: false, rule });

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Add one scope token to `scopes` (M3.2): `qualifier` stripped from its start when it has one, a
 * token equal to `qualifier` alone dropped, and a repeat kept once at its first place.
 */
function addScope(scopes: string[], token: string, qualifier: string | undefined): void {
	const bare =
		qualifier !== undefined && token.startsWith(qualifier) ? token.slice(qualifier.length) : token;
	if (bare !== '' && !scopes.includes(bare)) scopes.push(bare);
}

/**
 * Read one scope claim into `scopes` (M3.2; `undefined` when absent): `scope` and `scp` are
 * scope tokens separated by single spaces, `roles` an array of scope tokens. Whether the claim
 * was well formed.
 */
function readScopeClaim(
	claim: ScopeClaim,
	value: unknown,
	qualifier: string | undefined,
	scopes: string[]
): boolean {
	if (value === undefined) return true;
	let tokens: readonly unknown[];
	if (claim === 'roles') {
		if (!Array.isArray(value)) return false;
		tokens = value;
	} else {
		if (typeof value !== 'string') return false;
		tokens = value === '' ? [] : value.split(' ');
	}
	for (const token of tokens) {
		if (!isScopeToken(token)) return false;
		addScope(scopes, token, qualifier);
	}
	return true;
}

/** `scopes` unless more than `limit` of them (those under `<prefix>:`, when given) are held. */
function withinLimit(
	scopes: string[],
	prefix: string | undefined,
	limit: number
): RuleResult<string[]> {
	const counted =
		prefix === undefined
			? scopes.length
			: scopes.filter((held) => held.startsWith(`${prefix}:`)).length;
	return counted > limit ? refuse('scopes-too-many') : pass(scopes);
}

/**
 * A `scope` claim parsed (`spec/authorization.md`, M3.2; `undefined` when absent): scope tokens
 * separated by single spaces, each kept once at its first place. An empty string or no claim
 * grants no scope. With a `qualifier`, a token starting with it is read as the rest and a token
 * equal to it alone is dropped. Only scopes starting with `<prefix>:` count against `limit` when
 * a prefix is given, after the qualifier is stripped and repeats removed. Refused with
 * `scope-malformed` or `scopes-too-many`.
 */
export function parseScopeClaim(
	scope: unknown,
	prefix: string | undefined,
	limit: number,
	qualifier?: string
): RuleResult<string[]> {
	const scopes: string[] = [];
	if (!readScopeClaim('scope', scope, qualifier, scopes)) return refuse('scope-malformed');
	return withinLimit(scopes, prefix, limit);
}

/** The JWS algorithms AFD's verifier can check. `none` and `HS*` are always refused. */
export type SigningAlgorithm =
	| 'RS256'
	| 'RS384'
	| 'RS512'
	| 'PS256'
	| 'PS384'
	| 'PS512'
	| 'ES256'
	| 'ES384'
	| 'EdDSA';

/** Every {@link SigningAlgorithm}. */
export const SIGNING_ALGORITHMS: readonly SigningAlgorithm[] = Object.freeze([
	'RS256',
	'RS384',
	'RS512',
	'PS256',
	'PS384',
	'PS512',
	'ES256',
	'ES384',
	'EdDSA',
]);

/** The header `typ` values each token type admits, in lower case (M3 rule 2). */
const TYP: Record<TokenType, readonly string[]> = {
	'at+jwt': ['at+jwt', 'application/at+jwt'],
	JWT: ['jwt'],
};
const KEY_REFERENCES = ['jku', 'x5u', 'x5c', 'jwk'];

/**
 * Rule 2 on a decoded JWS header, against the issuer's algorithm list and claim profile (default
 * RFC 9068's): `typ` admitted by the profile's `tokenTypes` (ignoring ASCII case), then `alg`,
 * `kid`, `crit` and the key references, the first broken rule refusing. `none` and every `HS*`
 * algorithm are refused whatever the list says.
 *
 * @throws Error when `profile` is not a valid claim profile
 */
export function checkJwsHeader(
	header: unknown,
	algorithms: readonly string[],
	profile?: ClaimProfile | ClaimProfileOptions
): RuleResult<void> {
	const { tokenTypes } =
		profile === undefined ? DEFAULT_CLAIM_PROFILE : createClaimProfile(profile);
	if (!isRecord(header)) return refuse('typ');
	const { typ, alg, kid } = header;
	if (
		typeof typ !== 'string' ||
		!tokenTypes.some((type) => TYP[type].includes(asciiLowerCase(typ)))
	) {
		return refuse('typ');
	}
	if (
		typeof alg !== 'string' ||
		alg === 'none' ||
		alg.startsWith('HS') ||
		!algorithms.includes(alg)
	) {
		return refuse('alg');
	}
	if (typeof kid !== 'string' || kid === '') return refuse('kid');
	if (Object.hasOwn(header, 'crit')) return refuse('crit');
	if (KEY_REFERENCES.some((member) => Object.hasOwn(header, member))) {
		return refuse('key-reference');
	}
	return pass(undefined);
}

/** The `kty`, and `crv` when it matters, each algorithm needs (RFC 7518 3.4, RFC 8037 3.1). */
function keyFits(alg: string, kty: unknown, crv: unknown): boolean {
	switch (alg) {
		case 'RS256':
		case 'RS384':
		case 'RS512':
		case 'PS256':
		case 'PS384':
		case 'PS512':
			return kty === 'RSA';
		case 'ES256':
			return kty === 'EC' && crv === 'P-256';
		case 'ES384':
			return kty === 'EC' && crv === 'P-384';
		case 'ES512':
			return kty === 'EC' && crv === 'P-521';
		case 'EdDSA':
			return kty === 'OKP' && (crv === 'Ed25519' || crv === 'Ed448');
		default:
			return false;
	}
}

/**
 * Rule 3 on a header that passed rule 2 and the issuer's key with its `kid` (`undefined` for
 * none): the key's `kid` is the header's; its `kty` is the `alg`'s family; its `alg`, when
 * present, is the header's; its `use`, when present, is `sig`; its `key_ops`, when present,
 * contain `verify`. Refused with `key`.
 */
export function checkKeyFit(header: unknown, key: unknown): RuleResult<void> {
	if (!isRecord(header) || !isRecord(key)) return refuse('key');
	const { alg, kid } = header;
	if (typeof alg !== 'string' || typeof kid !== 'string' || key.kid !== kid) return refuse('key');
	if (!keyFits(alg, key.kty, key.crv)) return refuse('key');
	if (Object.hasOwn(key, 'alg') && key.alg !== alg) return refuse('key');
	if (Object.hasOwn(key, 'use') && key.use !== 'sig') return refuse('key');
	if (Object.hasOwn(key, 'key_ops')) {
		const ops = key.key_ops;
		if (!Array.isArray(ops) || !ops.includes('verify')) return refuse('key');
	}
	return pass(undefined);
}

/** `text` with only ASCII letters folded to lower case, as `typ` compares (RFC 7515 4.1.9). */
function asciiLowerCase(text: string): string {
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

const CONTROL = /\p{Cc}/u;

/** A string claim of rule 7: non-empty, at most 255 code points, no control character. */
function claimText(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value !== '' &&
		[...value].length <= MAX_CLAIM_CHARS &&
		!CONTROL.test(value)
	);
}

const isTime = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value);

/** Redacted debug output (M4): every field but `issuer` and `expiresAt` prints `[redacted]`. */
function inspectRedacted(this: Credentials): string {
	const fields = this as unknown as Record<string, unknown>;
	const shown = Object.keys(fields).map((key) =>
		key === 'issuer' || key === 'expiresAt'
			? `${key}: ${JSON.stringify(fields[key])}`
			: `${key}: '[redacted]'`
	);
	return `Credentials { ${shown.join(', ')} }`;
}

/**
 * `fields` as credentials whose Node.js debug form (`util.inspect`, `console.log`) redacts every
 * field but `issuer` and `expiresAt` (M4). JSON keeps every field.
 */
export function withRedactedInspect(fields: Credentials): Credentials {
	Object.defineProperty(fields, Symbol.for('nodejs.util.inspect.custom'), {
		value: inspectRedacted,
		enumerable: false,
	});
	return fields;
}

/** Whether `aud` is `audience`, or an array of exactly that one string, byte for byte (M3.3). */
function profileAudienceAccepts(aud: unknown, audience: string): boolean {
	if (typeof aud === 'string') return aud === audience;
	return Array.isArray(aud) && aud.length === 1 && aud[0] === audience;
}

/** Claims an OpenID Connect ID token may carry and an access token never does (M3 rule 7). */
const ID_TOKEN_CLAIMS = ['nonce', 'at_hash', 'c_hash'];

/**
 * Rules 5 to 10 on a token's claims after its signature (or on an introspection response), at
 * `now` (whole seconds since the epoch), for `issuer` (its exact configured string) under
 * `rules` and the issuer's claim `profile` (default RFC 9068's). `certificate` is the SHA-256
 * thumbprint (unpadded base64url) of the request's TLS client certificate, `undefined` for none.
 *
 * A profile's `audience` replaces M3.1's comparison with the resource by a byte-equal one, while
 * `credentials.resource` stays `rules.resource`. Its `tokenIdClaim` and `clientIdClaim` are
 * required in place of `jti` and `client_id`, and its `scopeClaims` read in order. When its
 * `tokenTypes` admit `JWT`, rule 7 also needs one of the scope claims present and refuses
 * `nonce`, `at_hash` and `c_hash`.
 *
 * Rule 10 also refuses a `cnf` that is not an object, and one holding a confirmation method
 * other than `x5t#S256` (`jkt` is `dpop-unsupported`, anything else `binding`).
 *
 * @throws Error when `profile` is not a valid claim profile
 */
export function checkClaims(
	claims: Record<string, unknown>,
	issuer: string,
	rules: TokenRules,
	now: number,
	certificate?: string,
	profile?: ClaimProfile | ClaimProfileOptions
): RuleResult<Credentials> {
	const claimProfile = profile === undefined ? DEFAULT_CLAIM_PROFILE : createClaimProfile(profile);
	// 5. Issuer.
	if (claims.iss !== issuer) return refuse('issuer');
	// 6. Audience: never optional.
	const audience = claimProfile.audience;
	if (
		audience === undefined
			? !audienceAccepts(claims.aud, rules.resource)
			: !profileAudienceAccepts(claims.aud, audience)
	) {
		return refuse('audience');
	}
	// 7. Required claims.
	const { exp, iat, nbf, auth_time: authTime, acr, sub } = claims;
	const tokenId = claims[claimProfile.tokenIdClaim];
	const clientId = claims[claimProfile.clientIdClaim];
	if (!isTime(exp) || !isTime(iat)) return refuse('claims');
	if (!claimText(tokenId) || !claimText(sub) || !claimText(clientId)) return refuse('claims');
	if (Object.hasOwn(claims, 'nbf') && !isTime(nbf)) return refuse('claims');
	if (Object.hasOwn(claims, 'auth_time') && !isTime(authTime)) return refuse('claims');
	if (Object.hasOwn(claims, 'acr') && !claimText(acr)) return refuse('claims');
	if (claimProfile.tokenTypes.includes('JWT')) {
		// A token typed `JWT` may be an OpenID Connect ID token: an access token names its scopes
		// and carries none of an ID token's login claims.
		if (!claimProfile.scopeClaims.some((claim) => Object.hasOwn(claims, claim))) {
			return refuse('claims');
		}
		if (ID_TOKEN_CLAIMS.some((claim) => Object.hasOwn(claims, claim))) return refuse('claims');
	}
	// 8. Time.
	const skew = rules.clockSkewS;
	if (now >= exp + skew) return refuse('expired');
	if (iat > now + skew || (isTime(nbf) && nbf > now + skew)) return refuse('not-yet-valid');
	// A token that expires before it was issued has no lifetime at all.
	if (exp < iat || exp - iat > rules.maxTokenLifetimeS) return refuse('lifetime');
	// 9. Scopes, from each scope claim in the profile's order.
	const held: string[] = [];
	for (const claim of claimProfile.scopeClaims) {
		if (!readScopeClaim(claim, claims[claim], rules.scopeQualifier, held)) {
			return refuse('scope-malformed');
		}
	}
	const scopes = withinLimit(held, rules.scopePrefix, rules.scopeLimit);
	if (!scopes.ok) return scopes;
	// 10. Binding.
	let thumbprint: string | undefined;
	if (Object.hasOwn(claims, 'cnf')) {
		const cnf = claims.cnf;
		if (!isRecord(cnf)) return refuse('binding');
		if (Object.hasOwn(cnf, 'jkt')) return refuse('dpop-unsupported');
		if (Object.keys(cnf).some((method) => method !== 'x5t#S256')) return refuse('binding');
		if (Object.hasOwn(cnf, 'x5t#S256')) {
			const bound = cnf['x5t#S256'];
			if (typeof bound !== 'string' || certificate === undefined || bound !== certificate) {
				return refuse('binding');
			}
			thumbprint = bound;
		}
	}
	if (thumbprint === undefined && rules.requireBoundTokens) return refuse('binding');
	return pass(
		withRedactedInspect({
			issuer,
			subject: sub,
			clientId,
			scopes: scopes.value,
			resource: rules.resource,
			expiresAt: Math.floor(exp),
			issuedAt: Math.floor(iat),
			...(isTime(authTime) ? { authTime: Math.floor(authTime) } : {}),
			...(typeof acr === 'string' ? { acr } : {}),
			...(thumbprint !== undefined ? { cnf: { 'x5t#S256': thumbprint } } : {}),
		})
	);
}

const INTROSPECTION_REQUIRED = ['exp', 'iat', 'iss', 'aud', 'sub', 'client_id'];

/**
 * An RFC 7662 introspection response for the one issuer configured for introspection
 * (`spec/authorization.md`, M3, "Introspection"): `active` must be `true` (else `inactive`), and
 * `exp`, `iat`, `iss`, `aud`, `sub` and `client_id` must be present (else `claims`); rules 5 to
 * 10 ({@link checkClaims}) then apply to it under the default claim profile, `jti` among rule 7's
 * claims and `rules.scopeQualifier`, when set, stripped from its `scope`.
 */
export function checkIntrospection(
	response: unknown,
	issuer: string,
	rules: TokenRules,
	now: number,
	certificate?: string
): RuleResult<Credentials> {
	if (!isRecord(response) || response.active !== true) return refuse('inactive');
	if (INTROSPECTION_REQUIRED.some((field) => !Object.hasOwn(response, field))) {
		return refuse('claims');
	}
	return checkClaims(response, issuer, rules, now, certificate);
}
