/**
 * Unit tests for phase 6 step 8 (milestone M2, the production profile):
 * - SMTP mail validation (`HOST_MAIL_INSECURE`), STARTTLS delivery against `smtp-server`, and redacted error logs (3.7, 9)
 * - Structured JSON request logging (route patterns only, actor kind only, relay pre-session refusal metrics) (8.4, 9)
 * - TLS certificate reload (`reloadTls` / `SIGHUP`), permission check on reload, and atomic fallback on invalid PEM (9)
 * - Graceful shutdown drain for in-flight requests before releasing the lock (3.8)
 * - Complete read-only `doctor` (auth binding + `IDENTITY_BINDING_MISMATCH`, read-only `loam.sqlite`, mount reachability) (3.8)
 * - `loam-host health` with TLS SNI, `Host` header, non-root `base_path`, and test-CA fullchain verification (3.8)
 */

import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { promisify } from 'node:util';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { SMTPServer } from 'smtp-server';
import { afterEach, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap } from './bootstrap.js';
import { runHostCli } from './cli.js';
import { doctorReport } from './doctor.js';
import { gate } from './gate.js';
import { checkHealth } from './health.js';
import { createLoamHost, type LoamHost } from './host.js';
import { bindServer, createHostServer, HOST_INTERNALS } from './internal.js';
import { classifyRoute, logRequest, type RequestLogEntry } from './log.js';
import { createSmtpMailer, validateSmtpUrl } from './mail.js';
import type { HostModule } from './module.js';
import { fixtureDist, loosen, temporaryDirectory } from './test-support.js';

const execFileAsync = promisify(execFile);
const SECRET = 'a'.repeat(48);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups
			.pop()?.()
			.catch(() => {});
	}
});

interface TestCa {
	caCert: Buffer;
	caKeyPath: string;
	caCertPath: string;
	issueLeaf(
		dir: string,
		name: string,
		host: string,
		extraSan?: string
	): Promise<{
		certPath: string;
		keyPath: string;
		fullchainPath: string;
		serial: string;
	}>;
}

/** Generates a disposable test CA and issues leaf certificates + fullchain PEMs with `openssl`. */
async function createTestCa(root: string): Promise<TestCa> {
	const caKeyPath = join(root, 'ca-key.pem');
	const caCertPath = join(root, 'ca-cert.pem');
	await execFileAsync('openssl', [
		'req',
		'-x509',
		'-newkey',
		'rsa:2048',
		'-nodes',
		'-days',
		'2',
		'-subj',
		'/CN=Loam Test CA',
		'-keyout',
		caKeyPath,
		'-out',
		caCertPath,
	]);
	const caCert = await readFile(caCertPath);
	let serialSeq = 100;
	return {
		caCert,
		caKeyPath,
		caCertPath,
		async issueLeaf(dir, name, host, extraSan) {
			serialSeq += 1;
			const keyPath = join(dir, `${name}-key.pem`);
			const csrPath = join(dir, `${name}.csr`);
			const certPath = join(dir, `${name}-cert.pem`);
			const fullchainPath = join(dir, `${name}-fullchain.pem`);
			const extPath = join(dir, `${name}.ext`);
			const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host);
			const sanEntries = [isIp ? `IP:${host}` : `DNS:${host}`];
			if (extraSan) sanEntries.push(extraSan);
			await writeFile(
				extPath,
				`basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${sanEntries.join(',')}\n`
			);
			await execFileAsync('openssl', [
				'req',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-subj',
				`/CN=${host}`,
				'-keyout',
				keyPath,
				'-out',
				csrPath,
			]);
			await chmod(keyPath, 0o600);
			await execFileAsync('openssl', [
				'x509',
				'-req',
				'-in',
				csrPath,
				'-CA',
				caCertPath,
				'-CAkey',
				caKeyPath,
				'-set_serial',
				String(serialSeq),
				'-days',
				'2',
				'-extfile',
				extPath,
				'-out',
				certPath,
			]);
			const leafCert = await readFile(certPath);
			await writeFile(fullchainPath, Buffer.concat([leafCert, Buffer.from('\n'), caCert]));
			const serial = new X509Certificate(leafCert).serialNumber;
			return { certPath, keyPath, fullchainPath, serial };
		},
	};
}

/**
 * Binds the host's HTTPS socket on port 0 and keeps it bound, for `HOST_INTERNALS.servers`. Closing a probe
 * socket and binding its port again later raced other listeners for that port (`EADDRINUSE`, #3707).
 */
async function boundShell(
	certFile: string,
	keyFile: string
): Promise<{ shell: Server; port: number }> {
	const shell = createHostServer({ cert: await readFile(certFile), key: await readFile(keyFile) });
	await bindServer(shell, '127.0.0.1', 0);
	cleanups.push(
		() =>
			new Promise<void>((resolve) => (shell.listening ? shell.close(() => resolve()) : resolve()))
	);
	return { shell, port: (shell.address() as AddressInfo).port };
}

