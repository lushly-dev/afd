/**
 * @fileoverview Server-side remote avatar import, storage and serving route ([#2774],
 * `docs/phases/3-identity/remote-avatars.md`):
 *
 * - **Import:** fetches a remote `https:` URL once (on OIDC sign-in or `/update-user`), validating
 *   the URL ({@link avatarUrlCheck}), resolving DNS once per hop and checking every returned address
 *   ({@link avatarAddressCheck}, with optional deployment NAT64 prefixes), pinning the TCP connection
 *   to the validated addresses, following at most 3 redirects (each re-checked from URL validation),
 *   enforcing a 5-second total deadline across the whole chain and a 256 KiB streaming byte ceiling,
 *   and verifying raster magic bytes against `Content-Type` ({@link avatarBytesCheck}).
 * - **Storage:** persists the checked copy in `loam_avatar` (`loamAvatar`) beside `user`, storing
 *   only the root-relative served path `<basePath>/loam/avatar/<userId>?v=<hash>` in `user.image` so
 *   no viewer ever receives a raw remote URL.
 * - **Per-person limits:** at most one import runs at a time per person, and outbound import attempts
 *   are rate-limited per person (default 6 per hour).
 * - **Route:** `GET <basePath>/loam/avatar/:userId`, requiring a member's session and serving only
 *   another member's copy (404 otherwise), with `nosniff`, inert sandbox CSP, `same-origin` CORP and
 *   `Cache-Control: private, max-age=86400`.
 *
 * [#2774]: https://github.com/lushly-dev/afd/issues/2774
 */

