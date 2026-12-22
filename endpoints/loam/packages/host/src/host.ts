/**
 * @fileoverview `createLoamHost` (phase 6 specification, 3.1): one Node process on Hono 4.13 through
 * `@hono/node-server` 2.1's request listener, with `node:https` when the server terminates TLS. The
 * development profile binds its sockets before its configuration exists (5.1), so the host serves on
 * servers it creates or is handed, rather than through `serve`, which binds as it creates. One process per
 * data directory, one deployment per process. It serves the written shell and, on the sandbox's origin, its
 * `sandbox/`; in a `provider` deployment, the provider at `<base><identity.path>` (3.7, step 3), and the server
 * kernel with AFD's MCP handler at `<base>mcp`, RFC 9728's metadata and A2's root metadata (3.6, step 4), the
 * trust-record transport (6.2, step 5), the hosted relay (section 8, step 6) and each `HostModule` at
 * `<base>api/<name>/*` (phase 5's 10.2.1, step 17). In a `local` deployment those paths answer 404 (3.3).
 */

import { constants as fsConstants, readFileSync } from 'node:fs';
import { open as openFile, readFile as readFileAsync } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { getRequestListener, type HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { MountAccess } from '@lushly-dev/loam-deployment';
import {
	readServerConfig,
	type ServerConfigV1,
	type ServerLimitsV1,
	splitListen,
} from '@lushly-dev/loam-manifest/server';
import { Hono } from 'hono';
import { type BackupSchedule, startBackups } from './backup.js';
import { unlessClosing } from './body.js';
import { checkHost, copilotProvidersOf } from './check.js';
import { ensureDataDirectory, writeSite } from './data.js';
import type { DiscoveryRoutes } from './discovery.js';
import { HostError, type HostFinding } from './errors.js';
import { authorityOf, gate, type NodeListener, originAllowed } from './gate.js';
import {
	commonHeaders,
	copilotFramePolicy,
	INERT_POLICY,
	isCopilotFramePath,
	isRendererFramePath,
	isScriptOrStyle,
	metaPolicy,
	rendererFramePolicy,
	SHELL_PERMISSIONS_POLICY,
	sandboxPolicy,
	shellPagePolicy,
	siteCacheControl,
} from './headers.js';
import { bindServer, createHostServer, HOST_INTERNALS, type HostInternals } from './internal.js';
import { acquireDataLock, type DataLock } from './lock.js';
import { type HostLogWriter, logHostEvent, recordRequestActor } from './log.js';
import type { HostedMcp } from './mcp.js';
import {
	type HostModule,
	holdModuleHeaders,
	MODULE_CLOSE_MS,
	type ModuleRouteHandler,
	moduleFindings,
	splitModulePath,
} from './module.js';
import type { HostProvider } from './provider.js';
import { accessFindings, type ResolvedSecrets } from './secrets.js';
import { type SiteAnswer, serveSite, sitePath } from './site.js';
import {
	type BoundAddresses,
	recordAddresses,
	recordHostedMcp,
	recordProvider,
} from './testing-only.js';

export interface LoamHostConfig {
	/** Read by `readServerConfig` (3.2); `createLoamHost` reads it again. */
	server: ServerConfigV1;
	/** The path of `loam.deployment.toml`: version 4 with `[host] kind = "hosted"` from step 3. */
	deployment: string;
	/** The web host's `vite build` output. */
	dist: string;
	/**
	 * Routes mounted at `<base>api/<name>/*` (phase 5's 10.2.1): each name unique, never `kernel`, `health`, `copilot` or
	 * the first segment of `identity.path` under `api/` (`HOST_MODULE_RESERVED`). Mounted in a `provider` deployment only,
	 * where a person has a session; in a `local` one their paths answer 404 (3.3).
	 */
	modules?: readonly HostModule[];
}

export type TlsReloadResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: string; readonly message: string };

export interface LoamHost {
	readonly origin: string;
	readonly sandboxOrigin: string | null;
	listen(): Promise<void>;
	/** Re-reads `[tls]` certificate and key from disk (section 9 `SIGHUP`), keeping the old context on any failure. */
	reloadTls(): Promise<TlsReloadResult>;
	close(): Promise<void>;
}

type Env = { Bindings: HttpBindings };

const TYPES: Readonly<Record<string, string>> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.map': 'application/json',
	'.webmanifest': 'application/manifest+json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.wasm': 'application/wasm',
	'.txt': 'text/plain; charset=utf-8',
};

