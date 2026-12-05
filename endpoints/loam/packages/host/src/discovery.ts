/**
 * @fileoverview M4 discovery documents and registry entry helpers (phase 6 specification, sections 3.4,
 * 11.4 and 11.5; step 10):
 *
 * - `<base>mcp/server-card` (`application/mcp-server-card+json`): SEP-2127 Server Card, on by default
 *   (`[discovery] server_card = true`). Carries workspace identity, transport and supported MCP protocol
 *   versions, and no package version (`""`), tools, instances, projects, members or people.
 * - `/.well-known/ai-catalog.json` (`application/ai-catalog+json`): off by default (`[discovery] ai_catalog`).
 * - `<base>mcp/agents.md` (`text/markdown; charset=utf-8`): off by default (`[discovery] agent_guide`),
 *   generated from the hosted MCP registry (`HOSTED_MCP_COMMANDS`) and OAuth discovery metadata.
 *
 * These are the only routes on the hosted server that send CORS headers to any origin (`Access-Control-Allow-Origin: *`,
 * `Access-Control-Allow-Methods: GET`). Disabled documents return 404 without CORS headers.
 */

import { createHash } from 'node:crypto';
import { OAUTH_SCOPES } from '@lushly-dev/loam-identity';
import type { ServerDiscoveryV1 } from '@lushly-dev/loam-manifest/server';
import { INERT_POLICY } from './headers.js';

export const SERVER_JSON_SCHEMA_URL =
	'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
export const SERVER_CARD_SCHEMA_URL =
	'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
export const AI_CATALOG_MEDIA_TYPE = 'application/ai-catalog+json';
export const AGENT_GUIDE_MEDIA_TYPE = 'text/markdown; charset=utf-8';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(['2026-07-28', '2025-11-25'] as const);
export const DISCOVERY_CACHE_CONTROL = 'public, max-age=3600';

const DISCOVERY_CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	'access-control-allow-origin': '*',
	'access-control-allow-methods': 'GET',
	'access-control-allow-headers': 'Content-Type, If-None-Match',
	'access-control-expose-headers': 'ETag',
});

export interface ServerJsonDocument {
	readonly $schema: typeof SERVER_JSON_SCHEMA_URL;
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly version: string;
	readonly packages: readonly [
		{
			readonly registryType: 'oci';
			readonly identifier: string;
			readonly transport: {
				readonly type: 'streamable-http';
				readonly url: string;
			};
		},
	];
}

export interface ServerCardDocument {
	readonly $schema: typeof SERVER_CARD_SCHEMA_URL;
	readonly name: string;
	readonly title: string;
	readonly description: string;
	/** Empty string so the card satisfies SEP-2127's required `version: string` without disclosing a version. */
	readonly version: '';
	readonly remotes: readonly [
		{
			readonly type: 'streamable-http';
			readonly url: string;
			readonly supportedProtocolVersions: readonly string[];
		},
	];
}

export interface AiCatalogEntry {
	readonly identifier: string;
	readonly type: typeof SERVER_CARD_MEDIA_TYPE;
	readonly url: string;
}

export interface AiCatalogDocument {
	readonly specVersion: '1.0';
	readonly entries: readonly AiCatalogEntry[];
}

export interface DiscoveryCommandSummary {
	readonly name: string;
	readonly description: string;
}

export interface DiscoveryRoutes {
	/**
	 * Matches one of the three enabled discovery paths on the raw request path; returns `undefined` when
	 * the path is not a discovery route or that document is disabled so the host answers 404 without CORS.
	 */
	match(path: string, method: string, ifNoneMatch?: string): Response | undefined;
}

const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;

function trimEdgeChars(value: string, chars: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && chars.includes(value[start] as string)) start += 1;
	while (end > start && chars.includes(value[end - 1] as string)) end -= 1;
	return value.slice(start, end);
}

function trimTrailingChars(value: string, chars: string): string {
	let end = value.length;
	while (end > 0 && chars.includes(value[end - 1] as string)) end -= 1;
	return value.slice(0, end);
}

function normalizeIpv6Host(rawHost: string): string {
	const slug = trimEdgeChars(rawHost.replace(/[^a-z0-9]+/g, '-'), '-');
	return slug ? `ip6-${slug}` : 'ip6-localhost';
}