import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { type RequestOptions as HttpsRequestOptions, request as httpsRequest } from 'node:https';
import type { AuthContext, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import {
	AVATAR_BYTES_MAX,
	type AvatarCheck,
	type AvatarType,
	avatarAddressCheck,
	avatarBytesCheck,
	avatarUrlCheck,
	parseIpv6Prefix,
} from './avatar.js';
import { type BindingAdapter, readBinding } from './binding.js';

/** Better Auth model name for stored avatar copies (`loam_avatar`). */
export const AVATAR_MODEL = 'loamAvatar';

/** User field marking that the person set or cleared their own picture, so OIDC sign-in never replaces it (Q3). */
export const USER_AVATAR_OVERRIDE_FIELD = 'loamAvatarOverride';

/** Schema fields for `loam_avatar` (section 3.4). */
export const AVATAR_FIELDS = {
	userId: { type: 'string', required: true, unique: true },
	sourceUrl: { type: 'string', required: true },
	contentType: { type: 'string', required: true },
	bytes: { type: 'string', required: true },
	hash: { type: 'string', required: true },
	managedBy: { type: 'string', required: true },
	updatedAt: { type: 'date', required: true },
} as const;

/** Maximum redirects followed during one avatar import (section 3.2). */
export const AVATAR_REDIRECTS_MAX = 3;

/** Total deadline across the entire import chain, redirects included (section 3.3). */
export const AVATAR_TIMEOUT_MS = 5_000;

/** Default per-person outbound import limit: 6 attempts per hour (section 3.4). */
export const AVATAR_RATE_WINDOW_SECONDS = 3_600;
export const AVATAR_RATE_MAX = 6;

/** Response security headers for `GET /loam/avatar/:userId` (section 3.5). */
export const AVATAR_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";
export const AVATAR_CACHE_CONTROL = 'private, max-age=86400';
export const AVATAR_CORP = 'same-origin';

const AGENT_PREFIX = 'agt_';
const AVATAR_USER_ID = /^[A-Za-z0-9_-]+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_SERVED_TYPES = new Set<string>([
	'image/png',
	'image/jpeg',
	'image/gif',
	'image/webp',
]);
const MAX_OUTSTANDING_DNS_LOOKUPS = 16;
const MAX_RATE_BUCKETS = 10_000;

let outstandingDnsLookups = 0;

/** One resolved IP address returned by DNS lookup. */
export interface AvatarLookupAddress {
	address: string;
	family: 4 | 6;
}

/** DNS resolver signature for {@link importRemoteAvatar}. */
export type AvatarDnsLookup = (
	hostname: string,
	signal: AbortSignal
) => Promise<readonly AvatarLookupAddress[]>;

/** Options for {@link importRemoteAvatar}. */
export interface AvatarImportOptions {
	/** Deployment-specific IPv6 CIDR prefixes to refuse (e.g. RFC 6052 NAT64 inside `2000::/3`). */
	blockedPrefixes?: readonly string[];
	/** Total deadline in milliseconds for the whole redirect and read chain. Default 5,000 ms. */
	timeoutMs?: number;
	/** Maximum redirects followed. Default 3. */
	maxRedirects?: number;
	/** Tests only: custom DNS lookup (every returned address is still checked by {@link avatarAddressCheck}). */
	lookup?: AvatarDnsLookup;
	/**
	 * Tests only: extra `node:https` request options (such as `createConnection` and `ca` to dial a local
	 * TLS fixture server after `avatarUrlCheck` and `avatarAddressCheck` pass).
	 */
	connect?: (
		url: URL,
		addresses: readonly AvatarLookupAddress[],
		signal: AbortSignal
	) => Partial<HttpsRequestOptions>;
}

/** Result of one remote avatar import attempt. */
export type AvatarImportResult =
	| {
			ok: true;
			sourceUrl: string;
			contentType: AvatarType;
			bytes: Uint8Array;
			hash: string;
	  }
	// Only checked image errors may reach a member. Untagged diagnostics stay in the log.
	| { ok: false; reason: string; kind?: 'image' };

/** Pluggable importer used by the provider (defaults to {@link importRemoteAvatar}). */
export type AvatarImporter = (url: string) => Promise<AvatarImportResult>;

/** Configuration accepted by `createLoamAuthOptions`'s `avatar` field. */
export interface LoamAvatarConfig {
	/** Deployment-specific IPv6 CIDR prefixes to refuse (RFC 6052 NAT64 inside `2000::/3`). */
	blockedPrefixes?: readonly string[];
	/** Per-person outbound import limit. Default: 6 per 3,600 seconds. */
	rateLimit?: { windowSeconds: number; max: number };
	/** Tests only: custom importer (or offline fixture transport) so suites never reach external hosts. */
	importer?: AvatarImporter;
}

/** One persisted row in `loam_avatar`. */
export interface AvatarRow {
	id?: string;
	userId: string;
	sourceUrl: string;
	contentType: AvatarType;
	bytes: string;
	hash: string;
	managedBy: 'provider' | 'user';
	updatedAt: Date | string;
}

/** Provider metadata included in `account-export` for the person's stored avatar copy (section 3.4). */
export interface AccountExportAvatarV1 {
	path: string | null;
	sourceUrl: string;
	contentType: AvatarType;
	hash: string;
	bytes: number;
	managedBy: 'provider' | 'user';
	updatedAt: string | null;
}

/** Root-relative path stored in `user.image` for an imported avatar copy (section 2C). */
export function avatarServedPath(basePath: string, userId: string, hash: string): string {
	const prefix = basePath.replace(/\/$/, '');
	return `${prefix}/loam/avatar/${userId}?v=${hash}`;
}

/** Short content hash placed in `?v=<hash>` so a replacement is a new cacheable URL. */
export function avatarContentHash(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

/** Whether `value` is already this user's own served avatar route under `basePath`. */
export function isOwnServedAvatarPath(basePath: string, userId: string, value: string): boolean {
	const prefix = `${basePath.replace(/\/$/, '')}/loam/avatar/${userId}?v=`;
	return value.startsWith(prefix) && /^[A-Za-z0-9]+$/.test(value.slice(prefix.length));
}

/** Return `image` only when it is this user's own served avatar route, else `null` (never leak raw remote URLs). */
export function servedAvatarOrNull(
	basePath: string,
	userId: string,
	image: unknown
): string | null {
	return typeof image === 'string' && isOwnServedAvatarPath(basePath, userId, image) ? image : null;
}

/** Resolve all DNS addresses for `hostname`, honoring `signal` and capping concurrent lookups. */
function defaultDnsLookup(
	hostname: string,
	signal: AbortSignal
): Promise<readonly AvatarLookupAddress[]> {
	if (signal.aborted) return Promise.reject(new Error('it timed out'));
	if (outstandingDnsLookups >= MAX_OUTSTANDING_DNS_LOOKUPS) {
		return Promise.reject(new Error('too many avatar DNS lookups are running'));
	}
	outstandingDnsLookups += 1;
	let pending: Promise<readonly AvatarLookupAddress[]>;
	try {
		pending = dnsLookup(hostname, { all: true, verbatim: true }) as Promise<
			readonly AvatarLookupAddress[]
		>;
	} catch (cause) {
		outstandingDnsLookups -= 1;
		return Promise.reject(cause);
	}
	const counted = pending.then(
		(addresses) => {
			outstandingDnsLookups -= 1;
			return addresses;
		},
		(cause) => {
			outstandingDnsLookups -= 1;
			throw cause;
		}
	);
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(new Error('it timed out'));
		signal.addEventListener('abort', onAbort, { once: true });
		if (signal.aborted) {
			counted.catch(() => undefined);
			onAbort();
			return;
		}
		const done = () => signal.removeEventListener('abort', onAbort);
		counted.then(
			(addresses) => {
				done();
				resolve(addresses);
			},
			(cause) => {
				done();
				reject(cause);
			}
		);
	});
}

type HopOutcome =
	| { kind: 'redirect'; location: string }
	| { kind: 'body'; bytes: Uint8Array; contentType: string | null }
	| { kind: 'too-large'; reason: string }
	| { kind: 'refused'; reason: string };

