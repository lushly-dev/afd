/**
 * Account deletion and data export at a real Better Auth provider (phase 3 specification, 5.4, 11; D184, #2771):
 *
 * - `POST /loam/account/export`: requires a fresh passkey session (or fresh session with no passkey), returns provider
 *   metadata + optional hosted server slice, and leaks zero secrets (no password hashes, session tokens, OAuth tokens,
 *   passkey public keys, client secrets, or IP addresses).
 * - `POST /loam/account/delete`: requires a fresh passkey session, refuses a sole owner with `MEMBER_LAST_OWNER`
 *   (including under concurrent two-owner self-deletion), removes every provider row belonging to the person across all
 *   Better Auth and Loam tables, clears the session cookie, and invokes `onAccountDeleted` (or `onMemberRemoved`).
 */

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountDeletedV1, ServerAccountExportSliceV1 } from './account-lifecycle.js';
import type { MemberRemovedV1 } from './hooks.js';
import { createTestProvider } from './testing/provider.js';

const ORIGIN = 'https://acme.example';
const PASSWORD = 'correct horse battery staple';
const database = new DatabaseSync(':memory:');
const deletedEvents: AccountDeletedV1[] = [];
const exportCalls: string[] = [];
let failDeleteHook = false;
let provider: Awaited<ReturnType<typeof createTestProvider>>;

const SERVER_SLICE: ServerAccountExportSliceV1 = {
	personal: {
		personas: [{ id: 'per_srv', name: 'Reviewer' }],
		settings: [{ id: 'loam.settings~srv', value: { density: 'compact' } }],
		notifications: [{ id: 'sntf_1', title: 'Server notice' }],
		copilot: { sessions: [], turns: [], delegations: [], suggestions: [] },
	},
	journal: [{ seq: 1, command: 'project-list', timestamp: '2026-12-01T00:00:00.000Z' }],
};

beforeAll(async () => {
	provider = await createTestProvider({
		baseURL: `${ORIGIN}/api/auth`,
		secret: 'z'.repeat(32),
		database,
		workspace: 'acme',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@example.com', name: 'Bea', role: 'member', password: PASSWORD },
			{ email: 'cy@example.com', name: 'Cy', role: 'member', password: PASSWORD },
			{ email: 'dee@example.com', name: 'Dee', role: null, password: PASSWORD },
			{ email: 'eve@example.com', name: 'Eve', role: 'member', password: PASSWORD },
		],
		methods: ['passkey', 'password'],
		send: async () => {},
		onAccountDeleted: async (event) => {
			deletedEvents.push(event);
			if (failDeleteHook) throw new Error('server kernel unavailable');
		},
		onAccountExport: async (userId) => {
			exportCalls.push(userId);
			return SERVER_SLICE;
		},
	});
});
afterAll(() => database.close());
beforeEach(() => {
	deletedEvents.length = 0;
	exportCalls.length = 0;
	failDeleteHook = false;
});

interface Answer {
	status: number;
	body: Record<string, unknown> | null;
	cookie: string;
	setCookie: string[];
}

async function call(
	path: string,
	options: { cookie?: string; body?: unknown; agent?: string } = {}
): Promise<Answer> {
	const response = await provider.auth.handler(
		new Request(`${ORIGIN}/api/auth${path}`, {
			method: options.body === undefined ? 'GET' : 'POST',
			headers: {
				origin: ORIGIN,
				...(options.agent ? { 'user-agent': options.agent } : {}),
				...(options.cookie ? { cookie: options.cookie } : {}),
				...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
			},
			...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
		})
	);
	const text = await response.text();
	const setCookie = response.headers.getSetCookie();
	const cookie = setCookie.map((line) => line.split(';')[0]).join('; ');
	const json = response.headers.get('content-type')?.includes('json');
	return {
		status: response.status,
		body: text && json ? JSON.parse(text) : null,
		cookie,
		setCookie,
	};
}

async function signIn(email: string, agent?: string): Promise<string> {
	const signed = await call('/sign-in/email', {
		body: { email, password: PASSWORD },
		...(agent ? { agent } : {}),
	});
	expect(signed.status, JSON.stringify(signed.body)).toBe(200);
	return signed.cookie;
}

function sessionRowOf(cookie: string): { id: string; token: string; loamMethod: string | null } {
	const token =
		decodeURIComponent(/session_token=([^;]+)/.exec(cookie)?.[1] ?? '').split('.')[0] ?? '';
	return database
		.prepare('SELECT id, token, loamMethod FROM session WHERE token = ?')
		.get(token) as {
		id: string;
		token: string;
		loamMethod: string | null;
	};
}

