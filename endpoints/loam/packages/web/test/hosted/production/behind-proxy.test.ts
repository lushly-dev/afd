/**
 * P6-H10 (phase 6 specification, section 19, "Production" place):
 * Plain HTTP on loopback (`listen = "127.0.0.1:<port>"`, no `[tls]`) behind a real Node HTTPS TLS-terminating
 * reverse proxy:
 * - passkey sign-in (phase 3's CDP virtual authenticator) works with `Secure` cookies;
 * - MCP 401 and a token's call work through `<base>mcp`;
 * - the trust-record transport (`api/kernel/call`) and the hosted relay (`mounts/<instance>/mcp`) work;
 * - an `X-Forwarded-Host` naming another host changes nothing (and a mismatched `Host` is 421);
 * - a forged `X-Forwarded-For` or `X-Loam-Client-Ip` neither picks nor escapes a rate-limit bucket:
 *   past the limit, every request from that socket is refused (`429`) whatever those headers say.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import {
	agentToken,
	type HostSend,
	registerTestClients,
	trustingFetch,
} from '@lushly-dev/loam-host/testing';
import { seedTestPeople } from '@lushly-dev/loam-identity/testing';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	addVirtualAuthenticator,
	kernelCall,
	launchForDevHost,
	openPage,
	type ShellPage,
} from '../../browser/harness';
import { type ScopeServer, startScopeServer } from '../../mounted/scope-server';
import { packUmbel, untilInstance } from '../../mounted/support';
import {
	createTestCa,
	freePort,
	probeTls,
	runLoamHost,
	type StartedChildHost,
	spawnLoamHostStart,
	startTlsProxy,
	type TlsReverseProxy,
	WEB_DIST,
} from './support';

const BASE = '/loam/';
const SECRET = 'p6h10-proxy-auth-secret-of-at-least-32-bytes-long!';
const PASSWORD = 'correct horse battery staple';
const OWNER_EMAIL = 'olu@acme.test';
const SEEDED_EMAIL = 'ada@acme.test';
const REDIRECT = 'http://127.0.0.1:9/callback';
const CLIENT_NAME = 'P6-H10 agent';

let root: string;
let data: string;
let proxyPort: number;
let backendPort: number;
let origin: string;
let caCert: Buffer;
let proxy: TlsReverseProxy;
let started: StartedChildHost;
let scopeSrv: ScopeServer;
let browser: Browser;
let clientId: string;
const opened: ShellPage[] = [];

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'loam-p6-h10-'));
	data = join(root, 'data');
	await mkdir(data, { mode: 0o700 });

	const ca = await createTestCa(root);
	caCert = ca.caCert;
	proxyPort = await freePort();
	backendPort = await freePort();
	origin = `https://localhost:${proxyPort}`;

	const proxyLeaf = await ca.issueLeaf(root, 'proxy', 'localhost');
	const authSecretFile = join(root, 'auth-secret');
	await writeFile(authSecretFile, SECRET, { mode: 0o600 });

	scopeSrv = await startScopeServer();
	const umbelPkg = await packUmbel();

	const deploymentPath = join(root, 'loam.deployment.toml');
	await writeFile(
		deploymentPath,
		[
			'deployment_version = 4',
			'',
			'[workspace]',
			'id = "acme"',
			'name = "Acme"',
			'',
			'[site]',
			`base_path = ${JSON.stringify(BASE)}`,
			'',
			'[host]',
			'kind = "hosted"',
			'',
			'[identity]',
			'mode = "provider"',
			'organization = "acme"',
			'methods = ["passkey", "password"]',
			'',
			'[apps.probe]',
			'app = "umbel"',
			`package = ${JSON.stringify(umbelPkg)}`,
			'transport = "http"',
			'prefix = "probe"',
			`url = ${JSON.stringify(scopeSrv.url)}`,
			'audience = "team"',
		].join('\n')
	);

	// Plain HTTP on loopback `127.0.0.1:<backendPort>`, NO `[tls]` (behind TLS proxy).
	const serverToml = join(root, 'loam.server.toml');
	await writeFile(
		serverToml,
		[
			'server_version = 1',
			`origin = ${JSON.stringify(origin)}`,
			`listen = "127.0.0.1:${backendPort}"`,
			`data = ${JSON.stringify(data)}`,
			'',
			'[auth]',
			`secret_file = ${JSON.stringify(authSecretFile)}`,
			'',
			'[mail]',
			'transport = "sink"',
		].join('\n')
	);

	// Bootstrap the organization; the join link for OWNER_EMAIL lands in `<data>/mail.jsonl`.
	// Keep `member` empty until test 1 completes Olu's bootstrap passkey join (`completeJoin` requires 0 members).
	const boot = await runLoamHost([
		'bootstrap',
		'--server',
		serverToml,
		'--deployment',
		deploymentPath,
		'--slug',
		'acme',
		'--name',
		'Acme',
		'--owner-email',
		OWNER_EMAIL,
	]);
	expect(boot.code, boot.raw + boot.stderr).toBe(0);

	// Start the plain-HTTP loopback backend via `loam-host start` AND the TLS reverse proxy in front.
	started = await spawnLoamHostStart(
		{ server: serverToml, deployment: deploymentPath, dist: WEB_DIST },
		{ NODE_EXTRA_CA_CERTS: ca.caCertPath }
	);
	proxy = await startTlsProxy({
		cert: await readFile(proxyLeaf.fullchainPath),
		key: await readFile(proxyLeaf.keyPath),
		listenPort: proxyPort,
		backendPort,
	});
	browser = await launchForDevHost({ spki: proxyLeaf.spki });
}, 120_000);

afterAll(async () => {
	await Promise.all(opened.splice(0).map((p) => p.context.close()));
	await browser?.close();
	await proxy?.close();
	await started?.stop('SIGTERM');
	await scopeSrv?.close();
	if (root) await rm(root, { recursive: true, force: true });
});

const proxySend: HostSend = async (path, options) => {
	const res = await probeTls({
		port: proxyPort,
		hostname: 'localhost',
		path,
		ca: caCert,
		method: options.method,
		headers: options.headers,
		...(options.body !== undefined ? { body: options.body } : {}),
	});
	return {
		status: res.status,
		headers: Object.fromEntries(
			Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : (v ?? '')])
		),
		body: res.body,
	};
};

describe('P6-H10: plain HTTP on loopback behind a TLS proxy (section 9)', () => {
	let ownerPage: ShellPage;

	it('P6-H10: passkey join and sign-in work behind the TLS proxy with Secure host-only cookies', async () => {
		const mailLines = (await readFile(join(data, 'mail.jsonl'), 'utf8'))
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l) as { to: string; text: string });
		const joinLink = /https:\/\/\S+/.exec(mailLines[0]?.text ?? '')?.[0] as string;
		expect(joinLink).toContain(`${origin}${BASE}~/join`);

		const joinPage = await openPage(browser, joinLink);
		opened.push(joinPage);
		await addVirtualAuthenticator(joinPage.page, { userVerified: true });
		await joinPage.page.waitForFunction(() => document.documentElement.dataset.loamHost === 'link');
		const link = joinPage.page.locator('loam-link-page');
		await expect.poll(() => link.locator('h1').textContent()).toBe('Join Acme');
		await link.locator('#link-name').fill('Olu');
		await link.getByRole('button', { name: 'Create a passkey' }).click();
		await link.locator('h1', { hasText: 'Welcome to Acme' }).waitFor();

		// Navigate the SAME page (which holds the CDP virtual authenticator) to the shell.
		ownerPage = joinPage;
		await ownerPage.page.goto(`${origin}${BASE}`);
		await ownerPage.page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
		await expect
			.poll(() =>
				ownerPage.page.evaluate(
					() => (document.querySelector('loam-shell') as unknown as { account: string }).account
				)
			)
			.toBe('Olu');
		const cookies = await ownerPage.context.cookies(origin);
		const sessionCookie = cookies.find((c) => c.name === '__Secure-better-auth.session_token');
		expect(sessionCookie).toBeDefined();
		expect(sessionCookie?.secure).toBe(true);
		expect(sessionCookie?.httpOnly).toBe(true);
		expect(sessionCookie?.domain).toBe('localhost');

		// Sign out and sign BACK IN with the passkey through the TLS proxy (P6-H10: passkey sign-in with Secure cookies).
		const signedOut = (await kernelCall(ownerPage.page, 'auth-sign-out', {})) as {
			success: boolean;
		};
		expect(signedOut.success).toBe(true);
		await ownerPage.page.waitForFunction(
			() => (document.querySelector('loam-shell') as unknown as { account: string }).account === ''
		);
		await ownerPage.page.locator('loam-shell').locator('loam-main .sign-in').click();
		await ownerPage.page.locator('loam-shell').locator('loam-sign-in-dialog .passkey').click();
		await ownerPage.page.waitForFunction(
			() =>
				(document.querySelector('loam-shell') as unknown as { account: string }).account === 'Olu'
		);
		const afterSignIn = (await ownerPage.context.cookies(origin)).find(
			(c) => c.name === '__Secure-better-auth.session_token'
		);
		expect(afterSignIn?.secure).toBe(true);
		expect(afterSignIn?.httpOnly).toBe(true);
		expect(ownerPage.violations).toEqual([]);
	});

	it('P6-H10: trust-record transport and hosted relay work behind the TLS proxy', async () => {
		await kernelCall(ownerPage.page, 'app-instance-refresh', { instance: 'probe' }).catch(() => {});
		await untilInstance(ownerPage.page, 'probe', 'ready');
		const created = (await kernelCall(ownerPage.page, 'project-create', {
			name: 'Proxy Project',
		})) as { success: boolean; data?: { id: string } };
		expect(created.success).toBe(true);
		const projectId = created.data?.id as string;
		expect(projectId).toBeTruthy();

		// Confirm the project landed in the server's `loam.sqlite`.
		const loamDb = new DatabaseSync(join(data, 'loam.sqlite'), { readOnly: true });
		try {
			const row = loamDb
				.prepare('SELECT value FROM records WHERE tbl = ? AND id = ?')
				.get('project', projectId) as { value: string } | undefined;
			expect(row).toBeDefined();
			expect(JSON.parse(row?.value ?? '{}')).toMatchObject({ name: 'Proxy Project' });
		} finally {
			loamDb.close();
		}

		// Confirm the hosted relay forwards `probe-scope-echo` with `_meta["dev.loam/scope"]`.
		const echoed = (await ownerPage.page.evaluate(async (pid: string) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown, opts: unknown): Promise<unknown> };
			};
			return kernel.call('probe-scope-echo', {}, { scope: { workspace: 'acme', project: pid } });
		}, projectId)) as {
			success: boolean;
			data?: { scope?: { workspace: string; project?: string } };
		};
		expect(echoed.success).toBe(true);
		expect(echoed.data?.scope).toEqual({ workspace: 'acme', project: projectId });
	});

	it('P6-H10: MCP 401 and an OAuth token call work behind the TLS proxy', async () => {
		// Seed a second password-enabled owner + OAuth client now that Olu's bootstrap join has completed.
		const { createLoamAuthOptions, readBinding } = await import('@lushly-dev/loam-identity');
		const { betterAuth } = await import('better-auth');
		const authDb = new DatabaseSync(join(data, 'auth.sqlite'));
		try {
			const auth = betterAuth(
				createLoamAuthOptions({
					baseURL: `${origin}${BASE}api/auth`,
					secret: SECRET,
					database: authDb,
					workspace: 'acme',
					organization: 'acme',
					methods: ['passkey', 'password'],
					mail: { send: async () => {} },
					shell: `${origin}${BASE}`,
				})
			);
			const ctx = await auth.$context;
			const binding = await readBinding(ctx.adapter as never, 'acme');
			if (!binding) throw new Error('Expected binding after bootstrap');
			await seedTestPeople(auth, binding.organizationId, [
				{
					email: SEEDED_EMAIL,
					name: 'Ada',
					role: 'owner',
					password: PASSWORD,
				},
			]);
			const registered = await registerTestClients(
				auth,
				{ email: SEEDED_EMAIL, password: PASSWORD },
				[{ name: CLIENT_NAME, redirect: REDIRECT }]
			);
			clientId = registered[CLIENT_NAME] as string;
		} finally {
			authDb.close();
		}

		const unauth = await probeTls({
			port: proxyPort,
			hostname: 'localhost',
			path: `${BASE}mcp`,
			ca: caCert,
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				origin,
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});
		expect(unauth.status).toBe(401);
		expect(String(unauth.headers['www-authenticate'] ?? '')).toContain(
			`${origin}/.well-known/oauth-protected-resource${BASE}mcp`
		);

		const made = await agentToken(proxySend, {
			origin,
			providerPath: `${BASE}api/auth`,
			email: SEEDED_EMAIL,
			password: PASSWORD,
			clientId,
			redirect: REDIRECT,
			resource: `${origin}${BASE}mcp`,
		});
		expect(made.access, JSON.stringify(made.refused)).toBeTruthy();

		const transport = new StreamableHttpTransport(`${origin}${BASE}mcp`, {
			clientName: 'p6-h10-mcp',
			clientVersion: '0',
			headers: { authorization: `Bearer ${made.access}` },
			fetch: trustingFetch(caCert),
		});
		await transport.connect();
		try {
			const listed = (await transport.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/list',
				params: {},
			} as never)) as { result?: { tools?: Array<{ name: string }> } };
			expect(listed.result?.tools?.some((t) => t.name === 'project-list')).toBe(true);

			// Execute an authorized `tools/call` through the TLS proxy and confirm the server's data comes back.
			const called = (await transport.send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'project-list', arguments: {} },
			} as never)) as {
				result?: {
					structuredContent?: { success?: boolean; data?: { projects?: Array<{ name: string }> } };
					content?: Array<{ text: string }>;
				};
			};
			const payload =
				called.result?.structuredContent ??
				(JSON.parse(called.result?.content?.[0]?.text ?? '{}') as {
					success?: boolean;
					data?: { projects?: Array<{ name: string }> };
				});
			expect(payload.success).toBe(true);
			expect(payload.data?.projects?.some((p) => p.name === 'Proxy Project')).toBe(true);
		} finally {
			await transport.disconnect();
		}
	});

	it('P6-H10: X-Forwarded-Host changes nothing, and forged X-Forwarded-For / X-Loam-Client-Ip neither pick nor escape the socket rate-limit bucket', async () => {
		// X-Forwarded-Host naming another host does not change the well-known issuer or origin.
		const meta = await probeTls({
			port: proxyPort,
			hostname: 'localhost',
			path: `/.well-known/oauth-authorization-server${BASE}api/auth`,
			ca: caCert,
			headers: { 'x-forwarded-host': 'evil.attacker.example' },
		});
		expect(meta.status).toBe(200);
		expect(meta.body).toContain(`${origin}${BASE}api/auth`);
		expect(meta.body).not.toContain('evil.attacker.example');

		// A mismatched Host header is 421 Misdirected Request.
		const misdirected = await probeTls({
			port: proxyPort,
			hostname: 'localhost',
			path: `${BASE}api/health`,
			ca: caCert,
			hostHeader: 'evil.attacker.example',
		});
		expect(misdirected.status).toBe(421);

		// Emit one unauthenticated `loam/whoami` (no cookie) and one healthy `/api/health` to verify `actor` omission.
		const unauthWho = await probeTls({
			port: proxyPort,
			hostname: 'localhost',
			path: `${BASE}api/auth/loam/whoami`,
			ca: caCert,
			headers: { origin },
		});
		expect(unauthWho.status).toBe(200);
		const healthy = await probeTls({
			port: proxyPort,
			hostname: 'localhost',
			path: `${BASE}api/health`,
			ca: caCert,
		});
		expect(healthy.status).toBe(200);

		// Forged X-Forwarded-For and X-Loam-Client-Ip on every request cannot escape the socket's rate-limit bucket.
		const statuses: number[] = [];
		for (let i = 1; i <= 8; i += 1) {
			const res = await probeTls({
				port: proxyPort,
				hostname: 'localhost',
				path: `${BASE}api/auth/sign-in/email`,
				ca: caCert,
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin,
					'x-forwarded-for': `203.0.113.${i}`,
					'x-loam-client-ip': `198.51.100.${i}`,
				},
				body: JSON.stringify({ email: SEEDED_EMAIL, password: 'wrong-password' }),
			});
			statuses.push(res.status);
		}
		expect(statuses).toContain(429);
		const first429 = statuses.indexOf(429);
		// Once the socket's bucket is hit, every subsequent request is 429 regardless of forged headers.
		expect(statuses.slice(first429).every((s) => s === 429)).toBe(true);

		// Structured stdout logs: exact key set, actor kind per route (`agent` on MCP, `human` on kernel/provider), zero secrets.
		const allLogs = started.logs.join('\n');
		expect(allLogs).not.toContain(SECRET);
		expect(allLogs).not.toContain(PASSWORD);
		expect(allLogs).not.toContain('wrong-password');
		const requiredKeys = ['time', 'method', 'route', 'status', 'ms'];
		const allowedKeys = new Set([...requiredKeys, 'actor']);
		const requestLogs = started.logs
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((entry) => typeof entry.route === 'string');
		for (const entry of requestLogs) {
			for (const key of requiredKeys) {
				expect(key in entry, `missing required request log key ${key}`).toBe(true);
			}
			for (const key of Object.keys(entry)) {
				expect(allowedKeys.has(key), `unexpected request log key ${key}`).toBe(true);
			}
		}
		// Verified `<base>mcp` requests (initialize, tools/list, tools/call) are logged with `actor: 'agent'`, never `'human'`.
		const okMcpLogs = requestLogs.filter((e) => e.route === `${BASE}mcp` && e.status === 200);
		expect(okMcpLogs.length).toBeGreaterThanOrEqual(2);
		for (const entry of okMcpLogs) expect(entry.actor).toBe('agent');
		// Authenticated trust-record transport and Better Auth provider calls carry `actor: 'human'`.
		expect(requestLogs).toContainEqual(
			expect.objectContaining({ route: `${BASE}api/kernel/call`, status: 200, actor: 'human' })
		);
		expect(requestLogs).toContainEqual(
			expect.objectContaining({ route: `${BASE}api/auth/*`, status: 200, actor: 'human' })
		);
		// Unauthenticated health and signed-out provider calls omit `actor`.
		const healthLog = requestLogs.find((e) => e.route === `${BASE}api/health` && e.status === 200);
		expect(healthLog).toBeDefined();
		expect(healthLog?.actor).toBeUndefined();
		const signedOutAuthLog = requestLogs.find(
			(e) =>
				e.route === `${BASE}api/auth/*` &&
				e.method === 'GET' &&
				e.status === 200 &&
				e.actor === undefined
		);
		expect(signedOutAuthLog).toBeDefined();
	});
});