/** Execute one HTTPS GET hop pinned to `addresses`, enforcing byte cap and total abort signal. */
function fetchOneHop(
	url: URL,
	hostname: string,
	addresses: readonly AvatarLookupAddress[],
	signal: AbortSignal,
	connect?: AvatarImportOptions['connect']
): Promise<HopOutcome> {
	return new Promise((resolve) => {
		let settled = false;
		let req: ReturnType<typeof httpsRequest> | undefined;
		const finish = (outcome: HopOutcome) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener('abort', onAbort);
			resolve(outcome);
		};
		const onAbort = () => {
			req?.destroy();
			finish({ kind: 'refused', reason: 'it timed out' });
		};
		if (signal.aborted) {
			finish({ kind: 'refused', reason: 'it timed out' });
			return;
		}
		signal.addEventListener('abort', onAbort, { once: true });

		const extra = connect ? connect(url, addresses, signal) : {};
		req = httpsRequest(
			url,
			{
				...extra,
				method: 'GET',
				agent: extra.createConnection ? undefined : false,
				servername: hostname,
				signal,
				headers: {
					host: url.host,
					accept: 'image/png, image/jpeg, image/gif, image/webp',
					'user-agent': 'Loam-Avatar-Import/1',
				},
				lookup: (_host, lookupOpts, cb) => {
					const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
					const all =
						typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all === true;
					if (all) {
						(callback as (err: null, list: readonly AvatarLookupAddress[]) => void)(
							null,
							addresses
						);
					} else {
						const first = addresses[0] as AvatarLookupAddress;
						(callback as (err: null, addr: string, family: number) => void)(
							null,
							first.address,
							first.family
						);
					}
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (REDIRECT_STATUSES.has(status)) {
					const location = res.headers.location;
					res.destroy();
					req?.destroy();
					if (typeof location !== 'string' || location === '') {
						finish({ kind: 'refused', reason: 'its redirect had no Location header' });
						return;
					}
					finish({ kind: 'redirect', location });
					return;
				}
				if (status !== 200) {
					res.destroy();
					req?.destroy();
					finish({ kind: 'refused', reason: `its server answered HTTP ${status}` });
					return;
				}
				const declaredLength = res.headers['content-length'];
				if (typeof declaredLength === 'string' && /^\d+$/.test(declaredLength.trim())) {
					if (Number(declaredLength.trim()) > AVATAR_BYTES_MAX) {
						finish({ kind: 'too-large', reason: `it is more than ${AVATAR_BYTES_MAX} bytes` });
						res.destroy();
						req?.destroy();
						return;
					}
				}
				const chunks: Buffer[] = [];
				let total = 0;
				res.on('data', (chunk: Buffer | Uint8Array) => {
					if (settled) return;
					total += chunk.byteLength;
					if (total > AVATAR_BYTES_MAX) {
						finish({ kind: 'too-large', reason: `it is more than ${AVATAR_BYTES_MAX} bytes` });
						res.destroy();
						req?.destroy();
						return;
					}
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				});
				res.on('end', () => {
					if (settled) return;
					if (!res.complete) {
						finish({ kind: 'refused', reason: 'its response ended before completion' });
						return;
					}
					const rawType = res.headers['content-type'];
					const contentType = Array.isArray(rawType) ? (rawType[0] ?? null) : (rawType ?? null);
					finish({ kind: 'body', bytes: Buffer.concat(chunks, total), contentType });
				});
				res.on('error', (cause) => {
					finish({
						kind: 'refused',
						reason: signal.aborted ? 'it timed out' : `reading it failed: ${cause.message}`,
					});
				});
				res.on('aborted', () => {
					finish({
						kind: 'refused',
						reason: signal.aborted ? 'it timed out' : 'its connection aborted',
					});
				});
				res.on('close', () => {
					if (!settled && !res.complete) {
						finish({
							kind: 'refused',
							reason: signal.aborted ? 'it timed out' : 'its connection closed before completion',
						});
					}
				});
			}
		);
		req.on('error', (cause) => {
			finish({
				kind: 'refused',
				reason: signal.aborted ? 'it timed out' : `fetching it failed: ${cause.message}`,
			});
		});
		req.end();
	});
}

/**
 * Fetch and verify a remote avatar image under all A1–A3 checks, DNS pinning, redirect cap,
 * total 5-second deadline, and 256 KiB streaming limit.
 */