describe('SMTP mail (section 9 and 3.7)', () => {
	it('validates smtps, STARTTLS, loopback exception, and refuses plain non-loopback smtp with HOST_MAIL_INSECURE', () => {
		expect(validateSmtpUrl('smtps://mail.example.com:465')).toMatchObject({
			ok: true,
			config: { secure: true, requireTLS: true, loopback: false },
		});
		expect(validateSmtpUrl('smtp://mail.example.com:587?requireTLS=true')).toMatchObject({
			ok: true,
			config: { secure: false, requireTLS: true, loopback: false },
		});
		expect(validateSmtpUrl('smtp://127.0.0.1:2525')).toMatchObject({
			ok: true,
			config: { secure: false, requireTLS: false, loopback: true },
		});
		expect(validateSmtpUrl('smtp://127.0.0.1:2525?requireTLS=true')).toMatchObject({
			ok: true,
			config: { secure: false, requireTLS: true, loopback: true },
		});
		const plain = validateSmtpUrl('smtp://mail.example.com:587');
		expect(plain.ok).toBe(false);
		if (!plain.ok) expect(plain.finding.code).toBe('HOST_MAIL_INSECURE');
		const ignored = validateSmtpUrl('smtp://mail.example.com:587?requireTLS=true&ignoreTLS=true');
		expect(ignored.ok).toBe(false);
		if (!ignored.ok) expect(ignored.finding.code).toBe('HOST_MAIL_INSECURE');
		const badScheme = validateSmtpUrl('http://mail.example.com');
		expect(badScheme.ok).toBe(false);
		if (!badScheme.ok) expect(badScheme.finding.code).toBe('HOST_CONFIG_INVALID');
		// Out-of-range dotted quad must NOT pass the loopback exception (Astra B1).
		const badQuad = validateSmtpUrl('smtp://127.999.0.1:2525');
		expect(badQuad.ok).toBe(false);
		if (!badQuad.ok)
			expect(['HOST_MAIL_INSECURE', 'HOST_CONFIG_INVALID']).toContain(badQuad.finding.code);
		// Malformed percent-encoded credentials fail during `check` validation (Astra I1).
		const badCreds = validateSmtpUrl('smtp://%ZZ:secret@127.0.0.1:2525');
		expect(badCreds.ok).toBe(false);
		if (!badCreds.ok) expect(badCreds.finding.code).toBe('HOST_CONFIG_INVALID');
	});

	it('refuses delivery when requireTLS=true and server hides STARTTLS, and classifies production subjects', async () => {
		const noTlsSmtp = new SMTPServer({
			secure: false,
			authOptional: true,
			hideSTARTTLS: true,
			disabledCommands: ['STARTTLS'],
			onData(stream, _session, cb) {
				stream.resume();
				stream.on('end', () => cb());
			},
		});
		await new Promise<void>((resolve) => noTlsSmtp.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => noTlsSmtp.close(() => resolve())));
		const { port } = noTlsSmtp.server.address() as AddressInfo;

		const logs: string[] = [];
		const mailer = createSmtpMailer(
			'Acme Loam <loam@example.com>',
			`smtp://127.0.0.1:${port}?requireTLS=true`,
			{ log: (line) => logs.push(line) }
		);
		cleanups.push(async () => mailer.close?.());

		await expect(
			mailer.send({
				to: 'member@acme.test',
				subject: 'Restore your access to Acme',
				text: 'https://loam.example.test/~/recover?token=SECRET_RECOVERY_TOKEN',
			})
		).rejects.toThrow(/Mail delivery failed/);
		await expect(
			mailer.send({
				to: 'founder@acme.test',
				subject: "You're the first owner of Acme",
				text: 'https://loam.example.test/~/join?token=SECRET_OWNER_TOKEN',
			})
		).rejects.toThrow(/Mail delivery failed/);
		expect(logs).toHaveLength(2);
		expect(JSON.parse(logs[0] as string)).toMatchObject({
			event: 'mail-send-failed',
			kind: 'recovery',
			recipientDomain: 'acme.test',
		});
		expect(JSON.parse(logs[1] as string)).toMatchObject({
			event: 'mail-send-failed',
			kind: 'invitation',
			recipientDomain: 'acme.test',
		});
		expect(logs.join('\n')).not.toContain('SECRET_RECOVERY_TOKEN');
		expect(logs.join('\n')).not.toContain('SECRET_OWNER_TOKEN');
	});

	it('pins plaintext smtp://localhost to loopback addresses and refuses non-loopback DNS results', async () => {
		const delivered: string[] = [];
		const plainSmtp = new SMTPServer({
			secure: false,
			authOptional: true,
			disabledCommands: ['STARTTLS'],
			onData(stream, _session, cb) {
				let body = '';
				stream.on('data', (chunk: Buffer) => {
					body += chunk.toString('utf8');
				});
				stream.on('end', () => {
					delivered.push(body);
					cb();
				});
			},
		});
		await new Promise<void>((resolve) => plainSmtp.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => plainSmtp.close(() => resolve())));
		const { port } = plainSmtp.server.address() as AddressInfo;

		const okMailer = createSmtpMailer('Acme Loam <loam@example.com>', `smtp://localhost:${port}`, {
			lookup: (_host, opts, cb) =>
				cb(null, opts.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4),
		});
		cleanups.push(async () => okMailer.close?.());
		await okMailer.send({
			to: 'ada@acme.test',
			subject: 'Invite to Acme',
			text: 'loopback ok',
		});
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toContain('loopback ok');

		const blockedLogs: string[] = [];
		const blockedMailer = createSmtpMailer(
			'Acme Loam <loam@example.com>',
			`smtp://localhost:${port}`,
			{
				log: (line) => blockedLogs.push(line),
				lookup: (_host, opts, cb) =>
					cb(null, opts.all ? [{ address: '203.0.113.10', family: 4 }] : '203.0.113.10', 4),
			}
		);
		cleanups.push(async () => blockedMailer.close?.());
		await expect(
			blockedMailer.send({
				to: 'ada@acme.test',
				subject: 'Invite to Acme',
				text: 'must not leave host',
			})
		).rejects.toThrow(/Mail delivery failed/);
		expect(delivered).toHaveLength(1);
		expect(blockedLogs).toHaveLength(1);
		expect(JSON.parse(blockedLogs[0] as string)).toMatchObject({
			event: 'mail-send-failed',
			kind: 'invitation',
			recipientDomain: 'acme.test',
		});

		// Calling `close()` immediately during or before the first `send()` prevents any socket/DNS lookup.
		let lookupCalls = 0;
		const closingMailer = createSmtpMailer(
			'Acme Loam <loam@example.com>',
			`smtp://localhost:${port}`,
			{
				log: () => {},
				lookup: (_host, opts, cb) => {
					lookupCalls++;
					cb(null, opts.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
				},
			}
		);
		const racingSend = closingMailer.send({
			to: 'ada@acme.test',
			subject: 'Invite to Acme',
			text: 'aborted by close',
		});
		closingMailer.close?.();
		await expect(racingSend).rejects.toThrow(/SMTP_CLOSED/);
		await expect(
			closingMailer.send({
				to: 'ada@acme.test',
				subject: 'Invite to Acme',
				text: 'after close',
			})
		).rejects.toThrow(/SMTP_CLOSED/);
		expect(lookupCalls).toBe(0);
	});

	it('delivers mail over STARTTLS to smtp-server and logs only kind + recipient domain on failure', async () => {
		const root = await temporaryDirectory();
		const ca = await createTestCa(root);
		const smtpLeaf = await ca.issueLeaf(root, 'smtp', '127.0.0.1');
		const received: Array<{ to: string; secure: boolean; body: string }> = [];
		let rejectNext = false;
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
					if (rejectNext) {
						callback(new Error('Mailbox unavailable'));
						return;
					}
					received.push({
						to: session.envelope.rcptTo.map((r) => r.address).join(','),
						secure: Boolean(session.secure),
						body: Buffer.concat(chunks).toString('utf8'),
					});
					callback();
				});
			},
		});
		await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => smtp.close(() => resolve())));
		const { port } = smtp.server.address() as AddressInfo;

		const logs: string[] = [];
		const mailer = createSmtpMailer(
			'Acme Loam <loam@example.com>',
			`smtp://127.0.0.1:${port}?requireTLS=true`,
			{ ca: ca.caCert, log: (line) => logs.push(line) }
		);
		cleanups.push(async () => mailer.close?.());

		await mailer.send({
			to: 'owner@acme.test',
			subject: 'Join Acme on Loam',
			text: 'Join link: https://loam.example.test/join?token=SUPER_SECRET_JOIN_TOKEN',
		});
		expect(received).toHaveLength(1);
		expect(received[0]?.secure).toBe(true);
		expect(received[0]?.to).toBe('owner@acme.test');
		expect(received[0]?.body).toContain('SUPER_SECRET_JOIN_TOKEN');

		rejectNext = true;
		await expect(
			mailer.send({
				to: 'secret-local-part@acme.test',
				subject: 'Join Acme on Loam',
				text: 'Link: https://loam.example.test/join?token=NEVER_LOG_THIS_TOKEN',
			})
		).rejects.toThrow(/Mail delivery failed/);
		expect(logs).toHaveLength(1);
		const logged = JSON.parse(logs[0] as string) as Record<string, unknown>;
		expect(logged).toMatchObject({
			event: 'mail-send-failed',
			kind: 'invitation',
			recipientDomain: 'acme.test',
		});
		expect(logs[0]).not.toContain('secret-local-part');
		expect(logs[0]).not.toContain('NEVER_LOG_THIS_TOKEN');
	});
});