function ageSession(cookie: string, seconds = 360): void {
	const { id } = sessionRowOf(cookie);
	database
		.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
		.run(new Date(Date.now() - seconds * 1_000).toISOString(), id);
}

function markPasskeySession(cookie: string): void {
	const { id } = sessionRowOf(cookie);
	database.prepare('UPDATE session SET loamMethod = ? WHERE id = ?').run('passkey', id);
}

function holdPasskey(userId: string, publicKey = 'SECRET_PASSKEY_PUBKEY_BASE64'): string {
	const id = randomUUID();
	database
		.prepare(
			'INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt) VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?)'
		)
		.run(
			id,
			'Work Laptop',
			publicKey,
			userId,
			randomUUID(),
			'multiDevice',
			'internal',
			new Date().toISOString()
		);
	return id;
}

const count = (sql: string, value: string): number =>
	(database.prepare(sql).get(value) as { n: number }).n;

describe('D184: account export (POST /loam/account/export)', () => {
	it('refuses unauthenticated callers, stale sessions, and password sessions for passkey holders', async () => {
		expect((await call('/loam/account/export', { body: {} })).status).toBe(401);

		const beaCookie = await signIn('bea@example.com');
		ageSession(beaCookie, 360);
		const stale = await call('/loam/account/export', { cookie: beaCookie, body: {} });
		expect(stale.status).toBe(401);
		expect(stale.body).toMatchObject({ code: 'REAUTH_REQUIRED' });

		const freshPassword = await signIn('bea@example.com');
		holdPasskey(provider.people['bea@example.com'] as string);
		const nonPasskey = await call('/loam/account/export', { cookie: freshPassword, body: {} });
		expect(nonPasskey.status).toBe(401);
		expect(nonPasskey.body).toMatchObject({ code: 'REAUTH_REQUIRED' });
		expect(exportCalls).toEqual([]);
	});

	it('exports provider metadata + hosted server slice with zero secrets, tokens, keys or IPs', async () => {
		const beaId = provider.people['bea@example.com'] as string;
		const cookie = await signIn(
			'bea@example.com',
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/150.0.0.0 Safari/537.36'
		);
		markPasskeySession(cookie);
		const { id: sessId, token: sessToken } = sessionRowOf(cookie);
		database.prepare('UPDATE session SET ipAddress = ? WHERE id = ?').run('198.51.100.42', sessId);

		const authCtx = (await provider.auth.$context) as {
			adapter: {
				create: (q: { model: string; data: Record<string, unknown> }) => Promise<unknown>;
			};
		};
		const nowDate = new Date();
		const laterDate = new Date(Date.now() + 60_000);
		await authCtx.adapter.create({
			model: 'oauthClient',
			data: {
				id: 'oc_bea',
				clientId: 'https://agent.example/meta.json',
				clientSecret: 'SUPER_SECRET_OAUTH_CLIENT_SECRET',
				name: 'Agent Client',
				redirectUris: JSON.stringify(['http://127.0.0.1:9/cb']),
				userId: beaId,
				createdAt: nowDate,
				updatedAt: nowDate,
			},
		});
		await authCtx.adapter.create({
			model: 'oauthRefreshToken',
			data: {
				id: 'ort_bea',
				token: 'SECRET_REFRESH_TOKEN_VALUE',
				clientId: 'https://agent.example/meta.json',
				userId: beaId,
				scopes: JSON.stringify(['openid']),
				expiresAt: laterDate,
				createdAt: nowDate,
			},
		});
		await authCtx.adapter.create({
			model: 'oauthAccessToken',
			data: {
				id: 'oat_bea',
				token: 'SECRET_ACCESS_TOKEN_VALUE',
				clientId: 'https://agent.example/meta.json',
				userId: beaId,
				scopes: JSON.stringify(['openid']),
				expiresAt: laterDate,
				createdAt: nowDate,
			},
		});
		await authCtx.adapter.create({
			model: 'loamConnectedAgent',
			data: {
				agentId: 'agt_bea12345678901234567',
				workspace: 'acme',
				sponsor: beaId,
				installedBy: beaId,
				clientId: 'https://agent.example/meta.json',
				clientHost: 'agent.example',
				name: 'Bea Assistant',
				scopes: 'openid',
				access: JSON.stringify({ workspace: true, projects: 'sponsor' }),
				status: 'active',
				createdAt: nowDate,
				updatedAt: nowDate,
				updatedBy: beaId,
			},
		});

		const answer = await call('/loam/account/export', { cookie, body: {} });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(exportCalls).toEqual([beaId]);

		const body = answer.body as {
			provider: {
				account: { id: string; email: string; name: string };
				passkeys: Array<{ id: string; name: string | null }>;
				sessions: Array<{ handle: string; current: boolean; device: string | null }>;
				connectedAgents: Array<{ agent: string; name: string; clientHost: string }>;
			};
			server: ServerAccountExportSliceV1;
		};
		expect(body.provider.account).toMatchObject({
			id: beaId,
			email: 'bea@example.com',
			name: 'Bea',
		});
		expect(body.provider.passkeys.length).toBeGreaterThanOrEqual(1);
		expect(body.provider.sessions.some((s) => s.current)).toBe(true);
		expect(body.provider.connectedAgents).toEqual([
			expect.objectContaining({
				agent: 'agt_bea12345678901234567',
				name: 'Bea Assistant',
				clientHost: 'agent.example',
			}),
		]);
		expect(body.server).toEqual(SERVER_SLICE);

		// Strict no-secret assertion across the serialized export.
		const serialized = JSON.stringify(body);
		const accountRow = database
			.prepare('SELECT password FROM account WHERE userId = ?')
			.get(beaId) as { password: string | null };
		expect(serialized).not.toContain(PASSWORD);
		if (accountRow.password) expect(serialized).not.toContain(accountRow.password);
		expect(serialized).not.toContain(sessToken);
		expect(serialized).not.toContain('SECRET_PASSKEY_PUBKEY_BASE64');
		expect(serialized).not.toContain('SUPER_SECRET_OAUTH_CLIENT_SECRET');
		expect(serialized).not.toContain('SECRET_REFRESH_TOKEN_VALUE');
		expect(serialized).not.toContain('SECRET_ACCESS_TOKEN_VALUE');
		expect(serialized).not.toContain('198.51.100.42');
		expect(serialized).not.toContain('olu@example.com');
	});
});