export async function importRemoteAvatar(
	rawUrl: string,
	options?: AvatarImportOptions
): Promise<AvatarImportResult> {
	const timeoutMs = options?.timeoutMs ?? AVATAR_TIMEOUT_MS;
	const maxRedirects = options?.maxRedirects ?? AVATAR_REDIRECTS_MAX;
	const lookup = options?.lookup ?? defaultDnsLookup;
	const addressOptions = options?.blockedPrefixes
		? { blockedPrefixes: options.blockedPrefixes }
		: undefined;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error('timed out')), timeoutMs);
	timer.unref?.();

	try {
		let current = rawUrl;
		for (let hop = 0; ; hop++) {
			if (controller.signal.aborted) return { ok: false, reason: 'it timed out' };
			const checkedUrl = avatarUrlCheck(current);
			if (!checkedUrl.ok) return checkedUrl;
			const url = checkedUrl.value;
			const hostname = url.hostname.replace(/\.$/, '');

			let addresses: readonly AvatarLookupAddress[];
			try {
				addresses = await lookup(hostname, controller.signal);
			} catch (cause) {
				return {
					ok: false,
					reason: controller.signal.aborted
						? 'it timed out'
						: `resolving its host failed: ${(cause as Error)?.message ?? String(cause)}`,
				};
			}
			if (addresses.length === 0) {
				return { ok: false, reason: 'its host resolved to no addresses' };
			}
			for (const entry of addresses) {
				const checkedAddress: AvatarCheck<string> = avatarAddressCheck(
					entry.address,
					addressOptions
				);
				if (!checkedAddress.ok) return checkedAddress;
			}

			const outcome = await fetchOneHop(
				url,
				hostname,
				addresses,
				controller.signal,
				options?.connect
			);
			if (outcome.kind === 'too-large') return { ok: false, kind: 'image', reason: outcome.reason };
			if (outcome.kind === 'refused') return { ok: false, reason: outcome.reason };
			if (outcome.kind === 'redirect') {
				if (hop >= maxRedirects) {
					return { ok: false, reason: `it redirected more than ${maxRedirects} times` };
				}
				try {
					current = new URL(outcome.location, url).href;
				} catch {
					return { ok: false, reason: 'its redirect target is not a valid URL' };
				}
				continue;
			}
			const checkedBytes = avatarBytesCheck(outcome.bytes, outcome.contentType);
			if (!checkedBytes.ok) return { ...checkedBytes, kind: 'image' };
			return {
				ok: true,
				sourceUrl: rawUrl,
				contentType: checkedBytes.value,
				bytes: outcome.bytes,
				hash: avatarContentHash(outcome.bytes),
			};
		}
	} finally {
		clearTimeout(timer);
	}
}

/** Database adapter subset needed by avatar persistence and serving. */
export type AvatarAdapter = BindingAdapter & {
	create<T>(query: { model: string; data: Record<string, unknown> }): Promise<T>;
	update<T>(query: {
		model: string;
		where: { field: string; value: unknown }[];
		update: Record<string, unknown>;
	}): Promise<T | null>;
	deleteMany(query: { model: string; where: { field: string; value: unknown }[] }): Promise<number>;
	transaction?<R>(callback: (trx: AvatarAdapter) => Promise<R>): Promise<R>;
};

/** Run `work` inside a database transaction when the adapter supports it. */
function inAvatarTransaction<R>(
	adapter: AvatarAdapter,
	work: (trx: AvatarAdapter) => Promise<R>
): Promise<R> {
	return typeof adapter.transaction === 'function' ? adapter.transaction(work) : work(adapter);
}

/** Per-provider runtime state for avatar import serialization, rate limiting and pending OIDC pictures. */
export interface AvatarRuntimeState {
	readonly basePath: string;
	readonly workspace: string;
	readonly importer: AvatarImporter;
	readonly rateLimit: { windowSeconds: number; max: number };
	readonly locks: Map<string, Promise<void>>;
	readonly attempts: Map<string, number[]>;
	readonly pendingOidcPictures: Map<string, { picture: string; at: number }>;
	readonly now: () => number;
}

const MAX_PENDING_OIDC = 128;
const PENDING_OIDC_TTL_MS = 60_000;

/** Create isolated avatar runtime state for one provider instance. */
export function createAvatarRuntime(options: {
	basePath: string;
	workspace: string;
	config?: LoamAvatarConfig;
	now?: () => number;
}): AvatarRuntimeState {
	const config = options.config;
	const rateLimit = config?.rateLimit ?? {
		windowSeconds: AVATAR_RATE_WINDOW_SECONDS,
		max: AVATAR_RATE_MAX,
	};
	if (
		!Number.isInteger(rateLimit.max) ||
		rateLimit.max < 1 ||
		!Number.isInteger(rateLimit.windowSeconds) ||
		rateLimit.windowSeconds < 1
	) {
		throw new Error('Avatar rate limit needs positive integer `max` and `windowSeconds`');
	}
	if (config?.blockedPrefixes) {
		for (const cidr of config.blockedPrefixes) {
			if (!parseIpv6Prefix(cidr)) {
				throw new Error(`Invalid avatar blocked IPv6 prefix: ${cidr}`);
			}
		}
	}
	const importer: AvatarImporter =
		config?.importer ??
		((url) =>
			importRemoteAvatar(
				url,
				config?.blockedPrefixes ? { blockedPrefixes: config.blockedPrefixes } : undefined
			));
	return {
		basePath: options.basePath.replace(/\/$/, ''),
		workspace: options.workspace,
		importer,
		rateLimit,
		locks: new Map(),
		attempts: new Map(),
		pendingOidcPictures: new Map(),
		now: options.now ?? Date.now,
	};
}

