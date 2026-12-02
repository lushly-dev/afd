/**
 * P6-H11 (phase 6 specification, sections 3.4, 11.5 and 19, "Hosted" place):
 * Verifies the hosted discovery documents against a real `startDevHost` server:
 * - Default `[discovery]`: `<base>mcp/server-card` is served with `application/mcp-server-card+json`,
 *   open CORS (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET`), `Cache-Control:
 *   public, max-age=3600`, `ETag` and `304 Not Modified`, `HEAD` and `OPTIONS`, and discloses no package
 *   version; `/.well-known/ai-catalog.json` and `<base>mcp/agents.md` return 404 without CORS.
 * - Enabled `[discovery]` (`ai_catalog = true`, `agent_guide = true`): serves `/.well-known/ai-catalog.json`
 *   and `<base>mcp/agents.md` (with every `HOSTED_MCP_COMMANDS` name and no app/instance commands or version)
 *   with CORS, `Cache-Control`, and `ETag`/`304`, and `scanSecrets` stays clean.
 * - Disabled `server_card = false`: `<base>mcp/server-card` returns 404 without CORS.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	type DevHost,
	HOSTED_MCP_COMMANDS,
	scanSecrets,
	startDevHost,
} from '@lushly-dev/loam-host/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { deploymentEntry, hostedProviderDeployment, packApp } from '../browser/harness';
import { hosted } from './support';

const BASE = '/loam/';
const INERT = "sandbox; default-src 'none'; frame-ancestors 'none'";
const HOST_PKG = JSON.parse(
	readFileSync(fileURLToPath(new URL('../../../host/package.json', import.meta.url)), 'utf8')
) as { version: string };

const started: DevHost[] = [];
afterEach(async () => {
	while (started.length > 0) {
		await started.pop()?.close();
	}
});

async function startDiscoveryHost(
	discovery?: {
		server_card?: boolean;
		ai_catalog?: boolean;
		agent_guide?: boolean;
	},
	basePath = BASE
): Promise<DevHost> {
	const host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			deploymentEntry('hello', await packApp('hello'))
		),
		basePath,
		organization: { slug: 'acme', name: 'Acme' },
		...(discovery ? { discovery } : {}),
	});
	started.push(host);
	return host;
}

describe('P6-H11: the discovery documents (sections 3.4 and 11.5)', () => {
	it('P6-H11: serves the server card by default with media type, CORS, ETag/304 and no version, while catalog and guide 404 without CORS', async () => {
		const host = await startDiscoveryHost();

		const cardRes = await hosted(host, `${BASE}mcp/server-card`, {
			headers: {
				accept: 'application/mcp-server-card+json',
				origin: 'https://client.example',
			},
		});
		expect(cardRes.status).toBe(200);
		expect(cardRes.headers['content-type']).toBe('application/mcp-server-card+json');
		expect(cardRes.headers['access-control-allow-origin']).toBe('*');
		expect(cardRes.headers['access-control-allow-methods']).toBe('GET');
		expect(cardRes.headers['cache-control']).toBe('public, max-age=3600');
		expect(cardRes.headers['content-security-policy']).toBe(INERT);
		expect(cardRes.headers['x-content-type-options']).toBe('nosniff');
		const etag = cardRes.headers.etag;
		expect(etag).toMatch(/^"[a-f0-9]{32}"$/);

		expect(cardRes.body).not.toContain(HOST_PKG.version);
		const card = JSON.parse(cardRes.body) as {
			$schema: string;
			name: string;
			title: string;
			version: string;
			remotes: Array<{ type: string; url: string; supportedProtocolVersions: string[] }>;
		};
		expect(card.$schema).toBe(
			'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json'
		);
		expect(card.name).toBe('localhost/acme');
		expect(card.title).toBe('Acme');
		expect(card.version).toBe('');
		expect(card.remotes).toEqual([
			{
				type: 'streamable-http',
				url: `${host.root}mcp`,
				supportedProtocolVersions: ['2026-07-28', '2025-11-25'],
			},
		]);
		expect('tools' in card).toBe(false);

		// Matching If-None-Match (strong and weak) returns 304 with empty body.
		const notModified = await hosted(host, `${BASE}mcp/server-card`, {
			headers: { 'if-none-match': String(etag) },
		});
		expect(notModified.status).toBe(304);
		expect(notModified.headers.etag).toBe(etag);
		expect(notModified.headers['access-control-allow-origin']).toBe('*');
		expect(notModified.headers['cache-control']).toBe('public, max-age=3600');
		expect(notModified.body).toBe('');

		const weakNotModified = await hosted(host, `${BASE}mcp/server-card`, {
			headers: { 'if-none-match': `W/${String(etag)}` },
		});
		expect(weakNotModified.status).toBe(304);

		// Non-matching If-None-Match returns 200 with body.
		const miss = await hosted(host, `${BASE}mcp/server-card`, {
			headers: { 'if-none-match': '"00000000000000000000000000000000"' },
		});
		expect(miss.status).toBe(200);

		// HEAD and OPTIONS are supported; POST is refused with 405.
		const headRes = await hosted(host, `${BASE}mcp/server-card`, { method: 'HEAD' });
		expect(headRes.status).toBe(200);
		expect(headRes.headers.etag).toBe(etag);
		expect(headRes.body).toBe('');

		const optionsRes = await hosted(host, `${BASE}mcp/server-card`, {
			method: 'OPTIONS',
			headers: { origin: 'https://client.example' },
		});
		expect(optionsRes.status).toBe(204);
		expect(optionsRes.headers['access-control-allow-origin']).toBe('*');
		expect(optionsRes.headers['access-control-allow-methods']).toBe('GET');

		const postRes = await hosted(host, `${BASE}mcp/server-card`, { method: 'POST' });
		expect(postRes.status).toBe(405);
		expect(postRes.headers.allow).toBe('GET, HEAD, OPTIONS');

		// Only discovery routes send CORS; api/health and disabled discovery routes send none.
		const healthRes = await hosted(host, `${BASE}api/health`);
		expect(healthRes.status).toBe(200);
		expect(healthRes.headers['access-control-allow-origin']).toBeUndefined();

		for (const disabledPath of ['/.well-known/ai-catalog.json', `${BASE}mcp/agents.md`]) {
			const disabledGet = await hosted(host, disabledPath, {
				headers: { accept: 'text/html,application/json,*/*' },
			});
			expect(disabledGet.status, disabledPath).toBe(404);
			expect(disabledGet.headers['access-control-allow-origin'], disabledPath).toBeUndefined();

			const disabledOpt = await hosted(host, disabledPath, { method: 'OPTIONS' });
			expect(disabledOpt.status, `${disabledPath} OPTIONS`).toBe(404);
			expect(disabledOpt.headers['access-control-allow-origin']).toBeUndefined();
		}
	}, 90_000);

	it('P6-H11: serves the AI catalog and agent guide when turned on, with CORS, ETag/304, hosted commands only, and clean secret scan', async () => {
		const host = await startDiscoveryHost({
			server_card: true,
			ai_catalog: true,
			agent_guide: true,
		});

		const catalogRes = await hosted(host, '/.well-known/ai-catalog.json', {
			headers: { origin: 'https://client.example' },
		});
		expect(catalogRes.status).toBe(200);
		expect(catalogRes.headers['content-type']).toBe('application/ai-catalog+json');
		expect(catalogRes.headers['access-control-allow-origin']).toBe('*');
		expect(catalogRes.headers['access-control-allow-methods']).toBe('GET');
		expect(catalogRes.headers['cache-control']).toBe('public, max-age=3600');
		expect(catalogRes.headers['content-security-policy']).toBe(INERT);
		const catalogEtag = catalogRes.headers.etag;
		expect(catalogEtag).toMatch(/^"[a-f0-9]{32}"$/);

		const catalog = JSON.parse(catalogRes.body) as {
			specVersion: string;
			entries: Array<{ identifier: string; type: string; url: string }>;
		};
		expect(catalog).toEqual({
			specVersion: '1.0',
			entries: [
				{
					identifier: 'urn:air:localhost:mcp:acme',
					type: 'application/mcp-server-card+json',
					url: `${host.root}mcp/server-card`,
				},
			],
		});

		const catalog304 = await hosted(host, '/.well-known/ai-catalog.json', {
			headers: { 'if-none-match': String(catalogEtag) },
		});
		expect(catalog304.status).toBe(304);

		const guideRes = await hosted(host, `${BASE}mcp/agents.md`, {
			headers: { origin: 'https://client.example' },
		});
		expect(guideRes.status).toBe(200);
		expect(guideRes.headers['content-type']).toBe('text/markdown; charset=utf-8');
		expect(guideRes.headers['access-control-allow-origin']).toBe('*');
		expect(guideRes.headers['access-control-allow-methods']).toBe('GET');
		expect(guideRes.headers['cache-control']).toBe('public, max-age=3600');
		expect(guideRes.headers['content-security-policy']).toBe(INERT);
		const guideEtag = guideRes.headers.etag;
		expect(guideEtag).toMatch(/^"[a-f0-9]{32}"$/);

		const guide = guideRes.body;
		expect(guide).toContain(`${host.root}mcp`);
		expect(guide).toContain(`${host.origin}/.well-known/oauth-protected-resource${BASE}mcp`);
		expect(guide).toContain(`${host.origin}/.well-known/oauth-authorization-server${BASE}api/auth`);
		expect(guide).toContain('loam:read');
		expect(guide).toContain('loam:write');
		expect(guide).toContain('offline_access');
		expect(guide).not.toContain(HOST_PKG.version);
		// Every HOSTED_MCP_COMMANDS entry is documented; app commands (hello) are excluded.
		for (const command of HOSTED_MCP_COMMANDS) {
			expect(guide).toContain(`\`${command}\``);
		}
		expect(guide).not.toContain('hello-greet');
		expect(guide).not.toContain('hello-list');

		const guide304 = await hosted(host, `${BASE}mcp/agents.md`, {
			headers: { 'if-none-match': String(guideEtag) },
		});
		expect(guide304.status).toBe(304);

		const scan = await scanSecrets(host, [], []);
		expect(scan.found).toEqual([]);
	}, 90_000);

	it('P6-H11: returns 404 without CORS for disabled discovery routes even at base_path = "/" with Accept: text/html', async () => {
		const host = await startDiscoveryHost(
			{
				server_card: false,
				ai_catalog: false,
				agent_guide: false,
			},
			'/'
		);
		for (const path of ['/.well-known/ai-catalog.json', '/mcp/server-card', '/mcp/agents.md']) {
			const res = await hosted(host, path, {
				headers: { accept: 'text/html,application/xhtml+xml,*/*' },
			});
			expect(res.status, path).toBe(404);
			expect(res.headers['access-control-allow-origin'], path).toBeUndefined();
		}
	}, 90_000);
});
