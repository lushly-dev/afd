/**
 * @fileoverview The development profile's own files (phase 6 specification, 5.1): its certificate and
 * key, its generated auth secret (section 13's one exception), its mail sink and `dev.json`'s ports. Every
 * file is 0600 and every directory 0700, and the data directory holds a `.gitignore` of `*`.
 */

import { execFile } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, randomInt, X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { type AddressInfo, connect, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { restrictAcls } from './acl.js';
import { HostError } from './errors.js';
import { bindServer } from './internal.js';
import { accessFindings } from './secrets.js';
import { devPortPickForTests } from './testing-only.js';

export const DEV_FILE = 'dev.json';
export const MAIL_FILE = 'mail.jsonl';
export const TLS_DIRECTORY = 'tls';
export const SECRETS_DIRECTORY = 'secrets';

/**
 * A private file, written whole: removed first, since a mode applies only when a file is created. On
 * Windows the new file takes its directory's ACL, which `privateDirectory` makes private.
 */
export async function writePrivate(path: string, contents: string | Buffer): Promise<void> {
	await rm(path, { force: true });
	await writeFile(path, contents, { mode: 0o600, flag: 'wx' });
}

/**
 * A private directory, created 0700, or made 0700 if it is this profile's and exists. On Windows, where
 * modes are not enforced, its ACL becomes its own, private and inherited by what is written in it.
 */
export async function privateDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	await chmod(path, 0o700);
	if (process.platform === 'win32') restrictAcls([path]);
}

/** The `.gitignore` the profile writes in its data directory. */
export const DEV_GITIGNORE = '*\n';

/**
 * Takes the data directory for the profile, which then makes it 0700 and writes in it: only one that is
 * missing, empty, or already the profile's (it holds `dev.json`, or a `.gitignore` of exactly `*`), so a
 * mistyped `--data` never re-modes or writes into a directory of someone else's.
 */
export async function claimDataDirectory(path: string): Promise<void> {
	const refuse = (why: string) =>
		new HostError([
			{
				code: 'HOST_CONFIG_INVALID',
				key: path,
				message: `\`--data\` names ${why}, which the development profile did not make.`,
				suggestion:
					"Name a missing or empty directory, or the profile's own; `.loam-dev/` beside the deployment file is the default.",
			},
		]);
	if (existsSync(path)) {
		if (!statSync(path).isDirectory()) throw refuse('a file');
		const entries = readdirSync(path);
		const ours =
			entries.length === 0 ||
			entries.includes(DEV_FILE) ||
			(entries.includes('.gitignore') &&
				readFileSync(join(path, '.gitignore'), 'utf8').replace(/\r?\n$/, '') === '*');
		if (!ours) throw refuse('a directory that holds other files');
	}
	await privateDirectory(path);
}

export interface DevCertificate {
	certificate: string;
	key: string;
	/** The base64 SHA-256 of the certificate's public key, for `--ignore-certificate-errors-spki-list`. */
	spki: string;
}

/** The base64 SHA-256 of a certificate's SubjectPublicKeyInfo. */
export function spkiOf(certificatePem: string | Buffer): string {
	const der = createPublicKey(certificatePem).export({ type: 'spki', format: 'der' });
	return createHash('sha256').update(der).digest('base64');
}

/**
 * The certificate for `localhost` and `127.0.0.1`, made by 5.1's command on the first run and reused
 * until it expires.
 */
export async function ensureCertificate(data: string): Promise<DevCertificate> {
	const directory = join(data, TLS_DIRECTORY);
	await privateDirectory(directory);
	const certificate = join(directory, 'cert.pem');
	const key = join(directory, 'key.pem');
	const valid = (() => {
		if (!existsSync(certificate) || !existsSync(key)) return false;
		try {
			return new Date(new X509Certificate(readFileSync(certificate)).validTo) > new Date();
		} catch {
			return false;
		}
	})();
	if (!valid) {
		// A key someone loosened is refused before a renewal would replace it, as the host's check refuses it when it
		// is kept: it may have been read meanwhile.
		if (existsSync(key)) {
			const loose = accessFindings([{ path: key, key: 'tls.key_file', kind: 'file' }])[0];
			if (loose) throw new HostError([loose]);
		}
		await rm(certificate, { force: true });
		await rm(key, { force: true });
		await makeCertificate(certificate, key);
		// The key exactly 0600 once made, whatever the umask; never re-moded later, so a key someone loosened since
		// refuses the start (`HOST_SECRET_PERMISSIONS`) rather than being tightened silently.
		await chmod(key, 0o600);
	}
	// The certificate is no secret: it is made 0600 on every run, as every file the profile writes is (5.1).
	await chmod(certificate, 0o600);
	return { certificate, key, spki: spkiOf(await readFile(certificate)) };
}