/** Remember an OIDC callback's raw `picture` URL until the callback's after-hook imports it. */
export function rememberOidcPicture(
	runtime: AvatarRuntimeState,
	providerId: string,
	email: string,
	picture: string
): void {
	const now = runtime.now();
	for (const [key, entry] of runtime.pendingOidcPictures) {
		if (now - entry.at > PENDING_OIDC_TTL_MS) runtime.pendingOidcPictures.delete(key);
	}
	const key = `${providerId}:${email.toLowerCase()}`;
	runtime.pendingOidcPictures.delete(key);
	runtime.pendingOidcPictures.set(key, { picture, at: now });
	while (runtime.pendingOidcPictures.size > MAX_PENDING_OIDC) {
		const oldest = runtime.pendingOidcPictures.keys().next().value;
		if (oldest === undefined) break;
		runtime.pendingOidcPictures.delete(oldest);
	}
}

/** Clear any remembered OIDC `picture` URL for `(providerId, email)` so a callback without one never reuses a stale entry. */
export function clearOidcPicture(
	runtime: AvatarRuntimeState,
	providerId: string,
	email: string
): void {
	runtime.pendingOidcPictures.delete(`${providerId}:${email.toLowerCase()}`);
}

/** Consume a remembered OIDC `picture` URL for `(providerId, email)`, if fresh. */
export function takeOidcPicture(
	runtime: AvatarRuntimeState,
	providerId: string,
	email: string
): string | undefined {
	const key = `${providerId}:${email.toLowerCase()}`;
	const entry = runtime.pendingOidcPictures.get(key);
	runtime.pendingOidcPictures.delete(key);
	if (!entry) return undefined;
	if (runtime.now() - entry.at > PENDING_OIDC_TTL_MS) return undefined;
	return entry.picture;
}

/** Serialize avatar imports per person so strictly one import runs at a time per user (section 3.4). */
export async function serializePersonAvatar<R>(
	runtime: AvatarRuntimeState,
	userId: string,
	work: () => Promise<R>
): Promise<R> {
	const previous = runtime.locks.get(userId) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => gate);
	runtime.locks.set(userId, tail);
	await previous;
	try {
		return await work();
	} finally {
		release();
		if (runtime.locks.get(userId) === tail) runtime.locks.delete(userId);
	}
}

/**
 * Consume one slot in `userId`'s outbound import rate window, or report how many seconds until one opens.
 * Must be called inside {@link serializePersonAvatar}.
 */
function takeImportSlot(
	runtime: AvatarRuntimeState,
	userId: string
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
	const now = runtime.now();
	const windowMs = runtime.rateLimit.windowSeconds * 1_000;
	const cutoff = now - windowMs;
	const recent = (runtime.attempts.get(userId) ?? []).filter((ts) => ts > cutoff);
	if (recent.length >= runtime.rateLimit.max) {
		runtime.attempts.set(userId, recent);
		const oldest = recent[0] as number;
		const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1_000));
		return { allowed: false, retryAfterSeconds };
	}
	recent.push(now);
	runtime.attempts.delete(userId);
	if (runtime.attempts.size >= MAX_RATE_BUCKETS) {
		for (const [key, timestamps] of runtime.attempts) {
			const live = timestamps.filter((ts) => ts > cutoff);
			if (live.length === 0) runtime.attempts.delete(key);
			else runtime.attempts.set(key, live);
		}
		if (runtime.attempts.size >= MAX_RATE_BUCKETS) {
			return { allowed: false, retryAfterSeconds: 60 };
		}
	}
	runtime.attempts.set(userId, recent);
	return { allowed: true };
}

/** Read a user's stored avatar copy, if any. */
export function readStoredAvatar(
	adapter: BindingAdapter,
	userId: string
): Promise<AvatarRow | null> {
	return adapter.findOne<AvatarRow>({
		model: AVATAR_MODEL,
		where: [{ field: 'userId', value: userId }],
	});
}

/** Upsert a user's stored avatar copy (caller holds {@link serializePersonAvatar}). */
async function storeAvatarCopy(
	adapter: AvatarAdapter,
	row: Omit<AvatarRow, 'id' | 'updatedAt'>
): Promise<void> {
	const existing = await readStoredAvatar(adapter, row.userId);
	const data = {
		userId: row.userId,
		sourceUrl: row.sourceUrl,
		contentType: row.contentType,
		bytes: row.bytes,
		hash: row.hash,
		managedBy: row.managedBy,
		updatedAt: new Date(),
	};
	if (existing) {
		await adapter.update({
			model: AVATAR_MODEL,
			where: [{ field: 'userId', value: row.userId }],
			update: data,
		});
	} else {
		await adapter.create({ model: AVATAR_MODEL, data });
	}
}

