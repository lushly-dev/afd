/**
 * #2774's end-to-end acceptance cases (A6) and Q1–Q3 server-side avatar import, storage, serving
 * route, OIDC freshness/override, rate limits, concurrency, and account lifecycle — all against a
 * real local HTTPS fixture server with zero external requests.
 */

import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { ClientRequestArgs } from 'node:http';
import { createServer as createSecureServer, type Server as HttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AVATAR_BYTES_MAX } from './avatar.js';
import {
	AVATAR_CACHE_CONTROL,
	AVATAR_CORP,
	AVATAR_CSP,
	type AvatarLookupAddress,
	avatarContentHash,
	avatarServedPath,
	createAvatarRuntime,
	importRemoteAvatar,
} from './avatar-import.js';
import { startTestOidcProvider, type TestOidcProvider } from './testing/oidc.js';
import { createTestProvider } from './testing/provider.js';

const ORIGIN = 'https://acme.example';
const PASSWORD = 'correct horse battery staple';
const FIXTURE_PUBLIC_IP = '93.184.216.34';

/** Minimal valid 1x1 PNG fixtures with distinct hashes. */
const PNG_ONE = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
);
const PNG_TWO = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64'
);
const HASH_ONE = avatarContentHash(PNG_ONE);
const HASH_TWO = avatarContentHash(PNG_TWO);

interface AvatarFixtureServer {
	readonly port: number;
	readonly ca: Buffer;
	readonly requests: string[];
	reset(): void;
	close(): Promise<void>;
}

