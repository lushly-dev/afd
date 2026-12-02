/**
 * P6-E6 (phase 6 specification, sections 11.4, 11.5 and 19, "Units" place):
 * Validates `endpoints/loam/packages/host/server.json` against the vendored MCP Registry
 * `server.schema.2025-12-11.json` and validates generated SEP-2127 Server Cards against the
 * vendored `server-card.schema.json` (pinned to `experimental-ext-server-card@28db12c9b4a3`),
 * checking each vendored schema's exact SHA-256 so CI needs no network and any schema change is
 * a reviewed diff. Also verifies the Server Card holds no package version (`""`), the AI Catalog
 * and Agent Guide generators, ETag / `If-None-Match` (`304`), CORS, and `local`-mode refusal.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
	AGENT_GUIDE_MEDIA_TYPE,
	AI_CATALOG_MEDIA_TYPE,
	aiCatalogIdentifier,
	buildAgentGuide,
	buildAiCatalog,
	buildServerCard,
	buildServerJson,
	createDiscoveryRoutes,
	DISCOVERY_CACHE_CONTROL,
	etagMatches,
	SERVER_CARD_MEDIA_TYPE,
	SERVER_CARD_SCHEMA_URL,
	SERVER_JSON_SCHEMA_URL,
	SUPPORTED_MCP_PROTOCOL_VERSIONS,
	serverCardName,
} from './discovery.js';
import { INERT_POLICY } from './headers.js';
import { createLoamHost } from './host.js';
import { HOSTED_MCP_COMMANDS } from './mcp.js';
import {
	deploymentFile,
	fixtureDist,
	raw,
	serverConfig,
	temporaryDirectory,
} from './test-support.js';
import { boundAddresses } from './testing-only.js';

const PACKAGE_JSON_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const SERVER_JSON_PATH = fileURLToPath(new URL('../server.json', import.meta.url));
const SERVER_SCHEMA_PATH = fileURLToPath(
	new URL('../test/fixtures/server.schema.2025-12-11.json', import.meta.url)
);
const SERVER_CARD_SCHEMA_PATH = fileURLToPath(
	new URL('../test/fixtures/server-card.schema.json', import.meta.url)
);

/** Pinned SHA-256 of `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`. */
const SERVER_SCHEMA_SHA256 = '3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0';
/** Pinned SHA-256 of `modelcontextprotocol/experimental-ext-server-card@28db12c9b4a379489d46e49bf1bd4a991f05c9b7` `schema.json`. */
const SERVER_CARD_SCHEMA_SHA256 =
	'8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128';

function sha256Of(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isValidUri(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol.length > 1;
	} catch {
		return false;
	}
}