/** Reverse-DNS namespace derived from `origin`'s hostname, matching SEP-2127's `^[a-zA-Z0-9.-]+$`. */
function reverseDnsNamespace(origin: string): string {
	const rawHost = new URL(origin).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
	if (IPV4_RE.test(rawHost)) return rawHost;
	if (rawHost.includes(':')) return normalizeIpv6Host(rawHost);
	const labels = rawHost
		.split('.')
		.filter(Boolean)
		.map((label) => label.replace(/[^a-z0-9-]/g, ''))
		.filter(Boolean);
	return labels.length > 0 ? labels.reverse().join('.') : 'localhost';
}

/** Sanitizes a workspace id into SEP-2127's server-name segment (`^[a-zA-Z0-9._-]+$`). */
function sanitizeCardSegment(id: string): string {
	const cleaned = trimEdgeChars(id.replace(/[^a-zA-Z0-9._-]/g, '-'), '-');
	return cleaned.length > 0 ? cleaned : 'workspace';
}

/** Builds the SEP-2127 `name` (`<reverse-dns>/<workspace-id>`) within the 200-character limit. */
export function serverCardName(origin: string, workspaceId: string): string {
	const rawNs = reverseDnsNamespace(origin);
	const ns =
		rawNs.length > 198 ? trimTrailingChars(rawNs.slice(0, 198), '.-') || 'localhost' : rawNs;
	const seg = sanitizeCardSegment(workspaceId);
	const combined = `${ns}/${seg}`;
	if (combined.length <= 200) return combined;
	const maxSeg = Math.max(1, 200 - ns.length - 1);
	return `${ns}/${seg.slice(0, maxSeg)}`;
}

/** Builds the AI Catalog URN identifier (`urn:air:<publisher>:mcp:<name>`) from SEP-2127 discovery.md. */
export function aiCatalogIdentifier(origin: string, workspaceId: string): string {
	const rawHost = new URL(origin).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
	const host = rawHost.includes(':') ? normalizeIpv6Host(rawHost) : rawHost;
	return `urn:air:${host}:mcp:${sanitizeCardSegment(workspaceId)}`;
}

/** Builds the MCP Registry `server.json` for Loam's OCI image (section 11.4). */
export function buildServerJson(version: string): ServerJsonDocument {
	return {
		$schema: SERVER_JSON_SCHEMA_URL,
		name: 'io.github.lushly-dev/loam',
		title: 'Loam',
		description:
			"An agent-first application shell: a workspace's projects, members and apps as MCP tools",
		version,
		packages: [
			{
				registryType: 'oci',
				identifier: `ghcr.io/lushly-dev/loam-host:${version}`,
				transport: {
					type: 'streamable-http',
					url: 'https://{host}/mcp',
				},
			},
		],
	};
}

/** Builds the public SEP-2127 Server Card for a hosted workspace (section 11.5). */
export function buildServerCard(options: {
	readonly origin: string;
	readonly basePath: string;
	readonly workspace: { readonly id: string; readonly name: string };
}): ServerCardDocument {
	const title = options.workspace.name.trim().slice(0, 100) || options.workspace.id.slice(0, 100);
	return {
		$schema: SERVER_CARD_SCHEMA_URL,
		name: serverCardName(options.origin, options.workspace.id),
		title,
		description: 'Loam workspace MCP server',
		version: '',
		remotes: [
			{
				type: 'streamable-http',
				url: `${options.origin}${options.basePath}mcp`,
				supportedProtocolVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
			},
		],
	};
}

/** Builds the optional `/.well-known/ai-catalog.json` document (section 11.5). */
export function buildAiCatalog(options: {
	readonly origin: string;
	readonly basePath: string;
	readonly workspace: { readonly id: string };
	readonly includeServerCard: boolean;
}): AiCatalogDocument {
	return {
		specVersion: '1.0',
		entries: options.includeServerCard
			? [
					{
						identifier: aiCatalogIdentifier(options.origin, options.workspace.id),
						type: SERVER_CARD_MEDIA_TYPE,
						url: `${options.origin}${options.basePath}mcp/server-card`,
					},
				]
			: [],
	};
}

