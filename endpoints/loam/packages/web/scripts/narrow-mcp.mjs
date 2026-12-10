/**
 * narrowMcpClient: a Vite plugin that keeps unused browser-side MCP SDK paths out of Loam's `mount`
 * and `apps` chunks, mirroring `narrow-zod.mjs`. It changes no behavior Loam uses, fails the build
 * if `@modelcontextprotocol/client` changes shape, and fails closed if an excluded path is ever
 * called at run time:
 *
 * - `shimsBrowser.mjs` eagerly imports `@cfworker/json-schema` (`CfWorkerJsonSchemaValidator`) as
 *   `DefaultJsonSchemaValidator`, even though Loam's `mount.ts` always sets `rawToolsList: true`,
 *   which passes `NOOP_JSON_SCHEMA_VALIDATOR` to `Client`.
 * - `src-*.mjs` imports `z.toJSONSchema` for a Zod < 4.2 fallback, pulling `to-json-schema.js` and
 *   `json-schema-processors.js` into the shared `schemas` chunk (`appsMinified`).
 * - `index.mjs` and `public-*.mjs` pull OAuth 2.1 client discovery, dynamic registration, DPoP and
 *   PKCE (`auth.ts`, `authErrors.ts`, `dpop.ts`, `pkce-challenge`) into `StreamableHTTPClientTransport`.
 *   Loam's same-origin mount transport (`mount.ts`) never passes an `authProvider` and handles HTTP
 *   401/403 directly as `MOUNT_UNAUTHORIZED`.
 */

const SHIMS_BROWSER =
	/[\\/]@modelcontextprotocol[\\/]client[\\/]dist[\\/]shimsBrowser\.mjs(\?.*)?$/;
const SHIMS_IMPORT =
	/import \{ [A-Za-z_$][\w$]* as CfWorkerJsonSchemaValidator \} from "\.\/cfWorkerProvider-[^"]+\.mjs";/;

const CORE_CHUNK = /[\\/]@modelcontextprotocol[\\/]client[\\/]dist[\\/]src-[^\\/]+\.mjs(\?.*)?$/;

const PUBLIC_CHUNK =
	/[\\/]@modelcontextprotocol[\\/]client[\\/]dist[\\/]public-[^\\/]+\.mjs(\?.*)?$/;
const PKCE_IMPORT = /import pkceChallenge from "pkce-challenge";\r?\n/;

const CORE_AUTH_CHUNK =
	/[\\/]@modelcontextprotocol[\\/]core[\\/]dist[\\/]auth-[^\\/]+\.mjs(\?.*)?$/;

const CLIENT_INDEX = /[\\/]@modelcontextprotocol[\\/]client[\\/]dist[\\/]index\.mjs(\?.*)?$/;
const STREAMABLE_OAUTH_CTOR =
	/if \(isOAuthClientProvider\(opts\?\.authProvider\)\) \{\s*this\._oauthProvider = opts\.authProvider;\s*this\._authProvider = adaptOAuthProvider\(opts\.authProvider, \{ skipIssuerMetadataValidation: opts\.skipIssuerMetadataValidation \}\);\s*if \(opts\.authProvider\.dpop\) this\._fetch = withDpopFromProvider\(opts\.authProvider\)\(opts\.fetch \?\? fetch\);\s*\} else this\._authProvider = opts\?\.authProvider;/;
const STEP_UP_INNER =
	/async _stepUpAuthorizeInner\(challenge, stepUpRetries\) \{[\s\S]*?return auth\(this\._oauthProvider, \{[\s\S]*?\}\);\s*\}/;
const FINISH_AUTH =
	/async finishAuth\(codeOrParams, iss\) \{\s*if \(!this\._oauthProvider\) throw new UnauthorizedError\("finishAuth requires an OAuthClientProvider"\);[\s\S]*?throw new UnauthorizedError\("Failed to authorize"\);\s*\}/g;