/** 5.1's command; a missing or failing `openssl` is a finding that names it. */
async function makeCertificate(certificate: string, key: string): Promise<void> {
	try {
		await promisify(execFile)(
			'openssl',
			[
				'req',
				'-x509',
				'-newkey',
				'ec',
				'-pkeyopt',
				'ec_paramgen_curve:P-256',
				'-nodes',
				'-keyout',
				key,
				'-out',
				certificate,
				'-days',
				'30',
				'-subj',
				'/CN=localhost',
				'-addext',
				'subjectAltName=DNS:localhost,IP:127.0.0.1',
			],
			{ timeout: 30_000 }
		);
	} catch (cause) {
		const missing = (cause as NodeJS.ErrnoException).code === 'ENOENT';
		throw new HostError([
			{
				code: 'HOST_CONFIG_INVALID',
				key: 'openssl',
				message: missing
					? '`openssl` is not on `PATH`; the development profile makes its certificate with it.'
					: '`openssl` could not make the development certificate (EC P-256 with `-addext`).',
				suggestion: missing
					? 'Install OpenSSL 3, then run `loam-host dev` again.'
					: 'Use OpenSSL 1.1.1 or later, which takes `-addext` and `-pkeyopt ec_paramgen_curve:P-256`.',
			},
		]);
	}
}

/**
 * The generated 32-byte auth secret, kept until the directory goes; base64url, so 43 characters. Made exactly
 * 0600 (a restrictive umask could leave it tighter, and unreadable) and never re-moded: a secret someone loosened
 * since refuses the start (`HOST_SECRET_PERMISSIONS`, P6-H7) rather than being tightened silently, since it may
 * have been read meanwhile.
 */
export async function ensureAuthSecret(data: string): Promise<string> {
	const directory = join(data, SECRETS_DIRECTORY);
	await privateDirectory(directory);
	const path = join(directory, 'auth');
	if (!existsSync(path)) {
		await writePrivate(path, `${randomBytes(32).toString('base64url')}\n`);
		await chmod(path, 0o600);
	}
	return path;
}

/** One message the sink keeps (3.7). */
export interface SinkMessage {
	to: string;
	subject: string;
	text: string;
	at: string;
}

/** The development profile's mail: one JSON line per message in `<data>/mail.jsonl`, 0600. */
export interface MailSink {
	readonly path: string;
	send(message: Omit<SinkMessage, 'at'>): Promise<void>;
}

export async function createMailSink(data: string): Promise<MailSink> {
	const path = join(data, MAIL_FILE);
	if (!existsSync(path)) await writePrivate(path, '');
	await chmod(path, 0o600);
	return {
		path,
		async send(message) {
			await appendFile(path, `${JSON.stringify({ ...message, at: new Date().toISOString() })}\n`);
		},
	};
}

/** The sink's messages, oldest first; a line cut short by a crash is dropped. */
export async function readMail(data: string): Promise<SinkMessage[]> {
	let text: string;
	try {
		text = await readFile(join(data, MAIL_FILE), 'utf8');
	} catch {
		return [];
	}
	return text
		.split('\n')
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as SinkMessage];
			} catch {
				return [];
			}
		});
}

/** `dev.json`: the ports the origin and the sandbox's origin are bound to, kept across runs. */
export interface DevPorts {
	port: number;
	sandboxPort?: number;
}

const isPort = (value: unknown): value is number =>
	Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535;

/**
 * `dev.json`'s ports, or `null` when there is no file. A file that cannot be read as ports is refused rather
 * than read as missing, since a new port would change the origin the provider and every passkey bind to.
 */
export function readDevPorts(data: string): DevPorts | null {
	const path = join(data, DEV_FILE);
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw cause;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = null;
	}
	const ports = parsed as Partial<DevPorts> | null;
	if (
		typeof ports !== 'object' ||
		ports === null ||
		!isPort(ports.port) ||
		(ports.sandboxPort !== undefined && !isPort(ports.sandboxPort))
	) {
		throw new HostError([
			{
				code: 'HOST_CONFIG_INVALID',
				key: path,
				message:
					'`dev.json` does not hold the ports the profile recorded: `port`, and `sandboxPort` if any, each from 1 to 65535.',
				suggestion:
					'Remove `dev.json` to choose new ports, which changes the origin the provider and every passkey bind to.',
			},
		]);
	}
	return {
		port: ports.port,
		...(ports.sandboxPort !== undefined ? { sandboxPort: ports.sandboxPort } : {}),
	};
}

export async function writeDevPorts(data: string, ports: DevPorts): Promise<void> {
	await writePrivate(join(data, DEV_FILE), `${JSON.stringify(ports)}\n`);
}

/**
 * Loopback ports in the IANA registered range above Loam desktop's plugin band (`17400..17999`)
 * and below Linux's default ephemeral range (`32768..60999`) and IANA's (`49152..65535`), so a
 * port persisted in `dev.json` is not handed out by the OS to transient outbound sockets or
 * `listen(0)` servers between `bootstrap --dev` and `dev` or across restarts (#3823).
 */
