/**
 * A page's key (phase B3 of the hosted plan, #3631): a key with the `theme:read` scope, bound to a
 * node, that lists the origins it may be used from. Every visitor of the page can read it, so the
 * service checks three things on its requests that it does not check on a key kept in a secret store:
 *
 * - **The origin.** A request made with a key that lists origins must carry an `Origin` header naming
 *   one of them, exactly as a browser sends it; anything else, a missing header and `null` included,
 *   is refused before any route or command runs. A browser sets `Origin` itself and a page's script
 *   cannot change it, so the list stops another site's pages from using the key in their visitors'
 *   browsers. It is not authentication: anything outside a browser can send any `Origin`, so the key
 *   still reads only what `theme:read` covers.
 * - **CORS.** The tokens route answers the preflight of a `GET` from any origin the same way, since the
 *   preflight carries no key and an answer that differed would say which origins have keys. The real
 *   request carries the key; its answer allows the request's origin only when the key lists it.
 * - **The limit.** See `rate-limit.ts`: a budget per visitor's address, under a ceiling for the key.
 */

import { THEME_READ_SCOPE } from '@lushly-dev/violet-afd/worker';
import type { Context } from 'hono';
import type { ApiKeyData, Bindings, Variables } from '../types.js';

type ApiContext = Context<{ Bindings: Bindings; Variables: Variables }>;

/** The one route a page's key reads: a node's resolved tokens, which the runtime asks for. */
const TOKENS_ROUTE = /^\/api\/v1\/nodes\/[^/]+\/tokens$/;

/** A key that holds `theme:read`, which a page's key carries alone. */
export function isPageKey(key: ApiKeyData): boolean {
	return Array.isArray(key.scopes) && key.scopes.includes(THEME_READ_SCOPE);
}

/** Whether the service checks the request's origin for this key: a page's key, or any key with origins. */
export function checksOrigin(key: ApiKeyData): boolean {
	return isPageKey(key) || (Array.isArray(key.origins) && key.origins.length > 0);
}

/**
 * The refusal for a key that may not be used from this request's origin, or null when it may. The
 * refusal is the same on every route and for every node, because it comes before either is read.
 */
export function originRefusal(c: ApiContext, key: ApiKeyData): Response | null {
	if (!checksOrigin(key)) return null;
	const origin = c.req.header('Origin');
	const listed = Array.isArray(key.origins) ? key.origins : [];
	// A page's key the service cannot hold to a branch, a list and `theme:read` alone (a seeded key
	// can be made by hand) is never used, whatever its origin
	const complete =
		!isPageKey(key) || (Boolean(key.node) && listed.length > 0 && key.scopes.length === 1);
	if (complete && origin !== undefined && listed.includes(origin)) {
		// The page may read the answer; `Vary: Origin` (the CORS middleware adds it to every answer)
		// keeps a cache from giving one origin's answer to another
		c.header('Access-Control-Allow-Origin', origin);
		return null;
	}

	// Not readable by the page that sent it, even from an origin `VIOLET_CORS_ORIGINS` lists
	c.header('Access-Control-Allow-Origin', undefined);

	const message = !complete
		? "This page's key is not bound to a node with a list of origins and theme:read alone, so the service refuses it everywhere"
		: origin === undefined
			? 'This key may be used only from the pages it lists, and the request has no Origin header'
			: "This key may be used only from the pages it lists, and the request's Origin is not one of them";
	return c.json(
		{
			success: false,
			error: {
				code: 'ORIGIN_NOT_ALLOWED',
				message,
				suggestion: complete
					? 'Load the theme from a page on an origin the key lists; for another site, ask whoever holds the deployment root key to make a key for its origin'
					: "Ask whoever holds the deployment root key to make the page's key with violet-key-create: theme:read alone, a node and its origins",
				retryable: false,
			},
			meta: { requestId: c.get('requestId') || 'unknown' },
		},
		403,
	);
}

/**
 * The origin the preflight of a page's `GET` of its node's tokens is answered with: the request's
 * own, for any well-formed origin, since the preflight carries no key to check it against. Null for
 * any other preflight, which the deployment's `VIOLET_CORS_ORIGINS` list decides as before.
 */
export function pagePreflightOrigin(c: ApiContext, origin: string): string | null {
	if (c.req.method !== 'OPTIONS') return null;
	if (!TOKENS_ROUTE.test(c.req.path)) return null;
	if (c.req.header('Access-Control-Request-Method') !== 'GET') return null;
	return isWellFormedOrigin(origin) ? origin : null;
}

function isWellFormedOrigin(origin: string): boolean {
	if (!origin || origin === 'null' || origin.includes('*')) return false;
	try {
		const url = new URL(origin);
		return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin;
	} catch {
		return false;
	}
}
