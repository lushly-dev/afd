/**
 * MCP Server Card (`spec/server-card.md`, SEP-2127, `server-card` profile `1.0`).
 *
 * Opt-in and off by default. Pass a {@link ServerCardConfig} as `serverCard` to serve `GET`,
 * `HEAD` and `OPTIONS` at `<mcp-path>/server-card` with `application/mcp-server-card+json`,
 * wildcard CORS headers on that route only, `Cache-Control: public, max-age=3600`, a
 * deterministic SHA-256 `ETag`, and `304 Not Modified` on a matching `If-None-Match`.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import {
	HttpRequestError,
	prereadBody,
	readBodyBytes,
	validateRequestHost,
	validateRequestTarget,
} from './http-security.js';

/** The SEP-2127 v1 Server Card JSON Schema URL emitted in `$schema`. */
export const SERVER_CARD_SCHEMA_URL =
	'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/** Media type of an MCP Server Card response (SC3). */
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';

/** `Cache-Control` sent on Server Card `200`, `304` and `204` responses (SC5). */
export const SERVER_CARD_CACHE_CONTROL = 'public, max-age=3600';

/** MCP 2026-07-28, served statelessly on `/mcp` (kept here to avoid an import cycle). */
const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** The protocol versions this server negotiates over Streamable HTTP, newest first. */
export const SERVER_CARD_NEGOTIATED_VERSIONS: readonly string[] = Object.freeze([
	MODERN_PROTOCOL_VERSION,
	...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v !== MODERN_PROTOCOL_VERSION),
]);

const CORS_ALLOW_METHODS = 'GET, HEAD, OPTIONS';
const CORS_ALLOW_HEADERS = 'Content-Type, If-None-Match';
const CORS_EXPOSE_HEADERS = 'ETag';
const MIN_NAME_CHARS = 3;
const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 100;
const MAX_TITLE_CHARS = 100;
const MAX_VERSION_CHARS = 255;

/** Source repository metadata in a Server Card (SC2). */
export interface ServerCardRepository {
	/** Hosting service, such as `"github"`. */
	source: string;
	/** Browsing or clone URL: an absolute lowercase `http://` or `https://` URI. */
	url: string;
	/** The hosting service's immutable repository identifier. */
	id?: string;
	/** Clean relative path inside a monorepo, such as `"endpoints/umbel"`. */
	subfolder?: string;
}

/** Configuration for an opt-in MCP Server Card (`spec/server-card.md`, SEP-2127). */
export interface ServerCardConfig {
	/** Reverse-DNS name, `<namespace>/<server>` (3 to 200 characters). */
	name: string;
	/** Human-readable description, 1 to 100 characters. */
	description: string;
	/**
	 * Public Streamable HTTP URL advertised in `remotes[0].url`, such as
	 * `https://example.com/mcp`. Its path decides the card route: `<path>/server-card`.
	 */
	remoteUrl: string;
	/**
	 * Card `version`. Defaults to the server's own `version`; `""` withholds it. Version ranges
	 * (`^1.2.3`, `1.x`, ...) are refused.
	 */
	version?: string;
	/** Display title, 1 to 100 characters. */
	title?: string;
	/** Homepage or documentation URL (`http://` or `https://`). */
	websiteUrl?: string;
	/** Source repository metadata. */
	repository?: ServerCardRepository;
	/**
	 * Protocol versions advertised on the remote. Defaults to every version this server
	 * negotiates over HTTP; each listed version must be one of them.
	 */
	supportedProtocolVersions?: string[];
}

/** A validated Server Card: its configuration and the route it is served on. */
export interface ServerCard extends Readonly<ServerCardConfig> {
	/** The HTTP route path, `<mcp-path>/server-card` (SC1). */
	readonly path: string;
}

/** A Server Card ready to serve: frozen bytes, `ETag` and route. */
export interface PreparedServerCard {
	readonly card: ServerCard;
	/** The serialized card document, as served. */
	readonly document: Record<string, unknown>;
	readonly bytes: Buffer;
	readonly etag: string;
	readonly path: string;
}

function invalid(message: string): Error {
	return new Error(`[AFD] server card ${message}`);
}

/** Length in Unicode scalar values, as the schema counts. */
function chars(value: string): number {
	return [...value].length;
}