function escapeMarkdownCell(value: string): string {
	return value.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim();
}

const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
	'loam:read': 'Required for every request, read commands, and AFD discovery tools.',
	'loam:write': 'Required in addition to `loam:read` for mutations.',
	offline_access: 'Optional; requests a rotating refresh token.',
});

function sanitizeHeading(value: string): string {
	return value.replace(/\r?\n/g, ' ').trim();
}

/**
 * Generates `<base>mcp/agents.md` from the live hosted command registry (section 11.5): how to connect
 * (OAuth 2.1 with PKCE and the Loam scopes) and `HOSTED_MCP_COMMANDS` with their descriptions. Never
 * lists mounted instances, app commands, projects, members, secrets, or a server version.
 */
export function buildAgentGuide(options: {
	readonly origin: string;
	readonly basePath: string;
	readonly workspace: { readonly id: string; readonly name: string };
	readonly providerPath: string;
	readonly serverCardEnabled: boolean;
	readonly commands: readonly DiscoveryCommandSummary[];
}): string {
	const mcpUrl = `${options.origin}${options.basePath}mcp`;
	const prmUrl = `${options.origin}/.well-known/oauth-protected-resource${options.basePath}mcp`;
	const asUrl = `${options.origin}/.well-known/oauth-authorization-server${options.providerPath}`;
	const cardUrl = `${options.origin}${options.basePath}mcp/server-card`;
	const workspaceTitle =
		sanitizeHeading(options.workspace.name) || sanitizeHeading(options.workspace.id);

	const lines: string[] = [
		`# ${workspaceTitle} — Loam MCP Agent Guide`,
		'',
		'## Connection',
		'',
		`- **MCP endpoint (Streamable HTTP):** \`${mcpUrl}\``,
		`- **Supported MCP protocol versions:** ${SUPPORTED_MCP_PROTOCOL_VERSIONS.map((v) => `\`${v}\``).join(', ')}`,
	];
	if (options.serverCardEnabled) {
		lines.push(`- **Server Card:** \`${cardUrl}\``);
	}
	lines.push(
		'',
		'## Authentication (OAuth 2.1)',
		'',
		"Every request to the MCP endpoint requires an OAuth 2.1 Bearer access token issued by this workspace's provider for a signed-in person:",
		'',
		`1. Sending an unauthenticated request to \`${mcpUrl}\` returns \`401 Unauthorized\` with a \`WWW-Authenticate\` header pointing to \`${prmUrl}\`.`,
		`2. Read the authorization server metadata from \`${asUrl}\`.`,
		`3. Complete the OAuth 2.1 Authorization Code flow with PKCE (\`S256\`) and set \`resource=${mcpUrl}\`.`,
		"4. Approve the connection on Loam's consent page to receive a person-bound JWT access token.",
		'',
		'### Scopes',
		''
	);
	for (const scope of OAUTH_SCOPES) {
		const note = SCOPE_DESCRIPTIONS[scope] ?? 'OAuth scope issued by this workspace provider.';
		lines.push(`- \`${scope}\` — ${note}`);
	}
	lines.push(
		'',
		'## Commands',
		'',
		"The hosted MCP surface serves the workspace commands below (plus AFD's discovery meta-tools). App commands and mounted instances run through the shell and are not exposed on this endpoint.",
		'',
		'| Command | Description |',
		'| --- | --- |'
	);
	for (const command of options.commands) {
		lines.push(
			`| \`${escapeMarkdownCell(command.name)}\` | ${escapeMarkdownCell(command.description)} |`
		);
	}
	lines.push('');
	return lines.join('\n');
}

/** Strong ETag derived from SHA-256 of the exact response body bytes. */
export function computeEtag(body: Uint8Array): string {
	const digest = createHash('sha256').update(body).digest('hex').slice(0, 32);
	return `"${digest}"`;
}