describe('Route classifier & structured request logging (section 9)', () => {
	it('classifies bounded route patterns without leaking slugs, instance names, or queries', () => {
		const opts = {
			base: '/loam/',
			providerPath: '/loam/api/auth',
			sandboxAuthority: 'sandbox.example.net',
		};
		expect(
			classifyRoute(
				{ url: '/loam/p/restricted-slug?token=abc', headers: { host: 'loam.test' } },
				opts
			)
		).toBe('/loam/*');
		expect(
			classifyRoute(
				{ url: '/loam/mounts/secret-umbel/mcp?x=1', headers: { host: 'loam.test' } },
				opts
			)
		).toBe('/loam/mounts/:instance/mcp');
		expect(
			classifyRoute({ url: '/loam/api/copilot/model', headers: { host: 'loam.test' } }, opts)
		).toBe('/loam/api/:module/*');
		expect(classifyRoute({ url: '/loam/api/health', headers: { host: 'loam.test' } }, opts)).toBe(
			'/loam/api/health'
		);
		expect(
			classifyRoute({ url: '/loam/api/auth/get-session', headers: { host: 'loam.test' } }, opts)
		).toBe('/loam/api/auth/*');
		expect(
			classifyRoute(
				{ url: '/sandbox/views/secret.html', headers: { host: 'sandbox.example.net' } },
				opts
			)
		).toBe('/sandbox/*');
		expect(
			classifyRoute({ url: '/loam/anything', headers: { host: 'wrong.test' } }, opts, true)
		).toBe('<misdirected>');
	});
});