/** The raw request target's path, with no query or fragment: never one a router normalized. */
function rawPath(incoming: IncomingMessage): string {
	const target = incoming.url ?? '/';
	const end = target.search(/[?#]/);
	return end === -1 ? target : target.slice(0, end);
}

/**
 * The raw request target's query, with its `?`, or the empty string. A `?` after a `#` is the fragment's, never a
 * query: a client sends no fragment, and one that does has none of it passed on.
 */
export function rawSearch(incoming: Pick<IncomingMessage, 'url'>): string {
	const target = incoming.url ?? '/';
	const end = target.indexOf('#');
	const before = end === -1 ? target : target.slice(0, end);
	const start = before.indexOf('?');
	return start === -1 ? '' : before.slice(start);
}

function text(status: number, body: string, cache = 'no-cache'): Response {
	return new Response(`${body}\n`, {
		status,
		headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': cache },
	});
}

const notFound = (cache?: string) => text(404, 'Not Found', cache);

/** An answer the host writes on the MCP surface's paths: 3.5's cache rule and the inert policy, as the route's own carry. */
function mcpAnswer(status: number, body: string, cache: string): Response {
	const answer = text(status, body, cache);
	answer.headers.set('content-security-policy', INERT_POLICY);
	return answer;
}

const mcpNotFound = (cache = 'no-store') => mcpAnswer(404, 'Not Found', cache);

interface Pages {
	/** The `<meta>` policy of each shell page, by its path in the site: `index.html`, `404.html`. */
	shell: Map<string, string>;
}

/** Reads the shell pages' `<meta>` policies once, at start (3.5). */
function readPages(site: string): Pages | HostFinding {
	const shell = new Map<string, string>();
	for (const page of ['index.html', '404.html']) {
		const policy = metaPolicy(readFileSync(join(site, page), 'utf8'));
		if (!policy.ok) {
			return {
				code: 'DEPLOYMENT_PATH_INVALID',
				key: '--dist',
				message: `The written \`${page}\` cannot carry its policy as a header: ${policy.reason}.`,
				suggestion: "Run the web host's `vite build`; its page holds phase 0's one policy.",
			};
		}
		shell.set(page, policy.policy);
	}
	return { shell };
}

async function fileResponse(
	answer: Extract<SiteAnswer, { status: 200 }>,
	method: string,
	headers: Record<string, string>,
	outgoing: ServerResponse
): Promise<Response> {
	if (method !== 'HEAD' && (outgoing.destroyed || outgoing.writableEnded)) {
		return RESPONSE_ALREADY_SENT;
	}
	const type = TYPES[extname(answer.file).toLowerCase()] ?? 'application/octet-stream';
	const handle = await openFile(answer.file, 'r');
	let handedOff = false;
	try {
		const info = await handle.stat();
		if (method === 'HEAD') {
			return new Response(null, {
				status: 200,
				headers: { 'content-type': type, 'content-length': String(info.size), ...headers },
			});
		}
		if (outgoing.destroyed || outgoing.writableEnded) {
			return RESPONSE_ALREADY_SENT;
		}
		outgoing.setHeader('content-type', type);
		outgoing.setHeader('content-length', String(info.size));
		for (const [k, v] of Object.entries(headers)) outgoing.setHeader(k, v);
		outgoing.statusCode = 200;
		if (info.size === 0) {
			outgoing.end();
			return RESPONSE_ALREADY_SENT;
		}
		// Bounded to the length the header announced: the stream then ends with its last byte instead of after
		// one more read finds the end, so the response ends before a client holding every byte can close and
		// leave the request logged as 499 (#4868).
		const stream = handle.createReadStream({
			highWaterMark: 16 * 1024,
			autoClose: true,
			start: 0,
			end: info.size - 1,
		});
		handedOff = true;
		outgoing.once('close', () => {
			if (!stream.destroyed) stream.destroy();
		});
		stream.once('error', () => {
			if (!outgoing.destroyed) outgoing.destroy();
		});
		if (outgoing.destroyed || outgoing.writableEnded) {
			stream.destroy();
			return RESPONSE_ALREADY_SENT;
		}
		stream.pipe(outgoing);
		return RESPONSE_ALREADY_SENT;
	} finally {
		if (!handedOff) await handle.close().catch(() => {});
	}
}

/**
 * A raw path under the provider's prefix that a URL parser would read as another path: a dot segment, or an
 * encoded dot, separator or backslash. Better Auth routes on the parsed URL, so such a path is answered 404
 * before it reaches the handler, as `serveSite` answers its own (step 1's obligation, decided here for the
 * provider's prefix; the MCP route and the relay decide theirs in steps 4 and 6).
 */
const AMBIGUOUS_PATH = /(^|\/)\.\.?(\/|$)|%2e|%2f|%5c|\\|%00/i;

/**
 * The provider's answer, with 3.5's `Cache-Control: no-store` for every response under its path, and the inert policy
 * step 1's deviation 1 gives every response on the shell's origin that is neither a shell page nor a script or style
 * sheet: Better Auth's own `/error` page is HTML, and nothing of the provider's is meant to run as a document.
 */
async function providerAnswer(
	provider: HostProvider,
	request: Request,
	incoming: IncomingMessage,
	recordActor: boolean
): Promise<Response> {
	if (recordActor && request.headers.has('cookie')) {
		try {
			const session = (await (
				provider.auth.api as unknown as {
					getSession(input: {
						headers: Headers;
						query?: { disableCookieCache?: boolean; disableRefresh?: boolean };
					}): Promise<{ user?: { id?: string } } | null>;
				}
			).getSession({
				headers: request.headers,
				// `disableRefresh: true` ensures this read-only actor lookup never consumes Better Auth's session
				// renewal before the real provider handler runs and writes the renewed `Set-Cookie`.
				query: { disableCookieCache: true, disableRefresh: true },
			})) as { user?: { id?: string } } | null;
			const userId = session?.user?.id;
			if (typeof userId === 'string' && userId.length > 0 && !userId.startsWith('agt_')) {
				recordRequestActor(incoming, 'human');
			}
		} catch {
			// Best-effort actor classification for request logging; never alters the provider response.
		}
	}
	const answer = await provider.auth.handler(request);
	const headers = new Headers(answer.headers);
	// Kept as literals here so `host.ts` never statically imports `@lushly-dev/loam-identity` (P6-H1);
	// `provider.test.ts` pins them against `AVATAR_CACHE_CONTROL` / `AVATAR_CSP`.
	const isServedAvatar =
		request.method === 'GET' &&
		answer.status === 200 &&
		new URL(request.url).pathname.startsWith(`${provider.path}/loam/avatar/`) &&
		headers.get('cache-control') === 'private, max-age=86400';
	if (isServedAvatar) {
		headers.set('content-security-policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
	} else {
		headers.set('cache-control', 'no-store');
		headers.set('content-security-policy', INERT_POLICY);
	}
	return new Response(answer.body, {
		status: answer.status,
		statusText: answer.statusText,
		headers,
	});
}

/**
 * CORS on the authorization server's metadata at the root once `[mcp] client_origins` lists any (3.6), as AFD's handler
 * gives the protected-resource metadata: `Vary: Origin` on every answer, and an admitted `Origin` (the configured one or
 * a listed one) echoed, never `*`, with no `Access-Control-Allow-Credentials`. Undefined when none is listed.
 */
function rootMetadataCors(
	incoming: IncomingMessage,
	mcp: HostedMcp | undefined,
	origin: string
): Headers | undefined {
	if (!mcp || mcp.clientOrigins.size === 0) return undefined;
	const headers = new Headers({ vary: 'Origin' });
	const sent = incoming.headers.origin;
	if (sent !== undefined && (sent === origin || mcp.clientOrigins.has(sent))) {
		headers.set('access-control-allow-origin', sent);
		headers.set('access-control-allow-methods', 'GET, OPTIONS');
		headers.set('access-control-allow-headers', 'MCP-Protocol-Version');
	}
	return headers;
}

/** `request` without its `Origin`, for a `GET` whose body is empty. */
function withoutOrigin(request: Request): Request {
	const headers = new Headers(request.headers);
	headers.delete('origin');
	return new Request(request.url, { method: request.method, headers });
}

/** The provider's routes a browser MCP client calls itself (3.6): the token endpoint and client registration. */
const CLIENT_ROUTES = ['/oauth2/token', '/oauth2/register'];

/**
 * The listed `[mcp] client_origins` entry a request to the token endpoint or client registration came from (3.6), or
 * undefined: for the configured origin, an unlisted one, any other provider route, or a deployment that lists none,
 * which the provider answers as before.
 */
function clientCorsOrigin(
	incoming: IncomingMessage,
	mcp: HostedMcp | undefined,
	origin: string,
	path: string,
	providerPath: string
): string | undefined {
	const sent = incoming.headers.origin;
	if (sent === undefined || sent === origin || !mcp?.clientOrigins.has(sent)) return undefined;
	return CLIENT_ROUTES.some((route) => path === `${providerPath}${route}`) ? sent : undefined;
}

/** CORS for a listed client on the token endpoint and registration: its origin echoed, never cookie credentials. */
function clientCors(client: string): Headers {
	return new Headers({
		vary: 'Origin',
		'access-control-allow-origin': client,
		'access-control-allow-methods': 'POST, OPTIONS',
		'access-control-allow-headers': 'Content-Type, Authorization',
	});
}

/** A listed client's preflight on the token endpoint or registration: 204 with its CORS. */
function clientPreflight(client: string): Response {
	const headers = clientCors(client);
	headers.set('content-security-policy', INERT_POLICY);
	headers.set('cache-control', 'no-store');
	return new Response(null, { status: 204, headers });
}

/**
 * A listed client's `POST` to the token endpoint or registration. The host checked its `Origin` itself, and Better Auth
 * trusts only the shell's, so the provider is shown neither it nor any cookie: the client's token and registration
 * stand on their own grant and body, never on a session in the browser that calls them.
 */
export async function clientAnswer(
	provider: HostProvider,
	request: Request,
	incoming: IncomingMessage,
	client: string
): Promise<Response> {
	const headers = new Headers(request.headers);
	headers.delete('origin');
	headers.delete('cookie');
	const body = await request.arrayBuffer();
	const answer = await providerAnswer(
		provider,
		new Request(request.url, { method: request.method, headers, body }),
		incoming,
		false
	);
	for (const [name, value] of clientCors(client)) answer.headers.set(name, value);
	return answer;
}

/** A2's answer: the provider's metadata, with the inert policy every non-page answer on the shell's origin carries. */
async function rootMetadataAnswer(
	provider: HostProvider,
	request: Request,
	cors: Headers | undefined,
	listed: boolean
): Promise<Response> {
	// The host checked a listed client's `Origin` itself; Better Auth trusts only the shell's, so it is not shown it.
	const asked = listed ? withoutOrigin(request) : request;
	const answer = await provider.metadata(asked);
	const headers = new Headers(answer.headers);
	for (const [name, value] of cors ?? []) headers.set(name, value);
	headers.set('content-security-policy', INERT_POLICY);
	// 3.5's "anything else": `no-cache`, never Better Auth's public caching, so a changed issuer is read at once.
	headers.set('cache-control', 'no-cache');
	return new Response(answer.body, { status: answer.status, headers });
}

/** Provider paths that revoke only the caller's own current browser session (never other users). */
const TARGETED_SIGN_OUT_AUTH_PATHS = new Set(['/sign-out', '/loam/recover/oidc/start']);

/** Caller-scoped provider paths whose committed action revokes the signed-in caller's own session(s) or membership. */
const CALLER_REVALIDATE_AUTH_PATHS = new Set([
	'/loam/revoke-person',
	'/loam/leave',
	'/loam/account/delete',
	'/oauth2/end-session',
	'/oauth2/end-session/confirm',
]);

/** Provider paths that can revoke another person's membership or recover an account (deleting prior sessions). */
const GLOBAL_REVALIDATE_AUTH_PATHS = new Set([
	'/organization/remove-member',
	'/organization/update-member-role',
	'/loam/recover/password',
	'/loam/recover/oidc/complete',
	'/passkey/verify-registration',
]);

function shellApp(options: {
	base: string;
	site: string;
	pages: Pages;
	provider: HostProvider | undefined;
	mcp: HostedMcp | undefined;
	/** Enabled M4 discovery documents (11.5); undefined in a `local` deployment. */
	discovery: DiscoveryRoutes | undefined;
	/** Each registered module's handler, by its name. */
	modules: ReadonlyMap<string, ModuleRouteHandler>;
	/** Every configured module's name, mounted or not: one a `local` deployment does not mount answers 404. */
	moduleNames: ReadonlySet<string>;
	/** `origin` of `loam.server.toml`. */
	origin: string;
	/** Whether structured request logging is active (records authenticated human actor on provider calls). */
	logActive: boolean;
}): Hono<Env> {
	const { base, pages, provider, mcp, discovery, modules, moduleNames, origin, logActive } =
		options;
	const providerPrefix = provider ? `${provider.path}/` : undefined;
	// RFC 8414's path insertion for the issuer `<origin><base><identity.path>` (A2), at the origin's root.
	const rootMetadata = provider
		? `/.well-known/oauth-authorization-server${provider.path}`
		: undefined;
	const protectedResource: ReadonlySet<string> = new Set(mcp?.metadataPaths ?? []);
	const site = serveSite(options.site, { fallback: 'index.html' });
	const app = new Hono<Env>();
	// Every route is matched on the raw path here, never a normalized one, so a dot segment cannot reach
	// one; later steps register their own routes before this catch-all (3.4's order). Each of the server's own
	// routes is matched exactly, so a dot segment, an encoded separator or a case variant is never one of them,
	// and reaches the site's refusals instead (step 1's obligation, decided for `<base>mcp` and the well-known paths).
	app.all('*', async (c) => {
		const path = rawPath(c.env.incoming);
		const method = c.req.method;
		// The well-known documents first, most specific (3.4's order).
		// A listed client's preflight reaches the handler, which answers it as CORS asks (3.6).
		const preflight = method === 'OPTIONS' && mcp !== undefined && mcp.clientOrigins.size > 0;
		if (mcp && protectedResource.has(path)) {
			if (method !== 'GET' && !preflight) return mcpNotFound('no-cache');
			mcp.metadata(c.env.incoming, c.env.outgoing);
			return RESPONSE_ALREADY_SENT;
		}
		if (provider && path === rootMetadata) {
			if (method !== 'GET' && !preflight) return mcpNotFound('no-cache');
			// Only the configured origin and the listed clients', as on the MCP route (3.2, 3.6), whatever AFD or Better
			// Auth would derive.
			const cors = rootMetadataCors(c.env.incoming, mcp, origin);
			const sent = c.env.incoming.headers.origin;
			const listed = sent !== undefined && mcp?.clientOrigins.has(sent) === true;
			if (!originAllowed(c.env.incoming, origin) && !listed)
				return mcpAnswer(
					403,
					'Forbidden: this server answers only its configured origin.',
					'no-cache'
				);
			if (method === 'OPTIONS') {
				const headers = new Headers(cors);
				headers.set('content-security-policy', INERT_POLICY);
				headers.set('cache-control', 'no-cache');
				return new Response(null, { status: 204, headers });
			}
			return rootMetadataAnswer(provider, c.req.raw, cors, listed);
		}
		if (path === '/.well-known/ai-catalog.json') {
			return (
				discovery?.match(path, method, c.req.header('if-none-match')) ?? mcpNotFound('no-cache')
			);
		}
		if (!path.startsWith(base)) return notFound();
		// The provider's routes, `GET` and `POST` as Better Auth serves them (3.4, 3.7); nothing else under its path
		// reaches the site.
		if (provider && providerPrefix && (path === provider.path || path.startsWith(providerPrefix))) {
			if (AMBIGUOUS_PATH.test(path)) return notFound('no-store');
			const client = clientCorsOrigin(c.env.incoming, mcp, origin, path, provider.path);
			// A listed client's preflight for its `POST`; one for any other method is answered as that method is.
			if (
				client !== undefined &&
				method === 'OPTIONS' &&
				c.env.incoming.headers['access-control-request-method'] === 'POST'
			)
				return clientPreflight(client);
			if (method !== 'GET' && method !== 'POST') return notFound('no-store');
			if (client !== undefined && method === 'POST')
				return clientAnswer(provider, c.req.raw, c.env.incoming, client);
			const authSubpath = path.slice(provider.path.length).replace(/\/+$/, '');
			const isSignOut = TARGETED_SIGN_OUT_AUTH_PATHS.has(authSubpath);
			const isCallerRevoke = CALLER_REVALIDATE_AUTH_PATHS.has(authSubpath);
			const isGlobalRevoke = GLOBAL_REVALIDATE_AUTH_PATHS.has(authSubpath);
			// Capture the caller's verified session before sign-out/caller-revocation runs so unauthenticated
			// calls trigger zero revalidation work and sign-out closes only the exact session that ended.
			let signedOutSession: { person: string; sessionId?: string } | undefined;
			if (
				mcp !== undefined &&
				(isSignOut || isCallerRevoke) &&
				c.env.incoming.headers.cookie !== undefined
			) {
				signedOutSession = await mcp.readRelaySession(c.env.incoming);
			}
			const answer = await providerAnswer(provider, c.req.raw, c.env.incoming, logActive);
			if (
				answer.status >= 200 &&
				answer.status < 400 &&
				mcp !== undefined &&
				mcp.mountRelay.activeSubscriptions > 0
			) {
				if (isSignOut) {
					if (signedOutSession !== undefined) {
						mcp.mountRelay.revokeStreams(signedOutSession);
					}
				} else if (isCallerRevoke) {
					if (signedOutSession !== undefined) {
						await mcp.mountRelay
							.revalidateStreams({ person: signedOutSession.person })
							.catch(() => {});
					}
				} else if (isGlobalRevoke) {
					await mcp.mountRelay.revalidateStreams().catch(() => {});
				}
			}
			return answer;
		}
		const rest = path.slice(base.length);
		if (rest === 'api/health') {
			return method === 'GET'
				? new Response('{"ok":true}\n', {
						headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
					})
				: notFound('no-store');
		}
		// `<base>mcp/server-card` and `<base>mcp/agents.md` (11.5): most specific before `<base>mcp`.
		if (rest === 'mcp/server-card' || rest === 'mcp/agents.md') {
			return (
				discovery?.match(path, method, c.req.header('if-none-match')) ?? mcpNotFound('no-cache')
			);
		}
		// `<base>mcp` (3.6): `POST`, and `GET` and `DELETE` as AFD's handler answers them; nothing reads the body first.
		if (
			rest === 'mcp' &&
			mcp &&
			(method === 'POST' || method === 'GET' || method === 'DELETE' || preflight)
		) {
			mcp.route(c.env.incoming, c.env.outgoing, rawSearch(c.env.incoming));
			return RESPONSE_ALREADY_SENT;
		}
		// Any other path under `<base>mcp/`, and `<base>mcp` in a `local` deployment: 404 (3.3, 3.4).
		if (rest === 'mcp' || rest.startsWith('mcp/')) return mcpNotFound();
		// The trust-record transport (6.2): every method reaches it, and anything but its `POST` is refused there.
		if (rest === 'api/kernel/call' && mcp) {
			mcp.kernelCall(c.env.incoming, c.env.outgoing);
			return RESPONSE_ALREADY_SENT;
		}
		// The hosted relay (section 8): every method reaches it, and its own gate refuses all but `POST` and `DELETE`.
		if (rest.startsWith('mounts/') && mcp) {
			mcp.relay(c.env.incoming, c.env.outgoing, rest);
			return RESPONSE_ALREADY_SENT;
		}
		if (rest === 'api/kernel/call' || rest.startsWith('mounts/')) return notFound('no-store');
		// `<base>api/<name>/*` (10.2.1): a registered module's, on the raw path, and never a dot segment or an encoded
		// separator. `api/copilot` is the host's own: unmatched, it is 404, never the shell's `index.html` (T37).
		if (rest.startsWith('api/')) {
			if (AMBIGUOUS_PATH.test(path)) return notFound('no-store');
			const { name, subpath } = splitModulePath(rest);
			const handler = modules.get(name);
			if (handler && mcp) {
				holdModuleHeaders(c.env.outgoing);
				mcp.serveModule(handler, c.env.incoming, c.env.outgoing, subpath);
				return RESPONSE_ALREADY_SENT;
			}
			if (name === 'copilot' || moduleNames.has(name)) return notFound('no-store');
		}
		const answer = await site({ method, path: rest, accept: c.req.header('accept') });
		if (answer.status !== 200) return notFound();
		const relative = answer.fallback ? 'index.html' : answer.path;
		const meta = pages.shell.get(relative);
		const headers: Record<string, string> = {
			'cache-control': siteCacheControl(relative, meta !== undefined),
		};
		if (meta !== undefined) {
			headers['content-security-policy'] = shellPagePolicy(meta, answer.path);
			headers['permissions-policy'] = SHELL_PERMISSIONS_POLICY;
		} else if (!isScriptOrStyle(answer.file)) {
			headers['content-security-policy'] = INERT_POLICY;
		}
		return fileResponse(answer, method, headers, c.env.outgoing);
	});
	return app;
}

/**
 * `sandbox/` on the sandbox origin: its pages framed only by the shell (D62), every file under the copilot's path,
 * its scripts included, with the copilot frame's own policy (phase 5 specification, 3.2), and every file under the
 * renderer's path with the renderer frame's (phase 7 specification, 3.2 and 3.6), each decided on the path once
 * decoded so no spelling of it escapes that policy.
 */
function sandboxApp(options: { site: string; origin: string; sandboxOrigin: string }): Hono<Env> {
	const site = serveSite(join(options.site, 'sandbox'));
	const policy = sandboxPolicy(options.origin);
	const copilot = copilotFramePolicy(options.sandboxOrigin, options.origin);
	const renderer = rendererFramePolicy(options.sandboxOrigin, options.origin);
	const app = new Hono<Env>();
	app.all('*', async (c) => {
		const path = rawPath(c.env.incoming);
		if (!path.startsWith('/sandbox/')) return notFound();
		const rawRest = path.slice('/sandbox/'.length);
		const requested = sitePath(rawRest);
		if (requested === undefined) return notFound();
		const answer = await site({
			method: c.req.method,
			path: rawRest,
			accept: c.req.header('accept'),
		});
		if (answer.status !== 200) return notFound();
		const requestedCopilot = isCopilotFramePath(`/sandbox/${requested}`);
		const resolvedCopilot = isCopilotFramePath(`/sandbox/${answer.path}`);
		// Refuse any symlink or case variant crossing the copilot frame's boundary (#1866), or the renderer frame's.
		if (requestedCopilot !== resolvedCopilot) return notFound();
		const requestedRenderer = isRendererFramePath(`/sandbox/${requested}`);
		const resolvedRenderer = isRendererFramePath(`/sandbox/${answer.path}`);
		if (requestedRenderer !== resolvedRenderer) return notFound();
		const own = resolvedCopilot
			? copilot
			: resolvedRenderer
				? renderer
				: extname(answer.file).toLowerCase() === '.html'
					? policy
					: undefined;
		return fileResponse(
			answer,
			c.req.method,
			{
				'cache-control': 'no-cache',
				...(own ? { 'content-security-policy': own } : {}),
			},
			c.env.outgoing
		);
	});
	return app;
}

interface Listener {
	listen: string;
	/** The app each authority this socket serves reaches; the gate has checked the authority first. */
	apps: Map<string, Hono<Env>>;
}

/** One socket's app: the authority, already checked by the gate, picks the shell's or the sandbox's. */
function socketApp(apps: ReadonlyMap<string, Hono<Env>>): Hono<Env> {
	const app = new Hono<Env>();
	app.all('*', (c) => {
		const authority = (c.env.incoming.headers.host ?? '').toLowerCase();
		const chosen = apps.get(authority);
		return chosen ? chosen.fetch(c.req.raw, c.env) : notFound();
	});
	return app;
}

/**
 * Stops accepting new connections on each server, closes idle keep-alive sockets at once, waits up to `drainMs`
 * for in-flight requests to finish cleanly (section 3.8: 10 s for `start`), then forces remaining sockets closed.
 */
const DEFAULT_START_DRAIN_MS = 10_000;

async function stopAll(started: readonly Server[], drainMs = 0): Promise<void> {
	await Promise.all(
		started.map(
			(server) =>
				new Promise<void>((done) => {
					if (!server.listening) return done();
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | undefined;
					const finish = () => {
						if (settled) return;
						settled = true;
						if (timer !== undefined) clearTimeout(timer);
						done();
					};
					server.close(finish);
					server.closeIdleConnections?.();
					if (drainMs <= 0) {
						server.closeAllConnections();
						return;
					}
					timer = setTimeout(() => {
						server.closeAllConnections();
					}, drainMs);
					timer.unref?.();
				})
		)
	);
}

/** Waits for `work`, which never rejects, until `deadlineMs` and for `MODULE_CLOSE_MS` at most. */
async function settledBy(work: Promise<void> | undefined, deadlineMs?: number): Promise<void> {
	if (!work) return;
	const budgetMs = Math.min(MODULE_CLOSE_MS, (deadlineMs ?? Number.POSITIVE_INFINITY) - Date.now());
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<void>((done) => {
		timer = setTimeout(done, Math.max(0, budgetMs));
	});
	await Promise.race([work, expired]);
	clearTimeout(timer);
}

/**
 * Closes each module, each given `MODULE_CLOSE_MS` before the host goes on without it, so one that never settles cannot
 * hold the kernel, the store or the lock open: the failures, a timeout included, for `close()` to report after the rest.
 */
async function closeModules(
	modules: readonly HostModule[],
	deadlineMs?: number
): Promise<unknown[]> {
	const failures: unknown[] = [];
	await Promise.all(
		modules.map(async (module) => {
			const budgetMs =
				deadlineMs !== undefined
					? Math.max(0, Math.min(MODULE_CLOSE_MS, deadlineMs - Date.now()))
					: MODULE_CLOSE_MS;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const expired = new Promise<'expired'>((done) => {
				timer = setTimeout(() => done('expired'), budgetMs);
				timer.unref?.();
			});
			try {
				const settled = await Promise.race([
					(async () => {
						await module.close?.();
					})(),
					expired,
				]);
				if (settled === 'expired')
					failures.push(new Error(`A module's close() did not settle within ${budgetMs} ms`));
			} catch (cause) {
				failures.push(cause);
			} finally {
				clearTimeout(timer);
			}
		})
	);
	return failures;
}

/**
 * Closes what the host opened, in order, each whatever the one before did: each module first (its streams ended, its
 * slots released: 10.2.1), then the server kernel after its in-flight calls, a module's included, then the provider,
 * then the lock, so the lock is never held past a failed close nor released before the store closes. A module's failed
 * close is reported after everything else is released.
 */
async function releaseAll(
	modules: readonly HostModule[],
	mcp: HostedMcp | undefined,
	provider: HostProvider | undefined,
	lock: DataLock | undefined,
	deadlineMs?: number
): Promise<void> {
	let failures: unknown[] = [];
	try {
		failures = await closeModules(modules, deadlineMs);
		await mcp?.close(deadlineMs);
	} finally {
		try {
			provider?.close();
		} finally {
			lock?.release();
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, 'Modules failed to close');
}

/**
 * Reads a TLS private key file safely without a check-then-read race (Astra B2): on POSIX, opens the file once with
 * `O_NOFOLLOW`, validates ownership and mode (`0600`, no group/world bits) on that exact descriptor via `fstat`, and
 * reads the key bytes from the same handle. On Windows, verifies the file's ACL via `accessFindings` before reading.
 */
async function readCheckedTlsKey(
	keyPath: string
): Promise<
	| { readonly ok: true; readonly key: Buffer }
	| { readonly ok: false; readonly code: string; readonly message: string }
> {
	if (process.platform === 'win32') {
		const [perm] = accessFindings([{ path: keyPath, key: 'tls.key_file', kind: 'file' }]);
		if (perm) return { ok: false, code: perm.code, message: perm.message };
		const key = await readFileAsync(keyPath);
		return { ok: true, key };
	}
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: Awaited<ReturnType<typeof openFile>> | undefined;
	try {
		handle = await openFile(keyPath, flags);
		const stat = await handle.stat();
		if (!stat.isFile()) {
			return {
				ok: false,
				code: 'HOST_SECRET_PERMISSIONS',
				message: '`tls.key_file` is not a regular file.',
			};
		}
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) {
			return {
				ok: false,
				code: 'HOST_SECRET_PERMISSIONS',
				message: '`tls.key_file` is not owned by the current user.',
			};
		}
		if ((stat.mode & 0o077) !== 0) {
			return {
				ok: false,
				code: 'HOST_SECRET_PERMISSIONS',
				message: `\`tls.key_file\` has mode 0${(stat.mode & 0o777).toString(8)}; expected owner-only (0600).`,
			};
		}
		const key = await handle.readFile();
		return { ok: true, key };
	} catch (cause) {
		const code = (cause as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ELOOP') {
			return {
				ok: false,
				code: 'HOST_SECRET_PERMISSIONS',
				message: '`tls.key_file` must not be a symbolic link.',
			};
		}
		return {
			ok: false,
			code: 'HOST_CONFIG_INVALID',
			message: cause instanceof Error ? cause.message : String(cause),
		};
	} finally {
		await handle?.close().catch(() => {});
	}
}

function bindHost(listen: string): string {
	return splitListen(listen).host.replace(/^\[(.*)\]$/, '$1');
}

/**
 * Builds the hosted server from its configuration, or throws a `HostError` with the first refusal's code
 * (section 16): any refusal of 3.2 or 3.3, a locked data directory, or an unreadable secret. It takes the
 * data directory's lock and writes the site before it returns, and holds the lock until `close()`.
 */
export async function createLoamHost(config: LoamHostConfig & HostInternals): Promise<LoamHost> {
	const internals = config[HOST_INTERNALS] ?? {};
	try {
		// A test's provider options reach only the development profile, never `start` (phase 3's step 10).
		if (internals.start && internals.testOAuth)
			throw new Error("`loam-host start` takes no test's provider options");
		return await construct(config, internals);
	} catch (cause) {
		// What the caller handed over is the host's: a failed start releases and closes it.
		internals.lock?.release();
		await stopAll(
			[internals.servers?.shell, internals.servers?.sandbox].filter(
				(server): server is Server => !!server
			)
		);
		throw cause;
	}
}

async function construct(
	config: LoamHostConfig,
	internals: NonNullable<HostInternals[typeof HOST_INTERNALS]>
): Promise<LoamHost> {
	const read = readServerConfig(config.server);
	if (!read.ok) throw new HostError(read.refusals);
	const server = read.server;
	const checked = await checkHost({
		server,
		deployment: config.deployment,
		dist: config.dist,
		purpose: internals.start ? 'start' : 'serve',
		...(internals.sandboxOrigin ? { sandboxOrigin: internals.sandboxOrigin } : {}),
		...(internals.analysis && !internals.sandboxOrigin ? { analysis: internals.analysis } : {}),
	});
	if (checked.refusals.length > 0) throw new HostError(checked.refusals);
	// Every module's name before anything opens (10.2.1, T37).
	const identityPath = (checked.analysis?.identity as { path?: string } | undefined)?.path;
	// Read once: the list and each name are the host's own copy from here, so a name checked is the name routed.
	const modules = (config.modules ?? []).map((module) => ({ module, name: module.name }));
	const reserved = moduleFindings(
		modules.map(({ name }) => name),
		identityPath
	);
	if (reserved.length > 0) throw new HostError(reserved);
	// Held in memory only, never written (section 13, 3.3): the secrets, the limits, and the mounts with
	// their bearers. The provider reads the auth secret (step 3); the relay reads the bearers (step 6).
	const memory: {
		secrets: ResolvedSecrets | undefined;
		limits: ServerLimitsV1;
		mounts: readonly MountAccess[];
	} = { secrets: checked.secrets, limits: read.limits, mounts: [] };

	const logWriter: HostLogWriter | undefined = internals.log;
	const drainMs = internals.drainMs ?? (internals.start ? DEFAULT_START_DRAIN_MS : 0);
	const initialBase = checked.analysis?.basePath ?? '/';
	await ensureDataDirectory(server.data);
	const lock: DataLock = internals.lock ?? acquireDataLock(server.data, { basePath: initialBase });
	// Everything between the lock and a returned host is inside this `try`, so a failure releases the lock.
	let listeners: Listener[];
	let origin: string;
	let sandboxOrigin: string | null;
	const base = initialBase;
	let common: Record<string, string>;
	let tls: ResolvedSecrets['tls'];
	let provider: HostProvider | undefined;
	let mcp: HostedMcp | undefined;
	// Each module the host registered, which `close()` closes first; and its handler, by name.
	const registered: HostModule[] = [];
	const routes = new Map<string, ModuleRouteHandler>();
	try {
		const written = await writeSite({
			data: server.data,
			deployment: config.deployment,
			dist: config.dist,
			...(internals.sandboxOrigin ? { sandboxOrigin: internals.sandboxOrigin } : {}),
			...(checked.analysis ? { analysis: checked.analysis } : {}),
		});
		if (!written.ok) throw new HostError(written.refusals);
		memory.mounts = written.mounts;
		const site = written.site;
		const pages = readPages(site);
		if ('code' in pages) throw new HostError([pages]);
		const identity = checked.analysis?.identity;
		if (identity?.mode === 'provider') {
			// Better Auth loads only for a `provider` deployment, so a `local` one's cold start does not pay for it.
			const { createMail, openProvider } = await import('./provider.js');
			provider = await openProvider({
				server,
				secrets: memory.secrets ?? { oidc: {} },
				identity,
				workspace: checked.analysis?.workspace?.id as string,
				basePath: base,
				mail: await createMail(server, memory.secrets, logWriter ? { log: logWriter } : undefined),
				...(internals.rateLimit ? { rateLimit: internals.rateLimit } : {}),
				...(internals.testOAuth ? { testOAuth: internals.testOAuth } : {}),
			});
			// Only `start` refuses an organization never bootstrapped; `dev` serves the shell's notice (3.1, 5.1).
			if (internals.start && !(await provider.bootstrapped())) {
				throw new HostError([
					{
						code: 'HOST_NOT_BOOTSTRAPPED',
						key: config.deployment,
						message:
							"This deployment's organization was never bootstrapped, so no one could sign in.",
						suggestion:
							'With the server stopped, run `loam-host bootstrap --server <file> --deployment <file> --slug <slug> --name <name> --owner-email <email>` once, then start.',
					},
				]);
			}
		}
		if (provider && identity?.mode === 'provider') {
			// The server kernel and AFD's handler (3.6, step 4): only a `provider` deployment has one, so in a `local` one
			// `<base>mcp` answers 404 (3.3).
			const { openHostedMcp } = await import('./mcp.js');
			mcp = await openHostedMcp({
				data: server.data,
				origin: server.origin,
				clientOrigins: server.mcp?.client_origins ?? [],
				basePath: base,
				site,
				skillsDir: written.skills,
				skillsEmit: read.skills.emit && written.projection.host?.skills !== false,
				projection: written.projection,
				identity,
				provider,
				limits: memory.limits,
				mounts: memory.mounts,
				...(logWriter ? { log: logWriter } : {}),
			});
			// Each module registers once, with the services alone: never the kernel, the provider or a secret (10.2.1).
			for (const { module, name } of modules) {
				registered.push(module);
				routes.set(name, module.register(mcp.modules.services));
			}
			// The host's own copilot module (10.2.3), only for a deployment with `[copilot]`: it alone is given the resolved
			// keys, and its name is the reserved `copilot`, which no caller's module may take.
			const deployed = copilotProvidersOf(checked.analysis as never) as ReadonlyArray<{
				id: string;
				kind: string;
				model: string;
			}>;
			if (deployed.length > 0) {
				const { createCopilotModule } = await import('./copilot-module.js');
				const tables = server.copilot ?? {};
				const keys = memory.secrets?.copilot ?? {};
				const copilot = createCopilotModule({
					// The deployment's instances, the sources a call's taint may name besides the kernel's own (10.2.4).
					instances: (checked.analysis?.instances ?? []).map(({ id }) => id),
					providers: deployed.map(({ id, kind, model }) => {
						const table = Object.hasOwn(tables, id) ? tables[id] : undefined;
						const key = Object.hasOwn(keys, id) ? keys[id] : undefined;
						return {
							id,
							kind: kind as 'anthropic' | 'openai' | 'openai-compatible' | 'test',
							model,
							...(table?.endpoint !== undefined ? { endpoint: table.endpoint } : {}),
							...(key !== undefined ? { key } : {}),
						};
					}),
				});
				registered.push(copilot);
				// Its own services, with `callAsCopilot` (10.2.4): never a caller's module's.
				routes.set('copilot', copilot.register(mcp.modules.copilot ?? mcp.modules.services));
			}
		}
		origin = server.origin;
		sandboxOrigin = server.sandbox?.origin ?? null;
		const workspace = checked.analysis?.workspace;
		let discovery: DiscoveryRoutes | undefined;
		if (mcp && provider && workspace) {
			const { createDiscoveryRoutes } = await import('./discovery.js');
			discovery = createDiscoveryRoutes({
				discovery: read.discovery,
				origin: server.origin,
				basePath: base,
				workspace,
				providerPath: provider.path,
				commands: mcp.commands.map(({ name, description }) => ({ name, description })),
			});
		}
		listeners = [
			{
				listen: server.listen,
				apps: new Map([
					[
						authorityOf(origin),
						shellApp({
							base,
							site,
							pages,
							provider,
							mcp,
							discovery,
							modules: routes,
							moduleNames: new Set(modules.map(({ name }) => name)),
							origin: server.origin,
							logActive: logWriter !== undefined,
						}),
					],
				]),
			},
		];
		if (sandboxOrigin) {
			const sandbox = sandboxApp({ site, origin, sandboxOrigin });
			const own = server.sandbox?.listen;
			if (own === undefined) listeners[0]?.apps.set(authorityOf(sandboxOrigin), sandbox);
			else listeners.push({ listen: own, apps: new Map([[authorityOf(sandboxOrigin), sandbox]]) });
		}
		common = commonHeaders(origin);
		// The check read `[tls]` once; nothing is read from disk again while the lock is held.
		tls = memory.secrets?.tls;
		if (server.tls && !tls) throw new Error('The TLS certificate and key were not read.');
	} catch (cause) {
		// The start's own failure is what the caller reads, whatever the release then meets.
		await releaseAll(registered, mcp, provider, internals.lock ? undefined : lock).catch(() => {});
		throw cause;
	}
	const adopted = internals.servers;
	if (adopted && Boolean(adopted.sandbox) !== listeners.length > 1) {
		await releaseAll(registered, mcp, provider, internals.lock ? undefined : lock).catch(() => {});
		throw new Error('The sockets handed over do not match the listeners the configuration names.');
	}

	const servers: Server[] = [];
	let backups: BackupSchedule | undefined;
	const attached = new WeakSet<Server>();
	let closed = false;
	let reloadQueue: Promise<TlsReloadResult> = Promise.resolve({ ok: true });
	const runReloadTls = async (): Promise<TlsReloadResult> => {
		if (closed) {
			return { ok: false, code: 'HOST_CLOSED', message: 'The host is closed.' };
		}
		if (!server.tls) return { ok: true };
		const keyRead = await readCheckedTlsKey(server.tls.key_file);
		if (!keyRead.ok) {
			if (!closed && logWriter)
				logHostEvent(logWriter, 'tls-reload-failed', { code: keyRead.code });
			return keyRead;
		}
		try {
			const cert = await readFileAsync(server.tls.cert_file);
			const key = keyRead.key;
			// Validate the new certificate and private key atomically before mutating any live listener.
			createSecureContext({ cert, key });
			if (closed) {
				return { ok: false, code: 'HOST_CLOSED', message: 'The host closed during TLS reload.' };
			}
			for (const live of servers) {
				if (typeof (live as HttpsServer).setSecureContext === 'function') {
					(live as HttpsServer).setSecureContext({ cert, key });
				}
			}
			tls = { cert, key };
			if (logWriter) logHostEvent(logWriter, 'tls-reloaded');
			return { ok: true };
		} catch (cause) {
			if (!closed && logWriter)
				logHostEvent(logWriter, 'tls-reload-failed', { code: 'HOST_CONFIG_INVALID' });
			return {
				ok: false,
				code: 'HOST_CONFIG_INVALID',
				message: cause instanceof Error ? cause.message : String(cause),
			};
		}
	};
	const gateLog = logWriter
		? {
				write: logWriter,
				routes: {
					base,
					...(provider ? { providerPath: provider.path } : {}),
					...(sandboxOrigin ? { sandboxAuthority: authorityOf(sandboxOrigin) } : {}),
				},
			}
		: undefined;
	const host: LoamHost = {
		origin,
		sandboxOrigin,
		async listen() {
			if (closed) throw new Error('The host is closed.');
			if (servers.length > 0) return;
			try {
				for (const [index, listener] of listeners.entries()) {
					const given = adopted ? (index === 0 ? adopted.shell : adopted.sandbox) : undefined;
					const server = given ?? createHostServer(tls);
					// A handed-over socket keeps its one handler across a retried `listen()`.
					if (attached.has(server)) {
						servers.push(server);
						continue;
					}
					attached.add(server);
					server.on(
						'request',
						// Nothing more is served on a connection a `413` is closing (`tooLarge`, #3540).
						unlessClosing(
							gate(
								new Set(listener.apps.keys()),
								common,
								getRequestListener(socketApp(listener.apps).fetch) as NodeListener,
								gateLog
							)
						)
					);
					servers.push(server);
					if (!given)
						await bindServer(server, bindHost(listener.listen), splitListen(listener.listen).port);
				}
			} catch (cause) {
				// Nothing half-started stays: whatever listened is closed, and `listen()` may run again.
				await stopAll(servers.splice(0));
				throw cause;
			}
			// `start` alone: the development profile's data is thrown away, and a `local` deployment has no databases (4.1).
			if (internals.start && read.backups.enabled && !closed)
				backups ??= startBackups({
					server,
					backups: read.backups,
					...(logWriter ? { log: logWriter } : {}),
				});
		},
		reloadTls(): Promise<TlsReloadResult> {
			// Serialize concurrent SIGHUP reloads so an older read can never overwrite a newer certificate.
			const next = reloadQueue.then(runReloadTls, runReloadTls);
			reloadQueue = next;
			return next;
		},
		async close() {
			if (closed) return;
			closed = true;
			// Share one absolute shutdown deadline across listener drain, module cleanup, relay cleanup, and command drain.
			const deadlineMs = drainMs > 0 ? Date.now() + drainMs : undefined;
			const backupEnded = backups?.close();
			// End active relayed subscription streams gracefully before listener drain so clients receive
			// their `SubscriptionsListenResult` completion frame instead of a reset socket.
			mcp?.mountRelay.closeStreams();
			await stopAll(servers.splice(0), drainMs);
			// Before the lock goes, so no later server meets this one's copy in progress. A volume that hangs holds up neither the lock nor this call.
			await settledBy(backupEnded, deadlineMs);
			await releaseAll(registered, mcp, provider, lock, deadlineMs);
		},
	};
	if (provider) recordProvider(host, provider);
	if (mcp) recordHostedMcp(host, mcp);
	recordAddresses(host, (): BoundAddresses | null => {
		const [shellServer, sandboxServer] = servers;
		if (!shellServer) return null;
		const shellAddress = shellServer.address() as AddressInfo;
		return {
			shell: shellAddress,
			sandbox: sandboxOrigin ? ((sandboxServer ?? shellServer).address() as AddressInfo) : null,
		};
	});
	return host;
}
