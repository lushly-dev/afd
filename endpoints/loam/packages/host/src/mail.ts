/**
 * @fileoverview SMTP mail delivery for the production profile (phase 6 specification, 3.7 and section 9):
 * sends invitations and recovery links through `nodemailer`, requiring `smtps://` or STARTTLS (`requireTLS: true`).
 * A plain `smtp://` URL with no TLS is refused at start (`HOST_MAIL_INSECURE`), except to a loopback host. A failed
 * send logs only the message's kind and the recipient's domain, never the link or the SMTP credentials.
 */

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import type { LoamMailV1 } from '@lushly-dev/loam-identity';
import type { Transporter } from 'nodemailer';
import { HostError, type HostFinding } from './errors.js';

export interface Mailer {
	send(message: LoamMailV1): Promise<void>;
	close?(): void;
}

export interface SmtpConfig {
	readonly url: URL;
	readonly secure: boolean;
	readonly requireTLS: boolean;
	readonly loopback: boolean;
	readonly auth?: { readonly user: string; readonly pass: string };
}

/**
 * Strict loopback check for the plaintext SMTP exception (section 9): accepts only `localhost`, valid IPv4
 * `127.0.0.0/8`, or IPv6 `::1` (including IPv4-mapped `::ffff:127.x.y.z` / `::ffff:7f..`). Rejects malformed
 * quads such as `127.999.0.1` and arbitrary hostnames.
 */
function isStrictLoopbackAddress(rawHost: string): boolean {
	const bare = rawHost.replace(/^\[(.*)\]$/, '$1').toLowerCase();
	const family = isIP(bare);
	if (family === 4) {
		return bare.startsWith('127.');
	}
	if (family === 6) {
		if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
		if (bare.startsWith('::ffff:127.')) return true;
		if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare)) return true;
	}
	return false;
}

function isStrictLoopbackHost(rawHost: string): boolean {
	const bare = rawHost.replace(/^\[(.*)\]$/, '$1').toLowerCase();
	return bare === 'localhost' || isStrictLoopbackAddress(bare);
}

type LookupCallback = (
	err: NodeJS.ErrnoException | null,
	address: string | LookupAddress[],
	family?: number
) => void;

export type DnsLookupFn = (
	hostname: string,
	options: LookupOptions,
	callback: LookupCallback
) => void;

const defaultDnsLookup: DnsLookupFn = (hostname, options, callback) => {
	if (options.all) {
		dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
			callback(err, addresses ?? []);
		});
		return;
	}
	dnsLookup(hostname, { ...options, all: false }, (err, address, family) => {
		callback(err, address ?? '', family);
	});
};

/** DNS lookup wrapper that refuses any non-loopback address when plaintext SMTP is authorized only for `localhost`. */
function createLoopbackOnlyLookup(resolveFn: DnsLookupFn): DnsLookupFn {
	return (hostname, options, callback) => {
		resolveFn(hostname, options, (err, address, family) => {
			if (err) {
				callback(err, options.all ? [] : '');
				return;
			}
			if (Array.isArray(address)) {
				const filtered = address.filter(
					(entry) => typeof entry.address === 'string' && isStrictLoopbackAddress(entry.address)
				);
				if (filtered.length === 0) {
					callback(
						new Error(
							'HOST_MAIL_INSECURE: plaintext SMTP host did not resolve to a loopback address'
						),
						[]
					);
					return;
				}
				callback(null, filtered);
				return;
			}
			if (typeof address !== 'string' || !isStrictLoopbackAddress(address)) {
				callback(
					new Error(
						'HOST_MAIL_INSECURE: plaintext SMTP host did not resolve to a loopback address'
					),
					''
				);
				return;
			}
			callback(null, address, family);
		});
	};
}

/**
 * Opens a TCP socket pinned to strict loopback addresses for plaintext `smtp://localhost`, bypassing
 * `nodemailer`'s internal DNS resolver so `/etc/hosts` or DNS cannot redirect plaintext SMTP off-box.
 */
