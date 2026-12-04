/**
 * P6-H9 (phase 6 specification, section 19, "Production" place):
 * `loam-host start` on TLS files from a test CA; HSTS on a non-loopback name; `SIGHUP` re-reads a renewed
 * certificate without restarting; SMTP mail to `smtp-server` over STARTTLS; a plain `smtp://` to a non-loopback
 * host refused (`HOST_MAIL_INSECURE`); `doctor`'s report with both databases opened read-only while the server
 * runs (and mounted reachability without leaking the bearer); `loam-host health` exits 0; structured JSON
 * request logs on stdout carry route patterns only; `SIGTERM` shuts down cleanly.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SMTPServer } from 'smtp-server';
import { afterAll, describe, expect, it } from 'vitest';
import {
	createTestCa,
	freePort,
	probeTls,
	runLoamHost,
	type StartedChildHost,
	spawnLoamHostStart,
	WEB_DIST,
} from './support';

const SECRET = 'p6h9-production-auth-secret-of-at-least-32-bytes!';
const HOSTNAME = 'loam.example.test';
const BEARER = 'P6H9_MOUNT_BEARER_SECRET_NEVER_LEAK';

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	while (cleanups.length > 0) {
		await cleanups
			.pop()?.()
			.catch(() => {});
	}
});

describe('P6-H9: the production profile on TLS files (section 9)', () => {
	it('P6-H9: serves HTTPS with HSTS, delivers SMTP over STARTTLS, refuses plain remote smtp://, reloads cert on SIGHUP, passes read-only doctor while running, and exits 0 on health', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-p6-h9-'));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const ca = await createTestCa(root);
		const port = await freePort();

		// Issue initial and renewed certificates signed by the test CA for a non-loopback hostname.
		const leafA = await ca.issueLeaf(root, 'host-a', HOSTNAME);
		const leafB = await ca.issueLeaf(root, 'host-b', HOSTNAME);
		const liveCert = join(root, 'fullchain.pem');
		const liveKey = join(root, 'privkey.pem');
		await writeFile(liveCert, await readFile(leafA.fullchainPath));
		await writeFile(liveKey, await readFile(leafA.keyPath), { mode: 0o600 });

		// Start a real `smtp-server` with STARTTLS using a certificate from the same test CA.
		const smtpLeaf = await ca.issueLeaf(root, 'smtp', '127.0.0.1');
		const deliveredMail: Array<{ to: string; secure: boolean; text: string }> = [];
		const smtp = new SMTPServer({
			secure: false,
			key: await readFile(smtpLeaf.keyPath),
			cert: await readFile(smtpLeaf.fullchainPath),
			authOptional: true,
			disabledCommands: [],
			onData(stream, session, callback) {
				const chunks: Buffer[] = [];
				stream.on('data', (c: Buffer) => chunks.push(c));
				stream.on('end', () => {
					deliveredMail.push({
						to: session.envelope.rcptTo.map((r) => r.address).join(','),
						secure: Boolean(session.secure),
						text: Buffer.concat(chunks).toString('utf8'),
					});
					callback();
				});
			},
		});
		await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => smtp.close(() => resolve())));
		const smtpPort = (smtp.server.address() as AddressInfo).port;

		// Mock mounted HTTP MCP server for doctor reachability check.
		const mountSrv: Server = createHttpServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${BEARER}`) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end('{"error":"unauthorized"}');
				return;
			}
			let body = '';
			req.on('data', (chunk: Buffer) => {
				body += chunk.toString('utf8');
			});
			req.on('end', () => {
				const msg = body ? (JSON.parse(body) as { id?: unknown; method?: string }) : {};
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: msg.id ?? 1,
						result: {
							protocolVersion: msg.method === 'server/discover' ? '2026-07-28' : '2025-11-25',
							capabilities: {},
							serverInfo: { name: 'probe', version: '0.1.0' },
						},
					})
				);
			});
		});
		await new Promise<void>((resolve) => mountSrv.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => mountSrv.close(() => resolve())));
		const mountPort = (mountSrv.address() as AddressInfo).port;
		const mountPkgDir = join(root, 'mount-pkg');
		await mkdir(mountPkgDir, { recursive: true });
		await writeFile(
			join(mountPkgDir, 'app-manifest.json'),
			JSON.stringify({
				manifest_version: 4,
				id: 'probe',
				name: 'Probe',
				version: '0.1.0',
				kind: 'mounted',
				description: 'Production doctor probe',
				commands: [],
			})
		);

		const authSecretFile = join(root, 'auth-secret');
		await writeFile(authSecretFile, SECRET, { mode: 0o600 });
		const smtpUrlFile = join(root, 'smtp-url');
		await writeFile(smtpUrlFile, `smtp://127.0.0.1:${smtpPort}?requireTLS=true`, { mode: 0o600 });
		const bearerFile = join(root, 'mount-bearer');
		await writeFile(bearerFile, BEARER, { mode: 0o600 });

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
				'base_path = "/loam/"',
				'',
				'[host]',
				'kind = "hosted"',
				'',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'methods = ["password"]',
				'',
				'[apps.probe]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				`url = "http://127.0.0.1:${mountPort}/mcp"`,
				`bearer_file = ${JSON.stringify(bearerFile)}`,
				'audience = "team"',
			].join('\n')
		);

		const serverToml = join(root, 'loam.server.toml');
		await writeFile(
			serverToml,
			[
				'server_version = 1',
				`origin = "https://${HOSTNAME}:${port}"`,
				`listen = "127.0.0.1:${port}"`,
				`data = ${JSON.stringify(data)}`,
				'',
				'[tls]',
				`cert_file = ${JSON.stringify(liveCert)}`,
				`key_file = ${JSON.stringify(liveKey)}`,
				'',
				'[auth]',
				`secret_file = ${JSON.stringify(authSecretFile)}`,
				'',
				'[mail]',
				'transport = "smtp"',
				'from = "Acme Loam <loam@example.test>"',
				`smtp_url_file = ${JSON.stringify(smtpUrlFile)}`,
			].join('\n')
		);

		// 1. Plain `smtp://` to a non-loopback host is refused with `HOST_MAIL_INSECURE`.
		const insecureSmtpFile = join(root, 'insecure-smtp-url');
		await writeFile(insecureSmtpFile, 'smtp://mail.example.test:587', { mode: 0o600 });
		const insecureServerToml = join(root, 'insecure.server.toml');
		// The TOML holds the path as written by JSON.stringify, backslashes escaped on Windows
		const secureToml = await readFile(serverToml, 'utf8');
		const insecureToml = secureToml.replace(
			JSON.stringify(smtpUrlFile),
			JSON.stringify(insecureSmtpFile)
		);
		expect(insecureToml).not.toBe(secureToml);
		await writeFile(insecureServerToml, insecureToml);
		const insecureCheck = await runLoamHost([
			'check',
			'--server',
			insecureServerToml,
			'--deployment',
			deploymentPath,
			'--dist',
			WEB_DIST,
		]);
		expect(insecureCheck.code).toBe(1);
		expect((insecureCheck.output.error as { code?: string })?.code).toBe('HOST_MAIL_INSECURE');

		// 2. Bootstrap delivers the first owner's join email to `smtp-server` over STARTTLS.
		const env = { NODE_EXTRA_CA_CERTS: ca.caCertPath };
		const boot = await runLoamHost(
			[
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
				'owner@acme.test',
			],
			env
		);
		expect(boot.code, boot.raw + boot.stderr).toBe(0);
		expect(deliveredMail).toHaveLength(1);
		expect(deliveredMail[0]?.secure).toBe(true);
		expect(deliveredMail[0]?.to).toBe('owner@acme.test');
		expect(deliveredMail[0]?.text).toContain(`https://${HOSTNAME}:${port}/loam/~/join`);

		// 3. Start the real `loam-host start` child process on TLS files.
		const started: StartedChildHost = await spawnLoamHostStart(
			{ server: serverToml, deployment: deploymentPath, dist: WEB_DIST },
			env
		);
		cleanups.push(async () => {
			await started.stop('SIGTERM');
		});

		// 4. HSTS on non-loopback name + initial certificate serial.
		const first = await probeTls({
			port,
			hostname: HOSTNAME,
			path: '/loam/api/health',
			ca: ca.caCert,
		});
		expect(first.status).toBe(200);
		expect(JSON.parse(first.body)).toEqual({ ok: true });
		expect(first.headers['strict-transport-security']).toBe('max-age=31536000');
		expect(first.serial).toBe(leafA.serial);

		// Request with a restricted project slug logs only the bounded route pattern `/loam/*`.
		const slugRes = await probeTls({
			port,
			hostname: HOSTNAME,
			path: '/loam/p/top-secret-slug?x=1',
			ca: ca.caCert,
			headers: { accept: 'text/html' },
		});
		expect(slugRes.status).toBe(200);

		// 5. `loam-host health --server <file>` exits 0 (trusting the configured fullchain cert, with SNI + Host).
		const health = await runLoamHost(['health', '--server', serverToml]);
		expect(health.code, health.raw + health.stderr).toBe(0);
		expect(health.output.success).toBe(true);

		// 6. `loam-host doctor` opens both `loam.sqlite` and `auth.sqlite` read-only while the server runs.
		const doc = await runLoamHost([
			'doctor',
			'--server',
			serverToml,
			'--deployment',
			deploymentPath,
		]);
		expect(doc.code, doc.raw + doc.stderr).toBe(0);
		expect(doc.output.data).toMatchObject({
			lock: { pid: started.child.pid },
			binding: { workspace: 'acme', organizationSlug: 'acme', expectedSlug: 'acme', matches: true },
			store: { exists: true, readable: true },
			mounts: [{ instance: 'probe', reachable: true }],
			backup: [
				{ path: 'loam.sqlite', exists: true },
				{ path: 'auth.sqlite', exists: true },
			],
		});
		expect(doc.raw).not.toContain(BEARER);
		expect(doc.raw).not.toContain(SECRET);
		// The server backs itself up soon after it starts, with nothing configured, and `doctor` says so (4.1, #3827).
		await expect
			.poll(
				async () => {
					const { output } = await runLoamHost([
						'doctor',
						'--server',
						serverToml,
						'--deployment',
						deploymentPath,
					]);
					return (output.data as { backups: { sets: number } }).backups.sets;
				},
				{ timeout: 20_000 }
			)
			.toBe(1);

		// 7. Renew the certificate on disk and send `SIGHUP`: live server switches to `leafB` without restart.
		if (process.platform !== 'win32') {
			await writeFile(liveCert, await readFile(leafB.fullchainPath));
			await writeFile(liveKey, await readFile(leafB.keyPath), { mode: 0o600 });
			started.sighup();
			await expect
				.poll(
					async () =>
						(await probeTls({ port, hostname: HOSTNAME, path: '/loam/api/health', ca: ca.caCert }))
							.serial,
					{ timeout: 5_000 }
				)
				.toBe(leafB.serial);
			// `loam-host health` still exits 0 against the renewed certificate.
			const healthAfter = await runLoamHost(['health', '--server', serverToml]);
			expect(healthAfter.code, healthAfter.raw + healthAfter.stderr).toBe(0);
		}

		// 8. Verify structured JSON request logs on stdout never leak slugs or secrets.
		await expect.poll(() => started.logs.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
		const joinedLogs = started.logs.join('\n');
		expect(joinedLogs).not.toContain('top-secret-slug');
		expect(joinedLogs).not.toContain(SECRET);
		expect(joinedLogs).not.toContain(BEARER);
		const parsedLogs = started.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
		const requiredRequestKeys = ['time', 'method', 'route', 'status', 'ms'];
		const allowedRequestKeys = new Set([...requiredRequestKeys, 'actor']);
		for (const entry of parsedLogs) {
			if (typeof entry.route === 'string') {
				for (const key of requiredRequestKeys) {
					expect(key in entry, `missing required log key ${key}`).toBe(true);
				}
				for (const key of Object.keys(entry)) {
					expect(allowedRequestKeys.has(key), `unexpected log key ${key}`).toBe(true);
				}
			}
		}
		expect(parsedLogs).toContainEqual(
			expect.objectContaining({ method: 'GET', route: '/loam/api/health', status: 200 })
		);
		expect(parsedLogs).toContainEqual(
			expect.objectContaining({ method: 'GET', route: '/loam/*', status: 200 })
		);

		// 9. Graceful shutdown on `SIGTERM` exits cleanly on Linux and macOS (code 0, no signal death, no
		// SIGKILL fallback). On Windows `kill` ends the process without running its handlers, and the
		// hosted server targets Linux, macOS and its image (phases/6-hosts/spec.md), so only the end is
		// checked there. A Windows target would need a stop that is not a signal, tested here.
		const exit = await started.stop('SIGTERM');
		expect(exit).toEqual(
			process.platform === 'win32'
				? { code: null, signal: 'SIGTERM', forced: false }
				: { code: 0, signal: null, forced: false }
		);
	});
});