function requireString(field: string, value: unknown): string {
	if (typeof value !== 'string') throw invalid(`${field} must be a string`);
	return value;
}

function validateName(name: string): void {
	const len = chars(name);
	if (len < MIN_NAME_CHARS || len > MAX_NAME_CHARS) {
		throw invalid(
			`name ${JSON.stringify(name)} must be between ${MIN_NAME_CHARS} and ${MAX_NAME_CHARS} characters`
		);
	}
	if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(name)) {
		throw invalid(`name ${JSON.stringify(name)} must match ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$`);
	}
}

function validateBoundedText(field: string, value: string, max: number): void {
	if (value.trim() === '' || chars(value) > max) {
		throw invalid(`${field} must be 1 to ${max} non-blank characters`);
	}
}

function validateVersion(version: string): void {
	if (chars(version) > MAX_VERSION_CHARS) {
		throw invalid(`version must be at most ${MAX_VERSION_CHARS} characters`);
	}
	if (version === '') return;
	const core = version.split(/[-+]/)[0] ?? '';
	const range =
		/^[\^~><=]/.test(version) ||
		version.includes('*') ||
		/\s/.test(version) ||
		(core.includes('.') && core.split('.').some((segment) => segment.toLowerCase() === 'x'));
	if (range) {
		throw invalid(
			`version ${JSON.stringify(version)} must not be a version range or contain whitespace`
		);
	}
}