function connectLoopbackSocket(
	host: string,
	port: number,
	resolveFn: DnsLookupFn,
	callback: (err: Error | null, result?: { connection: Socket }) => void
): void {
	let settled = false;
	const finish = (err: Error | null, result?: { connection: Socket }) => {
		if (settled) return;
		settled = true;
		callback(err, result);
	};
	const lookup = createLoopbackOnlyLookup(resolveFn);
	const socket = netConnect({
		host,
		port,
		autoSelectFamily: true,
		lookup: (hostname, opts, cb) => {
			const normalized: LookupOptions = typeof opts === 'number' ? { family: opts } : (opts ?? {});
			lookup(hostname, normalized, (err, address, family) => {
				if (err) {
					(cb as (e: NodeJS.ErrnoException | null) => void)(err);
					return;
				}
				if (Array.isArray(address)) {
					(cb as (e: null, a: LookupAddress[]) => void)(null, address);
					return;
				}
				(cb as (e: null, a: string, f: number) => void)(null, address, family ?? 4);
			});
		},
	});
	const onError = (err: Error) => {
		socket.destroy();
		finish(err);
	};
	const onTimeout = () => {
		const err = new Error('HOST_MAIL_INSECURE: loopback SMTP connection timed out');
		socket.destroy(err);
		finish(err);
	};
	socket.setTimeout(5_000, onTimeout);
	socket.once('error', onError);
	socket.once('connect', () => {
		socket.setTimeout(0);
		socket.off('error', onError);
		socket.off('timeout', onTimeout);
		if (!isStrictLoopbackAddress(socket.remoteAddress ?? '')) {
			socket.destroy();
			finish(
				new Error('HOST_MAIL_INSECURE: plaintext SMTP socket connected to a non-loopback address')
			);
			return;
		}
		finish(null, { connection: socket });
	});
}

function insecureFinding(message: string): HostFinding {
	return {
		code: 'HOST_MAIL_INSECURE',
		key: 'mail',
		message,
		suggestion:
			'Use `smtps://...` or `smtp://...?requireTLS=true` for a non-loopback SMTP server; plain `smtp://` is allowed only to loopback.',
	};
}

function invalidFinding(message: string): HostFinding {
	return {
		code: 'HOST_CONFIG_INVALID',
		key: 'mail',
		message,
		suggestion:
			'Provide an `smtps://` or `smtp://` URL with a host in `smtp_url_env` or `smtp_url_file`.',
	};
}

const truthy = (value: string | null): boolean => value === 'true' || value === '1';
const falsy = (value: string | null): boolean => value === 'false' || value === '0';

/**
 * Validates an SMTP URL against section 9's rule:
 * - `smtps://` uses implicit TLS (`secure: true`);
 * - `smtp://` to a non-loopback host requires `requireTLS=true` and must not disable TLS (`ignoreTLS=true`,
 *   `requireTLS=false`, `rejectUnauthorized=false`); a plain `smtp://` URL to a non-loopback host is `HOST_MAIL_INSECURE`;
 * - `smtp://` to a loopback host is permitted with or without STARTTLS (and honours `requireTLS=true` when set).
 */
export function validateSmtpUrl(
	raw: string
):
	| { readonly ok: true; readonly config: SmtpConfig }
	| { readonly ok: false; readonly finding: HostFinding } {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, finding: invalidFinding('The SMTP URL is not a valid URL.') };
	}
	if (url.protocol !== 'smtps:' && url.protocol !== 'smtp:') {
		return {
			ok: false,
			finding: invalidFinding(
				`Unsupported SMTP scheme \`${url.protocol}\`; use \`smtps:\` or \`smtp:\`.`
			),
		};
	}
	if (!url.hostname) {
		return { ok: false, finding: invalidFinding('The SMTP URL names no host.') };
	}
	const loopback = isStrictLoopbackHost(url.hostname);
	let auth: { readonly user: string; readonly pass: string } | undefined;
	if (url.username || url.password) {
		try {
			auth = {
				user: decodeURIComponent(url.username),
				pass: decodeURIComponent(url.password),
			};
		} catch {
			return {
				ok: false,
				finding: invalidFinding('The SMTP URL contains malformed percent-encoded credentials.'),
			};
		}
	}
	const ignoreTLS = truthy(url.searchParams.get('ignoreTLS'));
	const requireParam = url.searchParams.get('requireTLS');
	const rejectUnauth =
		url.searchParams.get('tls.rejectUnauthorized') ?? url.searchParams.get('rejectUnauthorized');
	if (!loopback && (ignoreTLS || falsy(requireParam) || falsy(rejectUnauth))) {
		return {
			ok: false,
			finding: insecureFinding(
				'Disabling TLS or certificate verification is refused for a non-loopback SMTP host.'
			),
		};
	}
	if (url.protocol === 'smtps:') {
		return {
			ok: true,
			config: { url, secure: true, requireTLS: true, loopback, ...(auth ? { auth } : {}) },
		};
	}
	const explicitStartTls = truthy(requireParam);
	if (!loopback && !explicitStartTls) {
		return {
			ok: false,
			finding: insecureFinding(
				'A plain `smtp://` URL to a non-loopback host is refused without STARTTLS required (`requireTLS=true`).'
			),
		};
	}
	return {
		ok: true,
		config: {
			url,
			secure: false,
			requireTLS: !loopback || explicitStartTls,
			loopback,
			...(auth ? { auth } : {}),
		},
	};
}

