/**
 * @fileoverview `formatRoute` (phase 2 specification, 6.1), in a module of its own so that only the URL's
 * chunk, which loads when stage B ends, holds it: first paint parses a URL and never formats one (2.4).
 */

import type { RouteV1 } from './router.js';

/** As the router's: a dot segment, or one holding a slash. Repeated so this chunk imports no router. */
const unsafe = (segment: string): boolean =>
	!segment || segment === '.' || segment === '..' || segment.includes('/');

/**
 * The absolute URL of `route` under `base`, each segment percent-encoded. It refuses a `.` or `..`
 * segment, and a `not-found` route, with a `TypeError`: `encodeURIComponent('..')` is `..`, which
 * `new URL` would walk out of the place it names (6.1).
 */
export function formatRoute(route: RouteV1, base: string): string {
	if (route.kind === 'not-found') throw new TypeError('A not-found route has no URL');
	const parts: string[] = [];
	let rest = route.kind === 'section' || route.kind === 'app' ? route.rest : [];
	// A setting's key is the fragment: `~/settings/<section>#<key>` (phase 4 specification, 3.5).
	const key = route.kind === 'section' && route.section === 'settings' ? rest[1] : undefined;
	if (key !== undefined) rest = rest.slice(0, 1);
	if (route.kind !== 'root') {
		parts.push(route.workspace);
		if ('project' in route && route.project !== undefined) parts.push('p', route.project);
		if (route.kind === 'section') parts.push('~', route.section, ...rest);
		if (route.kind === 'app') parts.push(route.instance, ...rest);
	}
	if ([...parts, ...(key === undefined ? [] : [key])].some(unsafe))
		throw new TypeError('A route segment may not be `.`, `..` or hold `/`');
	const encoded = parts.map(encodeURIComponent).join('/');
	const root = new URL(base);
	// On non-http(s) schemes (`loam:` on macOS and Linux), return a document-relative `#/...` fragment so
	// links and history writes preserve the current document's pathname (e.g. `index.html`) and query (#3863).
	// `./` on http(s) prevents an empty first segment from leaving the base.
	const url = /^https?:$/.test(root.protocol) ? new URL(`./${encoded}`, root).href : `#/${encoded}`;
	return key === undefined ? url : `${url}#${encodeURIComponent(key)}`;
}
