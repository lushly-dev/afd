/**
 * narrowBetterFetch: a Vite plugin for Loam's `auth` chunk that narrows unused `@better-fetch/fetch`
 * features (`applySchemaPlugin` schema validation, `createRetryStrategy`, `getAuthHeader`,
 * `parseStandardSchema`) with fail-closed checks, while preserving `config.query` merging and all
 * Better Auth browser client behavior (cookie-based `credentials: 'same-origin'`, no Better Fetch
 * schemas or retry policies).
 */

import { createHash } from 'node:crypto';

const BETTER_FETCH = /[\\/]@better-fetch[\\/]fetch[\\/]dist[\\/]index\.js(\?.*)?$/;
const BETTER_AUTH_URL = /[\\/]better-auth[\\/]dist[\\/]utils[\\/]url\.mjs(\?.*)?$/;
// Reviewed SHA-256 of better-auth/dist/utils/url.mjs (LF-normalized). Any upstream change to URL
// validation or parsing fails closed until reviewed.
const REVIEWED_BETTER_AUTH_URL_SHA256 =
	'027caa4c6bcca560d9d30cd5da6cd66e9faa7a440a0a56cb45cee19efa94969a';

function replaceSlice(source, startMarker, endMarker, replacement, label) {
	const start = source.indexOf(startMarker);
	if (start === -1) {
		throw new Error(
			`narrow-auth: @better-fetch/fetch ${label} start marker changed; review scripts/narrow-auth.mjs`
		);
	}
	const end = source.indexOf(endMarker, start + startMarker.length);
	if (end === -1) {
		throw new Error(
			`narrow-auth: @better-fetch/fetch ${label} end marker changed; review scripts/narrow-auth.mjs`
		);
	}
	return `${source.slice(0, start)}${replacement}\n${source.slice(end)}`;
}

export function narrowBetterFetchSource(source) {
	let next = source;
	next = replaceSlice(
		next,
		'var LinearRetryStrategy = class',
		'const methods =',
		'function createRetryStrategy() { throw new Error("narrow-auth: @better-fetch/fetch retry strategy is disabled in Loam web"); }',
		'retry'
	);
	next = replaceSlice(
		next,
		'const getAuthHeader =',
		'const JSON_RE =',
		'const getAuthHeader = async (options) => { if (options?.auth) throw new Error("narrow-auth: @better-fetch/fetch auth header option is disabled in Loam web"); return {}; };',
		'authHeader'
	);
	next = replaceSlice(
		next,
		'async function parseStandardSchema',
		'const betterFetch =',
		[
			'async function parseStandardSchema() { throw new Error("narrow-auth: @better-fetch/fetch Standard Schema validation is disabled in Loam web"); }',
			'const _objectSpread2 = (target, ...sources) => Object.assign(target, ...sources);',
		].join('\n'),
		'parseStandardSchema+babelHelpers'
	);
	next = replaceSlice(
		next,
		'const applySchemaPlugin =',
		'const createFetch =',
		[
			'const applySchemaPlugin = (config) => ({',
			'  id: "apply-schema",',
			'  name: "Apply Schema",',
			'  version: "1.0.0",',
			'  async init(url, options) {',
			'    if (config.schema || config.plugins?.some((p) => p?.schema)) {',
			'      throw new Error("narrow-auth: @better-fetch/fetch schema plugin is disabled in Loam web");',
			'    }',
			'    const opts = config.query !== void 0 ? { ...options, query: { ...config.query, ...options?.query } } : options;',
			'    return options !== void 0 || config.query !== void 0 ? { url, options: opts } : { url };',
			'  },',
			'});',
		].join('\n'),
		'applySchemaPlugin'
	);
	return next;
}

export function narrowBetterAuthUrlSource(source) {
	const digest = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
	if (digest !== REVIEWED_BETTER_AUTH_URL_SHA256) {
		throw new Error(
			`narrow-auth: better-auth utils/url.mjs changed shape (sha256 ${digest}); review scripts/narrow-auth.mjs`
		);
	}
	return [
		'import { BetterAuthError } from "@better-auth/core/error";',
		'export function trimTrailingSlashes(value) {',
		'  let end = value.length;',
		'  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;',
		'  return end === value.length ? value : value.slice(0, end);',
		'}',
		'function withPath(url, path = "/api/auth") {',
		'  let parsed;',
		'  try { parsed = new URL(url); } catch (cause) { throw new BetterAuthError(`Invalid base URL: ${url}. Please provide a valid base URL.`, { cause }); }',
		'  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new BetterAuthError(`Invalid base URL: ${url}. URL must include \'http://\' or \'https://\'`);',
		'  if ((trimTrailingSlashes(parsed.pathname) || "/") !== "/") return url;',
		'  const trimmed = trimTrailingSlashes(url);',
		'  if (!path || path === "/") return trimmed;',
		'  return `${trimmed}${path.startsWith("/") ? path : `/${path}`}`;',
		'}',
		'export function getBaseURL(url, path, request) {',
		'  if (url) return withPath(url, path);',
		'  if (request) throw new Error("narrow-auth: server-side Request baseURL resolution is disabled in Loam web");',
		'  if (typeof window !== "undefined" && window.location) return withPath(window.location.origin, path);',
		'}',
		'const fail = (name) => { throw new Error(`narrow-auth: better-auth utils/url.${name} is disabled in Loam web`); };',
		'export function getOrigin(url) { try { const o = new URL(url).origin; return o === "null" ? null : o; } catch { return null; } }',
		'export function getHost() { fail("getHost"); }',
		'export function getHostFromSource() { fail("getHostFromSource"); }',
		'export function getProtocol() { fail("getProtocol"); }',
		'export function getProtocolFromSource() { fail("getProtocolFromSource"); }',
		'export function isDynamicBaseURLConfig() { return false; }',
		'export function isRequestLike() { return false; }',
		'export function matchesHostPattern() { fail("matchesHostPattern"); }',
		'export function resolveBaseURL() { fail("resolveBaseURL"); }',
		'export function resolveDynamicBaseURL() { fail("resolveDynamicBaseURL"); }',
		'',
	].join('\n');
}

export function narrowBetterFetch() {
	return {
		name: 'loam-narrow-better-fetch',
		enforce: 'pre',
		transform(code, id) {
			if (BETTER_FETCH.test(id)) return { code: narrowBetterFetchSource(code), map: null };
			if (BETTER_AUTH_URL.test(id)) return { code: narrowBetterAuthUrlSource(code), map: null };
			return null;
		},
	};
}
