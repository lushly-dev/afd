/**
 * Shared test fixtures for phase 6 step 8's production profile suites (`P6-H9` and `P6-H10`):
 * disposable test CA and leaf certificates with `openssl`, SPKI pin computation for Chromium,
 * spawning the real `loam-host` CLI binary (`start`, `bootstrap`, `doctor`, `health`), and a
 * real Node HTTPS TLS-terminating reverse proxy in front of plain loopback HTTP.
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
	createServer as createHttpServer,
	request as httpRequest,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http';
import {
	createServer as createHttpsServer,
	type Server as HttpsServer,
	request as httpsRequest,
} from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const LOAM_HOST_BIN = fileURLToPath(
	new URL('../../../../host/bin/loam-host.mjs', import.meta.url)
);
export const WEB_DIST = fileURLToPath(new URL('../../../dist', import.meta.url));

export interface IssuedCert {
	readonly certPath: string;
	readonly keyPath: string;
	readonly fullchainPath: string;
	readonly serial: string;
	readonly spki: string;
}

export interface TestCa {
	readonly caCert: Buffer;
	readonly caCertPath: string;
	readonly caKeyPath: string;
	readonly spki: string;
	issueLeaf(dir: string, name: string, host: string, extraSan?: string): Promise<IssuedCert>;
}

/** Base64 SHA-256 SPKI pin as Chromium's `--ignore-certificate-errors-spki-list` takes it. */
export function spkiOf(certPem: Buffer): string {
	const x509 = new X509Certificate(certPem);
	const der = x509.publicKey.export({ type: 'spki', format: 'der' });
	return createHash('sha256').update(der).digest('base64');
}

/** Generates a disposable test CA and issues leaf certificates + fullchain PEMs with `openssl`. */
export async function createTestCa(root: string): Promise<TestCa> {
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
		'/CN=Loam Production Test CA',
		'-keyout',
		caKeyPath,
		'-out',
		caCertPath,
	]);
	const caCert = await readFile(caCertPath);
	let serialSeq = 200;
	return {
		caCert,
		caCertPath,
		caKeyPath,
		spki: spkiOf(caCert),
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
			return { certPath, keyPath, fullchainPath, serial, spki: spkiOf(leafCert) };
		},
	};
}

/**
 * A fresh temporary root that only this account, SYSTEM and Administrators can reach. On Windows a mode
 * means nothing and `%TEMP%` can grant others, so `loam-host` refuses the secrets written there with
 * `HOST_SECRET_PERMISSIONS` unless the root's ACL, which its entries inherit, is made private (#4301).
 */
export async function privateTempRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	if (process.platform === 'win32') {
		try {
			// Loaded only here: the image suite imports this file without building loam-host.
			const { restrictAcls } = await import('@lushly-dev/loam-host/testing');
			restrictAcls([root]);
		} catch (cause) {
			await rm(root, { recursive: true, force: true });
			throw cause;
		}
	}
	return root;
}