describe('P6-E6: the registry entry and the server card (sections 11.4 and 11.5)', () => {
	it('P6-E6: pins both vendored schemas by SHA-256 and validates server.json against server.schema.2025-12-11.json', () => {
		expect(sha256Of(SERVER_SCHEMA_PATH)).toBe(SERVER_SCHEMA_SHA256);

		const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as { version: string };
		const serverJson = JSON.parse(readFileSync(SERVER_JSON_PATH, 'utf8')) as Record<
			string,
			unknown
		>;
		expect(serverJson).toEqual(buildServerJson(pkg.version));
		expect(serverJson.$schema).toBe(SERVER_JSON_SCHEMA_URL);
		expect(serverJson.version).toBe(pkg.version);

		const schema = JSON.parse(readFileSync(SERVER_SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
		const ajv = new Ajv({ allErrors: true, strict: false });
		ajv.addFormat('uri', isValidUri);
		const validate = ajv.compile(schema);

		expect(validate(serverJson), ajv.errorsText(validate.errors)).toBe(true);

		// Confirm the compiled schema actually rejects invalid documents.
		expect(validate({ ...serverJson, name: 'not-reverse-dns' })).toBe(false);
		expect(validate({ ...serverJson, version: undefined })).toBe(false);
	});

	it('P6-E6: validates generated SEP-2127 Server Cards against the vendored schema and discloses no version', () => {
		expect(sha256Of(SERVER_CARD_SCHEMA_PATH)).toBe(SERVER_CARD_SCHEMA_SHA256);

		const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as { version: string };
		const schema = JSON.parse(readFileSync(SERVER_CARD_SCHEMA_PATH, 'utf8')) as Record<
			string,
			unknown
		>;
		const ajv = new Ajv2020({ allErrors: true, strict: false });
		ajv.addFormat('uri', isValidUri);
		ajv.addSchema(schema, 'server-card.schema.json');
		const validate = ajv.getSchema('server-card.schema.json#/$defs/ServerCard');
		expect(validate).toBeDefined();

		const cases = [
			{
				origin: 'https://loam.acme.example',
				basePath: '/loam/',
				workspace: { id: 'acme', name: 'Acme Workspace' },
				expectedName: 'example.acme.loam/acme',
			},
			{
				origin: 'https://localhost:54321',
				basePath: '/',
				workspace: { id: 'dev-team', name: 'Dev Team' },
				expectedName: 'localhost/dev-team',
			},
			{
				origin: 'https://127.0.0.1:8443',
				basePath: '/app/',
				workspace: { id: 'local_1', name: 'Local One' },
				expectedName: '127.0.0.1/local_1',
			},
			{
				origin: 'https://[::1]:8443',
				basePath: '/',
				workspace: { id: 'v6', name: 'IPv6' },
				expectedName: 'ip6-1/v6',
			},
		] as const;

		for (const sample of cases) {
			const card = buildServerCard(sample);
			expect(validate?.(card), ajv.errorsText(validate?.errors)).toBe(true);
			expect(card.$schema).toBe(SERVER_CARD_SCHEMA_URL);
			expect(card.name).toBe(sample.expectedName);
			expect(card.title).toBe(sample.workspace.name);
			// No package version disclosed (11.5: empty string satisfies SEP-2127 required string).
			expect(card.version).toBe('');
			expect(JSON.stringify(card)).not.toContain(pkg.version);
			expect(card.remotes).toEqual([
				{
					type: 'streamable-http',
					url: `${sample.origin}${sample.basePath}mcp`,
					supportedProtocolVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
				},
			]);
			// No tools, resources, prompts, instances, projects, members, or people.
			expect('tools' in card).toBe(false);
			expect('resources' in card).toBe(false);
			expect('prompts' in card).toBe(false);
		}

		// Confirm the compiled SEP-2127 schema actually rejects invalid cards.
		const sampleCard = buildServerCard(cases[0]);
		expect(validate?.({ ...sampleCard, name: 'no-slash' })).toBe(false);
		expect(validate?.({ ...sampleCard, $schema: 'https://example.invalid/wrong.json' })).toBe(
			false
		);
	});

	it('P6-E6: builds the AI catalog and agent guide from the hosted command list without app commands or version', () => {
		const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as { version: string };
		const catalog = buildAiCatalog({
			origin: 'https://loam.acme.example',
			basePath: '/loam/',
			workspace: { id: 'acme' },
			includeServerCard: true,
		});
		expect(catalog).toEqual({
			specVersion: '1.0',
			entries: [
				{
					identifier: 'urn:air:loam.acme.example:mcp:acme',
					type: SERVER_CARD_MEDIA_TYPE,
					url: 'https://loam.acme.example/loam/mcp/server-card',
				},
			],
		});

		const emptyCatalog = buildAiCatalog({
			origin: 'https://loam.acme.example',
			basePath: '/loam/',
			workspace: { id: 'acme' },
			includeServerCard: false,
		});
		expect(emptyCatalog).toEqual({ specVersion: '1.0', entries: [] });

		const commands = HOSTED_MCP_COMMANDS.map((name) => ({
			name,
			description: `Description for ${name}`,
		}));
		const guide = buildAgentGuide({
			origin: 'https://loam.acme.example',
			basePath: '/loam/',
			workspace: { id: 'acme', name: 'Acme' },
			providerPath: '/loam/api/auth',
			serverCardEnabled: true,
			commands,
		});
		expect(guide).toContain('# Acme — Loam MCP Agent Guide');
		expect(guide).toContain('https://loam.acme.example/loam/mcp');
		expect(guide).toContain(
			'https://loam.acme.example/.well-known/oauth-protected-resource/loam/mcp'
		);
		expect(guide).toContain(
			'https://loam.acme.example/.well-known/oauth-authorization-server/loam/api/auth'
		);
		expect(guide).toContain('loam:read');
		expect(guide).toContain('loam:write');
		expect(guide).toContain('offline_access');
		expect(guide).not.toContain(pkg.version);
		for (const name of HOSTED_MCP_COMMANDS) {
			expect(guide).toContain(`\`${name}\``);
			expect(guide).toContain(`Description for ${name}`);
		}
	});

	it('P6-E6: serves enabled routes with CORS, Cache-Control, ETag/304, HEAD, OPTIONS, 405, and returns undefined when off', async () => {
		const routes = createDiscoveryRoutes({
			discovery: { server_card: true, ai_catalog: false, agent_guide: false },
			origin: 'https://loam.acme.example',
			basePath: '/loam/',
			workspace: { id: 'acme', name: 'Acme' },
			providerPath: '/loam/api/auth',
			commands: [{ name: 'project-list', description: 'List projects' }],
		});

		// Disabled routes return undefined so host.ts answers 404 without CORS.
		expect(routes.match('/.well-known/ai-catalog.json', 'GET')).toBeUndefined();
		expect(routes.match('/.well-known/ai-catalog.json', 'OPTIONS')).toBeUndefined();
		expect(routes.match('/loam/mcp/agents.md', 'GET')).toBeUndefined();

		const getRes = routes.match('/loam/mcp/server-card', 'GET');
		expect(getRes?.status).toBe(200);
		expect(getRes?.headers.get('content-type')).toBe(SERVER_CARD_MEDIA_TYPE);
		expect(getRes?.headers.get('access-control-allow-origin')).toBe('*');
		expect(getRes?.headers.get('access-control-allow-methods')).toBe('GET');
		expect(getRes?.headers.get('cache-control')).toBe(DISCOVERY_CACHE_CONTROL);
		expect(getRes?.headers.get('content-security-policy')).toBe(INERT_POLICY);
		const etag = getRes?.headers.get('etag') ?? '';
		expect(etag).toMatch(/^"[a-f0-9]{32}"$/);

		expect(etagMatches(etag, etag)).toBe(true);
		expect(etagMatches(`W/${etag}`, etag)).toBe(true);
		expect(etagMatches(`"other", ${etag}`, etag)).toBe(true);
		expect(etagMatches('*', etag)).toBe(true);
		expect(etagMatches('"different"', etag)).toBe(false);

		const notModified = routes.match('/loam/mcp/server-card', 'GET', etag);
		expect(notModified?.status).toBe(304);
		expect(notModified?.headers.get('etag')).toBe(etag);
		expect(notModified?.headers.get('access-control-allow-origin')).toBe('*');
		expect(await notModified?.text()).toBe('');

		const headRes = routes.match('/loam/mcp/server-card', 'HEAD');
		expect(headRes?.status).toBe(200);
		expect(headRes?.headers.get('etag')).toBe(etag);
		expect(await headRes?.text()).toBe('');

		const optionsRes = routes.match('/loam/mcp/server-card', 'OPTIONS');
		expect(optionsRes?.status).toBe(204);
		expect(optionsRes?.headers.get('access-control-allow-origin')).toBe('*');
		expect(optionsRes?.headers.get('access-control-allow-methods')).toBe('GET');

		const postRes = routes.match('/loam/mcp/server-card', 'POST');
		expect(postRes?.status).toBe(405);
		expect(postRes?.headers.get('allow')).toBe('GET, HEAD, OPTIONS');

		const allOn = createDiscoveryRoutes({
			discovery: { server_card: true, ai_catalog: true, agent_guide: true },
			origin: 'https://loam.acme.example',
			basePath: '/loam/',
			workspace: { id: 'acme', name: 'Acme' },
			providerPath: '/loam/api/auth',
			commands: [{ name: 'project-list', description: 'List projects' }],
		});
		expect(allOn.match('/.well-known/ai-catalog.json', 'GET')?.headers.get('content-type')).toBe(
			AI_CATALOG_MEDIA_TYPE
		);
		expect(allOn.match('/loam/mcp/agents.md', 'GET')?.headers.get('content-type')).toBe(
			AGENT_GUIDE_MEDIA_TYPE
		);
	});

	it('P6-E6: caps long hostnames to 200 chars, normalizes IPv6 catalog URNs, sanitizes headings, and returns 404 without CORS in local mode at base_path = "/"', async () => {
		const longHost = `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.example`;
		const longName = serverCardName(`https://${longHost}`, 'workspace-id');
		expect(longName.length).toBeLessThanOrEqual(200);
		expect(longName).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);

		expect(aiCatalogIdentifier('https://[::1]:8443', 'v6')).toBe('urn:air:ip6-1:mcp:v6');

		const guide = buildAgentGuide({
			origin: 'https://loam.acme.example',
			basePath: '/',
			workspace: { id: 'acme', name: 'Acme\n## Injected' },
			providerPath: '/api/auth',
			serverCardEnabled: false,
			commands: [{ name: 'project-list', description: 'List projects' }],
		});
		expect(guide.split('\n')[0]).toBe('# Acme ## Injected — Loam MCP Agent Guide');

		// In a `local` deployment at `base_path = "/"`, every discovery route returns 404 without CORS,
		// even for `Accept: text/html` (never falling back to SPA `index.html`).
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		const host = await createLoamHost({
			server: serverConfig(data, {
				discovery: { server_card: true, ai_catalog: true, agent_guide: true },
			}),
			deployment: await deploymentFile(root),
			dist: await fixtureDist(root),
		});
		try {
			await host.listen();
			const { shell } = boundAddresses(host);
			for (const path of ['/.well-known/ai-catalog.json', '/mcp/server-card', '/mcp/agents.md']) {
				const getRes = await raw(shell.port, path, {
					host: 'localhost:8443',
					accept: 'text/html,application/json,*/*',
				});
				expect(getRes.status, `local GET ${path}`).toBe(404);
				expect(getRes.headers['access-control-allow-origin'], `local GET ${path}`).toBeUndefined();

				const optRes = await raw(shell.port, path, {
					host: 'localhost:8443',
					method: 'OPTIONS',
				});
				expect(optRes.status, `local OPTIONS ${path}`).toBe(404);
				expect(
					optRes.headers['access-control-allow-origin'],
					`local OPTIONS ${path}`
				).toBeUndefined();
			}
		} finally {
			await host.close();
		}
	});
});