export const DEV_PORT_MIN = 18_000;
export const DEV_PORT_MAX = 32_767;
const DEV_PORT_ATTEMPTS = 64;

export interface BindFreeDevPortOptions {
	/** Ports already claimed (for example the shell port when picking a sandbox port) to skip. */
	exclude?: ReadonlySet<number>;
	/** Candidate generator; tests inject deterministic sequences. */
	pick?: () => number;
	/**
	 * Also skip a candidate whose `[::1]` port is taken (#3828): set for the shell, whose origin is
	 * `https://localhost:<port>`, which a browser may resolve to `[::1]`. The sandbox's origin is `127.0.0.1`.
	 */
	localhost?: boolean;
}

/**
 * How long a connection to `[::1]` may take before nothing is taken to listen there: a listener on loopback answers at
 * once. Windows retries a refused loopback connection for a second or two, so there a free port costs this wait.
 */
const LOCALHOST_V6_CONNECT_MS = 500;

/**
 * Whether another process listens on `[::1]:<port>` (#3828). The profile serves on `127.0.0.1` alone, but a browser may
 * resolve `https://localhost:<port>` to `[::1]` and reach that process instead, so `dev` refuses such a port rather
 * than serving on `[::1]` too. Two probes: a bind, which Linux refuses under any holder of `[::1]` or `[::]`, and a
 * connection, which finds a listener whatever the system's bind rules (macOS and Windows may let a bind to `[::1]`
 * share a port with a wildcard holder). Neither throws: a host with no IPv6 loopback, or one that refuses the probe for
 * another reason, has nothing there a browser could reach.
 */
export async function localhostV6Taken(port: number): Promise<boolean> {
	return (await localhostV6BindRefused(port)) || (await localhostV6Answers(port));
}

async function localhostV6BindRefused(port: number): Promise<boolean> {
	const probe = createNetServer();
	try {
		await new Promise<void>((done, fail) => {
			probe.once('error', fail);
			probe.listen({ host: '::1', port, ipv6Only: true }, done);
		});
	} catch (cause) {
		const code = (cause as NodeJS.ErrnoException).code;
		return code === 'EADDRINUSE' || code === 'EACCES';
	}
	await new Promise<void>((done) => probe.close(() => done()));
	return false;
}

/** Whether a connection to `[::1]:<port>` is answered; exported for its unit. */
export function localhostV6Answers(port: number): Promise<boolean> {
	return new Promise((done) => {
		const socket = connect({ host: '::1', port });
		const settle = (taken: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			done(taken);
		};
		const timer = setTimeout(() => settle(false), LOCALHOST_V6_CONNECT_MS);
		socket.once('connect', () => settle(true));
		socket.once('error', () => settle(false));
	});
}

function unbind(server: Server): Promise<void> {
	return new Promise((done) => server.close(() => done()));
}

/**
 * Binds `server` on `127.0.0.1` to a free port outside the OS ephemeral range, falling back to
 * port `0` only if every candidate is taken or refused.
 */
export async function bindFreeDevPort(
	server: Server,
	options: BindFreeDevPortOptions = {}
): Promise<number> {
	const {
		exclude,
		localhost,
		pick = devPortPickForTests() ?? (() => randomInt(DEV_PORT_MIN, DEV_PORT_MAX + 1)),
	} = options;
	const tried = new Set<number>();
	for (
		let attempt = 0;
		attempt < DEV_PORT_ATTEMPTS * 2 && tried.size < DEV_PORT_ATTEMPTS;
		attempt++
	) {
		const candidate = pick();
		if (exclude?.has(candidate) || tried.has(candidate)) continue;
		tried.add(candidate);
		try {
			await bindServer(server, '127.0.0.1', candidate);
		} catch (cause) {
			const code = (cause as NodeJS.ErrnoException).code;
			if (code === 'EADDRINUSE' || code === 'EACCES') continue;
			throw cause;
		}
		if (localhost && (await localhostV6Taken(candidate))) {
			await unbind(server);
			continue;
		}
		return (server.address() as AddressInfo).port;
	}
	for (let attempt = 0; attempt < DEV_PORT_ATTEMPTS; attempt++) {
		await bindServer(server, '127.0.0.1', 0);
		const port = (server.address() as AddressInfo).port;
		if (!exclude?.has(port) && !(localhost && (await localhostV6Taken(port)))) return port;
		await unbind(server);
	}
	throw new HostError([
		{
			code: 'HOST_PORT_TAKEN',
			key: '--port',
			message:
				'No free loopback port was found: each was taken on `127.0.0.1` or `[::1]`, or already chosen.',
			suggestion: 'Free a loopback port, or name one free on both addresses with `--port`.',
		},
	]);
}
