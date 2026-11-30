/**
 * @fileoverview `loam-host health` (phase 6 specification, 3.8 and 11.2): one `GET <base>api/health` to `listen`,
 * with TLS SNI and `Host` set to `origin`'s host, trusting the configured certificate (never disabling certificate
 * validation), exiting 0 on `200` with `{"ok":true}`. Used as the OCI image's `HEALTHCHECK`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { type RequestOptions as HttpsRequestOptions, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
	checkServerIdentity,
	createSecureContext,
	getCACertificates,
	type SecureContext,
} from 'node:tls';
import { analyzeDeployment } from '@lushly-dev/loam-deployment';
import { type ServerConfigV1, splitListen } from '@lushly-dev/loam-manifest/server';
import { HostError } from './errors.js';
import { authorityOf } from './gate.js';
import { readLockInfo } from './lock.js';

export interface HealthCheckOptions {
	readonly server: ServerConfigV1;
	/** Optional deployment file to read `site.base_path`; falls back to `.lock`'s `basePath`, `<data>/public/site/index.html`, then `/`. */
	readonly deployment?: string;
	readonly timeoutMs?: number;
}

export interface HealthReport {
	readonly ok: true;
	readonly status: number;
	readonly origin: string;
	readonly path: string;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 4_096;

/** Resolves `0.0.0.0` / `[::]` wildcard bind addresses to their local loopback counterpart for probing. */
function connectHostOf(listenHost: string): string {
	const bare = listenHost.replace(/^\[(.*)\]$/, '$1');
	if (bare === '0.0.0.0' || bare === '') return '127.0.0.1';
	if (bare === '::') return '::1';
	return bare;
}

async function resolveBasePath(options: HealthCheckOptions): Promise<string> {
	if (options.deployment) {
		const analysis = await analyzeDeployment(options.deployment);
		if (analysis.basePath) return analysis.basePath;
	}
	const lockBasePath = readLockInfo(options.server.data)?.basePath;
	if (lockBasePath) return lockBasePath;
	const indexPath = join(options.server.data, 'public', 'site', 'index.html');
	if (existsSync(indexPath)) {
		try {
			const html = readFileSync(indexPath, 'utf8');
			const match = /(?:src|href)=["'](\/(?:[^"'?#\s]*\/)?)assets\//.exec(html);
			const raw = match?.[1];
			if (raw?.startsWith('/')) {
				return raw.endsWith('/') ? raw : `${raw}/`;
			}
		} catch {
			// Fall back to root if index.html cannot be read.
		}
	}
	return '/';
}

function readSmallBody(response: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		response.on('data', (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				response.destroy(new Error('Health response exceeded 4 KiB'));
				return;
			}
			chunks.push(chunk);
		});
		response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		response.on('error', reject);
	});
}

/**
 * Probes `<base>api/health` on the server's configured `listen` socket with `Host` and (for DNS origins) TLS SNI set
 * to `origin`'s host, verifying the peer's SAN against `origin`'s unbracketed hostname/IP and trusting the configured
 * certificate (including private-CA leaf certificates via partial-chain trust) beside runtime and extra CAs. Throws
 * `HostError` with `HOST_UNHEALTHY` on any non-200 or malformed answer.
 */
export async function checkHealth(options: HealthCheckOptions): Promise<HealthReport> {
	const { server } = options;
	const base = await resolveBasePath(options);
	const path = `${base}api/health`;
	const originUrl = new URL(server.origin);
	const originHost = originUrl.hostname.replace(/^\[(.*)\]$/, '$1');
	const originIsIp = isIP(originHost) !== 0;
	const authority = authorityOf(server.origin);
	const { host: rawListenHost, port } = splitListen(server.listen);
	const connectHost = connectHostOf(rawListenHost);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	let secureContext: SecureContext | undefined;
	if (server.tls) {
		try {
			const configuredCert = readFileSync(server.tls.cert_file);
			secureContext = createSecureContext({
				ca: [...getCACertificates('default'), ...getCACertificates('extra'), configuredCert],
				allowPartialTrustChain: true,
			});
		} catch (cause) {
			throw new HostError([
				{
					code: 'HOST_CONFIG_INVALID',
					key: 'tls.cert_file',
					message: `\`tls.cert_file\` cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
					suggestion: 'Check that `tls.cert_file` exists and is readable.',
				},
			]);
		}
	}

	const outcome = await new Promise<{ status: number; body: string }>((resolve, reject) => {
		const onResponse = (res: IncomingMessage) => {
			void readSmallBody(res).then(
				(body) => resolve({ status: res.statusCode ?? 0, body }),
				reject
			);
		};
		let req: ReturnType<typeof httpRequest>;
		if (server.tls) {
			const httpsOptions: HttpsRequestOptions & { secureContext?: SecureContext } = {
				host: connectHost,
				port,
				path,
				method: 'GET',
				agent: false,
				headers: { host: authority },
				// RFC 6066 forbids IP literals in SNI; send SNI for DNS origins only and verify SAN against `originHost`.
				...(originIsIp ? {} : { servername: originHost }),
				secureContext,
				checkServerIdentity: (_host, cert) => checkServerIdentity(originHost, cert),
				timeout: timeoutMs,
			};
			req = httpsRequest(httpsOptions, onResponse);
		} else {
			req = httpRequest(
				{
					host: connectHost,
					port,
					path,
					method: 'GET',
					agent: false,
					headers: { host: authority },
					timeout: timeoutMs,
				},
				onResponse
			);
		}
		req.on('timeout', () => {
			req.destroy(new Error(`Health check timed out after ${timeoutMs} ms`));
		});
		req.on('error', reject);
		req.end();
	}).catch((cause: unknown) => {
		throw new HostError([
			{
				code: 'HOST_UNHEALTHY',
				key: 'listen',
				message: `Health check to ${server.listen} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
				suggestion: 'Ensure `loam-host start` is running and listening on the configured address.',
			},
		]);
	});

	let parsedOk = false;
	try {
		const parsed = JSON.parse(outcome.body) as { ok?: unknown };
		parsedOk = parsed.ok === true;
	} catch {
		parsedOk = false;
	}
	if (outcome.status !== 200 || !parsedOk) {
		throw new HostError([
			{
				code: 'HOST_UNHEALTHY',
				key: 'site.base_path',
				message: `Health check returned status ${outcome.status}.`,
				suggestion: 'Inspect the server logs and run `loam-host doctor`.',
			},
		]);
	}
	return { ok: true, status: outcome.status, origin: server.origin, path };
}