const AUTH_401_BLOCK =
	/if \(response\.status === 401 && this\._authProvider\) \{[\s\S]*?throw markAuthSeamEscape\(new UnauthorizedError\(\)\);\s*\}/g;
const AUTH_403_STEPUP =
	/if \(response\.status === 403\) \{\s*const \{ resourceMetadataUrl, scope, error, errorDescription \} = extractWWWAuthenticateParams\(response\);\s*if \(error === "insufficient_scope"\) \{[\s\S]*?return this\._(?:startOrAuthSse|send)\([\s\S]*?stepUpRetries \+ 1\);\s*\}\s*\}/g;

export function narrowShimsBrowser(source) {
	if (!SHIMS_IMPORT.test(source)) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client shimsBrowser.mjs changed; review scripts/narrow-mcp.mjs'
		);
	}
	return source.replace(
		SHIMS_IMPORT,
		'class CfWorkerJsonSchemaValidator { constructor() { throw new Error("narrow-mcp: DefaultJsonSchemaValidator is disabled in Loam web; pass jsonSchemaValidator or rawToolsList: true"); } }'
	);
}

export function narrowMcpToJsonSchema(source) {
	const callPattern = /\bz\.toJSONSchema\(schema,/g;
	if (!callPattern.test(source)) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client src chunk no longer calls z.toJSONSchema(schema, ...); review scripts/narrow-mcp.mjs'
		);
	}
	return source.replace(
		callPattern,
		'(() => { throw new Error("narrow-mcp: z.toJSONSchema is disabled in Loam web"); })(schema,'
	);
}

export function narrowMcpPublicOAuth(source) {
	const authErrorsStart = source.indexOf('//#region src/client/authErrors.ts');
	const authStart = source.indexOf('//#region src/client/auth.ts');
	const cacheStart = source.indexOf('//#region src/client/responseCache.ts');
	if (
		authErrorsStart === -1 ||
		authStart === -1 ||
		cacheStart === -1 ||
		!(authErrorsStart < authStart && authStart < cacheStart)
	) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client public chunk region layout changed; review scripts/narrow-mcp.mjs'
		);
	}
	if (!PKCE_IMPORT.test(source)) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client public chunk pkce-challenge import changed; review scripts/narrow-mcp.mjs'
		);
	}
	const authSlice = source.slice(authErrorsStart, cacheStart);
	const exportIdx = source.lastIndexOf('\nexport {');
	if (exportIdx === -1) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client public chunk export statement changed; review scripts/narrow-mcp.mjs'
		);
	}
	const exportStmt = source.slice(exportIdx);
	const exportedLocals = [
		...exportStmt.matchAll(/\b([A-Za-z_$][\w$]*)\s+as\s+[A-Za-z_$][\w$]*/g),
	].map((m) => m[1]);
	const stubs = [
		'class UnauthorizedError extends Error { constructor(message) { super(message ?? "Unauthorized"); this.name = "UnauthorizedError"; } }',
	];
	for (const name of new Set(exportedLocals)) {
		if (name === 'UnauthorizedError') continue;
		if (
			new RegExp(`(?:^|\\n)(?:var|let|const|function|class|async function)\\s+${name}\\b`).test(
				authSlice
			)
		) {
			if (name.endsWith('Error')) {
				stubs.push(
					`class ${name} extends Error { constructor(message) { super(typeof message === "string" ? message : "narrow-mcp: OAuth is disabled in Loam web"); this.name = ${JSON.stringify(name)}; } }`
				);
			} else {
				stubs.push(
					`function ${name}() { throw new Error("narrow-mcp: OAuth helper ${name} is disabled in Loam web"); }`
				);
			}
		}
	}
	let header = source.slice(0, authErrorsStart).replace(PKCE_IMPORT, '');
	const tail = `${stubs.join('\n')}\n${source.slice(cacheStart)}`;
	// Prune imports from `./src-*.mjs` that were only referenced inside the removed OAuth regions.
	header = header.replace(
		/import \{([^}]+)\} from ("\.\/src-[^"]+\.mjs");/,
		(_full, specifiers, fromSpec) => {
			const kept = specifiers
				.split(',')
				.map((s) => s.trim())
				.filter((entry) => {
					if (!entry) return false;
					const parts = entry.split(/\s+as\s+/);
					const local = parts[parts.length - 1];
					return new RegExp(`\\b${local}\\b`).test(tail);
				});
			return kept.length > 0 ? `import { ${kept.join(', ')} } from ${fromSpec};` : '';
		}
	);
	return `${header}${tail}`;
}