/** Generate a short-lived self-signed TLS cert for the offline fixture hostnames. */
async function startAvatarFixtureServer(): Promise<AvatarFixtureServer> {
	const dir = await mkdtemp(join(tmpdir(), 'loam-avatar-fixture-'));
	const certPath = join(dir, 'cert.pem');
	const keyPath = join(dir, 'key.pem');
	await promisify(execFile)('openssl', [
		'req',
		'-x509',
		'-newkey',
		'ec',
		'-pkeyopt',
		'ec_paramgen_curve:P-256',
		'-nodes',
		'-keyout',
		keyPath,
		'-out',
		certPath,
		'-days',
		'2',
		'-subj',
		'/CN=avatars.example',
		'-addext',
		'subjectAltName=DNS:avatars.example,DNS:cdn.example,DNS:rebind.example',
	]);
	const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
	const requests: string[] = [];
	const slowTimers = new Set<ReturnType<typeof setTimeout>>();

	const server: HttpsServer = createSecureServer({ cert, key }, (req, res) => {
		const path = req.url ?? '/';
		requests.push(`${req.headers.host ?? ''}${path}`);
		if (path === '/disconnect') {
			req.socket.destroy();
			return;
		}
		if (path === '/good.png') {
			res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_ONE.length) });
			res.end(PNG_ONE);
			return;
		}
		if (path === '/good2.png') {
			res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_TWO.length) });
			res.end(PNG_TWO);
			return;
		}
		if (path === '/redirect-good') {
			res.writeHead(302, { location: 'https://cdn.example/good.png' });
			res.end();
			return;
		}
		if (path === '/redirect-loopback') {
			res.writeHead(302, { location: 'https://127.0.0.1/good.png' });
			res.end();
			return;
		}
		if (path === '/redirect-rebind') {
			res.writeHead(302, { location: 'https://rebind.example/good.png' });
			res.end();
			return;
		}
		if (path === '/redirect-hop') {
			res.writeHead(302, { location: 'https://avatars.example/redirect-hop' });
			res.end();
			return;
		}
		if (path === '/slow.png') {
			res.writeHead(200, { 'content-type': 'image/png' });
			res.write(PNG_ONE.subarray(0, 8));
			const timer = setTimeout(() => {
				slowTimers.delete(timer);
				if (!res.destroyed) res.end(PNG_ONE.subarray(8));
			}, 2_000);
			timer.unref?.();
			slowTimers.add(timer);
			res.on('close', () => {
				clearTimeout(timer);
				slowTimers.delete(timer);
			});
			return;
		}
		if (path === '/large.png') {
			// Stream past AVATAR_BYTES_MAX with chunked transfer encoding (no Content-Length).
			res.writeHead(200, { 'content-type': 'image/png' });
			const chunk = Buffer.alloc(64 * 1024, 0x41);
			chunk.set(PNG_ONE, 0);
			res.write(chunk);
			for (let sent = chunk.length; sent <= AVATAR_BYTES_MAX + 64 * 1024; sent += chunk.length) {
				if (res.destroyed) break;
				res.write(Buffer.alloc(64 * 1024, 0x42));
			}
			if (!res.destroyed) res.end();
			return;
		}
		if (path === '/large-declared.png') {
			res.writeHead(200, {
				'content-type': 'image/png',
				'content-length': String(AVATAR_BYTES_MAX + 1),
			});
			res.end();
			return;
		}
		if (path === '/svg') {
			res.writeHead(200, { 'content-type': 'image/svg+xml' });
			res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
			return;
		}
		if (path === '/html-as-png') {
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end('<!doctype html><title>Not a PNG</title>');
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain' });
		res.end('not found');
	});

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Fixture server bound no port');

	return {
		port: address.port,
		ca: cert,
		requests,
		reset() {
			requests.length = 0;
		},
		async close() {
			for (const timer of slowTimers) clearTimeout(timer);
			slowTimers.clear();
			await new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			});
			await rm(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Connect only when the pinned address matches our synthetic public IP, dialing the local TLS fixture
 * server with full certificate and hostname verification — never bypassing `avatarUrlCheck` or
 * `avatarAddressCheck`.
 */
function fixtureConnect(fixture: AvatarFixtureServer) {
	return (url: URL, addresses: readonly AvatarLookupAddress[]) => {
		const target = addresses[0];
		if (!target || target.address !== FIXTURE_PUBLIC_IP) {
			throw new Error(`Unexpected address passed to connect: ${target?.address ?? 'none'}`);
		}
		return {
			ca: fixture.ca,
			createConnection: (opts: ClientRequestArgs) => {
				// Exercise `fetchOneHop`'s production pinned-DNS `lookup` callback (both `all: true` and
				// single-address modes) so removing connection pinning fails this offline fixture.
				if (typeof opts.lookup !== 'function') {
					throw new Error('fetchOneHop did not pass a pinned lookup callback');
				}
				const lookup = opts.lookup as (
					host: string,
					options: Record<string, unknown>,
					cb: (err: Error | null, addr: unknown, family?: number) => void
				) => void;
				let singleAddr: string | undefined;
				let allAddrs: readonly AvatarLookupAddress[] | undefined;
				lookup(url.hostname, {}, (err, addr) => {
					if (err) throw err;
					singleAddr = addr as string;
				});
				lookup(url.hostname, { all: true }, (err, list) => {
					if (err) throw err;
					allAddrs = list as readonly AvatarLookupAddress[];
				});
				if (singleAddr !== target.address || allAddrs?.[0]?.address !== target.address) {
					throw new Error(
						`Pinned lookup mismatch: single=${singleAddr}, all=${allAddrs?.[0]?.address}`
					);
				}
				return tlsConnect({
					host: '127.0.0.1',
					port: fixture.port,
					servername: url.hostname.replace(/\.$/, ''),
					ca: fixture.ca,
					rejectUnauthorized: true,
				});
			},
		};
	};
}

describe('#2774 A6: remote avatar import and serving route against a local HTTPS fixture', () => {
	let fixture: AvatarFixtureServer;
	let oidc: TestOidcProvider;
	let database: DatabaseSync;
	let provider: Awaited<ReturnType<typeof createTestProvider>>;
	let rebindAnswers: AvatarLookupAddress[][] = [];

	beforeAll(async () => {
		fixture = await startAvatarFixtureServer();
		oidc = await startTestOidcProvider();
		database = new DatabaseSync(':memory:');
		provider = await createTestProvider({
			baseURL: `${ORIGIN}/api/auth`,
			secret: 'z'.repeat(32),
			database,
			workspace: 'acme',
			organization: { slug: 'acme', name: 'Acme' },
			people: [
				{ email: 'olu@example.com', name: 'Olu Adeyemi', role: 'owner', password: PASSWORD },
				{ email: 'bea@example.com', name: 'Bea Adams', role: 'member', password: PASSWORD },
				{ email: 'cy@example.com', name: 'Cy Park', role: 'member', password: PASSWORD },
				{ email: 'nobody@example.com', name: 'No Body', role: null, password: PASSWORD },
			],
			methods: ['passkey', 'password', 'oidc:corp'],
			oidc: [
				{
					id: 'corp',
					clientId: oidc.clientId,
					clientSecret: oidc.clientSecret,
					discoveryUrl: oidc.discoveryUrl,
				},
			],
			send: async () => {},
			avatar: {
				rateLimit: { windowSeconds: 3600, max: 50 },
				importer: (rawUrl) =>
					importRemoteAvatar(rawUrl, {
						timeoutMs: 250,
						lookup: async (hostname) => {
							if (hostname === 'missing.example') throw new Error('ENOTFOUND missing.example');
							if (hostname === 'rebind.example') {
								return rebindAnswers.shift() ?? [{ address: '10.0.0.1', family: 4 }];
							}
							return [{ address: FIXTURE_PUBLIC_IP, family: 4 }];
						},
						connect: fixtureConnect(fixture),
					}),
			},
		});
	});

	afterAll(async () => {
		database?.close();
		await oidc?.close();
		await fixture?.close();
	});

	async function call(path: string, options: { cookie?: string; body?: unknown } = {}) {
		const response = await provider.auth.handler(
			new Request(`${ORIGIN}/api/auth${path}`, {
				method: options.body === undefined ? 'GET' : 'POST',
				headers: {
					origin: ORIGIN,
					...(options.cookie ? { cookie: options.cookie } : {}),
					...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
				},
				...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
			})
		);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const contentType = response.headers.get('content-type') ?? '';
		const body =
			bytes.length > 0 && contentType.includes('json')
				? (JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>)
				: null;
		return {
			status: response.status,
			headers: response.headers,
			bytes,
			body,
			cookie: response.headers
				.getSetCookie()
				.map((line) => line.split(';')[0])
				.join('; '),
		};
	}

	const signIn = async (email: string) =>
		(await call('/sign-in/email', { body: { email, password: PASSWORD } })).cookie;

	it('imports a valid PNG once, stores only the served path in user.image, and serves it with security headers to workspace members', async () => {
		fixture.reset();
		const beaCookie = await signIn('bea@example.com');
		const oluCookie = await signIn('olu@example.com');
		const nobodyCookie = await signIn('nobody@example.com');
		const beaId = provider.people['bea@example.com'] as string;

		const updated = await call('/update-user', {
			cookie: beaCookie,
			body: { image: 'https://avatars.example/good.png' },
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const expectedPath = avatarServedPath('/api/auth', beaId, HASH_ONE);
		expect(fixture.requests).toEqual(['avatars.example/good.png']);

		// Every read endpoint returns only the served path, never the remote URL.
		const whoami = await call('/loam/whoami', { cookie: beaCookie });
		expect((whoami.body as { user: { image: string } }).user.image).toBe(expectedPath);
		const session = await call('/get-session', { cookie: beaCookie });
		expect((session.body as { user: { image: string } }).user.image).toBe(expectedPath);
		const members = await call('/loam/members', { cookie: oluCookie });
		expect(
			(members.body as { people: Array<{ id: string; image: string | null }> }).people.find(
				(p) => p.id === beaId
			)?.image
		).toBe(expectedPath);

		// Serving route answers 200 to workspace members with exact bytes and security headers, without refetching.
		fixture.reset();
		const served = await call(`/loam/avatar/${beaId}?v=${HASH_ONE}`, { cookie: oluCookie });
		expect(served.status).toBe(200);
		expect(served.headers.get('content-type')).toBe('image/png');
		expect(served.headers.get('x-content-type-options')).toBe('nosniff');
		expect(served.headers.get('content-security-policy')).toBe(AVATAR_CSP);
		expect(served.headers.get('cross-origin-resource-policy')).toBe(AVATAR_CORP);
		expect(served.headers.get('cache-control')).toBe(AVATAR_CACHE_CONTROL);
		expect(Buffer.from(served.bytes).equals(PNG_ONE)).toBe(true);
		expect(fixture.requests).toEqual([]);

		// Unauthenticated and non-member requests are refused; missing copy is 404.
		expect((await call(`/loam/avatar/${beaId}`)).status).toBe(401);
		const nonMember = await call(`/loam/avatar/${beaId}`, { cookie: nobodyCookie });
		expect([nonMember.status, nonMember.body?.code]).toEqual([403, 'WORKSPACE_NOT_MEMBER']);
		const oluId = provider.people['olu@example.com'] as string;
		expect((await call(`/loam/avatar/${oluId}`, { cookie: beaCookie })).status).toBe(404);

		// Non-member cannot trigger an outbound fetch through `/update-user`.
		const nonMemberUpdate = await call('/update-user', {
			cookie: nobodyCookie,
			body: { image: 'https://avatars.example/good.png' },
		});
		expect([nonMemberUpdate.status, nonMemberUpdate.body?.code]).toEqual([
			403,
			'WORKSPACE_NOT_MEMBER',
		]);
		expect(fixture.requests).toEqual([]);
	});

	it.each([
		['rebind.example/good.png', '10.0.0.1 is not a public address'],
		['missing.example/good.png', 'resolving its host failed: ENOTFOUND missing.example'],
		['avatars.example/disconnect', 'fetching it failed: socket hang up'],
		['avatars.example/missing', 'its server answered HTTP 404'],
		['avatars.example/redirect-loopback', 'its host is an address, not a name'],
	])('keeps network detail in the log for %s', async (target, reason) => {
		const cookie = await signIn('cy@example.com');
		const warn = vi.spyOn((await provider.auth.$context).logger, 'warn');
		try {
			const res = await call('/update-user', { cookie, body: { image: `https://${target}` } });
			expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason));
			expect(res.status).toBe(400);
			expect(res.body).toEqual({
				code: 'VALIDATION_ERROR',
				message: "Loam couldn't fetch a picture from that address. Try another picture.",
			});
		} finally {
			warn.mockRestore();
		}
	});

	it.each([
		['http://avatars.example/a', 'Avatar URL is not allowed: its scheme is http:, not https:'],
		[
			'https://avatars.example/large.png',
			`Avatar could not be imported: it is more than ${AVATAR_BYTES_MAX} bytes`,
		],
		[
			'https://avatars.example/large-declared.png',
			`Avatar could not be imported: it is more than ${AVATAR_BYTES_MAX} bytes`,
		],
		[
			'https://avatars.example/svg',
			'Avatar could not be imported: its bytes are not a PNG, JPEG, GIF or WebP (declared image/svg+xml)',
		],
	])('keeps actionable errors specific for %s', async (image, message) => {
		const cookie = await signIn('cy@example.com');
		const res = await call('/update-user', { cookie, body: { image } });
		expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR', message });
	});

	it('follows valid redirects up to 3 hops, and refuses redirects to 127.0.0.1, DNS rebinding, redirect loops, slow bodies, large bodies, and non-raster bytes', async () => {
		const cyCookie = await signIn('cy@example.com');
		const cyId = provider.people['cy@example.com'] as string;

		const expectNothingStored = async (url: string, setup?: () => void) => {
			setup?.();
			fixture.reset();
			const res = await call('/update-user', { cookie: cyCookie, body: { image: url } });
			expect(res.status, url).toBe(400);
			const who = await call('/loam/whoami', { cookie: cyCookie });
			expect((who.body as { user: { image: string | null } }).user.image, url).toBeNull();
			expect((await call(`/loam/avatar/${cyId}`, { cookie: cyCookie })).status, url).toBe(404);
			const row = database.prepare('SELECT userId FROM loam_avatar WHERE userId = ?').get(cyId);
			expect(row, url).toBeUndefined();
		};

		// Redirect to loopback address literal -> refused before dialing 127.0.0.1.
		await expectNothingStored('https://avatars.example/redirect-loopback');
		expect(fixture.requests).toEqual(['avatars.example/redirect-loopback']);

		// Redirect to a host whose DNS resolves to a private address -> refused before connecting.
		await expectNothingStored('https://avatars.example/redirect-rebind', () => {
			rebindAnswers = [[{ address: '10.0.0.1', family: 4 }]];
		});
		expect(fixture.requests).toEqual(['avatars.example/redirect-rebind']);

		// Redirect loop exceeding 3 hops -> refused.
		await expectNothingStored('https://avatars.example/redirect-hop');
		expect(fixture.requests.length).toBe(4);

		// Slow body past deadline -> aborted and stores nothing.
		await expectNothingStored('https://avatars.example/slow.png');

		// Large body past 256 KiB (both streamed chunked and declared Content-Length) -> refused.
		await expectNothingStored('https://avatars.example/large.png');
		await expectNothingStored('https://avatars.example/large-declared.png');

		// SVG with script and HTML posing as PNG -> refused.
		await expectNothingStored('https://avatars.example/svg');
		await expectNothingStored('https://avatars.example/html-as-png');

		// Valid redirect across two public hosts succeeds.
		fixture.reset();
		const okRedirect = await call('/update-user', {
			cookie: cyCookie,
			body: { image: 'https://avatars.example/redirect-good' },
		});
		expect(okRedirect.status, JSON.stringify(okRedirect.body)).toBe(200);
		expect(fixture.requests).toEqual(['avatars.example/redirect-good', 'cdn.example/good.png']);
		expect((await call(`/loam/avatar/${cyId}`, { cookie: cyCookie })).status).toBe(200);
	});

	it('pins DNS per hop (never resolves a second time mid-request) and refuses a DNS answer that changes to a private address on redirect', async () => {
		let lookups = 0;
		const answers: AvatarLookupAddress[][] = [
			[{ address: FIXTURE_PUBLIC_IP, family: 4 }],
			[{ address: '10.0.0.1', family: 4 }],
		];
		// Single hop: even though a second lookup would return 10.0.0.1, pinning keeps lookup count at 1.
		const pinned = await importRemoteAvatar('https://rebind.example/good.png', {
			timeoutMs: 1_000,
			lookup: async () => {
				lookups += 1;
				return answers.shift() ?? [{ address: '10.0.0.1', family: 4 }];
			},
			connect: fixtureConnect(fixture),
		});
		expect(pinned.ok).toBe(true);
		expect(lookups).toBe(1);

		// Redirect back to the host whose DNS now answers a private IP: refused before connect.
		fixture.reset();
		const rebindHopAnswers: AvatarLookupAddress[][] = [
			[{ address: FIXTURE_PUBLIC_IP, family: 4 }],
			[{ address: '127.0.0.1', family: 4 }],
		];
		const rebond = await importRemoteAvatar('https://rebind.example/redirect-rebind', {
			timeoutMs: 1_000,
			lookup: async () => rebindHopAnswers.shift() ?? [{ address: '127.0.0.1', family: 4 }],
			connect: fixtureConnect(fixture),
		});
		expect(rebond.ok).toBe(false);
		expect(fixture.requests).toEqual(['rebind.example/redirect-rebind']);
	});

	it('refuses a host that resolves inside a configured blocked prefix before any connection, naming no prefix (#5592)', async () => {
		const blockedPrefixes = ['2607:f8b0:4005:80b::/96'];
		// What a NAT64 resolver answers for the metadata service, 169.254.169.254.
		const translated: AvatarLookupAddress = { address: '2607:f8b0:4005:80b::a9fe:a9fe', family: 6 };
		const open: AvatarLookupAddress = { address: FIXTURE_PUBLIC_IP, family: 4 };
		const runtime = (config: { blockedPrefixes?: string[] }, answer: AvatarLookupAddress[]) =>
			createAvatarRuntime({
				basePath: '/api/auth',
				workspace: 'acme',
				config: {
					...config,
					importer: (url) =>
						importRemoteAvatar(url, {
							...config,
							timeoutMs: 1_000,
							lookup: async () => answer,
							connect: fixtureConnect(fixture),
						}),
				},
			});

		fixture.reset();
		// Refused whichever answer is blocked, since the connection may pick any of them.
		for (const answer of [[translated], [open, translated]]) {
			const refused = await runtime({ blockedPrefixes }, answer).importer(
				'https://avatars.example/good.png'
			);
			expect(refused.ok).toBe(false);
			// Keep the configured prefix out of the diagnostic too.
			if (!refused.ok) expect(refused.reason).not.toContain('2607:');
		}
		expect(fixture.requests).toEqual([]);

		// A name outside the prefix still imports.
		expect(
			await runtime({ blockedPrefixes }, [open]).importer('https://avatars.example/good.png')
		).toMatchObject({ ok: true, hash: HASH_ONE });
		expect(fixture.requests).toEqual(['avatars.example/good.png']);
		// With no prefix configured the same address passes the check and reaches the connection, which the fixture stops.
		await expect(
			runtime({}, [translated]).importer('https://avatars.example/good.png')
		).rejects.toThrow('Unexpected address passed to connect: 2607:f8b0:4005:80b::a9fe:a9fe');
	});

	it('imports OIDC picture on sign-in, refreshes when changed, keeps existing copy on failure, and respects user overrides (Q3)', async () => {
		/** Run a full OIDC sign-in round-trip against the local test OIDC provider. */
		const signInWithOidc = async (picture: string | undefined) => {
			oidc.as({
				sub: 'oidc-dana',
				email: 'dana@example.com',
				emailVerified: true,
				name: 'Dana Oidc',
				...(picture ? { picture } : {}),
			});
			const start = await call('/sign-in/social', {
				body: { provider: 'corp', callbackURL: `${ORIGIN}/`, errorCallbackURL: `${ORIGIN}/err` },
			});
			expect(start.status, JSON.stringify(start.body)).toBe(200);
			const authUrl = (start.body as { url: string }).url;
			const stateCookie = start.cookie;
			const authRes = await fetch(authUrl, { redirect: 'manual' });
			expect(authRes.status).toBe(302);
			const callbackUrl = authRes.headers.get('location') as string;
			const callbackPath = new URL(callbackUrl).pathname.slice('/api/auth'.length);
			const callbackSearch = new URL(callbackUrl).search;
			const finished = await call(`${callbackPath}${callbackSearch}`, { cookie: stateCookie });
			expect(finished.status).toBe(302);
			return finished.cookie;
		};

		// 1. First OIDC sign-in imports `good.png` and never stores the raw remote URL.
		fixture.reset();
		const session1 = await signInWithOidc('https://avatars.example/good.png');
		const who1 = (await call('/loam/whoami', { cookie: session1 })).body as {
			user: { id: string; image: string | null };
		};
		const danaId = who1.user.id;
		const path1 = avatarServedPath('/api/auth', danaId, HASH_ONE);
		expect(who1.user.image).toBe(path1);
		expect(fixture.requests).toEqual(['avatars.example/good.png']);

		// Add Dana as a workspace member so she can update/fetch avatars through member routes.
		database
			.prepare(
				'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)'
			)
			.run('mem_dana', provider.organizationId, danaId, 'member', Date.now());
		const served1 = await call(`/loam/avatar/${danaId}?v=${HASH_ONE}`, { cookie: session1 });
		expect(served1.status).toBe(200);
		expect(Buffer.from(served1.bytes).equals(PNG_ONE)).toBe(true);

		// 2. Second OIDC sign-in with the same picture URL skips refetching.
		fixture.reset();
		const session2 = await signInWithOidc('https://avatars.example/good.png');
		expect(fixture.requests).toEqual([]);
		expect(
			((await call('/loam/whoami', { cookie: session2 })).body as { user: { image: string } }).user
				.image
		).toBe(path1);

		// 3. Third OIDC sign-in with a new picture URL refreshes the stored copy.
		fixture.reset();
		const session3 = await signInWithOidc('https://avatars.example/good2.png');
		const path2 = avatarServedPath('/api/auth', danaId, HASH_TWO);
		expect(fixture.requests).toEqual(['avatars.example/good2.png']);
		expect(
			((await call('/loam/whoami', { cookie: session3 })).body as { user: { image: string } }).user
				.image
		).toBe(path2);

		// 4. OIDC sign-in with a broken/SVG picture still signs in and keeps the existing copy.
		fixture.reset();
		const session4 = await signInWithOidc('https://avatars.example/svg');
		expect(
			((await call('/loam/whoami', { cookie: session4 })).body as { user: { image: string } }).user
				.image
		).toBe(path2);

		// 5. User overrides their picture via `/update-user`; later OIDC sign-ins never replace it.
		const overridden = await call('/update-user', {
			cookie: session4,
			body: { image: 'https://avatars.example/good.png' },
		});
		expect(overridden.status).toBe(200);
		expect(
			((await call('/loam/whoami', { cookie: session4 })).body as { user: { image: string } }).user
				.image
		).toBe(path1);

		fixture.reset();
		const session5 = await signInWithOidc('https://avatars.example/good2.png');
		expect(fixture.requests).toEqual([]);
		expect(
			((await call('/loam/whoami', { cookie: session5 })).body as { user: { image: string } }).user
				.image
		).toBe(path1);
	});

	it('includes avatar metadata with sourceUrl in account export, deletes copy on member removal and account deletion', async () => {
		const beaCookie = await signIn('bea@example.com');
		const beaId = provider.people['bea@example.com'] as string;
		const cyCookie = await signIn('cy@example.com');
		const cyId = provider.people['cy@example.com'] as string;

		// Seed both copies inside this test so it is self-contained when run in isolation.
		expect(
			(
				await call('/update-user', {
					cookie: beaCookie,
					body: { image: 'https://avatars.example/good.png' },
				})
			).status
		).toBe(200);
		expect(
			(
				await call('/update-user', {
					cookie: cyCookie,
					body: { image: 'https://avatars.example/good2.png' },
				})
			).status
		).toBe(200);

		// Ensure Bea has a fresh passkey-marked session to run `/loam/account/export`.
		database.prepare('UPDATE session SET loamMethod = ? WHERE userId = ?').run('passkey', beaId);
		const exported = await call('/loam/account/export', { cookie: beaCookie, body: {} });
		expect(exported.status, JSON.stringify(exported.body)).toBe(200);
		expect(
			(exported.body as { provider: { account: { avatar: unknown } } }).provider.account.avatar
		).toMatchObject({
			path: avatarServedPath('/api/auth', beaId, HASH_ONE),
			sourceUrl: 'https://avatars.example/good.png',
			contentType: 'image/png',
			hash: HASH_ONE,
			bytes: PNG_ONE.length,
			managedBy: 'user',
		});

		// Member leave deletes Cy's stored avatar copy and clears `user.image`.
		const oluCookie = await signIn('olu@example.com');
		expect((await call(`/loam/avatar/${cyId}`, { cookie: oluCookie })).status).toBe(200);
		const left = await call('/loam/leave', { cookie: cyCookie, body: {} });
		expect(left.status, JSON.stringify(left.body)).toBe(200);
		expect(
			database.prepare('SELECT userId FROM loam_avatar WHERE userId = ?').get(cyId)
		).toBeUndefined();
		expect((await call(`/loam/avatar/${cyId}`, { cookie: oluCookie })).status).toBe(404);

		// Account delete deletes Bea's stored avatar copy too.
		const deleted = await call('/loam/account/delete', { cookie: beaCookie, body: {} });
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
		expect(
			database.prepare('SELECT userId FROM loam_avatar WHERE userId = ?').get(beaId)
		).toBeUndefined();
	});

	it('enforces per-person rate limiting and serializes concurrent imports per person', async () => {
		const rateDb = new DatabaseSync(':memory:');
		let active = 0;
		let peak = 0;
		let releaseFirst!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let holdFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			holdFirst = resolve;
		});
		let callCount = 0;

		try {
			const limited = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'w'.repeat(32),
				database: rateDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD }],
				methods: ['passkey', 'password'],
				send: async () => {},
				avatar: {
					rateLimit: { windowSeconds: 3600, max: 2 },
					importer: async (sourceUrl) => {
						callCount += 1;
						active += 1;
						peak = Math.max(peak, active);
						try {
							if (callCount === 1) {
								releaseFirst();
								await firstGate;
							}
							const bytes = callCount === 1 ? PNG_ONE : PNG_TWO;
							return {
								ok: true,
								sourceUrl,
								contentType: 'image/png',
								bytes,
								hash: avatarContentHash(bytes),
							};
						} finally {
							active -= 1;
						}
					},
				},
			});

			const req = async (path: string, cookie: string | undefined, body: unknown) => {
				const res = await limited.auth.handler(
					new Request(`${ORIGIN}/api/auth${path}`, {
						method: 'POST',
						headers: {
							origin: ORIGIN,
							'content-type': 'application/json',
							...(cookie ? { cookie } : {}),
						},
						body: JSON.stringify(body),
					})
				);
				return {
					status: res.status,
					headers: res.headers,
					body: (await res.json().catch(() => null)) as Record<string, unknown> | null,
					cookie: res.headers
						.getSetCookie()
						.map((line) => line.split(';')[0])
						.join('; '),
				};
			};

			const cookie = (
				await req('/sign-in/email', undefined, { email: 'olu@example.com', password: PASSWORD })
			).cookie;

			// Launch two concurrent avatar updates for the same person: strictly one runs at a time.
			const p1 = req('/update-user', cookie, { image: 'https://avatars.example/good.png' });
			await firstStarted;
			const p2 = req('/update-user', cookie, { image: 'https://avatars.example/good2.png' });
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(active).toBe(1);
			holdFirst();
			const [r1, r2] = await Promise.all([p1, p2]);
			expect([r1.status, r2.status]).toEqual([200, 200]);
			expect(peak).toBe(1);

			// Third change inside the 1-hour window is rate-limited (429 + x-retry-after).
			const r3 = await req('/update-user', cookie, { image: 'https://avatars.example/good.png' });
			expect(r3.status).toBe(429);
			expect(r3.body?.code).toBe('AVATAR_RATE_LIMITED');
			expect(r3.body?.message).toBe(
				`Too many avatar changes; try again in ${r3.headers.get('x-retry-after')} seconds`
			);
			expect(Number(r3.headers.get('x-retry-after'))).toBeGreaterThan(0);

			// Final `user.image` matches the stored `loam_avatar` row hash, and stale `?v=` returns 404 `no-store`.
			const oluId = limited.people['olu@example.com'] as string;
			const whoRes = await limited.auth.handler(
				new Request(`${ORIGIN}/api/auth/loam/whoami`, { headers: { cookie } })
			);
			const who = (await whoRes.json()) as { user: { image: string } };
			expect(who.user.image).toBe(avatarServedPath('/api/auth', oluId, HASH_TWO));
			const staleRes = await limited.auth.handler(
				new Request(`${ORIGIN}/api/auth/loam/avatar/${oluId}?v=${HASH_ONE}`, {
					headers: { cookie },
				})
			);
			expect(staleRes.status).toBe(404);
			expect(staleRes.headers.get('cache-control')).toBe('no-store');
		} finally {
			rateDb.close();
		}
	});

	it('sanitizes pre-existing raw remote URLs on reads, isolates OIDC callback errors, and validates blockedPrefixes eagerly', async () => {
		expect(() =>
			createAvatarRuntime({
				basePath: '/api/auth',
				workspace: 'acme',
				config: { blockedPrefixes: ['not-a-cidr'] },
			})
		).toThrow(/Invalid avatar blocked IPv6 prefix/);

		// Seed a raw remote URL directly in `user.image` (simulating a pre-#2774 upgraded DB):
		// `whoami`, `/get-session`, and `/loam/members` must all return `null`, never the raw URL.
		const oluCookie = await signIn('olu@example.com');
		const oluId = provider.people['olu@example.com'] as string;
		const savedRow = database.prepare('SELECT image FROM user WHERE id = ?').get(oluId) as {
			image: string | null;
		};
		database
			.prepare('UPDATE user SET image = ? WHERE id = ?')
			.run('https://tracker.example/pixel.png', oluId);
		try {
			const who = (await call('/loam/whoami', { cookie: oluCookie })).body as {
				user: { image: string | null };
			};
			expect(who.user.image).toBeNull();
			const session = (await call('/get-session', { cookie: oluCookie })).body as {
				user: { image: string | null };
			};
			expect(session.user.image).toBeNull();
			const members = (await call('/loam/members', { cookie: oluCookie })).body as {
				people: { id: string; image: string | null }[];
			};
			expect(members.people.find((p) => p.id === oluId)?.image).toBeNull();
			const signedIn = (
				await call('/sign-in/email', {
					body: { email: 'olu@example.com', password: PASSWORD },
				})
			).body as { user: { image: string | null } };
			expect(signedIn.user.image).toBeNull();
		} finally {
			database.prepare('UPDATE user SET image = ? WHERE id = ?').run(savedRow.image, oluId);
		}

		// A throwing importer during OIDC sign-in never fails the callback.
		const throwDb = new DatabaseSync(':memory:');
		try {
			const throwing = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'z'.repeat(32),
				database: throwDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				methods: ['passkey', 'password', 'oidc:idp'],
				people: [{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD }],
				send: async () => {},
				oidc: [
					{
						id: 'idp',
						clientId: oidc.clientId,
						clientSecret: oidc.clientSecret,
						discoveryUrl: oidc.discoveryUrl,
					},
				],
				avatar: {
					importer: async () => {
						throw new Error('simulated transport crash');
					},
				},
			});
			oidc.as({
				sub: 'sub-throw',
				email: 'throw@example.com',
				emailVerified: true,
				name: 'Throw Test',
				picture: 'https://avatars.example/good.png',
			});
			const start = await throwing.auth.handler(
				new Request(`${ORIGIN}/api/auth/sign-in/social`, {
					method: 'POST',
					headers: { origin: ORIGIN, 'content-type': 'application/json' },
					body: JSON.stringify({
						provider: 'idp',
						callbackURL: `${ORIGIN}/`,
						errorCallbackURL: `${ORIGIN}/err`,
					}),
				})
			);
			const { url: authUrl } = (await start.json()) as { url: string };
			const stateCookie = start.headers
				.getSetCookie()
				.map((line) => line.split(';')[0])
				.join('; ');
			const authorize = await fetch(authUrl, { redirect: 'manual' });
			const callbackUrl = authorize.headers.get('location') as string;
			const cb = await throwing.auth.handler(
				new Request(callbackUrl, { headers: { cookie: stateCookie } })
			);
			expect(cb.status).toBe(302);
			expect(cb.headers.get('location')).toBe(`${ORIGIN}/`);
		} finally {
			throwDb.close();
		}
	});
});