describe('D184: account deletion (POST /loam/account/delete)', () => {
	it('refuses unauthenticated, stale, and non-passkey callers without touching the database', async () => {
		const cyId = provider.people['cy@example.com'] as string;
		expect((await call('/loam/account/delete', { body: {} })).status).toBe(401);

		const staleCookie = await signIn('cy@example.com');
		ageSession(staleCookie, 360);
		expect(await call('/loam/account/delete', { cookie: staleCookie, body: {} })).toMatchObject({
			status: 401,
			body: { code: 'REAUTH_REQUIRED' },
		});

		const pwCookie = await signIn('cy@example.com');
		holdPasskey(cyId);
		expect(await call('/loam/account/delete', { cookie: pwCookie, body: {} })).toMatchObject({
			status: 401,
			body: { code: 'REAUTH_REQUIRED' },
		});

		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', cyId)).toBe(1);
		expect(deletedEvents).toEqual([]);
	});

	it('refuses a sole workspace owner with MEMBER_LAST_OWNER and leaves all rows intact', async () => {
		const oluId = provider.people['olu@example.com'] as string;
		const cookie = await signIn('olu@example.com');
		const answer = await call('/loam/account/delete', { cookie, body: {} });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ code: 'MEMBER_LAST_OWNER' });
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', oluId)).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM member WHERE userId = ?', oluId)).toBe(1);
		expect(deletedEvents).toEqual([]);
	});

	it('deletes every provider row for the member, clears cookie, leaves other users intact, and runs onAccountDeleted once', async () => {
		const beaId = provider.people['bea@example.com'] as string;
		const oluId = provider.people['olu@example.com'] as string;
		const cookie = await signIn('bea@example.com');
		markPasskeySession(cookie);

		// Seed remaining Loam & Better Auth tables for Bea: invitation (sent + received), loamJoin, recovery, mark, verification, consent.
		const authCtx = (await provider.auth.$context) as {
			adapter: {
				create: <T = { id: string }>(q: {
					model: string;
					data: Record<string, unknown>;
				}) => Promise<T>;
			};
		};
		const nowDate = new Date();
		const laterDate = new Date(Date.now() + 3600_000);
		const sentInv = await authCtx.adapter.create({
			model: 'invitation',
			data: {
				organizationId: provider.organizationId,
				email: 'guest@example.com',
				role: 'member',
				status: 'pending',
				expiresAt: laterDate,
				createdAt: nowDate,
				inviterId: beaId,
			},
		});
		const recvInv = await authCtx.adapter.create({
			model: 'invitation',
			data: {
				organizationId: provider.organizationId,
				email: 'bea@example.com',
				role: 'member',
				status: 'pending',
				expiresAt: laterDate,
				createdAt: nowDate,
				inviterId: oluId,
			},
		});
		await authCtx.adapter.create({
			model: 'loamJoin',
			data: {
				tokenHash: 'hash_sent',
				invitation: sentInv.id,
				organizationId: provider.organizationId,
				email: 'guest@example.com',
				role: 'member',
				pendingUserId: 'pending_guest',
				expiresAt: laterDate,
			},
		});
		await authCtx.adapter.create({
			model: 'loamJoin',
			data: {
				tokenHash: 'hash_recv',
				invitation: recvInv.id,
				organizationId: provider.organizationId,
				email: 'bea@example.com',
				role: 'member',
				pendingUserId: beaId,
				expiresAt: laterDate,
			},
		});
		await authCtx.adapter.create({
			model: 'loamRecovery',
			data: {
				tokenHash: 'hash_rec',
				userId: beaId,
				createdAt: nowDate,
				expiresAt: laterDate,
			},
		});
		await authCtx.adapter.create({
			model: 'loamRecoveryMark',
			data: {
				sessionHash: 'hash_sess_mark',
				userId: beaId,
				until: laterDate,
			},
		});
		await authCtx.adapter.create({
			model: 'verification',
			data: {
				identifier: 'bea@example.com',
				value: 'tok',
				expiresAt: laterDate,
				createdAt: nowDate,
				updatedAt: nowDate,
			},
		});
		await authCtx.adapter.create({
			model: 'oauthConsent',
			data: {
				clientId: 'https://agent.example/meta.json',
				userId: beaId,
				scopes: JSON.stringify(['openid']),
				createdAt: nowDate,
				updatedAt: nowDate,
			},
		});

		const answer = await call('/loam/account/delete', { cookie, body: {} });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toEqual({ deleted: true, userId: beaId });
		expect(answer.setCookie.some((c) => /Max-Age=0/i.test(c))).toBe(true);

		// Every provider table has zero rows for Bea.
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM session WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM passkey WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM account WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM member WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM oauthConsent WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM oauthAccessToken WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM oauthClient WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_connected_agent WHERE sponsor = ?', beaId)).toBe(
			0
		);
		expect(count('SELECT COUNT(*) AS n FROM loam_join WHERE email = ?', 'bea@example.com')).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_join WHERE invitation = ?', sentInv.id)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM invitation WHERE email = ?', 'bea@example.com')).toBe(
			0
		);
		expect(count('SELECT COUNT(*) AS n FROM invitation WHERE inviterId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_recovery WHERE userId = ?', beaId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_recovery_mark WHERE userId = ?', beaId)).toBe(0);
		expect(
			count('SELECT COUNT(*) AS n FROM verification WHERE identifier = ?', 'bea@example.com')
		).toBe(0);

		// Other users remain intact.
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', oluId)).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM member WHERE userId = ?', oluId)).toBe(1);

		// Hook invoked once; old session cookie is now signed out.
		expect(deletedEvents).toEqual([
			{ organizationId: provider.organizationId, userId: beaId, wasMember: true },
		]);
		expect((await call('/get-session', { cookie })).body).toBeNull();
	});

	it('allows a non-member to delete their account with wasMember: false, and persists pending cleanup on hook failure (503 + drain)', async () => {
		const deeId = provider.people['dee@example.com'] as string;
		const deeCookie = await signIn('dee@example.com');
		const deeAnswer = await call('/loam/account/delete', { cookie: deeCookie, body: {} });
		expect(deeAnswer.status).toBe(200);
		expect(deletedEvents).toEqual([
			{ organizationId: provider.organizationId, userId: deeId, wasMember: false },
		]);
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', deeId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_account_cleanup WHERE userId = ?', deeId)).toBe(0);

		// When the host cleanup hook fails, the provider account is deleted, a durable cleanup row stays in
		// loam_account_cleanup, and the endpoint returns 503 ACCOUNT_CLEANUP_PENDING rather than false 200.
		failDeleteHook = true;
		const eveId = provider.people['eve@example.com'] as string;
		const eveCookie = await signIn('eve@example.com');
		const eveAnswer = await call('/loam/account/delete', { cookie: eveCookie, body: {} });
		expect(eveAnswer.status).toBe(503);
		expect(eveAnswer.body).toMatchObject({ code: 'ACCOUNT_CLEANUP_PENDING' });
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', eveId)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM loam_account_cleanup WHERE userId = ?', eveId)).toBe(1);

		// Once the host recovers, drainPendingAccountCleanups retries the cleanup and clears the durable row.
		deletedEvents.length = 0;
		failDeleteHook = false;
		const authCtx = await provider.auth.$context;
		const { drainPendingAccountCleanups } = await import('./account-lifecycle.js');
		const drained = await drainPendingAccountCleanups(authCtx.adapter as never, {
			onAccountDeleted: async (event) => {
				deletedEvents.push(event);
			},
		});
		expect(drained).toEqual({ drained: 1, failed: 0 });
		expect(deletedEvents).toEqual([
			{ organizationId: provider.organizationId, userId: eveId, wasMember: true },
		]);
		expect(count('SELECT COUNT(*) AS n FROM loam_account_cleanup WHERE userId = ?', eveId)).toBe(0);
	});

	it('refuses agt_ sessions with 401 AGENT_CANNOT_SIGN_IN on export and delete (#5)', async () => {
		const authCtx = await provider.auth.$context;
		const nowDate = new Date();
		const agentUserId = 'agt_00000000000000000001';
		database
			.prepare(
				'INSERT INTO user (id, email, name, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)'
			)
			.run(
				agentUserId,
				'agent-guard@example.com',
				'Agent Guard',
				nowDate.toISOString(),
				nowDate.toISOString()
			);
		await authCtx.adapter.create({
			model: 'account',
			data: {
				userId: agentUserId,
				accountId: agentUserId,
				providerId: 'credential',
				password: await authCtx.password.hash(PASSWORD),
				createdAt: nowDate,
				updatedAt: nowDate,
			},
		});
		const agentCookie = await signIn('agent-guard@example.com');
		const expRes = await call('/loam/account/export', { cookie: agentCookie, body: {} });
		expect(expRes.status).toBe(401);
		expect(expRes.body).toMatchObject({ code: 'AGENT_CANNOT_SIGN_IN' });

		const delRes = await call('/loam/account/delete', { cookie: agentCookie, body: {} });
		expect(delRes.status).toBe(401);
		expect(delRes.body).toMatchObject({ code: 'AGENT_CANNOT_SIGN_IN' });
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', agentUserId)).toBe(1);
	});

	it('rejects cross-tab session mismatches with 409 SESSION_CHANGED before exporting or deleting (#11)', async () => {
		const cyId = provider.people['cy@example.com'] as string;
		const oluId = provider.people['olu@example.com'] as string;
		const cyCookie = await signIn('cy@example.com');

		const expMismatch = await call('/loam/account/export', {
			cookie: cyCookie,
			body: { expectedPerson: oluId },
		});
		expect(expMismatch.status).toBe(409);
		expect(expMismatch.body).toMatchObject({ code: 'SESSION_CHANGED' });

		const delMismatch = await call('/loam/account/delete', {
			cookie: cyCookie,
			body: { expectedPerson: oluId },
		});
		expect(delMismatch.status).toBe(409);
		expect(delMismatch.body).toMatchObject({ code: 'SESSION_CHANGED' });
		expect(count('SELECT COUNT(*) AS n FROM user WHERE id = ?', cyId)).toBe(1);
	});

	it('removes passkey registration and OAuth authorization-code verification rows on delete (#16)', async () => {
		const verDb = new DatabaseSync(':memory:');
		try {
			const verProvider = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'v'.repeat(32),
				database: verDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
					{ email: 'bea@example.com', name: 'Bea', role: 'member', password: PASSWORD },
				],
				methods: ['passkey', 'password'],
				send: async () => {},
			});
			const beaId = verProvider.people['bea@example.com'] as string;
			const oluId = verProvider.people['olu@example.com'] as string;
			const authCtx = await verProvider.auth.$context;
			const nowDate = new Date();
			const expiresAt = new Date(Date.now() + 600_000);
			// Passkey registration challenge format: random identifier, value JSON holds userData.id.
			await authCtx.adapter.create({
				model: 'verification',
				data: {
					identifier: 'pk-challenge-random-token',
					value: JSON.stringify({
						type: 'registration',
						challenge: 'abc',
						userData: { id: beaId, email: 'bea@example.com' },
					}),
					expiresAt,
					createdAt: nowDate,
					updatedAt: nowDate,
				},
			});
			// OAuth authorization code format: hashed identifier, value JSON holds userId.
			await authCtx.adapter.create({
				model: 'verification',
				data: {
					identifier: 'oauth-hashed-code-bea',
					value: JSON.stringify({ type: 'authorization_code', userId: beaId, clientId: 'c1' }),
					expiresAt,
					createdAt: nowDate,
					updatedAt: nowDate,
				},
			});
			// Another user's verification row must survive.
			await authCtx.adapter.create({
				model: 'verification',
				data: {
					identifier: 'oauth-hashed-code-olu',
					value: JSON.stringify({ type: 'authorization_code', userId: oluId, clientId: 'c1' }),
					expiresAt,
					createdAt: nowDate,
					updatedAt: nowDate,
				},
			});

			const loginRes = await verProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/sign-in/email`, {
					method: 'POST',
					headers: { origin: ORIGIN, 'content-type': 'application/json' },
					body: JSON.stringify({ email: 'bea@example.com', password: PASSWORD }),
				})
			);
			const cookie = loginRes.headers
				.getSetCookie()
				.map((l) => l.split(';')[0])
				.join('; ');
			const delRes = await verProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/loam/account/delete`, {
					method: 'POST',
					headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
					body: '{}',
				})
			);
			expect(delRes.status).toBe(200);
			const remaining = verDb.prepare('SELECT identifier FROM verification').all() as Array<{
				identifier: string;
			}>;
			expect(remaining.map((r) => r.identifier)).toEqual(['oauth-hashed-code-olu']);
		} finally {
			verDb.close();
		}
	});

	it('paginates >100 members and >100 sent invitations on delete (#1)', async () => {
		const bigDb = new DatabaseSync(':memory:');
		try {
			const bigProvider = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'p'.repeat(32),
				database: bigDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'owner-a@example.com', name: 'Owner A', role: 'owner', password: PASSWORD },
				],
				methods: ['passkey', 'password'],
				send: async () => {},
			});
			const ownerAId = bigProvider.people['owner-a@example.com'] as string;
			const nowDate = new Date();
			const future = new Date(Date.now() + 86_400_000);

			// Seed 105 filler members so the 2nd owner falls past Better Auth's default 100-row findMany cap.
			for (let i = 0; i < 105; i++) {
				const uid = `u_fill_${String(i).padStart(3, '0')}`;
				bigDb
					.prepare(
						'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)'
					)
					.run(
						uid,
						`Filler ${i}`,
						`fill${i}@example.com`,
						nowDate.toISOString(),
						nowDate.toISOString()
					);
				bigDb
					.prepare(
						'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)'
					)
					.run(
						`m_fill_${String(i).padStart(3, '0')}`,
						bigProvider.organizationId,
						uid,
						'member',
						nowDate.toISOString()
					);
			}
			const ownerBId = 'z_owner_b';
			bigDb
				.prepare(
					'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)'
				)
				.run(
					ownerBId,
					'Owner B',
					'owner-b@example.com',
					nowDate.toISOString(),
					nowDate.toISOString()
				);
			bigDb
				.prepare(
					'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)'
				)
				.run(
					'z_member_owner_b',
					bigProvider.organizationId,
					ownerBId,
					'owner',
					nowDate.toISOString()
				);

			// Seed 105 sent invitations + matching loam_join rows from Owner A.
			for (let i = 0; i < 105; i++) {
				const invId = `inv_${String(i).padStart(3, '0')}`;
				bigDb
					.prepare(
						'INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
					)
					.run(
						invId,
						bigProvider.organizationId,
						`invitee${i}@example.com`,
						'member',
						'pending',
						future.toISOString(),
						ownerAId,
						nowDate.toISOString()
					);
				bigDb
					.prepare(
						'INSERT INTO loam_join (id, invitation, organizationId, email, role, tokenHash, pendingUserId, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
					)
					.run(
						`lj_${String(i).padStart(3, '0')}`,
						invId,
						bigProvider.organizationId,
						`invitee${i}@example.com`,
						'member',
						`hash_${i}`,
						`pending_${i}`,
						future.toISOString()
					);
			}

			// Another person's join whose id begins "LJ", as the provider's own bootstrap join's random id
			// can (#4383): the delete leaves it, and the count below must not take it for a seeded row.
			bigDb
				.prepare(
					'INSERT INTO loam_join (id, invitation, organizationId, email, role, tokenHash, pendingUserId, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
				)
				.run(
					'LJx9decoyNotSeeded',
					'inv_decoy_other',
					bigProvider.organizationId,
					'someone-else@example.com',
					'member',
					'hash_decoy',
					'pending_decoy',
					future.toISOString()
				);

			const loginRes = await bigProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/sign-in/email`, {
					method: 'POST',
					headers: { origin: ORIGIN, 'content-type': 'application/json' },
					body: JSON.stringify({ email: 'owner-a@example.com', password: PASSWORD }),
				})
			);
			const cookie = loginRes.headers
				.getSetCookie()
				.map((l) => l.split(';')[0])
				.join('; ');

			const delRes = await bigProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/loam/account/delete`, {
					method: 'POST',
					headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
					body: '{}',
				})
			);
			expect(delRes.status, await delRes.clone().text()).toBe(200);
			// GLOB, not LIKE: LIKE ignores case and reads `_` as any character, so the provider's own
			// bootstrap join, whose random id begins with "lj" in any case about once in 960 runs,
			// would count as a seeded row left behind (#4383).
			const leftoverJoins = (
				bigDb.prepare("SELECT COUNT(*) AS n FROM loam_join WHERE id GLOB 'lj_*'").get() as {
					n: number;
				}
			).n;
			expect(leftoverJoins).toBe(0);
			expect(
				bigDb.prepare("SELECT id FROM loam_join WHERE id = 'LJx9decoyNotSeeded'").get()
			).toBeDefined();
		} finally {
			bigDb.close();
		}
	});

	it('DB-filters and paginates >100 expired and >100 live sessions on export (#7)', async () => {
		const sesDb = new DatabaseSync(':memory:');
		try {
			const sesProvider = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 's'.repeat(32),
				database: sesDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'many-sessions@example.com', name: 'Many', role: 'owner', password: PASSWORD },
				],
				methods: ['passkey', 'password'],
				send: async () => {},
			});
			const userId = sesProvider.people['many-sessions@example.com'] as string;
			const nowDate = new Date();
			const future = new Date(Date.now() + 86_400_000);
			const past = new Date(Date.now() - 86_400_000);

			for (let i = 0; i < 105; i++) {
				sesDb
					.prepare(
						'INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
					)
					.run(
						`a_exp_${String(i).padStart(3, '0')}`,
						`tok_exp_${i}`,
						userId,
						past.toISOString(),
						nowDate.toISOString(),
						nowDate.toISOString()
					);
				sesDb
					.prepare(
						'INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
					)
					.run(
						`z_live_${String(i).padStart(3, '0')}`,
						`tok_live_${i}`,
						userId,
						future.toISOString(),
						nowDate.toISOString(),
						nowDate.toISOString()
					);
			}

			const loginRes = await sesProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/sign-in/email`, {
					method: 'POST',
					headers: { origin: ORIGIN, 'content-type': 'application/json' },
					body: JSON.stringify({ email: 'many-sessions@example.com', password: PASSWORD }),
				})
			);
			const cookie = loginRes.headers
				.getSetCookie()
				.map((l) => l.split(';')[0])
				.join('; ');

			const expRes = await sesProvider.auth.handler(
				new Request(`${ORIGIN}/api/auth/loam/account/export`, {
					method: 'POST',
					headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
					body: '{}',
				})
			);
			expect(expRes.status).toBe(200);
			const expBody = (await expRes.json()) as { provider: { sessions: unknown[] } };
			expect(expBody.provider.sessions).toHaveLength(106);
		} finally {
			sesDb.close();
		}
	});

	it('serializes concurrent owner deletions even when the DB adapter runs transactions concurrently (#17)', async () => {
		const concDb = new DatabaseSync(':memory:');
		try {
			const concProvider = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'c'.repeat(32),
				database: concDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'co1@example.com', name: 'Co1', role: 'owner', password: PASSWORD },
					{ email: 'co2@example.com', name: 'Co2', role: 'owner', password: PASSWORD },
				],
				methods: ['passkey', 'password'],
				send: async () => {},
			});
			const authCtx = await concProvider.auth.$context;
			const rawAdapter = authCtx.adapter as unknown as {
				transaction: <R>(run: (trx: unknown) => Promise<R>) => Promise<R>;
				findMany: (q: { model: string }) => Promise<unknown[]>;
			};
			// Simulate a concurrent non-SQLite adapter (e.g. Postgres Read Committed) where two transactions
			// overlap asynchronously across awaits rather than serializing at the DB lock.
			rawAdapter.transaction = async <R>(run: (trx: unknown) => Promise<R>): Promise<R> => {
				const asyncTrx = new Proxy(rawAdapter as object, {
					get(target, prop, receiver) {
						const value = Reflect.get(target, prop, receiver);
						if (prop === 'findMany' && typeof value === 'function') {
							return async (query: { model: string }) => {
								const rows = await value.call(target, query);
								if (query.model === 'member') {
									await new Promise((resolve) => setTimeout(resolve, 25));
								}
								return rows;
							};
						}
						return typeof value === 'function' ? value.bind(target) : value;
					},
				});
				return run(asyncTrx);
			};

			const post = async (path: string, cookie?: string, body: unknown = {}) => {
				const res = await concProvider.auth.handler(
					new Request(`${ORIGIN}/api/auth${path}`, {
						method: 'POST',
						headers: {
							origin: ORIGIN,
							...(cookie ? { cookie } : {}),
							'content-type': 'application/json',
						},
						body: JSON.stringify(body),
					})
				);
				const c = res.headers
					.getSetCookie()
					.map((l) => l.split(';')[0])
					.join('; ');
				return { status: res.status, body: await res.json().catch(() => null), cookie: c };
			};
			const c1 = (
				await post('/sign-in/email', undefined, { email: 'co1@example.com', password: PASSWORD })
			).cookie;
			const c2 = (
				await post('/sign-in/email', undefined, { email: 'co2@example.com', password: PASSWORD })
			).cookie;
			const [r1, r2] = await Promise.all([
				post('/loam/account/delete', c1),
				post('/loam/account/delete', c2),
			]);
			expect([r1.status, r2.status].sort()).toEqual([200, 400]);
			const refused = r1.status === 400 ? r1 : r2;
			expect(refused.body).toMatchObject({ code: 'MEMBER_LAST_OWNER' });
			const remainingOwners = (
				concDb.prepare("SELECT COUNT(*) AS n FROM member WHERE role LIKE '%owner%'").get() as {
					n: number;
				}
			).n;
			expect(remainingOwners).toBe(1);
		} finally {
			concDb.close();
		}
	});

	it('allows at most one owner to self-delete when two owners delete concurrently, and falls back to onMemberRemoved', async () => {
		const raceDb = new DatabaseSync(':memory:');
		const removedFallback: MemberRemovedV1[] = [];
		try {
			const raceProvider = await createTestProvider({
				baseURL: `${ORIGIN}/api/auth`,
				secret: 'r'.repeat(32),
				database: raceDb,
				workspace: 'acme',
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'owner1@example.com', name: 'One', role: 'owner', password: PASSWORD },
					{ email: 'owner2@example.com', name: 'Two', role: 'owner', password: PASSWORD },
				],
				methods: ['passkey', 'password'],
				send: async () => {},
				onMemberRemoved: async (event) => {
					removedFallback.push(event);
				},
			});
			const raceCall = async (path: string, cookie?: string, body?: unknown) => {
				const res = await raceProvider.auth.handler(
					new Request(`${ORIGIN}/api/auth${path}`, {
						method: body === undefined ? 'GET' : 'POST',
						headers: {
							origin: ORIGIN,
							...(cookie ? { cookie } : {}),
							...(body !== undefined ? { 'content-type': 'application/json' } : {}),
						},
						...(body !== undefined ? { body: JSON.stringify(body) } : {}),
					})
				);
				const text = await res.text();
				const c = res.headers
					.getSetCookie()
					.map((l) => l.split(';')[0])
					.join('; ');
				return { status: res.status, body: text ? JSON.parse(text) : null, cookie: c };
			};
			const c1 = (
				await raceCall('/sign-in/email', undefined, {
					email: 'owner1@example.com',
					password: PASSWORD,
				})
			).cookie;
			const c2 = (
				await raceCall('/sign-in/email', undefined, {
					email: 'owner2@example.com',
					password: PASSWORD,
				})
			).cookie;
			const [r1, r2] = await Promise.all([
				raceCall('/loam/account/delete', c1, {}),
				raceCall('/loam/account/delete', c2, {}),
			]);
			const statuses = [r1.status, r2.status].sort();
			expect(statuses).toEqual([200, 400]);
			const failed = r1.status === 400 ? r1 : r2;
			expect(failed.body).toMatchObject({ code: 'MEMBER_LAST_OWNER' });
			const remainingOwners = (
				raceDb.prepare("SELECT COUNT(*) AS n FROM member WHERE role LIKE '%owner%'").get() as {
					n: number;
				}
			).n;
			expect(remainingOwners).toBe(1);
			expect(removedFallback).toHaveLength(1);
		} finally {
			raceDb.close();
		}
	});
});