// RFC 3986 character classes, with AFD's `'` exclusion where SC2 asks for it.
const UNRESERVED_SUBDELIMS = 'A-Za-z0-9\\-._~!$&()*+,;=';
const REG_NAME = new RegExp(`^(?:[${UNRESERVED_SUBDELIMS}]|%[0-9A-Fa-f]{2})+$`);
const IPVFUTURE = new RegExp(`^[vV][0-9A-Fa-f]+\\.[${UNRESERVED_SUBDELIMS}:]+$`);
const PCHAR = "A-Za-z0-9\\-._~!$&'()*+,;=:@";
const PATH = new RegExp(`^(?:/(?:[${PCHAR}]|%[0-9A-Fa-f]{2})*)*$`);
const QUERY_OR_FRAGMENT = new RegExp(`^(?:[${PCHAR}/?]|%[0-9A-Fa-f]{2})*$`);
const DISALLOWED_URI_CHARS = /["'\\<>`{}|^]/;

function isIpv6(literal: string): boolean {
	try {
		return new URL(`http://[${literal}]/`).hostname !== '';
	} catch {
		return false;
	}
}

function isStrictPort(port: string): boolean {
	return /^[0-9]+$/.test(port) && Number(port) <= 65535;
}

function validateAuthority(what: string, url: string, authority: string): void {
	const bad = () => invalid(`${what} ${JSON.stringify(url)} has an invalid host or port`);
	if (authority === '' || authority.includes('@')) {
		throw invalid(`${what} ${JSON.stringify(url)} must carry a valid host without userinfo`);
	}
	if (authority.startsWith('[')) {
		const close = authority.indexOf(']');
		if (close < 0) throw bad();
		const inner = authority.slice(1, close);
		if (!(inner !== '' && (isIpv6(inner) || IPVFUTURE.test(inner)))) throw bad();
		const after = authority.slice(close + 1);
		if (after !== '' && !(after.startsWith(':') && isStrictPort(after.slice(1)))) throw bad();
		return;
	}
	if (authority.includes(']')) throw bad();
	const colon = authority.indexOf(':');
	const host = colon < 0 ? authority : authority.slice(0, colon);
	const port = colon < 0 ? undefined : authority.slice(colon + 1);
	if (host === '' || !REG_NAME.test(host)) throw bad();
	if (port !== undefined && !isStrictPort(port)) throw bad();
}

/** Split `scheme://authority<tail>`, refusing anything but visible-ASCII lowercase http(s). */
function splitHttpUri(what: string, url: string): { authority: string; tail: string } {
	if (url === '' || !/^[\x21-\x7e]+$/.test(url) || DISALLOWED_URI_CHARS.test(url)) {
		throw invalid(`${what} ${JSON.stringify(url)} must be a visible-ASCII http or https URI`);
	}
	const sep = url.indexOf('://');
	if (sep < 0) throw invalid(`${what} ${JSON.stringify(url)} must start with http:// or https://`);
	const scheme = url.slice(0, sep);
	if (scheme !== 'http' && scheme !== 'https') {
		throw invalid(`${what} ${JSON.stringify(url)} must use a lowercase http or https scheme`);
	}
	const rest = url.slice(sep + 3);
	const end = rest.search(/[/?#]/);
	const authority = end < 0 ? rest : rest.slice(0, end);
	const tail = end < 0 ? '' : rest.slice(end);
	validateAuthority(what, url, authority);
	return { authority, tail };
}

function validateHttpUri(what: string, url: string): void {
	const { tail } = splitHttpUri(what, url);
	const hash = tail.indexOf('#');
	const beforeFragment = hash < 0 ? tail : tail.slice(0, hash);
	if (hash >= 0) {
		const fragment = tail.slice(hash + 1);
		if (fragment.includes('#') || !QUERY_OR_FRAGMENT.test(fragment)) {
			throw invalid(`${what} ${JSON.stringify(url)} has an invalid URI fragment`);
		}
	}
	const q = beforeFragment.indexOf('?');
	const path = q < 0 ? beforeFragment : beforeFragment.slice(0, q);
	if (q >= 0 && !QUERY_OR_FRAGMENT.test(beforeFragment.slice(q + 1))) {
		throw invalid(`${what} ${JSON.stringify(url)} has an invalid URI query`);
	}
	if (!PATH.test(path)) throw invalid(`${what} ${JSON.stringify(url)} has an invalid URI path`);
}

/** Validate the remote URL (no query or fragment) and derive `<mcp-path>/server-card` (SC1). */
function remoteUrlPath(url: string): string {
	if (url.includes('?') || url.includes('#')) {
		throw invalid(
			`remote URL ${JSON.stringify(url)} must not contain query, fragment or disallowed URI characters`
		);
	}
	const { tail } = splitHttpUri('remote URL', url);
	if (!PATH.test(tail)) {
		throw invalid(`remote URL ${JSON.stringify(url)} has an invalid URI path`);
	}
	const trimmed = tail.replace(/\/+$/, '');
	return `${trimmed}/server-card`;
}

function validateRepository(repository: unknown): ServerCardRepository {
	if (typeof repository !== 'object' || repository === null || Array.isArray(repository)) {
		throw invalid('repository must be an object');
	}
	const repo = repository as Record<string, unknown>;
	const source = requireString('repository source', repo.source);
	if (source.trim() === '') throw invalid('repository source must not be empty');
	const url = requireString('repository url', repo.url);
	validateHttpUri('repository url', url);
	const out: ServerCardRepository = { source, url };
	if (repo.id !== undefined) {
		const id = requireString('repository id', repo.id);
		if (id.trim() === '') throw invalid('repository id must not be empty');
		out.id = id;
	}
	if (repo.subfolder !== undefined) {
		const subfolder = requireString('repository subfolder', repo.subfolder);
		if (
			subfolder.trim() === '' ||
			subfolder.startsWith('/') ||
			subfolder.includes('\\') ||
			subfolder.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
		) {
			throw invalid(
				`repository subfolder ${JSON.stringify(subfolder)} must be a clean relative path`
			);
		}
		out.subfolder = subfolder;
	}
	return out;
}

function validateProtocolVersions(versions: unknown): string[] {
	if (!Array.isArray(versions)) throw invalid('supportedProtocolVersions must be an array');
	const out: string[] = [];
	for (const version of versions) {
		if (typeof version !== 'string' || !/^[\x21-\x7e]+$/.test(version)) {
			throw invalid(`protocol version ${JSON.stringify(version)} must be non-empty visible ASCII`);
		}
		if (!SERVER_CARD_NEGOTIATED_VERSIONS.includes(version)) {
			throw invalid(`protocol version ${JSON.stringify(version)} is not supported by this server`);
		}
		if (out.includes(version)) {
			throw invalid(`protocol version ${JSON.stringify(version)} is listed more than once`);
		}
		out.push(version);
	}
	if (out.length === 0) throw invalid('supportedProtocolVersions must not be empty');
	return out;
}

/**
 * Validate a Server Card configuration (SC2) and derive its route (SC1). Throws an `Error` whose
 * message starts with `[AFD] server card` when the configuration is invalid, so a server never
 * serves a schema-invalid card.
 */
export function createServerCard(config: ServerCardConfig): ServerCard {
	if (typeof config !== 'object' || config === null) {
		throw invalid('configuration must be an object');
	}
	const name = requireString('name', config.name);
	validateName(name);
	const description = requireString('description', config.description);
	validateBoundedText('description', description, MAX_DESCRIPTION_CHARS);
	const remoteUrl = requireString('remoteUrl', config.remoteUrl);
	const path = remoteUrlPath(remoteUrl);
	const card: ServerCardConfig & { path: string } = { name, description, remoteUrl, path };
	if (config.version !== undefined) {
		const version = requireString('version', config.version);
		validateVersion(version);
		card.version = version;
	}
	if (config.title !== undefined) {
		const title = requireString('title', config.title);
		validateBoundedText('title', title, MAX_TITLE_CHARS);
		card.title = title;
	}
	if (config.websiteUrl !== undefined) {
		const websiteUrl = requireString('websiteUrl', config.websiteUrl);
		validateHttpUri('websiteUrl', websiteUrl);
		card.websiteUrl = websiteUrl;
	}
	if (config.repository !== undefined) card.repository = validateRepository(config.repository);
	if (config.supportedProtocolVersions !== undefined) {
		card.supportedProtocolVersions = validateProtocolVersions(config.supportedProtocolVersions);
	}
	return Object.freeze(card);
}

/** The card document (SEP-2127), with `version` resolved. Key order is fixed. */
function cardDocument(card: ServerCard, version: string): Record<string, unknown> {
	const doc: Record<string, unknown> = { $schema: SERVER_CARD_SCHEMA_URL, name: card.name };
	if (card.title !== undefined) doc.title = card.title;
	doc.description = card.description;
	doc.version = version;
	if (card.websiteUrl !== undefined) doc.websiteUrl = card.websiteUrl;
	if (card.repository) {
		const { source, url, id, subfolder } = card.repository;
		doc.repository = {
			source,
			url,
			...(id !== undefined && { id }),
			...(subfolder !== undefined && { subfolder }),
		};
	}
	doc.remotes = [
		{
			type: 'streamable-http',
			url: card.remoteUrl,
			supportedProtocolVersions: [
				...(card.supportedProtocolVersions ?? SERVER_CARD_NEGOTIATED_VERSIONS),
			],
		},
	];
	return doc;
}

/** Strong `ETag`: the first 32 lowercase hex characters (128 bits) of SHA-256 of `body`. */
export function computeServerCardEtag(body: Uint8Array): string {
	return `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
}

/**
 * Validate `config`, resolve an unset `version` from the server's own (`fallbackVersion`), and
 * freeze the bytes and `ETag` served on every request.
 */
export function prepareServerCard(
	config: ServerCardConfig,
	fallbackVersion: string
): PreparedServerCard {
	const card = createServerCard(config);
	const version = card.version ?? fallbackVersion;
	validateVersion(version);
	const document = cardDocument(card, version);
	const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
	return Object.freeze({
		card,
		document,
		bytes,
		etag: computeServerCardEtag(bytes),
		path: card.path,
	});
}

function trimOws(value: string): string {
	// A linear scan: a trailing `[\t ]+$` regex backtracks quadratically on a run of tabs.
	let start = 0;
	let end = value.length;
	while (start < end && (value[start] === ' ' || value[start] === '\t')) start++;
	while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
	return value.slice(start, end);
}

function stripWeak(tag: string): string {
	return tag.startsWith('W/') ? tag.slice(2) : tag;
}

function isQuotedTag(tag: string): boolean {
	return (
		tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"') && !tag.slice(1, -1).includes('"')
	);
}

function splitOutsideQuotes(value: string): string[] {
	const parts: string[] = [];
	let inQuotes = false;
	let start = 0;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (ch === '"') inQuotes = !inQuotes;
		else if (ch === ',' && !inQuotes) {
			parts.push(value.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(value.slice(start));
	return parts;
}

/**
 * RFC 9110 §13.1.2 weak comparison of an `If-None-Match` value against `etag` (SC5): `*`, an
 * exact quoted tag, a `W/` weak tag, or any tag in a comma-separated list. Unquoted tags and a
 * lowercase `w/` do not match. Node decodes header bytes as Latin-1, so an `obs-text` byte in
 * another tag of the list leaves a valid match intact.
 */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
	if (ifNoneMatch === undefined) return false;
	const trimmed = trimOws(ifNoneMatch);
	if (trimmed === '') return false;
	if (trimmed === '*') return true;
	const target = stripWeak(etag);
	if (!isQuotedTag(target)) return false;
	return splitOutsideQuotes(trimmed).some((candidate) => {
		const bare = stripWeak(trimOws(candidate));
		return isQuotedTag(bare) && bare === target;
	});
}

function setCors(res: ServerResponse): void {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
	res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
	res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
}

/** Every value of header `name` (lower case) the request carried, repeats included. */
function rawHeaderValues(req: IncomingMessage, name: string): string[] {
	const values: string[] = [];
	for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
		if (req.rawHeaders[i]?.toLowerCase() === name) values.push(req.rawHeaders[i + 1] ?? '');
	}
	return values;
}

/**
 * The request body's length, or more than `maxBytes` once it passes the cap: a body the host
 * already read (`handler(req, res, body)`) counts, and a body that breaks off is HTTP 400.
 */
async function requestBodyLength(req: IncomingMessage, maxBytes: number): Promise<number> {
	const preread = prereadBody(req);
	if (preread) return preread.length;
	let body: Buffer | undefined;
	try {
		body = await readBodyBytes(req, maxBytes);
	} catch {
		throw new HttpRequestError(400, 'Request body could not be read');
	}
	return body === undefined ? maxBytes + 1 : body.length;
}

export interface ServeServerCardOptions {
	host: string;
	allowedHosts?: string[];
	maxBodyBytes: number;
}

/**
 * Serve `card` for `req` (SC3 to SC6): `Host` validation and the body cap first, then the
 * method's response. Refusals throw {@link HttpRequestError} before any CORS header is set.
 * Browser `Origin` checks do not apply: the card is readable cross-origin.
 */
export async function serveServerCard(
	req: IncomingMessage,
	res: ServerResponse,
	card: PreparedServerCard,
	options: ServeServerCardOptions
): Promise<void> {
	// Node keeps the first of repeated Host headers; RFC 9112 §3.2 requires refusing them.
	if (rawHeaderValues(req, 'host').length > 1) {
		throw new HttpRequestError(400, 'Multiple Host headers');
	}
	// WHATWG URL accepts an empty port (`localhost:`) and turns non-ASCII into punycode; SC6
	// refuses both, as Rust and Python do.
	if (/[^\x21-\x7e]|:$/.test(req.headers.host ?? '')) {
		throw new HttpRequestError(400, 'Invalid Host header');
	}
	validateRequestHost(req, options);
	validateRequestTarget(req);
	if ((await requestBodyLength(req, options.maxBodyBytes)) > options.maxBodyBytes) {
		throw new HttpRequestError(413, 'Request body is too large');
	}
	const method = req.method ?? 'GET';
	res.setHeader('X-Content-Type-Options', 'nosniff');
	if (method === 'OPTIONS') {
		setCors(res);
		res.setHeader('Cache-Control', SERVER_CARD_CACHE_CONTROL);
		res.writeHead(204);
		res.end();
		return;
	}
	if (method !== 'GET' && method !== 'HEAD') {
		res.writeHead(405, {
			Allow: CORS_ALLOW_METHODS,
			'Content-Type': 'text/plain; charset=utf-8',
			'Cache-Control': 'no-store',
		});
		res.end('Method Not Allowed\n');
		return;
	}
	setCors(res);
	res.setHeader('Cache-Control', SERVER_CARD_CACHE_CONTROL);
	res.setHeader('ETag', card.etag);
	if (rawHeaderValues(req, 'if-none-match').some((value) => etagMatches(value, card.etag))) {
		res.writeHead(304);
		res.end();
		return;
	}
	res.writeHead(200, {
		'Content-Type': SERVER_CARD_MEDIA_TYPE,
		'Content-Length': card.bytes.length,
	});
	res.end(method === 'HEAD' ? undefined : card.bytes);
}
