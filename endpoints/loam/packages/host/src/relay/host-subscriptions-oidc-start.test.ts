/**
 * @fileoverview Regression test: `POST /loam/recover/oidc/start` does not trigger global
 * `revalidateStreams()` across all active workspace subscriptions; unauthenticated calls do zero
 * stream work and authenticated calls revoke only the caller's own session.
 */

import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand, type McpHandler } from '@lushly-dev/afd-server';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { restrictAcls } from '../acl.js';
import { runBootstrap, withBootstrapProvider } from '../bootstrap.js';
import { createLoamHost, type LoamHost } from '../host.js';
import { HOST_INTERNALS } from '../internal.js';
import { deploymentFile, fixtureDist, serverConfig } from '../test-support.js';
import { boundAddresses, hostedMcpOf } from '../testing-only.js';
import { expectCloseWithin, type SseStreamHandle } from './subscriptions-test-support.js';

const BASE = '/loam/';
const ORIGIN = 'https://localhost:8443';
const PASSWORD = 'correct horse battery staple';
const BEARER = 'oidc-start-sub-bearer-0123456789';

let suiteRoot: string;
let fixture: Server;
let fixtureHandler: McpHandler;
let host: LoamHost;
let hostPort = 0;
let ownerCookie: string;
let beaCookie: string;

async function postHost(
	path: string,
	body: unknown,
	cookie?: string
): Promise<{ status: number; setCookies: string[]; text: string }> {
	const payload = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: '127.0.0.1',
				port: hostPort,
				path,
				method: 'POST',
				headers: {
					host: 'localhost:8443',
					origin: ORIGIN,
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(payload),
					...(cookie ? { cookie } : {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					const rawSet = res.headers['set-cookie'];
					resolve({
						status: res.statusCode ?? 0,
						setCookies: Array.isArray(rawSet) ? rawSet : rawSet ? [rawSet] : [],
						text: Buffer.concat(chunks).toString('utf8'),
					});
				});
			}
		);
		req.on('error', reject);
		req.end(payload);
	});
}

async function signIn(email: string): Promise<string> {
	const res = await postHost(`${BASE}api/auth/sign-in/email`, { email, password: PASSWORD });
	expect(res.status, res.text).toBe(200);
	return res.setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function openStream(cookie: string, id: string): Promise<SseStreamHandle> {
	const payload = JSON.stringify({
		jsonrpc: '2.0',
		id,
		method: 'subscriptions/listen',
		params: {
			notifications: { resourceSubscriptions: ['notes://state/workspace'] },
			_meta: {
				'io.modelcontextprotocol/protocolVersion': '2026-07-28',
				'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
				'dev.loam/scope': { workspace: 'acme' },
			},
		},
	});
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: '127.0.0.1',
				port: hostPort,
				path: `${BASE}mounts/notes/mcp`,
				method: 'POST',
				headers: {
					host: 'localhost:8443',
					origin: ORIGIN,
					'content-type': 'application/json',
					accept: 'text/event-stream, application/json',
					'content-length': Buffer.byteLength(payload),
					cookie,
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const events: Array<Record<string, unknown>> = [];
				if (status !== 200) {
					const chunks: Buffer[] = [];
					res.on('data', (c: Buffer) => chunks.push(c));
					res.on('end', () =>
						resolve({
							status,
							headers: new Headers(),
							errorText: Buffer.concat(chunks).toString('utf8'),
							events,
							done: Promise.resolve({ cut: false }),
							abort: () => req.destroy(),
						})
					);
					return;
				}
				let buf = '';
				let cut = false;
				let settled = false;
				const done = new Promise<{ cut: boolean }>((finish) => {
					res.on('data', (chunk: Buffer) => {
						buf += chunk.toString('utf8');
						for (;;) {
							const idx = buf.indexOf('\n\n');
							if (idx === -1) break;
							const block = buf.slice(0, idx);
							buf = buf.slice(idx + 2);
							const data = block
								.split('\n')
								.filter((line) => line.startsWith('data:'))
								.map((line) => line.slice(5).trimStart())
								.join('\n');
							if (data) events.push(JSON.parse(data) as Record<string, unknown>);
						}
					});
					res.on('end', () => {
						if (!settled) {
							settled = true;
							finish({ cut });
						}
					});
					res.on('error', () => {
						cut = true;
						if (!settled) {
							settled = true;
							finish({ cut: true });
						}
					});
					res.on('close', () => {
						if (!settled) {
							settled = true;
							finish({ cut: !res.complete });
						}
					});
				});
				resolve({
					status,
					headers: new Headers(),
					errorText: '',
					events,
					done,
					abort: () => req.destroy(),
				});
			}
		);
		req.on('error', reject);
		req.end(payload);
	});
}