describe('TLS reload, graceful drain, health, and complete read-only doctor (3.8 and section 9)', () => {
	it('reloads TLS certificates without restart, refuses loose key permissions, drains in-flight requests, and passes health + doctor', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const dist = await fixtureDist(root);
		const authSecretPath = join(root, 'auth.secret');
		await writeFile(authSecretPath, SECRET, { mode: 0o600 });
		const ca = await createTestCa(root);
		const hostname = 'loam.example.test';
		const leafA = await ca.issueLeaf(root, 'leaf-a', hostname);
		const leafB = await ca.issueLeaf(root, 'leaf-b', hostname);
		const liveCert = join(root, 'live-fullchain.pem');
		const liveKey = join(root, 'live-key.pem');
		await writeFile(liveCert, await readFile(leafA.fullchainPath));
		await writeFile(liveKey, await readFile(leafA.keyPath), { mode: 0o600 });
		const { shell, port } = await boundShell(liveCert, liveKey);

		// Start a tiny mock mounted MCP server to verify doctor reachability + bearer non-leakage.
		const bearerSecret = 'DOCTOR_BEARER_SECRET_VALUE_98765';
		const bearerFile = join(root, 'mount.bearer');
		await writeFile(bearerFile, bearerSecret, { mode: 0o600 });
		let mountStatus = 200;
		const mountSrv: Server = createHttpServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${bearerSecret}`) {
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
				res.writeHead(mountStatus, { 'content-type': 'application/json' });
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
				description: 'Test probe',
				commands: [],
			})
		);

		const deployment = join(root, 'loam.deployment.toml');
		await writeFile(
			deployment,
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

		const smtp = new SMTPServer({
			secure: false,
			authOptional: true,
			disabledCommands: ['STARTTLS'],
			onData(stream, _session, cb) {
				stream.resume();
				stream.on('end', () => cb());
			},
		});
		await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => smtp.close(() => resolve())));
		const smtpPort = (smtp.server.address() as AddressInfo).port;
		const smtpUrlFile = join(root, 'smtp.url');
		await writeFile(smtpUrlFile, `smtp://127.0.0.1:${smtpPort}?ignoreTLS=true`, { mode: 0o600 });

		const serverConfig: ServerConfigV1 = {
			server_version: 1,
			origin: `https://${hostname}:${port}`,
			listen: `127.0.0.1:${port}`,
			data,
			tls: { cert_file: liveCert, key_file: liveKey },
			auth: { secret_file: authSecretPath },
			mail: { transport: 'smtp', from: 'Acme <loam@example.test>', smtp_url_file: smtpUrlFile },
		};
		const serverToml = join(root, 'loam.server.toml');
		await writeFile(
			serverToml,
			[
				'server_version = 1',
				`origin = ${JSON.stringify(serverConfig.origin)}`,
				`listen = ${JSON.stringify(serverConfig.listen)}`,
				`data = ${JSON.stringify(data)}`,
				'[tls]',
				`cert_file = ${JSON.stringify(liveCert)}`,
				`key_file = ${JSON.stringify(liveKey)}`,
				'[auth]',
				`secret_file = ${JSON.stringify(authSecretPath)}`,
				'[mail]',
				'transport = "smtp"',
				'from = "Acme <loam@example.test>"',
				`smtp_url_file = ${JSON.stringify(smtpUrlFile)}`,
			].join('\n')
		);

		await runBootstrap({
			form: 'server',
			server: serverConfig,
			deployment,
			slug: 'acme',
			name: 'Acme',
			ownerEmail: 'owner@acme.test',
		});

		// A slow module route to verify graceful drain waits for in-flight requests on close().
		let releaseSlow!: () => void;
		let slowEntered!: () => void;
		const slowStarted = new Promise<void>((resolve) => {
			slowEntered = resolve;
		});
		const slowModule: HostModule = {
			name: 'drain-test',
			register: () => (_incoming, outgoing) => {
				slowEntered();
				void new Promise<void>((resolve) => {
					releaseSlow = resolve;
				}).then(() => {
					outgoing.writeHead(200, { 'content-type': 'application/json' });
					outgoing.end('{"drained":true}\n');
				});
			},
		};

		const logs: string[] = [];
		const host: LoamHost = await createLoamHost({
			server: serverConfig,
			deployment,
			dist,
			modules: [slowModule],
			[HOST_INTERNALS]: {
				start: true,
				log: (line) => logs.push(line),
				drainMs: 5_000,
				servers: { shell },
			},
		});
		cleanups.push(async () => host.close());
		await host.listen();

		const probeHttps = (path: string, hostHeader = `${hostname}:${port}`) =>
			new Promise<{
				status: number;
				headers: Record<string, string | string[] | undefined>;
				serial: string;
				body: string;
			}>((resolve, reject) => {
				const req = httpsRequest(
					{
						host: '127.0.0.1',
						port,
						path,
						method: 'GET',
						headers: { host: hostHeader },
						servername: hostname,
						ca: ca.caCert,
						agent: false,
					},
					(res) => {
						const serial = (res.socket as TLSSocket).getPeerCertificate(false).serialNumber;
						const chunks: Buffer[] = [];
						res.on('data', (c: Buffer) => chunks.push(c));
						res.on('end', () =>
							resolve({
								status: res.statusCode ?? 0,
								headers: res.headers,
								serial,
								body: Buffer.concat(chunks).toString('utf8'),
							})
						);
					}
				);
				req.on('error', reject);
				req.end();
			});

		// 1. Initial cert serial + HSTS header on non-loopback origin + structured log line.
		const first = await probeHttps('/loam/api/health');
		expect(first.status).toBe(200);
		expect(first.serial).toBe(leafA.serial);
		expect(first.headers['strict-transport-security']).toBe('max-age=31536000');
		const logEntries = logs.map((l) => JSON.parse(l) as RequestLogEntry);
		expect(logEntries[0]).toMatchObject({ method: 'GET', route: '/loam/api/health', status: 200 });

		// Pre-session relay refusal (GET -> 405 MOUNT_METHOD_REFUSED) emits structured metric event (8.4 follow-up).
		const preSession = await probeHttps('/loam/mounts/probe/mcp');
		expect(preSession.status).toBe(405);
		const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(parsedLogs).toContainEqual(
			expect.objectContaining({
				event: 'relay-refusal',
				code: 'MOUNT_METHOD_REFUSED',
				count: 1,
			})
		);
		expect(parsedLogs).toContainEqual(
			expect.objectContaining({
				method: 'GET',
				route: '/loam/mounts/:instance/mcp',
				status: 405,
			})
		);

		// 2. `loam-host health --server <file>` succeeds with non-root base_path inferred from written site.
		const health = await checkHealth({ server: serverConfig });
		expect(health).toEqual({
			ok: true,
			status: 200,
			origin: serverConfig.origin,
			path: '/loam/api/health',
		});
		let cliOut = '';
		const cliCode = await runHostCli(['health', '--server', serverToml], {
			stdout: (text) => (cliOut += text),
		});
		expect(cliCode).toBe(0);
		expect(JSON.parse(cliOut).success).toBe(true);

		// 3. Complete `doctor` while the server is running: read-only auth + loam + mount reachability, zero bearer leaked.
		const doc = await doctorReport({ server: serverConfig, deployment });
		expect(doc.refusals).toEqual([]);
		expect(doc.binding).toMatchObject({
			workspace: 'acme',
			organizationSlug: 'acme',
			expectedSlug: 'acme',
			matches: true,
		});
		expect(doc.store).toMatchObject({ exists: true, readable: true });
		expect(doc.mounts).toEqual([{ instance: 'probe', reachable: true }]);
		expect(JSON.stringify(doc)).not.toContain(bearerSecret);

		// Mount returning 401 surfaces MOUNT_UNAUTHORIZED warning without leaking the bearer.
		mountStatus = 401;
		const docUnauth = await doctorReport({ server: serverConfig, deployment });
		expect(docUnauth.mounts).toEqual([
			{ instance: 'probe', reachable: false, code: 'MOUNT_UNAUTHORIZED' },
		]);
		expect(docUnauth.warnings.some((w) => w.code === 'MOUNT_UNAUTHORIZED')).toBe(true);
		expect(JSON.stringify(docUnauth)).not.toContain(bearerSecret);
		mountStatus = 200;

		// Binding mismatch surfaces IDENTITY_BINDING_MISMATCH warning.
		const wrongOrgDeploy = join(root, 'wrong-org.toml');
		await writeFile(
			wrongOrgDeploy,
			[
				'deployment_version = 4',
				'[workspace]',
				'id = "acme"',
				'[host]',
				'kind = "hosted"',
				'[identity]',
				'mode = "provider"',
				'organization = "other-org"',
				'[apps]',
			].join('\n')
		);
		const docMismatch = await doctorReport({ server: serverConfig, deployment: wrongOrgDeploy });
		expect(docMismatch.binding?.matches).toBe(false);
		expect(docMismatch.warnings.some((w) => w.code === 'IDENTITY_BINDING_MISMATCH')).toBe(true);

		// 4. Reload TLS certificate to leafB without restarting.
		await writeFile(liveCert, await readFile(leafB.fullchainPath));
		await writeFile(liveKey, await readFile(leafB.keyPath), { mode: 0o600 });
		const reloaded = await host.reloadTls();
		expect(reloaded).toEqual({ ok: true });
		const second = await probeHttps('/loam/api/health');
		expect(second.status).toBe(200);
		expect(second.serial).toBe(leafB.serial);

		// Loose key permissions refused on reload; server keeps serving leafB. Windows judges the key's ACL, not its mode
		// (`acl.ts`), so there the key is loosened and restored by its ACL (#3552).
		if (process.platform === 'win32') loosen(liveKey);
		else await chmod(liveKey, 0o644);
		const badPerm = await host.reloadTls();
		expect(badPerm).toMatchObject({ ok: false, code: 'HOST_SECRET_PERMISSIONS' });
		if (process.platform === 'win32') restrictAcls([liveKey]);
		else await chmod(liveKey, 0o600);
		expect((await probeHttps('/loam/api/health')).serial).toBe(leafB.serial);

		// A linked key, as start accepts (Certbot's `live/<name>/privkey.pem`): repointed at a renewed key and reloaded,
		// refused for its target's mode, and a pipe with no writer refused rather than waited for (#5928). A link needs a
		// privilege on Windows, and a pipe has no path in a directory there.
		if (process.platform !== 'win32') {
			const archived = join(root, 'archived-key.pem');
			await rename(liveKey, archived);
			await symlink(archived, liveKey);
			expect(await host.reloadTls()).toEqual({ ok: true });

			await rm(liveKey);
			await symlink(leafA.keyPath, liveKey);
			await chmod(leafA.keyPath, 0o600);
			await writeFile(liveCert, await readFile(leafA.fullchainPath));
			expect(await host.reloadTls()).toEqual({ ok: true });
			expect((await probeHttps('/loam/api/health')).serial).toBe(leafA.serial);

			await chmod(leafA.keyPath, 0o640);
			expect(await host.reloadTls()).toMatchObject({ ok: false, code: 'HOST_SECRET_PERMISSIONS' });

			await rm(liveKey);
			await execFileAsync('mkfifo', ['-m', '600', liveKey]);
			expect(await host.reloadTls()).toMatchObject({
				ok: false,
				code: 'HOST_SECRET_PERMISSIONS',
				message: expect.stringContaining('must be a regular file'),
			});
			expect((await probeHttps('/loam/api/health')).serial).toBe(leafA.serial);

			await rm(liveKey);
			await rename(archived, liveKey);
			await writeFile(liveCert, await readFile(leafB.fullchainPath));
			expect(await host.reloadTls()).toEqual({ ok: true });
		}

		// Mismatched cert/key (leafA cert + leafB key) fails reload atomically and keeps leafB serving.
		await writeFile(liveCert, await readFile(leafA.fullchainPath));
		const mismatch = await host.reloadTls();
		expect(mismatch).toMatchObject({ ok: false, code: 'HOST_CONFIG_INVALID' });
		expect((await probeHttps('/loam/api/health')).serial).toBe(leafB.serial);
		// Restore matching leafB cert.
		await writeFile(liveCert, await readFile(leafB.fullchainPath));

		// 5. Graceful drain: close() waits for an in-flight request to complete before closing.
		const slowPromise = probeHttps('/loam/api/drain-test/hold');
		await slowStarted;
		const closing = host.close();
		setTimeout(() => releaseSlow(), 50);
		const slowResp = await slowPromise;
		expect(slowResp.status).toBe(200);
		expect(JSON.parse(slowResp.body)).toEqual({ drained: true });
		await closing;

		// Reload after close returns HOST_CLOSED without logging `tls-reloaded`.
		const logCountBefore = logs.length;
		const afterClose = await host.reloadTls();
		expect(afterClose).toMatchObject({ ok: false, code: 'HOST_CLOSED' });
		expect(logs.slice(logCountBefore)).toEqual([]);

		// Read-only proof (Opus I3): chmod auth.sqlite & loam.sqlite to 0400 while stopped; doctor still reads both!
		const authDbPath = join(data, 'auth.sqlite');
		const loamDbPath = join(data, 'loam.sqlite');
		await chmod(authDbPath, 0o400);
		await chmod(loamDbPath, 0o400);
		try {
			const roDoc = await doctorReport({ server: serverConfig, deployment });
			expect(roDoc.binding).toMatchObject({
				workspace: 'acme',
				organizationSlug: 'acme',
				matches: true,
			});
			expect(roDoc.store).toMatchObject({ exists: true, readable: true });
		} finally {
			await chmod(authDbPath, 0o600);
			await chmod(loamDbPath, 0o600);
		}

		// Health check fails with HOST_UNHEALTHY once stopped.
		await expect(checkHealth({ server: serverConfig, timeoutMs: 1_000 })).rejects.toMatchObject({
			code: 'HOST_UNHEALTHY',
		});
	});

	it('checkHealth handles IP-literal origins with private-CA leaf certs (partial-chain trust, no IP SNI)', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		await mkdir(join(data, 'public', 'site'), { recursive: true, mode: 0o700 });
		// Also verify single-quoted asset path fallback when `.lock` has no basePath.
		await writeFile(
			join(data, 'public', 'site', 'index.html'),
			"<!doctype html><script type='module' src='/app/assets/main.js'></script>"
		);
		const ca = await createTestCa(root);
		const ipLeaf = await ca.issueLeaf(root, 'ip-leaf', '127.0.0.1');
		const { createServer: createHttpsServer } = await import('node:https');
		const srv = createHttpsServer(
			{ cert: await readFile(ipLeaf.certPath), key: await readFile(ipLeaf.keyPath) },
			(req, res) => {
				if (req.url === '/app/api/health') {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end('{"ok":true}\n');
					return;
				}
				res.writeHead(404);
				res.end();
			}
		);
		await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
		const { port } = srv.address() as AddressInfo;

		const serverConfig: ServerConfigV1 = {
			server_version: 1,
			origin: `https://127.0.0.1:${port}`,
			listen: `127.0.0.1:${port}`,
			data,
			// Leaf-only cert signed by disposable private CA (no CA cert bundled, no NODE_EXTRA_CA_CERTS).
			tls: { cert_file: ipLeaf.certPath, key_file: ipLeaf.keyPath },
		};
		const health = await checkHealth({ server: serverConfig });
		expect(health).toEqual({
			ok: true,
			status: 200,
			origin: `https://127.0.0.1:${port}`,
			path: '/app/api/health',
		});
	});

	it('doctor warns on corrupt auth.sqlite, skips disabled mounts, and rejects non-MCP 200 HTML bodies', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const authSecretPath = join(root, 'auth.secret');
		await writeFile(authSecretPath, SECRET, { mode: 0o600 });
		// Write corrupt `auth.sqlite` to verify doctor emits a warning rather than silent `binding: null`.
		await writeFile(join(data, 'auth.sqlite'), 'not a valid sqlite database', { mode: 0o600 });

		// Create a valid `loam.sqlite` where `disabledinst` is disabled, `malformedinst` has an invalid row shape,
		// and `htmlinst` is enabled with a real `WorkspaceAppV1` generation string and plain overrides object.
		const { SqliteAdapter } = await import('@lushly-dev/local-db/sqlite');
		const store = new SqliteAdapter({ path: join(data, 'loam.sqlite') });
		try {
			await store.create('workspace-app', {
				id: 'disabledinst',
				listed: 'gen-1',
				overrides: { enabled: false },
			});
			await store.create('workspace-app', {
				id: 'malformedinst',
			});
			await store.create('workspace-app', {
				id: 'htmlinst',
				listed: 'gen-1',
				overrides: {},
			});
		} finally {
			store.close();
		}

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
				description: 'Test probe',
				commands: [],
			})
		);
		const disabledBearer = join(root, 'disabled.bearer');
		await writeFile(disabledBearer, 'NEVER_SEND_DISABLED_BEARER', { mode: 0o600 });
		const deployment = join(root, 'loam.deployment.toml');
		await writeFile(
			deployment,
			[
				'deployment_version = 4',
				'[workspace]',
				'id = "acme"',
				'name = "Acme"',
				'[host]',
				'kind = "hosted"',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'methods = ["password"]',
				'[apps.disabledinst]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				'prefix = "disabled"',
				'url = "http://127.0.0.1:1/disabled"',
				`bearer_file = ${JSON.stringify(disabledBearer)}`,
				'audience = "team"',
				'[apps.malformedinst]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				'prefix = "malformed"',
				'url = "http://127.0.0.1:1/malformed"',
				`bearer_file = ${JSON.stringify(disabledBearer)}`,
				'audience = "team"',
				'[apps.htmlinst]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				'prefix = "html"',
				'url = "http://127.0.0.1:1/html"',
				'audience = "team"',
			].join('\n')
		);
		const serverConfig: ServerConfigV1 = {
			server_version: 1,
			origin: 'https://localhost:8443',
			listen: '127.0.0.1:8443',
			data,
			auth: { secret_file: authSecretPath },
			mail: { transport: 'sink' },
		};
		const probedUrls: string[] = [];
		const fakeFetch: typeof fetch = async (input) => {
			probedUrls.push(String(input));
			return new Response('<html><body>Not MCP</body></html>', {
				status: 200,
				headers: { 'content-type': 'text/html' },
			});
		};

		const report = await doctorReport({
			server: serverConfig,
			deployment,
			fetch: fakeFetch,
		});
		expect(report.refusals).toEqual([]);
		expect(report.binding).toBeNull();
		expect(report.warnings.some((w) => w.key === 'auth.sqlite')).toBe(true);
		// Disabled and malformed `workspace-app` mounts were NEVER contacted!
		expect(probedUrls).not.toContain('http://127.0.0.1:1/disabled');
		expect(probedUrls).not.toContain('http://127.0.0.1:1/malformed');
		expect(probedUrls).toContain('http://127.0.0.1:1/html');
		// Non-MCP 200 text/html body is rejected as MOUNT_UNREACHABLE!
		expect(report.mounts).toEqual([
			{ instance: 'htmlinst', reachable: false, code: 'MOUNT_UNREACHABLE' },
		]);
		expect(JSON.stringify(report)).not.toContain('NEVER_SEND_DISABLED_BEARER');
	});

	it('doctor fails closed when loam.sqlite is missing, handles modern-only and open-SSE legacy MCP mounts, and cleans up legacy sessions', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const authSecretPath = join(root, 'auth.secret');
		await writeFile(authSecretPath, SECRET, { mode: 0o600 });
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
				description: 'Test probe',
				commands: [],
			})
		);
		const bearerFile = join(root, 'probe.bearer');
		await writeFile(bearerFile, 'FAIL_CLOSED_BEARER_TOKEN', { mode: 0o600 });

		// 1. Modern-only MCP server (real `createMcpHandler` wrapped to require `Mcp-Method: server/discover` + `_meta`
		//    and reject legacy `initialize`).
		const { createMcpHandler } = await import('@lushly-dev/afd-server');
		const modernHandler = createMcpHandler({
			name: 'modern-only',
			version: '1.0.0',
			commands: [],
			host: '127.0.0.1',
		});
		cleanups.push(async () => modernHandler.dispose?.());
		const modernSeen: Array<{ mcpMethod?: string; hasMeta: boolean }> = [];
		const modernSrv = createHttpServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => chunks.push(c));
			req.on('end', () => {
				const raw = Buffer.concat(chunks).toString('utf8');
				const parsed = raw
					? (JSON.parse(raw) as { id?: unknown; method?: string; params?: { _meta?: unknown } })
					: {};
				const mcpMethod =
					typeof req.headers['mcp-method'] === 'string' ? req.headers['mcp-method'] : undefined;
				const hasMeta = typeof parsed.params?._meta === 'object' && parsed.params?._meta !== null;
				modernSeen.push({ ...(mcpMethod ? { mcpMethod } : {}), hasMeta });
				if (parsed.method !== 'server/discover' || mcpMethod !== 'server/discover' || !hasMeta) {
					res.writeHead(400, { 'content-type': 'application/json' });
					res.end('{"error":"modern server/discover required"}');
					return;
				}
				const replayReq = Object.assign(Readable.from([Buffer.from(raw)]), {
					method: req.method,
					url: req.url,
					headers: req.headers,
					rawHeaders: req.rawHeaders,
					socket: req.socket,
					httpVersion: req.httpVersion,
				}) as unknown as IncomingMessage;
				void modernHandler(replayReq, res);
			});
		});
		await new Promise<void>((resolve) => modernSrv.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => modernSrv.close(() => resolve())));
		const modernPort = (modernSrv.address() as AddressInfo).port;

		// 2. Legacy open-SSE MCP server: refuses `server/discover`, answers `initialize` over SSE WITHOUT closing EOF,
		//    and records the `DELETE` session cleanup header.
		const deletedSessions: Array<{ id?: string; version?: string }> = [];
		const openSseStreams: ServerResponse[] = [];
		const sseSrv = createHttpServer((req, res) => {
			if (req.method === 'DELETE') {
				deletedSessions.push({
					id:
						typeof req.headers['mcp-session-id'] === 'string'
							? req.headers['mcp-session-id']
							: undefined,
					version:
						typeof req.headers['mcp-protocol-version'] === 'string'
							? req.headers['mcp-protocol-version']
							: undefined,
				});
				res.writeHead(204);
				res.end();
				return;
			}
			let raw = '';
			req.on('data', (c: Buffer) => {
				raw += c.toString('utf8');
			});
			req.on('end', () => {
				const parsed = raw ? (JSON.parse(raw) as { id?: unknown; method?: string }) : {};
				if (parsed.method === 'server/discover') {
					res.writeHead(400, { 'content-type': 'application/json' });
					res.end(
						JSON.stringify({
							jsonrpc: '2.0',
							id: parsed.id,
							error: { code: -32601, message: 'Method not found' },
						})
					);
					return;
				}
				if (parsed.method === 'initialize') {
					res.writeHead(200, {
						'content-type': 'text/event-stream',
						'mcp-session-id': 'legacy-sse-session-42',
					});
					res.write(
						`event: message\ndata: ${JSON.stringify({
							jsonrpc: '2.0',
							id: parsed.id ?? 1,
							result: {
								protocolVersion: '2025-11-25',
								capabilities: {},
								serverInfo: { name: 'legacy-sse', version: '1.0.0' },
							},
						})}\n\n`
					);
					// Intentionally keep the SSE stream open (no `res.end()`) so doctor must not wait for EOF.
					openSseStreams.push(res);
					return;
				}
				res.writeHead(202);
				res.end();
			});
		});
		await new Promise<void>((resolve) => sseSrv.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			for (const stream of openSseStreams) stream.destroy();
			await new Promise<void>((resolve) => sseSrv.close(() => resolve()));
		});
		const ssePort = (sseSrv.address() as AddressInfo).port;

		const deployment = join(root, 'loam.deployment.toml');
		await writeFile(
			deployment,
			[
				'deployment_version = 4',
				'[workspace]',
				'id = "acme"',
				'name = "Acme"',
				'[host]',
				'kind = "hosted"',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'methods = ["password"]',
				'[apps.moderninst]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				'prefix = "modern"',
				`url = "http://127.0.0.1:${modernPort}/mcp"`,
				`bearer_file = ${JSON.stringify(bearerFile)}`,
				'audience = "team"',
				'[apps.sseinst]',
				'app = "probe"',
				`package = ${JSON.stringify(mountPkgDir)}`,
				'transport = "http"',
				'prefix = "sse"',
				`url = "http://127.0.0.1:${ssePort}/mcp"`,
				`bearer_file = ${JSON.stringify(bearerFile)}`,
				'audience = "team"',
			].join('\n')
		);
		const serverConfig: ServerConfigV1 = {
			server_version: 1,
			origin: 'https://localhost:8443',
			listen: '127.0.0.1:8443',
			data,
			auth: { secret_file: authSecretPath },
			mail: { transport: 'sink' },
		};

		// A. Missing `loam.sqlite`: doctor fails closed (zero probes sent, emits warning).
		const beforeStore = await doctorReport({ server: serverConfig, deployment });
		expect(beforeStore.mounts).toEqual([]);
		expect(modernSeen).toEqual([]);
		expect(beforeStore.warnings.some((w) => w.key === 'loam.sqlite')).toBe(true);

		// B. Seed enabled `workspace-app` rows in `loam.sqlite`: both modern-only and open-SSE legacy mounts succeed,
		//    and the legacy session is cleaned up via `DELETE` with its negotiated protocol version.
		const { SqliteAdapter } = await import('@lushly-dev/local-db/sqlite');
		const store = new SqliteAdapter({ path: join(data, 'loam.sqlite') });
		try {
			await store.create('workspace-app', {
				id: 'moderninst',
				listed: 'gen-1',
				overrides: {},
			});
			await store.create('workspace-app', {
				id: 'sseinst',
				listed: 'gen-1',
				overrides: {},
			});
		} finally {
			store.close();
		}
		const afterStore = await doctorReport({
			server: serverConfig,
			deployment,
			probeTimeoutMs: 3_000,
		});
		expect(afterStore.mounts).toEqual([
			{ instance: 'moderninst', reachable: true },
			{ instance: 'sseinst', reachable: true },
		]);
		expect(modernSeen[0]).toEqual({ mcpMethod: 'server/discover', hasMeta: true });
		expect(deletedSessions).toContainEqual({ id: 'legacy-sse-session-42', version: '2025-11-25' });
	});

	it('logRequest and gate record 499 when a response socket closes before finish', async () => {
		const emitted: string[] = [];
		const incoming = { method: 'GET' } as IncomingMessage;
		const outgoing = { statusCode: 200, writableEnded: true } as ServerResponse;
		logRequest(
			(line) => emitted.push(line),
			incoming,
			outgoing,
			'/loam/api/health',
			performance.now(),
			true
		);
		expect(emitted).toHaveLength(1);
		expect(JSON.parse(emitted[0] as string)).toMatchObject({
			method: 'GET',
			route: '/loam/api/health',
			status: 499,
		});

		// Real HTTP socket through `gate()`: client destroys the socket before the server finishes writing.
		const gateLogs: string[] = [];
		let serverSawRequest!: () => void;
		const entered = new Promise<void>((resolve) => {
			serverSawRequest = resolve;
		});
		const srv = createHttpServer(
			gate(
				new Set(['127.0.0.1']),
				{},
				(_req, res) => {
					res.writeHead(200, { 'content-type': 'text/plain' });
					res.flushHeaders();
					serverSawRequest();
				},
				{ write: (line) => gateLogs.push(line), routes: { base: '/loam/' } }
			)
		);
		await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
		const { port } = srv.address() as AddressInfo;
		const { request: httpRequest } = await import('node:http');
		const clientReq = httpRequest({
			host: '127.0.0.1',
			port,
			path: '/loam/api/health',
			headers: { host: '127.0.0.1' },
		});
		clientReq.on('error', () => {});
		clientReq.end();
		await entered;
		clientReq.destroy();
		await expect.poll(() => gateLogs.length, { timeout: 2_000 }).toBe(1);
		expect(JSON.parse(gateLogs[0] as string)).toMatchObject({
			method: 'GET',
			route: '/loam/api/health',
			status: 499,
		});
	});

	it('request logging actor lookup does not consume Better Auth session renewal (disableRefresh: true)', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		const dist = await fixtureDist(root);
		const ca = await createTestCa(root);
		const hostname = 'localhost';
		const leaf = await ca.issueLeaf(root, 'renew', hostname);
		const { shell, port } = await boundShell(leaf.fullchainPath, leaf.keyPath);
		const authSecretPath = join(root, 'auth.secret');
		await writeFile(authSecretPath, SECRET, { mode: 0o600 });
		const deployment = join(root, 'loam.deployment.toml');
		await writeFile(
			deployment,
			[
				'deployment_version = 4',
				'[workspace]',
				'id = "acme"',
				'name = "Acme"',
				'[site]',
				'base_path = "/loam/"',
				'[host]',
				'kind = "hosted"',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'methods = ["password"]',
				'[apps]',
			].join('\n')
		);
		const serverConfig: ServerConfigV1 = {
			server_version: 1,
			origin: `https://${hostname}:${port}`,
			listen: `127.0.0.1:${port}`,
			data,
			tls: { cert_file: leaf.fullchainPath, key_file: leaf.keyPath },
			auth: { secret_file: authSecretPath },
			mail: { transport: 'sink' },
		};
		const bootstrapped = await runBootstrap({
			form: 'server',
			server: serverConfig,
			deployment,
			slug: 'acme',
			name: 'Acme',
			ownerEmail: 'owner@acme.test',
		});
		const { seedTestPeople } = await import('@lushly-dev/loam-identity/testing');
		const { withBootstrapProvider } = await import('./bootstrap.js');
		await withBootstrapProvider(
			{ form: 'server', server: serverConfig, deployment },
			async ({ provider }) => {
				await seedTestPeople(provider.auth, bootstrapped.organization.id, [
					{
						email: 'renew@acme.test',
						name: 'Rene',
						role: 'member',
						password: 'renew-password-1234',
					},
				]);
			}
		);

		const logs: string[] = [];
		const host = await createLoamHost({
			server: serverConfig,
			deployment,
			dist,
			[HOST_INTERNALS]: { start: true, log: (line) => logs.push(line), servers: { shell } },
		});
		cleanups.push(async () => host.close());
		await host.listen();

		const reqHttps = (method: string, path: string, body?: string, cookie?: string) =>
			new Promise<{ status: number; setCookies: string[]; body: string }>((resolve, reject) => {
				const headers: Record<string, string> = {
					host: `${hostname}:${port}`,
					origin: `https://${hostname}:${port}`,
					...(body ? { 'content-type': 'application/json' } : {}),
					...(cookie ? { cookie } : {}),
				};
				const req = httpsRequest(
					{ host: '127.0.0.1', port, path, method, servername: hostname, ca: ca.caCert, headers },
					(res) => {
						const chunks: Buffer[] = [];
						res.on('data', (c: Buffer) => chunks.push(c));
						res.on('end', () =>
							resolve({
								status: res.statusCode ?? 0,
								setCookies: res.headers['set-cookie'] ?? [],
								body: Buffer.concat(chunks).toString('utf8'),
							})
						);
					}
				);
				req.on('error', reject);
				if (body) req.write(body);
				req.end();
			});

		const signIn = await reqHttps(
			'POST',
			'/loam/api/auth/sign-in/email',
			JSON.stringify({ email: 'renew@acme.test', password: 'renew-password-1234' })
		);
		expect(signIn.status).toBe(200);
		const cookieHeader = signIn.setCookies.map((c) => c.split(';')[0]).join('; ');
		expect(cookieHeader).toContain('session_token=');

		// Backdate the session's `expiresAt` so Better Auth's `updateAge` (1 day) has elapsed and renewal is due.
		const authDb = new DatabaseSync(join(data, 'auth.sqlite'));
		try {
			const pastUpdateAge = Date.now() + 2 * 24 * 60 * 60 * 1000;
			authDb.prepare('UPDATE session SET expiresAt = ?').run(pastUpdateAge);
		} finally {
			authDb.close();
		}

		// With request logging active, `GET /loam/api/auth/get-session` MUST still emit a renewed `Set-Cookie`
		// AND log `actor: 'human'`.
		const renewed = await reqHttps('GET', '/loam/api/auth/get-session', undefined, cookieHeader);
		expect(renewed.status).toBe(200);
		expect(renewed.setCookies.some((c) => c.includes('session_token='))).toBe(true);
		const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(parsedLogs).toContainEqual(
			expect.objectContaining({
				method: 'GET',
				route: '/loam/api/auth/*',
				status: 200,
				actor: 'human',
			})
		);
	});
});
