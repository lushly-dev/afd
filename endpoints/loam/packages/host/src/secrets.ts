/**
 * @fileoverview The server's secrets (phase 6 specification, section 13, and 3.2's two secret rows):
 * resolved at start, held in memory, never written, logged or answered. A secret file, the TLS key and
 * the data directory must be private to their owner: no group or other mode bit on POSIX, and on Windows
 * an ACL granting read to no one but the owner, SYSTEM and Administrators (`acl.ts`).
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { type AccessRequest, aclFindings } from './acl.js';
import type { HostFinding } from './errors.js';

/** At least 32 bytes (3.2). */
export const AUTH_SECRET_MIN_BYTES = 32;

/** What the server resolved, read once at the check and held in memory only. */
export interface ResolvedSecrets {
	readonly auth?: string;
	readonly smtpUrl?: string;
	readonly oidc: Readonly<Record<string, string>>;
	/**
	 * Each `[copilot.<id>]`'s model key, by provider id (phase 5 specification, 10.2.2): only the host's built-in copilot
	 * module reads it, never a caller's `HostModule`. A table with no key (an `openai-compatible` server's) has no entry.
	 */
	readonly copilot?: Readonly<Record<string, string>>;
	/** `[tls]`'s certificate and key, read by the check, so nothing is read again once the lock is held. */
	readonly tls?: { readonly cert: Buffer; readonly key: Buffer };
}

/** Serializes as the keys it holds, never their values, so a log or a result can never carry one. */
function redacted(secrets: Omit<ResolvedSecrets, 'toJSON'>): ResolvedSecrets {
	const names = Object.keys(secrets).filter((key) => key !== 'oidc' && key !== 'copilot');
	const oidc = Object.keys(secrets.oidc).map((id) => `oidc.${id}`);
	const copilot = Object.keys(secrets.copilot ?? {}).map((id) => `copilot.${id}`);
	return Object.freeze(
		Object.defineProperty({ ...secrets }, 'toJSON', {
			value: () => ({ redacted: [...names, ...oidc, ...copilot] }),
			enumerable: false,
		})
	);
}

/** Whether only the owner can reach `path` on POSIX: no group or other mode bit. */
export function privateModeFinding(
	path: string,
	key: string,
	kind: 'file' | 'directory'
): HostFinding | undefined {
	try {
		return modeFinding(statSync(path).mode, path, key, kind);
	} catch {
		return undefined;
	}
}

function modeFinding(
	mode: number,
	path: string,
	key: string,
	kind: 'file' | 'directory'
): HostFinding | undefined {
	if ((mode & 0o077) === 0) return undefined;
	const fix = kind === 'directory' ? 'chmod 700' : 'chmod 600';
	return {
		code: 'HOST_SECRET_PERMISSIONS',
		key,
		message: `\`${path}\` can be read by its group or by others.`,
		suggestion: `Run \`${fix} ${path}\`.`,
	};
}

/**
 * One finding or none per request: the mode bits on POSIX, and on Windows every request's ACL in one
 * PowerShell call, failing closed when it cannot be read.
 */
export function accessFindings(requests: readonly AccessRequest[]): Array<HostFinding | undefined> {
	if (process.platform === 'win32') return aclFindings(requests);
	return requests.map(({ path, key, kind }) => privateModeFinding(path, key, kind));
}

function unavailable(key: string, message: string): HostFinding {
	return {
		code: 'HOST_SECRET_UNAVAILABLE',
		key,
		message,
		suggestion: 'Name a readable file of mode 0600, or a set environment variable.',
	};
}

/** One trailing line break is the file's, not the secret's. */
function fileSecret(path: string): string | undefined {
	try {
		return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
	} catch {
		return undefined;
	}
}

const TLS_KEY = 'tls.key_file';

function unreadable(key: string): HostFinding {
	return {
		code: 'HOST_CONFIG_INVALID',
		key,
		message: `\`${key}\` cannot be read.`,
		suggestion: 'Check the path, and that the server runs as the owner of the file.',
	};
}

/**
 * Reads the TLS key, at start and at every reload, so the two accept the same files (section 9). A link is followed,
 * since Certbot's `live/<name>/privkey.pem` is one. The file is opened once, and what was opened is judged and read: a
 * regular file with no group or other mode bit. `O_NONBLOCK` keeps a pipe with no writer from holding the open, and
 * `O_NOCTTY` keeps a terminal from becoming the server's. On Windows the path's ACL is judged first; the start passes
 * the one it has already read.
 */