beforeAll(async () => {
	suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-sub-oidc-start-')));
	if (process.platform === 'win32') restrictAcls([suiteRoot]);

	fixtureHandler = createMcpHandler({
		name: 'notes-oidc-fixture',
		version: '0.1.0',
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-ping'],
		commands: [
			defineCommand({
				name: 'notes-ping',
				description: 'Ping',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pong: true }),
			}),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		resources: {
			list: () => [
				{
					uri: 'ui://notes/board',
					name: 'Board',
					mimeType: 'text/html;profile=mcp-app',
					content: '<!doctype html><p>board</p>',
				},
			],
		} as never,
		resourceSubscriptions: { enabled: true, canSubscribe: () => true },
	});
	fixture = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			void fixtureHandler(incoming, outgoing, Buffer.concat(chunks).toString('utf8'));
		});
	});
	await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
	const fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;

	const pkgDir = join(suiteRoot, 'notes-pkg');
	await mkdir(pkgDir, { recursive: true });
	await writeFile(
		join(pkgDir, 'app-manifest.json'),
		JSON.stringify({
			manifest_version: 5,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'notes',
				title: 'Notes',
				version: '0.1.0',
				description: 'Notes OIDC start fixture',
				kind: 'mounted',
				domains: ['notes'],
			},
			mount: { prefix: 'notes', transport: 'http' },
			app: { scope_levels: ['workspace', 'project'] },
		})
	);
	const bearerFile = join(suiteRoot, 'notes.token');
	await writeFile(bearerFile, BEARER, { mode: 0o600 });
	await chmod(bearerFile, 0o600);
	const authSecret = join(suiteRoot, 'auth.secret');
	await writeFile(authSecret, 'a'.repeat(48), { mode: 0o600 });
	await chmod(authSecret, 0o600);
	const oidcSecret = join(suiteRoot, 'oidc.secret');
	await writeFile(oidcSecret, 'oidc-client-secret-value', { mode: 0o600 });
	await chmod(oidcSecret, 0o600);

	const data = join(suiteRoot, 'data');
	await mkdir(data, { recursive: true, mode: 0o700 });
	const deployment = await deploymentFile(
		suiteRoot,
		[
			'[workspace]',
			'id = "acme"',
			'',
			'[identity]',
			'mode = "provider"',
			'organization = "acme"',
			'methods = ["passkey", "password", "oidc:corp"]',
			'',
			'[site]',
			`base_path = "${BASE}"`,
			'',
			'[apps.notes]',
			'app = "notes"',
			`package = ${JSON.stringify(pkgDir)}`,
			'transport = "http"',
			'prefix = "notes"',
			`url = ${JSON.stringify(fixtureUrl)}`,
			`bearer_file = ${JSON.stringify(bearerFile)}`,
			'views = true',
			'audience = "team"',
			'',
		].join('\n')
	);
	const dist = await fixtureDist(suiteRoot);
	const server = serverConfig(data, {
		origin: ORIGIN,
		auth: { secret_file: authSecret },
		mail: { transport: 'sink' },
		oidc: {
			corp: {
				issuer: 'https://login.example.com',
				client_id: 'loam',
				client_secret_file: oidcSecret,
			},
		},
	});
	const report = await runBootstrap({
		form: 'server',
		server,
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
	});
	await withBootstrapProvider({ form: 'server', server, deployment }, async ({ provider }) => {
		await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
		]);
	});
	host = await createLoamHost({
		server,
		deployment,
		dist,
		[HOST_INTERNALS]: { rateLimit: TEST_RATE_LIMIT },
	});
	await host.listen();
	const port = boundAddresses(host)?.shell.port;
	if (!port) throw new Error('host did not bind');
	hostPort = port;
	ownerCookie = await signIn('olu@acme.example');
	beaCookie = await signIn('bea@acme.example');
}, 120_000);

afterAll(async () => {
	await host?.close();
	fixtureHandler?.dispose();
	if (fixture) {
		fixture.closeAllConnections();
		await new Promise((resolve) => fixture.close(resolve));
	}
	if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
});

describe('hosted relay subscriptions: /loam/recover/oidc/start isolation', () => {
	it('skips global stream revalidation on unauthenticated /loam/recover/oidc/start and revokes only caller session when signed in', async () => {
		const mcp = hostedMcpOf(host);
		if (!mcp) throw new Error('expected hosted MCP');
		const revalidateSpy = vi.spyOn(mcp.mountRelay, 'revalidateStreams');

		const oluStream = await openStream(ownerCookie, 'oidc-olu');
		const beaStream = await openStream(beaCookie, 'oidc-bea');
		expect(oluStream.status, oluStream.errorText).toBe(200);
		expect(beaStream.status, beaStream.errorText).toBe(200);
		await vi.waitFor(() => expect(oluStream.events).toHaveLength(1));
		await vi.waitFor(() => expect(beaStream.events).toHaveLength(1));

		try {
			// Unauthenticated POST /loam/recover/oidc/start returns 200 and triggers ZERO revalidation.
			const anon = await postHost(`${BASE}api/auth/loam/recover/oidc/start`, { provider: 'corp' });
			expect(anon.status, anon.text).toBe(200);
			expect(revalidateSpy).not.toHaveBeenCalled();
			expect(mcp.mountRelay.activeSubscriptions).toBe(2);

			// Signed-in POST /loam/recover/oidc/start revokes ONLY Bea's session with ZERO global revalidation.
			const authed = await postHost(
				`${BASE}api/auth/loam/recover/oidc/start`,
				{ provider: 'corp' },
				beaCookie
			);
			expect(authed.status, authed.text).toBe(200);
			expect(await expectCloseWithin(beaStream, 'oidc recovery start')).toEqual({ cut: false });
			expect(revalidateSpy).not.toHaveBeenCalled();
			expect(mcp.mountRelay.activeSubscriptions).toBe(1);
		} finally {
			revalidateSpy.mockRestore();
			oluStream.abort();
			await oluStream.done;
		}
	});
});