/** Delete a user's stored avatar copy, and optionally clear `user.image` atomically (serialized when `runtime` is given). */
export async function deleteStoredAvatar(
	adapter: AvatarAdapter,
	userId: string,
	clearUserImage = false,
	runtime?: AvatarRuntimeState
): Promise<void> {
	const write = async (target: AvatarAdapter) => {
		await target.deleteMany({
			model: AVATAR_MODEL,
			where: [{ field: 'userId', value: userId }],
		});
		if (clearUserImage && typeof target.update === 'function') {
			await target.update({
				model: 'user',
				where: [{ field: 'id', value: userId }],
				update: { image: null },
			});
		}
	};
	const run = () => (clearUserImage ? inAvatarTransaction(adapter, write) : write(adapter));
	if (runtime) {
		await serializePersonAvatar(runtime, userId, run);
	} else {
		await run();
	}
}

/** Build the export metadata for a person's stored avatar copy (section 3.4). */
export function exportAvatarOf(
	row: AvatarRow | null,
	servedPath: string | null
): AccountExportAvatarV1 | null {
	if (!row) return null;
	const updatedAt =
		row.updatedAt === null || row.updatedAt === undefined
			? null
			: new Date(row.updatedAt).toISOString();
	return {
		path: servedPath,
		sourceUrl: row.sourceUrl,
		contentType: row.contentType,
		hash: row.hash,
		bytes: Buffer.from(row.bytes, 'base64').byteLength,
		managedBy: row.managedBy === 'user' ? 'user' : 'provider',
		updatedAt,
	};
}

/** Outcome of importing a person-supplied URL during `/update-user` (Q2). */
export type UserAvatarUpdateOutcome =
	| { ok: true; servedPath: string | null }
	| {
			ok: false;
			status: 'BAD_REQUEST' | 'FORBIDDEN' | 'TOO_MANY_REQUESTS';
			code: string;
			message: string;
			retryAfter?: number;
	  };

async function isBoundWorkspaceMember(
	adapter: BindingAdapter,
	workspace: string,
	userId: string
): Promise<boolean> {
	const binding = await readBinding(adapter, workspace);
	if (!binding) return false;
	const member = await adapter.findOne<{ id: string }>({
		model: 'member',
		where: [
			{ field: 'organizationId', value: binding.organizationId },
			{ field: 'userId', value: userId },
		],
	});
	return member !== null;
}

/**
 * Apply a person's own `image` (and optional `name`) update from `/update-user` (Q2, Q3) atomically
 * inside {@link serializePersonAvatar}:
 * - Re-reads `user` inside the lock so concurrent updates never compare or write stale paths.
 * - `null` or `''` clears any stored copy, marks the person's override, and writes `user.image = null`.
 * - An already-stored served path matching the fresh `user.image` is a no-op (still updates `name` if given).
 * - Any other string requires workspace membership before and after fetching, is imported under A1–A3,
 *   per-person serialization and rate limiting, stored as `managedBy: 'user'`, and written to `user.image`
 *   inside the same lock. On any refusal, nothing is stored and existing state stays untouched.
 */