export function readTlsKey(
	path: string,
	acl: () => HostFinding | undefined = () =>
		accessFindings([{ path, key: TLS_KEY, kind: 'file' }])[0]
): { key: Buffer } | { refusal: HostFinding } {
	const exposed = process.platform === 'win32' ? acl() : undefined;
	if (exposed) return { refusal: exposed };
	let descriptor: number | undefined;
	try {
		// Windows has neither flag.
		const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = constants;
		descriptor = openSync(path, O_RDONLY | O_NONBLOCK | O_NOCTTY);
		const opened = fstatSync(descriptor);
		if (!opened.isFile())
			return {
				refusal: {
					code: 'HOST_SECRET_PERMISSIONS',
					key: TLS_KEY,
					message: `\`${TLS_KEY}\` must be a regular file, not a pipe, a device or a directory.`,
					suggestion:
						'Write the key to a regular file of mode 0600, and name that file or a link to it.',
				},
			};
		const loose =
			process.platform === 'win32' ? undefined : modeFinding(opened.mode, path, TLS_KEY, 'file');
		return loose ? { refusal: loose } : { key: readFileSync(descriptor) };
	} catch {
		return { refusal: unreadable(TLS_KEY) };
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
}

interface Source {
	key: string;
	file?: string;
	env?: string;
}

function resolveOne(
	{ key, file, env }: Source,
	environment: NodeJS.ProcessEnv,
	refusals: HostFinding[],
	access: ReadonlyMap<string, HostFinding | undefined>
): string | undefined {
	if (file !== undefined) {
		const permissions = access.get(key);
		if (permissions) {
			refusals.push(permissions);
			return undefined;
		}
		const value = fileSecret(file);
		if (value === undefined) refusals.push(unavailable(key, `\`${key}\`'s file cannot be read.`));
		else if (value === '') refusals.push(unavailable(key, `\`${key}\`'s file is empty.`));
		return value || undefined;
	}
	if (env !== undefined) {
		const value = environment[env];
		if (!value) refusals.push(unavailable(key, `\`${key}\`'s variable \`${env}\` is not set.`));
		return value || undefined;
	}
	return undefined;
}

/**
 * Resolves every secret 3.2 names, and checks who can reach each secret file, the TLS key and the data directory. The file's
 * own rules (one source each) have passed `readServerConfig`.
 */
export function resolveSecrets(
	server: ServerConfigV1,
	environment: NodeJS.ProcessEnv = process.env
): { secrets?: ResolvedSecrets; refusals: HostFinding[] } {
	const refusals: HostFinding[] = [];
	// Every path's access is read first, so Windows reads them all in one call.
	const requests: AccessRequest[] = [];
	if (server.auth?.secret_file !== undefined)
		requests.push({ path: server.auth.secret_file, key: 'auth', kind: 'file' });
	if (server.mail?.transport === 'smtp' && server.mail.smtp_url_file !== undefined)
		requests.push({ path: server.mail.smtp_url_file, key: 'mail', kind: 'file' });
	for (const [id, table] of Object.entries(server.oidc ?? {}))
		if (table.client_secret_file !== undefined)
			requests.push({ path: table.client_secret_file, key: `oidc.${id}`, kind: 'file' });
	for (const [id, table] of Object.entries(server.copilot ?? {}))
		if (table.key_file !== undefined)
			requests.push({ path: table.key_file, key: `copilot.${id}`, kind: 'file' });
	// POSIX judges the TLS key as it is opened (`readTlsKey`).
	if (server.tls && process.platform === 'win32')
		requests.push({ path: server.tls.key_file, key: TLS_KEY, kind: 'file' });
	requests.push({ path: server.data, key: 'data', kind: 'directory' });
	const found = accessFindings(requests);
	const access = new Map(requests.map(({ key }, index) => [key, found[index]]));
	const auth = server.auth
		? resolveOne(
				{ key: 'auth', file: server.auth.secret_file, env: server.auth.secret_env },
				environment,
				refusals,
				access
			)
		: undefined;
	if (auth !== undefined && Buffer.byteLength(auth, 'utf8') < AUTH_SECRET_MIN_BYTES) {
		refusals.push(unavailable('auth', `The auth secret is under ${AUTH_SECRET_MIN_BYTES} bytes.`));
	}
	const smtpUrl =
		server.mail?.transport === 'smtp'
			? resolveOne(
					{ key: 'mail', file: server.mail.smtp_url_file, env: server.mail.smtp_url_env },
					environment,
					refusals,
					access
				)
			: undefined;
	const oidc: Record<string, string> = {};
	for (const [id, table] of Object.entries(server.oidc ?? {})) {
		const value = resolveOne(
			{ key: `oidc.${id}`, file: table.client_secret_file, env: table.client_secret_env },
			environment,
			refusals,
			access
		);
		if (value !== undefined) oidc[id] = value;
	}
	const copilot: Record<string, string> = {};
	for (const [id, table] of Object.entries(server.copilot ?? {})) {
		const value = resolveOne(
			{ key: `copilot.${id}`, file: table.key_file, env: table.key_env },
			environment,
			refusals,
			access
		);
		if (value !== undefined) copilot[id] = value;
	}
	let tls: ResolvedSecrets['tls'];
	if (server.tls) {
		let cert: Buffer | undefined;
		try {
			cert = readFileSync(server.tls.cert_file);
		} catch {
			refusals.push(unreadable('tls.cert_file'));
		}
		const read = readTlsKey(server.tls.key_file, () => access.get(TLS_KEY));
		if ('refusal' in read) refusals.push(read.refusal);
		else if (cert) tls = { cert, key: read.key };
	}
	const directory = access.get('data');
	if (directory) refusals.push(directory);
	if (refusals.length > 0) return { refusals };
	return {
		secrets: redacted({
			...(auth !== undefined ? { auth } : {}),
			...(smtpUrl !== undefined ? { smtpUrl } : {}),
			oidc: Object.freeze(oidc),
			...(server.copilot !== undefined ? { copilot: Object.freeze(copilot) } : {}),
			...(tls ? { tls } : {}),
		}),
		refusals,
	};
}