/**
 * RFC 9110 §13.1.2 `If-None-Match` weak comparison against `etag`: matches `*`, an exact quoted tag,
 * a weak tag (`W/"..."`), or any tag in a comma-separated list.
 */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
	if (!ifNoneMatch) return false;
	const trimmed = ifNoneMatch.trim();
	if (trimmed === '*') return true;
	const bare = etag.replace(/^W\//, '');
	const tags = trimmed.match(/(?:W\/)?"[^"]*"/g);
	if (!tags) return false;
	return tags.some((candidate) => candidate.replace(/^W\//, '') === bare);
}

interface PreparedDocument {
	readonly contentType: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly etag: string;
}

function prepareDocument(contentType: string, text: string): PreparedDocument {
	const encoded = new TextEncoder().encode(text);
	const bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
	bytes.set(encoded);
	return {
		contentType,
		bytes,
		etag: computeEtag(bytes),
	};
}

function serveDiscoveryDocument(
	doc: PreparedDocument,
	method: string,
	ifNoneMatch: string | undefined
): Response {
	if (method === 'OPTIONS') {
		return new Response(null, {
			status: 204,
			headers: {
				...DISCOVERY_CORS_HEADERS,
				'cache-control': DISCOVERY_CACHE_CONTROL,
				'content-security-policy': INERT_POLICY,
			},
		});
	}
	if (method !== 'GET' && method !== 'HEAD') {
		return new Response('Method Not Allowed\n', {
			status: 405,
			headers: {
				allow: 'GET, HEAD, OPTIONS',
				'content-type': 'text/plain; charset=utf-8',
				'cache-control': 'no-store',
				'content-security-policy': INERT_POLICY,
			},
		});
	}
	if (etagMatches(ifNoneMatch, doc.etag)) {
		return new Response(null, {
			status: 304,
			headers: {
				etag: doc.etag,
				'cache-control': DISCOVERY_CACHE_CONTROL,
				'content-security-policy': INERT_POLICY,
				...DISCOVERY_CORS_HEADERS,
			},
		});
	}
	return new Response(method === 'HEAD' ? null : doc.bytes, {
		status: 200,
		headers: {
			'content-type': doc.contentType,
			'content-length': String(doc.bytes.byteLength),
			etag: doc.etag,
			'cache-control': DISCOVERY_CACHE_CONTROL,
			'content-security-policy': INERT_POLICY,
			...DISCOVERY_CORS_HEADERS,
		},
	});
}

/**
 * Prepares the enabled M4 discovery documents once at host startup (sections 3.4 and 11.5) and
 * returns a raw-path matcher. Disabled documents are omitted so they return 404 without CORS.
 */
export function createDiscoveryRoutes(options: {
	readonly discovery: ServerDiscoveryV1;
	readonly origin: string;
	readonly basePath: string;
	readonly workspace: { readonly id: string; readonly name: string };
	readonly providerPath: string;
	readonly commands: readonly DiscoveryCommandSummary[];
}): DiscoveryRoutes {
	const table = new Map<string, PreparedDocument>();
	if (options.discovery.server_card) {
		const card = buildServerCard({
			origin: options.origin,
			basePath: options.basePath,
			workspace: options.workspace,
		});
		table.set(
			`${options.basePath}mcp/server-card`,
			prepareDocument(SERVER_CARD_MEDIA_TYPE, `${JSON.stringify(card, null, 2)}\n`)
		);
	}
	if (options.discovery.ai_catalog) {
		const catalog = buildAiCatalog({
			origin: options.origin,
			basePath: options.basePath,
			workspace: options.workspace,
			includeServerCard: options.discovery.server_card,
		});
		table.set(
			'/.well-known/ai-catalog.json',
			prepareDocument(AI_CATALOG_MEDIA_TYPE, `${JSON.stringify(catalog, null, 2)}\n`)
		);
	}
	if (options.discovery.agent_guide) {
		const guide = buildAgentGuide({
			origin: options.origin,
			basePath: options.basePath,
			workspace: options.workspace,
			providerPath: options.providerPath,
			serverCardEnabled: options.discovery.server_card,
			commands: options.commands,
		});
		table.set(`${options.basePath}mcp/agents.md`, prepareDocument(AGENT_GUIDE_MEDIA_TYPE, guide));
	}
	return {
		match(path, method, ifNoneMatch) {
			const doc = table.get(path);
			if (!doc) return undefined;
			return serveDiscoveryDocument(doc, method, ifNoneMatch);
		},
	};
}