export async function freePort(): Promise<number> {
	const srv = createHttpServer();
	await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
	const { port } = srv.address() as AddressInfo;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

/** Runs one short-lived `loam-host` CLI command (`check`, `bootstrap`, `doctor`, `health`) and parses its JSON result. */
export async function runLoamHost(
	args: string[],
	env: Record<string, string> = {}
): Promise<{ code: number; output: Record<string, unknown>; raw: string; stderr: string }> {
	const child = spawn(process.execPath, [LOAM_HOST_BIN, ...args], {
		env: { ...process.env, ...env },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	child.stdout.on('data', (c: Buffer) => outChunks.push(c));
	child.stderr.on('data', (c: Buffer) => errChunks.push(c));
	const [code] = (await once(child, 'exit')) as [number | null];
	const raw = Buffer.concat(outChunks).toString('utf8');
	const stderr = Buffer.concat(errChunks).toString('utf8');
	return {
		code: code ?? 1,
		output: JSON.parse(raw) as Record<string, unknown>,
		raw,
		stderr,
	};
}

export interface ChildExitStatus {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly forced: boolean;
}

export interface StartedChildHost {
	readonly child: ChildProcess;
	readonly startup: Record<string, unknown>;
	readonly logs: string[];
	readonly stderr: string[];
	sighup(): void;
	stop(signal?: NodeJS.Signals): Promise<ChildExitStatus>;
}

/**
 * Spawns `loam-host start --server <file> --deployment <file> --dist <dir>` as a real child process,
 * waits for its initial startup `CommandResult` JSON, and collects subsequent single-line JSON request logs.
 */
export async function spawnLoamHostStart(
	args: { server: string; deployment: string; dist?: string },
	env: Record<string, string> = {}
): Promise<StartedChildHost> {
	const child = spawn(
		process.execPath,
		[
			LOAM_HOST_BIN,
			'start',
			'--server',
			args.server,
			'--deployment',
			args.deployment,
			'--dist',
			args.dist ?? WEB_DIST,
		],
		{
			env: { ...process.env, ...env },
			stdio: ['ignore', 'pipe', 'pipe'],
		}
	);
	const logs: string[] = [];
	const stderr: string[] = [];
	let stdoutBuf = '';
	let readyResolved = false;

	const startup = await new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			reject(
				new Error(`loam-host start timed out. stdout=${stdoutBuf}\nstderr=${stderr.join('')}`)
			);
		}, 30_000);

		child.stderr.on('data', (chunk: Buffer) => {
			stderr.push(chunk.toString('utf8'));
		});
		child.stdout.on('data', (chunk: Buffer) => {
			const text = chunk.toString('utf8');
			if (!readyResolved) {
				stdoutBuf += text;
				// Startup prints a pretty-printed top-level JSON object ending with `\n}\n`.
				const boundary = stdoutBuf.indexOf('\n}\n');
				if (boundary !== -1) {
					const jsonText = stdoutBuf.slice(0, boundary + 2);
					const remainder = stdoutBuf.slice(boundary + 3);
					stdoutBuf = remainder;
					readyResolved = true;
					clearTimeout(timer);
					try {
						const parsed = JSON.parse(jsonText) as Record<string, unknown>;
						if (remainder) {
							const parts = remainder.split('\n');
							stdoutBuf = parts.pop() ?? '';
							for (const line of parts) {
								if (line.trim()) logs.push(line);
							}
						} else {
							stdoutBuf = '';
						}
						if (parsed.success !== true) {
							reject(new Error(`loam-host start refused: ${jsonText}`));
							return;
						}
						resolve(parsed);
					} catch (cause) {
						reject(cause);
					}
				}
				return;
			}
			stdoutBuf += text;
			const parts = stdoutBuf.split('\n');
			stdoutBuf = parts.pop() ?? '';
			for (const line of parts) {
				if (line.trim()) logs.push(line);
			}
		});
		child.once('exit', (code) => {
			if (!readyResolved) {
				clearTimeout(timer);
				reject(
					new Error(
						`loam-host start exited with ${code} before ready. stdout=${stdoutBuf}\nstderr=${stderr.join('')}`
					)
				);
			}
		});
	});

	return {
		child,
		startup,
		logs,
		stderr,
		sighup() {
			child.kill('SIGHUP');
		},
		async stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<ChildExitStatus> {
			if (child.exitCode !== null || child.signalCode !== null) {
				return { code: child.exitCode, signal: child.signalCode, forced: false };
			}
			let forced = false;
			const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
			child.kill(signal);
			const timer = setTimeout(() => {
				forced = true;
				child.kill('SIGKILL');
			}, 12_000);
			const [code, exitSignal] = await exited;
			clearTimeout(timer);
			return { code, signal: exitSignal, forced };
		},
	};
}

/** Sends one HTTPS request directly to `127.0.0.1:<port>` with explicit SNI and `Host`, trusting `ca`. */
export function probeTls(options: {
	port: number;
	hostname: string;
	path: string;
	ca: Buffer;
	method?: string;
	hostHeader?: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
	serial: string;
}> {
	return new Promise((resolve, reject) => {
		const req = httpsRequest(
			{
				host: '127.0.0.1',
				port: options.port,
				path: options.path,
				method: options.method ?? 'GET',
				servername: options.hostname,
				ca: options.ca,
				agent: false,
				headers: {
					host: options.hostHeader ?? `${options.hostname}:${options.port}`,
					...(options.headers ?? {}),
				},
			},
			(res) => {
				const serial = (res.socket as TLSSocket).getPeerCertificate(false).serialNumber;
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer) => chunks.push(c));
				res.on('end', () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8'),
						serial,
					})
				);
			}
		);
		req.on('error', reject);
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

export interface TlsReverseProxy {
	readonly port: number;
	readonly server: HttpsServer;
	close(): Promise<void>;
}

/**
 * A minimal Node HTTPS TLS-terminating reverse proxy forwarding to plain HTTP on loopback `127.0.0.1:<backendPort>`,
 * passing `Host` unchanged and adding no CORS headers (section 9 and P6-H10).
 */
export async function startTlsProxy(options: {
	cert: Buffer;
	key: Buffer;
	listenPort: number;
	backendPort: number;
}): Promise<TlsReverseProxy> {
	const server = createHttpsServer(
		{ cert: options.cert, key: options.key },
		(clientReq: IncomingMessage, clientRes: ServerResponse) => {
			const headers: Record<string, string | string[] | undefined> = { ...clientReq.headers };
			const upstream = httpRequest(
				{
					host: '127.0.0.1',
					port: options.backendPort,
					method: clientReq.method,
					path: clientReq.url,
					headers,
				},
				(upRes) => {
					clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
					upRes.pipe(clientRes);
				}
			);
			upstream.on('error', (err) => {
				if (!clientRes.headersSent) {
					clientRes.writeHead(502, { 'content-type': 'text/plain' });
					clientRes.end(`Proxy upstream error: ${err.message}\n`);
				} else {
					clientRes.destroy();
				}
			});
			clientReq.pipe(upstream);
		}
	);
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.listenPort, '127.0.0.1', () => resolve());
	});
	return {
		port: options.listenPort,
		server,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