export async function applyUserAvatarUpdate(options: {
	runtime: AvatarRuntimeState;
	adapter: AvatarAdapter;
	userId: string;
	rawImage: string | null;
	name?: string;
	logger?: AuthContext['logger'];
}): Promise<UserAvatarUpdateOutcome> {
	const { runtime, adapter, userId, rawImage, name, logger } = options;
	return serializePersonAvatar(runtime, userId, async () => {
		const user = await adapter.findOne<{ id: string; image?: string | null }>({
			model: 'user',
			where: [{ field: 'id', value: userId }],
		});
		if (!user) {
			return {
				ok: false,
				status: 'FORBIDDEN',
				code: 'WORKSPACE_NOT_MEMBER',
				message: 'You are not a member of this workspace. Ask an owner to invite you',
			};
		}
		if (rawImage === null || rawImage === '') {
			await inAvatarTransaction(adapter, async (trx) => {
				await deleteStoredAvatar(trx, userId);
				await trx.update({
					model: 'user',
					where: [{ field: 'id', value: userId }],
					update: {
						image: null,
						[USER_AVATAR_OVERRIDE_FIELD]: true,
						...(name !== undefined ? { name } : {}),
					},
				});
			});
			return { ok: true, servedPath: null };
		}
		if (
			typeof user.image === 'string' &&
			user.image !== '' &&
			rawImage === user.image &&
			isOwnServedAvatarPath(runtime.basePath, userId, rawImage)
		) {
			if (name !== undefined) {
				await adapter.update({
					model: 'user',
					where: [{ field: 'id', value: userId }],
					update: { name },
				});
			}
			return { ok: true, servedPath: user.image };
		}
		if (!(await isBoundWorkspaceMember(adapter, runtime.workspace, userId))) {
			return {
				ok: false,
				status: 'FORBIDDEN',
				code: 'WORKSPACE_NOT_MEMBER',
				message: 'You are not a member of this workspace. Ask an owner to invite you',
			};
		}
		const urlCheck = avatarUrlCheck(rawImage);
		if (!urlCheck.ok) {
			logger?.warn?.(`Avatar import refused for ${userId}: ${urlCheck.reason}`);
			return {
				ok: false,
				status: 'BAD_REQUEST',
				code: 'VALIDATION_ERROR',
				message: `Avatar URL is not allowed: ${urlCheck.reason}`,
			};
		}
		const slot = takeImportSlot(runtime, userId);
		if (!slot.allowed) {
			return {
				ok: false,
				status: 'TOO_MANY_REQUESTS',
				code: 'AVATAR_RATE_LIMITED',
				message: `Too many avatar changes; try again in ${slot.retryAfterSeconds} seconds`,
				retryAfter: slot.retryAfterSeconds,
			};
		}
		const imported = await runtime.importer(rawImage);
		if (!imported.ok) {
			logger?.warn?.(`Avatar import failed for ${userId}: ${imported.reason}`);
			return {
				ok: false,
				status: 'BAD_REQUEST',
				code: 'VALIDATION_ERROR',
				message:
					imported.kind === 'image'
						? `Avatar could not be imported: ${imported.reason}`
						: "Loam couldn't fetch a picture from that address. Try another picture.",
			};
		}
		// Re-verify user and membership still exist after the network fetch so a concurrent removal
		// or account deletion cannot be resurrected with an orphan `loam_avatar` row.
		const stillUser = await adapter.findOne<{ id: string }>({
			model: 'user',
			where: [{ field: 'id', value: userId }],
		});
		if (!stillUser || !(await isBoundWorkspaceMember(adapter, runtime.workspace, userId))) {
			return {
				ok: false,
				status: 'FORBIDDEN',
				code: 'WORKSPACE_NOT_MEMBER',
				message: 'You are not a member of this workspace. Ask an owner to invite you',
			};
		}
		const servedPath = avatarServedPath(runtime.basePath, userId, imported.hash);
		await inAvatarTransaction(adapter, async (trx) => {
			await storeAvatarCopy(trx, {
				userId,
				sourceUrl: imported.sourceUrl,
				contentType: imported.contentType,
				bytes: Buffer.from(imported.bytes).toString('base64'),
				hash: imported.hash,
				managedBy: 'user',
			});
			await trx.update({
				model: 'user',
				where: [{ field: 'id', value: userId }],
				update: {
					image: servedPath,
					[USER_AVATAR_OVERRIDE_FIELD]: true,
					...(name !== undefined ? { name } : {}),
				},
			});
		});
		return { ok: true, servedPath };
	});
}

/**
 * Import or refresh a provider-managed picture at OIDC sign-in (Q3):
 * - Never replaces a picture the person set or cleared themselves (`loamAvatarOverride` or `managedBy === 'user'`).
 * - Skips fetching when the stored copy already has the same `sourceUrl` and `user.image` matches its served path.
 * - On any refusal or error, logs and keeps the copy already held (or `null`/initials if none); never fails sign-in.
 */