/** Infers a safe, coarse message kind without logging any body or link (3.7). */
function messageKind(subject: string): string {
	const lower = subject.toLowerCase();
	if (lower.includes('invite') || lower.includes('join') || lower.includes('first owner'))
		return 'invitation';
	if (lower.includes('recover') || lower.includes('reset') || lower.includes('restore your access'))
		return 'recovery';
	if (lower.includes('verify')) return 'verification';
	return 'notification';
}

/** Returns only the domain portion of a recipient address so local parts are never logged (3.7). */
function recipientDomain(to: string): string {
	const at = to.lastIndexOf('@');
	if (at === -1) return 'unknown';
	const domain = to.slice(at + 1);
	const end = domain.search(/[>\s]/);
	return (end === -1 ? domain : domain.slice(0, end)).toLowerCase() || 'unknown';
}

export interface SmtpMailerOptions {
	/** Structured log writer for failed sends (3.7: kind and recipient domain only). */
	log?: (line: string) => void;
	/** Optional TLS CA material (tests only, or inherited from `NODE_EXTRA_CA_CERTS`). */
	ca?: Buffer | string;
	/** Optional DNS resolver override (tests only, for proving plaintext `localhost` pinning). */
	lookup?: DnsLookupFn;
}

/**
 * Builds an SMTP {@link Mailer} over `nodemailer`. Refuses with `HOST_MAIL_INSECURE` or `HOST_CONFIG_INVALID`
 * if the URL fails {@link validateSmtpUrl}.
 */
export function createSmtpMailer(
	from: string,
	smtpUrl: string,
	options: SmtpMailerOptions = {}
): Mailer {
	const checked = validateSmtpUrl(smtpUrl);
	if (!checked.ok) throw new HostError([checked.finding]);
	const { url, secure, requireTLS, loopback, auth } = checked.config;
	const port = url.port ? Number(url.port) : secure ? 465 : 587;
	const ignoreTLS = loopback && truthy(url.searchParams.get('ignoreTLS'));
	const bareHost = url.hostname.replace(/^\[(.*)\]$/, '$1');
	const pinLoopbackDns = loopback && !secure && !requireTLS && isIP(bareHost) === 0;
	const resolveFn = options.lookup ?? defaultDnsLookup;
	// Lazy-load `nodemailer` on first send so `loam-host dev` / `check` pay zero SMTP import cost at cold start.
	let closed = false;
	let transportClosed = false;
	let transportPromise: Promise<Transporter> | undefined;
	const closeOnce = (transport: Transporter): void => {
		if (transportClosed) return;
		transportClosed = true;
		transport.close();
	};
	const getTransport = (): Promise<Transporter> => {
		if (!transportPromise) {
			transportPromise = import('nodemailer').then(({ createTransport }) => {
				const created = createTransport({
					host: bareHost,
					port,
					secure,
					requireTLS,
					...(ignoreTLS ? { ignoreTLS: true } : {}),
					...(auth ? { auth } : {}),
					...(pinLoopbackDns
						? {
								getSocket: (
									_socketOpts: unknown,
									callback: (err: Error | null, result?: { connection: Socket }) => void
								) => {
									connectLoopbackSocket(bareHost, port, resolveFn, callback);
								},
							}
						: {}),
					tls: {
						rejectUnauthorized: true,
						...(options.ca ? { ca: options.ca } : {}),
					},
				} as Parameters<typeof createTransport>[0]);
				if (closed) closeOnce(created);
				return created;
			});
		}
		return transportPromise;
	};
	const writeLog = options.log ?? ((line: string) => process.stderr.write(line));
	return {
		async send(message: LoamMailV1): Promise<void> {
			try {
				if (closed) {
					throw Object.assign(new Error('Mail transport is closed'), { code: 'SMTP_CLOSED' });
				}
				const transport = await getTransport();
				if (closed) {
					closeOnce(transport);
					throw Object.assign(new Error('Mail transport is closed'), { code: 'SMTP_CLOSED' });
				}
				await transport.sendMail({
					from,
					to: message.to,
					subject: message.subject,
					text: message.text,
				});
			} catch (cause) {
				const code =
					cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
						? cause.code
						: 'SMTP_SEND_FAILED';
				writeLog(
					`${JSON.stringify({
						time: new Date().toISOString(),
						event: 'mail-send-failed',
						kind: messageKind(message.subject),
						recipientDomain: recipientDomain(message.to),
						code,
					})}\n`
				);
				throw new Error(`Mail delivery failed (${code})`);
			}
		},
		close() {
			if (closed) return;
			closed = true;
			if (!transportPromise) return;
			void transportPromise.then(closeOnce).catch(() => {});
		},
	};
}