export function narrowMcpOAuth(source) {
	if (!STREAMABLE_OAUTH_CTOR.test(source)) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client index.mjs StreamableHTTPClientTransport authProvider branch changed; review scripts/narrow-mcp.mjs'
		);
	}
	if (!STEP_UP_INNER.test(source)) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client index.mjs _stepUpAuthorizeInner changed; review scripts/narrow-mcp.mjs'
		);
	}
	const countFinish = (source.match(FINISH_AUTH) || []).length;
	if (countFinish < 1) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/client index.mjs finishAuth changed; review scripts/narrow-mcp.mjs'
		);
	}
	const count401 = (source.match(AUTH_401_BLOCK) || []).length;
	const count403 = (source.match(AUTH_403_STEPUP) || []).length;
	if (count401 < 2 || count403 < 2) {
		throw new Error(
			`narrow-mcp: @modelcontextprotocol/client index.mjs 401/403 OAuth blocks changed (found ${count401}/401, ${count403}/403); review scripts/narrow-mcp.mjs`
		);
	}
	return source
		.replace(
			STREAMABLE_OAUTH_CTOR,
			'if (opts?.authProvider) throw new Error("narrow-mcp: authProvider is disabled in Loam web mount transport");'
		)
		.replace(
			STEP_UP_INNER,
			'async _stepUpAuthorizeInner() { throw new Error("narrow-mcp: OAuth step-up is disabled in Loam web mount transport"); }'
		)
		.replace(
			FINISH_AUTH,
			'async finishAuth() { throw new Error("narrow-mcp: finishAuth is disabled in Loam web mount transport"); }'
		)
		.replace(AUTH_401_BLOCK, '')
		.replace(AUTH_403_STEPUP, '');
}

export function narrowMcpCoreAuth(source) {
	const exportIdx = source.lastIndexOf('\nexport {');
	if (exportIdx === -1 || !source.includes('OAuthTokensSchema')) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/core auth chunk changed; review scripts/narrow-mcp.mjs'
		);
	}
	const exportStmt = source.slice(exportIdx + 1);
	const pairs = [...exportStmt.matchAll(/\b([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g)];
	if (pairs.length === 0) {
		throw new Error(
			'narrow-mcp: @modelcontextprotocol/core auth chunk exports changed; review scripts/narrow-mcp.mjs'
		);
	}
	const stub =
		'const __disabled = { parse() { throw new Error("narrow-mcp: OAuth schema is disabled in Loam web"); }, safeParse() { throw new Error("narrow-mcp: OAuth schema is disabled in Loam web"); } };';
	const exports = pairs.map(([, , alias]) => `__disabled as ${alias}`).join(', ');
	return `${stub}\nexport { ${exports} };\n`;
}

export function narrowMcpClient() {
	return {
		name: 'loam-narrow-mcp-client',
		enforce: 'pre',
		transform(code, id) {
			if (SHIMS_BROWSER.test(id)) return { code: narrowShimsBrowser(code), map: null };
			if (CORE_CHUNK.test(id)) return { code: narrowMcpToJsonSchema(code), map: null };
			if (PUBLIC_CHUNK.test(id)) return { code: narrowMcpPublicOAuth(code), map: null };
			if (CORE_AUTH_CHUNK.test(id)) return { code: narrowMcpCoreAuth(code), map: null };
			if (CLIENT_INDEX.test(id)) return { code: narrowMcpOAuth(code), map: null };
			return null;
		},
	};
}