export async function importOidcAvatar(options: {
	runtime: AvatarRuntimeState;
	adapter: AvatarAdapter;
	userId: string;
	picture: string;
	logger?: AuthContext['logger'];
}): Promise<void> {
	const { runtime, adapter, userId, picture, logger } = options;
	if (!picture) return;
	try {
		await serializePersonAvatar(runtime, userId, async () => {
			const user = await adapter.findOne<{
				id: string;
				image?: string | null;
				loamAvatarOverride?: boolean | number | null;
			}>({
				model: 'user',
				where: [{ field: 'id', value: userId }],
			});
			if (!user) return;
			if (user.loamAvatarOverride === true || user.loamAvatarOverride === 1) return;
			const existing = await readStoredAvatar(adapter, userId);
			if (existing?.managedBy === 'user') return;
			if (
				existing &&
				existing.sourceUrl === picture &&
				user.image === avatarServedPath(runtime.basePath, userId, existing.hash)
			) {
				return;
			}
			const urlCheck = avatarUrlCheck(picture);
			if (!urlCheck.ok) {
				logger?.warn?.(`OIDC avatar import refused for ${userId}: ${urlCheck.reason}`);
				return;
			}
			const slot = takeImportSlot(runtime, userId);
			if (!slot.allowed) {
				logger?.warn?.(
					`OIDC avatar import rate-limited for ${userId} (retry in ${slot.retryAfterSeconds}s)`
				);
				return;
			}
			const imported = await runtime.importer(picture);
			if (!imported.ok) {
				logger?.warn?.(`OIDC avatar import failed for ${userId}: ${imported.reason}`);
				return;
			}
			// Re-verify the user still exists and has not overridden their avatar while the fetch ran.
			const stillUser = await adapter.findOne<{
				id: string;
				loamAvatarOverride?: boolean | number | null;
			}>({
				model: 'user',
				where: [{ field: 'id', value: userId }],
			});
			if (!stillUser || stillUser.loamAvatarOverride === true || stillUser.loamAvatarOverride === 1)
				return;
			await inAvatarTransaction(adapter, async (trx) => {
				await storeAvatarCopy(trx, {
					userId,
					sourceUrl: imported.sourceUrl,
					contentType: imported.contentType,
					bytes: Buffer.from(imported.bytes).toString('base64'),
					hash: imported.hash,
					managedBy: 'provider',
				});
				await trx.update({
					model: 'user',
					where: [{ field: 'id', value: userId }],
					update: { image: avatarServedPath(runtime.basePath, userId, imported.hash) },
				});
			});
		});
	} catch (cause) {
		logger?.warn?.(
			`OIDC avatar import error for ${userId}: ${(cause as Error)?.message ?? String(cause)}`
		);
	}
}

const noStoreNotFound = () =>
	new Response('Not Found', {
		status: 404,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'x-content-type-options': 'nosniff',
			'content-security-policy': AVATAR_CSP,
			'cache-control': 'no-store',
		},
	});

/**
 * `GET <basePath>/loam/avatar/:userId` (section 3.5):
 * - Requires a human session (`401` otherwise).
 * - Requires the caller to be a member of the bound workspace (`403 WORKSPACE_NOT_MEMBER` otherwise).
 * - Requires the target `userId` to be a member of the bound workspace and hold a stored copy (`404` otherwise).
 * - Serves the checked raster bytes with `nosniff`, inert sandbox CSP, `same-origin` CORP and
 *   `Cache-Control: private, max-age=86400`.
 */
export function avatarEndpoints(deps: {
	workspace: string;
	adapter: () => BindingAdapter;
}): NonNullable<BetterAuthPlugin['endpoints']> {
	return {
		loamAvatar: createAuthEndpoint('/loam/avatar/:userId', { method: 'GET' }, async (ctx) => {
			const found = await getSessionFromCtx(ctx);
			if (!found || found.user.id.startsWith(AGENT_PREFIX)) {
				throw APIError.from('UNAUTHORIZED', {
					code: 'UNAUTHORIZED',
					message: 'Sign in to view member avatars',
				});
			}
			const adapter = deps.adapter();
			const binding = await readBinding(adapter, deps.workspace);
			if (!binding) {
				throw APIError.from('FORBIDDEN', {
					code: 'WORKSPACE_NOT_MEMBER',
					message: 'You are not a member of this workspace',
				});
			}
			const caller = await adapter.findOne<{ id: string }>({
				model: 'member',
				where: [
					{ field: 'organizationId', value: binding.organizationId },
					{ field: 'userId', value: found.user.id },
				],
			});
			if (!caller) {
				throw APIError.from('FORBIDDEN', {
					code: 'WORKSPACE_NOT_MEMBER',
					message: 'You are not a member of this workspace',
				});
			}
			const targetId = ctx.params?.userId;
			if (typeof targetId !== 'string' || !AVATAR_USER_ID.test(targetId)) {
				return noStoreNotFound();
			}
			const targetMember = await adapter.findOne<{ id: string }>({
				model: 'member',
				where: [
					{ field: 'organizationId', value: binding.organizationId },
					{ field: 'userId', value: targetId },
				],
			});
			if (!targetMember) return noStoreNotFound();
			const row = await readStoredAvatar(adapter, targetId);
			if (!row || !ALLOWED_SERVED_TYPES.has(row.contentType)) return noStoreNotFound();
			if (ctx.request?.url) {
				const requestedVersion = new URL(ctx.request.url).searchParams.get('v');
				if (requestedVersion !== null && requestedVersion !== row.hash) {
					return noStoreNotFound();
				}
			}
			const bytes = Buffer.from(row.bytes, 'base64');
			const verified = avatarBytesCheck(bytes, row.contentType);
			if (!verified.ok) return noStoreNotFound();
			return new Response(bytes, {
				status: 200,
				headers: {
					'content-type': verified.value,
					'content-length': String(bytes.byteLength),
					'x-content-type-options': 'nosniff',
					'content-security-policy': AVATAR_CSP,
					'cross-origin-resource-policy': AVATAR_CORP,
					'cache-control': AVATAR_CACHE_CONTROL,
					vary: 'Cookie',
				},
			});
		}),
	};
}
