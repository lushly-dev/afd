/**
 * Step 7's review, closed in step 9 (phase 3 specification, 7.2, 8.2 and 9.2): past a hundred rows. Better Auth's
 * adapter limits a read that names no limit, and a page here is 100 rows, so `/loam/members` reads the caller's own
 * row directly and its page with a count, and the connected agents are read page by page in a stable order. Against a
 * real Better Auth provider from `createLoamAuthOptions`, with the rows made through its own adapter.
 */

import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
	CONNECTED_AGENT_MODEL,
	type ConnectionAdapter,
	connectedAgentRows,
	connectionOf,
} from './connected-agents.js';
import type { LinkAdapter } from './enrolment.js';
import { RECOVERY_MODEL, RECOVERY_PER_HOUR, recoverPerson } from './recovery.js';
import { allRows, type PageReader } from './rows.js';
import { sessionHandle } from './sessions.js';
import type { TestPersonV1 } from './testing/index.js';
import { createTestProvider } from './testing/provider.js';
import { linkIn, TestBrowser } from './testing/requests.js';

const ORIGIN = 'https://acme.example';
const PASSWORD = 'correct horse battery staple';
const MANY = 150;
const database = new DatabaseSync(':memory:');
const sent: { to: string; text: string }[] = [];
let provider: Awaited<ReturnType<typeof createTestProvider>>;
let adapter: ConnectionAdapter & {
	create(input: { model: string; data: Record<string, unknown> }): Promise<unknown>;
};

beforeAll(async () => {
	provider = await createTestProvider({
		baseURL: `${ORIGIN}/api/auth`,
		secret: 'p'.repeat(32),
		database,
		workspace: 'acme',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
			// No members of the organization, so its members are counted without them.
			...['bea', 'cy', 'dee', 'eli', 'fay', 'gus', 'hal', 'ida', 'jo', 'kim', 'pat'].map(
				(name) => ({
					email: `${name}@example.com`,
					name,
					role: null,
					password: PASSWORD,
				})
			),
		],
		methods: ['passkey', 'password'],
		send: async (message) => void sent.push(message),
	});
	adapter = ((await provider.auth.$context) as unknown as { adapter: typeof adapter }).adapter;
	const organizationId = (
		database.prepare("SELECT id FROM organization WHERE slug = 'acme'").get() as { id: string }
	).id;
	// MANY people made before the two the reads look for, each a member, so both fall past the first hundred.
	const start = Date.now() - 10 * 60_000;
	for (let index = 0; index < MANY; index++) {
		const at = new Date(start + index * 1_000);
		const user = (await adapter.create({
			model: 'user',
			data: {
				name: `Person ${index}`,
				email: `person-${index}@example.com`,
				emailVerified: true,
				createdAt: at,
				updatedAt: at,
			},
		})) as { id: string };
		await adapter.create({
			model: 'member',
			data: { organizationId, userId: user.id, role: 'member', createdAt: at },
		});
	}
	// Olu, seeded first, is made a member again last: the newest row by insertion and by `createdAt`, so a read of
	// the first hundred rows in any order leaves him out, and only the direct read of his own row finds him.
	const olu = database
		.prepare(
			'SELECT member.id, member.userId FROM member JOIN user ON user.id = member.userId WHERE user.email = ?'
		)
		.get('olu@example.com') as { id: string; userId: string };
	database.prepare('DELETE FROM member WHERE id = ?').run(olu.id);
	await adapter.create({
		model: 'member',
		data: { organizationId, userId: olu.userId, role: 'owner', createdAt: new Date() },
	});
	const firstHundred = database
		.prepare('SELECT userId FROM member WHERE organizationId = ? LIMIT 100')
		.all(organizationId) as { userId: string }[];
	expect(firstHundred.some((row) => row.userId === olu.userId)).toBe(false);
});
afterAll(() => database.close());

const browser = () => new TestBrowser((request) => provider.auth.handler(request), ORIGIN);

async function as(email: string): Promise<TestBrowser> {
	const page = browser();
	expect((await page.signIn(email, PASSWORD)).status).toBe(200);
	return page;
}

describe("Step 7's follow-up: past a hundred members and connected agents", () => {
	it('/loam/members finds a caller who is the newest of more than a hundred, and pages every member with the total', async () => {
		const olu = await as('olu@example.com');
		const first = await olu.call('/loam/members?limit=200');
		expect(first.status).toBe(200);
		const answer = first.body as {
			people: { id: string; role: string; email?: string }[];
			total: number;
		};
		expect(answer.total).toBe(MANY + 1);
		expect(answer.people).toHaveLength(MANY + 1);
		// Olu, the last of them, is found and answered as an owner, with every email (D96).
		expect(answer.people.at(-1)).toMatchObject({ role: 'owner', email: 'olu@example.com' });
		expect(new Set(answer.people.map((person) => person.id)).size).toBe(MANY + 1);
		// Two pages of 100 hold each member once, in order.
		const one = (await olu.call('/loam/members?limit=100&offset=0')).body as typeof answer;
		const two = (await olu.call('/loam/members?limit=100&offset=100')).body as typeof answer;
		expect([...one.people, ...two.people].map((person) => person.id)).toEqual(
			answer.people.map((person) => person.id)
		);
	});

	it("the workspace's connected agents are read whole past a hundred, and one person's connection is found past them", async () => {
		const sponsor = (
			database.prepare('SELECT id FROM user WHERE email = ?').get('olu@example.com') as {
				id: string;
			}
		).id;
		const start = Date.now();
		for (let index = 0; index <= MANY; index++) {
			const at = new Date(start + index);
			await adapter.create({
				model: CONNECTED_AGENT_MODEL,
				data: {
					agentId: `agt_paging_${String(index).padStart(3, '0')}`,
					workspace: 'acme',
					name: `Client ${index}`,
					clientId: `client-${index}`,
					clientHost: 'an app registered by the deployer',
					sponsor: index === MANY ? sponsor : `someone-${index}`,
					installedBy: sponsor,
					access: JSON.stringify({ workspace: true, projects: 'sponsor' }),
					scopes: 'loam:read',
					status: 'active',
					createdAt: at,
					updatedAt: at,
					updatedBy: sponsor,
				},
			});
		}
		const rows = await connectedAgentRows(adapter, 'acme');
		expect(rows).toHaveLength(MANY + 1);
		// Each once, oldest first.
		const agents = rows.map((row) => row.agentId);
		expect(new Set(agents).size).toBe(MANY + 1);
		expect(agents).toEqual([...agents].sort());
		// A row past the first hundred by the adapter's own sort key, `id`: on the second page whatever the ids drawn.
		const late = database
			.prepare(
				'SELECT agentId, clientId, sponsor FROM loam_connected_agent ORDER BY id LIMIT 1 OFFSET 120'
			)
			.get() as { agentId: string; clientId: string; sponsor: string };
		expect(await connectionOf(adapter, 'acme', late.clientId, late.sponsor)).toMatchObject({
			agentId: late.agentId,
		});
	});
});

const idOf = (email: string) => provider.people[email] as string;
const sessionTokens = (email: string) =>
	(
		database.prepare('SELECT token FROM session WHERE userId = ?').all(idOf(email)) as {
			token: string;
		}[]
	).map((row) => row.token);

/** Session rows of a person's, made before any sign-in a test then makes. */
async function addSessions(email: string, count: number, lifeMs = 3_600_000): Promise<void> {
	const at = new Date(Date.now() - 60_000);
	const kind = lifeMs > 0 ? 'live' : 'expired';
	for (let index = 0; index < count; index++)
		await adapter.create({
			model: 'session',
			data: {
				userId: idOf(email),
				token: `${email}-${kind}-${index}`,
				createdAt: at,
				updatedAt: at,
				expiresAt: new Date(Date.now() + lifeMs),
				ipAddress: '',
				userAgent: '',
			},
		});
}

describe("a person's rows past a hundred", () => {
	it('/loam/sessions lists every live session, oldest first, with this one current', async () => {
		await addSessions('bea@example.com', MANY);
		const bea = await as('bea@example.com');
		const { sessions } = (await bea.call('/loam/sessions')).body as {
			sessions: { handle: string; current: boolean }[];
		};
		expect(new Set(sessions.map((row) => row.handle)).size).toBe(MANY + 1);
		expect(sessions.filter((row) => row.current)).toHaveLength(1);
		expect(sessions.at(-1)?.current).toBe(true);
	});

	it.each([
		['cy@example.com', 5],
		['dee@example.com', MANY],
	])("/loam/revoke-person 'all' ends every session of %s, with %i others", async (email, count) => {
		await addSessions(email, count);
		// An expired one goes too, and is not counted as revoked.
		await addSessions(email, 1, -1_000);
		const page = await as(email);
		const answer = await page.call('/loam/revoke-person', { body: { target: 'all' } });
		expect(answer.status).toBe(200);
		expect(sessionTokens(email)).toEqual([]);
		expect(answer.body).toEqual({ revoked: count + 1, signedOut: true });
	});

	it("/loam/revoke-person 'others' ends every session but this one, and no one else's; a handle past a hundred is found", async () => {
		await addSessions('eli@example.com', MANY);
		await addSessions('eli@example.com', 1, -1_000);
		const eli = await as('eli@example.com');
		const later = await as('eli@example.com');
		const last = sessionTokens('eli@example.com').at(-1) as string;
		const beas = sessionTokens('bea@example.com').length;
		const one = await eli.call('/loam/revoke-person', { body: { target: sessionHandle(last) } });
		expect(one.body).toEqual({ revoked: 1, signedOut: false });
		expect((await later.call('/loam/whoami')).body).toBeNull();
		const others = await eli.call('/loam/revoke-person', { body: { target: 'others' } });
		expect(others.body).toEqual({ revoked: MANY, signedOut: false });
		expect(sessionTokens('eli@example.com')).toHaveLength(1);
		expect((await eli.call('/loam/whoami')).body).not.toBeNull();
		expect(sessionTokens('bea@example.com')).toHaveLength(beas);
	});

	it.each([
		['ida@example.com', '/loam/revoke-person', { target: 'all' }],
		['jo@example.com', '/loam/leave', {}],
	])(
		"ends each session of %s through Better Auth on %s, whose hooks end that session's tokens",
		async (email, path, body) => {
			const userId = idOf(email);
			await addSessions(email, MANY);
			await addSessions(email, 1, -1_000);
			const page = await as(email);
			if (path === '/loam/leave')
				await adapter.create({
					model: 'member',
					data: {
						organizationId: provider.organizationId,
						userId,
						role: 'member',
						createdAt: new Date(),
					},
				});
			const sessions = database.prepare('SELECT id FROM session WHERE userId = ?').all(userId) as {
				id: string;
			}[];
			await adapter.create({
				model: 'oauthClient',
				data: { clientId: `client-of-${email}`, redirectUris: [], createdAt: new Date() },
			});
			for (const { id } of sessions)
				await adapter.create({
					model: 'oauthAccessToken',
					data: {
						token: `token-of-${id}`,
						clientId: `client-of-${email}`,
						sessionId: id,
						userId,
						scopes: ['openid'],
						createdAt: new Date(),
						expiresAt: new Date(Date.now() + 3_600_000),
					},
				});
			expect((await page.call(path, { body })).status).toBe(200);
			expect(sessionTokens(email)).toEqual([]);
			const { live } = database
				.prepare(
					'SELECT count(*) AS live FROM oauthAccessToken WHERE userId = ? AND revoked IS NULL'
				)
				.get(userId) as { live: number };
			expect(live).toBe(0);
		}
	);

	it.each([
		['fay@example.com', 5],
		['gus@example.com', 100],
	])('recovery ends every session of %s, with %i older rows', async (email, count) => {
		await addSessions(email, count, -1_000);
		const page = await as(email);
		await browser().call('/loam/recover/request', { body: { email } });
		await expect.poll(() => sent.some((message) => message.to === email)).toBe(true);
		const link = linkIn(sent.findLast((message) => message.to === email)?.text ?? '');
		const recovered = await browser().call('/loam/recover/password', {
			body: { token: link.searchParams.get('token'), password: `${PASSWORD} again` },
		});
		expect(recovered.status).toBe(200);
		expect((await page.call('/loam/whoami')).body).toBeNull();
		// The one session left is the recovery's own.
		expect(sessionTokens(email)).toHaveLength(1);
	});

	it('recoverPerson keeps the one session it is given, and no other', async () => {
		await addSessions('hal@example.com', MANY);
		const keep = sessionTokens('hal@example.com').at(-1) as string;
		await recoverPerson(adapter as unknown as LinkAdapter, idOf('hal@example.com'), { keep });
		expect(sessionTokens('hal@example.com')).toEqual([keep]);
	});

	it.each([0, 100])(
		"counts the last hour's recovery requests, with %i older rows",
		async (count) => {
			const userId = idOf('pat@example.com');
			database.prepare('DELETE FROM loam_recovery WHERE userId = ?').run(userId);
			const day = 86_400_000;
			for (let index = 0; index < count; index++)
				await adapter.create({
					model: RECOVERY_MODEL,
					data: {
						userId,
						tokenHash: `paging-${index}`,
						createdAt: new Date(Date.now() - day),
						expiresAt: new Date(Date.now() - day + 900_000),
					},
				});
			const before = sent.length;
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
			try {
				for (let index = 0; index < RECOVERY_PER_HOUR + 2; index++)
					await Promise.all([
						browser().call('/loam/recover/request', { body: { email: 'pat@example.com' } }),
						vi.runAllTimersAsync(),
					]);
			} finally {
				vi.useRealTimers();
			}
			expect(sent.length - before).toBe(RECOVERY_PER_HOUR);
		}
	);

	it('counts recovery requests that arrive together', async () => {
		const before = sent.length;
		await Promise.all(
			Array.from({ length: RECOVERY_PER_HOUR + 2 }, () =>
				browser().call('/loam/recover/request', { body: { email: 'kim@example.com' } })
			)
		);
		expect(sent.length - before).toBe(RECOVERY_PER_HOUR);
	});

	it('allRows misses no row when one it has read is deleted between pages', async () => {
		const member = [{ field: 'organizationId', value: provider.organizationId }];
		const expected = (await allRows<{ id: string }>(adapter, 'member', member)).map(({ id }) => id);
		const reader: PageReader = {
			async findMany<T>(query: Parameters<PageReader['findMany']>[0]) {
				// The first row is gone from every page but the first.
				const later = reads++ > 0 ? [{ field: 'id', value: expected[0], operator: 'ne' }] : [];
				return adapter.findMany<T>({ ...query, where: [...(query.where ?? []), ...later] });
			},
		};
		let reads = 0;
		const read = await allRows<{ id: string }>(reader, 'member', member);
		expect(reads).toBe(2);
		expect(read.map(({ id }) => id)).toEqual(expected);
	});

	it('/loam/invitations answers a pending invitation past a hundred ended ones', async () => {
		const invite = (expiresAt: Date) =>
			adapter.create({
				model: 'invitation',
				data: {
					organizationId: provider.organizationId,
					email: 'pat@example.com',
					role: 'member',
					status: 'pending',
					inviterId: idOf('olu@example.com'),
					createdAt: new Date(),
					expiresAt,
				},
			}) as Promise<{ id: string }>;
		for (let index = 0; index < 100; index++) await invite(new Date(Date.now() - 1_000));
		const { id } = await invite(new Date(Date.now() + 3_600_000));
		const pat = await as('pat@example.com');
		expect((await pat.call('/loam/invitations')).body?.invitations).toMatchObject([{ id }]);
	});
});

describe('owners past a hundred members', () => {
	const owner = (email: string) =>
		adapter.create({
			model: 'member',
			data: {
				organizationId: provider.organizationId,
				userId: idOf(email),
				role: 'owner',
				createdAt: new Date(),
			},
		}) as Promise<{ id: string }>;

	it('refuses the only owner, and lets one of two leave', async () => {
		const olu = await as('olu@example.com');
		expect((await olu.call('/loam/leave', { body: {} })).body).toMatchObject({
			code: 'MEMBER_LAST_OWNER',
		});
		await owner('pat@example.com');
		const pat = await as('pat@example.com');
		expect(await pat.call('/loam/leave', { body: {} })).toMatchObject({
			status: 200,
			body: { left: true },
		});
	});

	it("lets one of two owners change the other's role", async () => {
		const { id } = await owner('pat@example.com');
		const olu = await as('olu@example.com');
		const changed = await olu.call('/organization/update-member-role', {
			body: { memberId: id, role: 'member', organizationId: provider.organizationId },
		});
		database.prepare('DELETE FROM member WHERE id = ?').run(id);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	});
});

describe('a workspace with a hundred and fifty members after its first owner (#5774)', () => {
	const members = Array.from({ length: MANY }, (_, index) => ({
		email: `member-${index}@example.com`,
		role: 'member' as const,
	}));
	const owner = (email: string) => ({ email, role: 'owner' as const, password: PASSWORD });

	/** The people in the order they joined, and the first of them signed in. */
	async function workspace(...later: TestPersonV1[]) {
		const rows = new DatabaseSync(':memory:');
		onTestFinished(() => rows.close());
		const { auth, organizationId } = await createTestProvider({
			baseURL: `${ORIGIN}/api/auth`,
			secret: 'p'.repeat(32),
			database: rows,
			workspace: 'acme',
			organization: { slug: 'acme', name: 'Acme' },
			people: [owner('first@example.com'), ...members, ...later],
			methods: ['passkey', 'password'],
			send: async () => {},
		});
		const signIn = async (email: string) => {
			const page = new TestBrowser((request) => auth.handler(request), ORIGIN);
			expect((await page.signIn(email, PASSWORD)).status).toBe(200);
			return page;
		};
		const member = (email: string) =>
			rows
				.prepare(
					'SELECT member.id, member.role FROM member JOIN user ON user.id = member.userId WHERE user.email = ?'
				)
				.get(email) as { id: string; role: string } | undefined;
		const first = await signIn('first@example.com');
		return {
			rows,
			organizationId,
			signIn,
			member,
			remove: (memberIdOrEmail: string) =>
				first.call('/organization/remove-member', { body: { memberIdOrEmail, organizationId } }),
			lowerOwnRole: () =>
				first.call('/organization/update-member-role', {
					body: { memberId: member('first@example.com')?.id, role: 'member', organizationId },
				}),
		};
	}

	it('lets the first of two owners remove the other', async () => {
		const { remove, member } = await workspace(owner('last@example.com'));
		const removed = await remove('last@example.com');
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		expect(member('last@example.com')).toBeUndefined();
		expect(member('first@example.com')?.role).toBe('owner');
	});

	it('lets the first of two owners lower their own role', async () => {
		const { lowerOwnRole, member } = await workspace(owner('last@example.com'));
		const changed = await lowerOwnRole();
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(member('first@example.com')?.role).toBe('member');
		expect(member('last@example.com')?.role).toBe('owner');
	});

	it('still refuses the only owner both', async () => {
		const { remove, lowerOwnRole, member } = await workspace();
		expect((await remove('first@example.com')).status).toBe(400);
		expect((await lowerOwnRole()).status).toBe(400);
		expect(member('first@example.com')?.role).toBe('owner');
	});

	it('lets an invited person with an account accept', async () => {
		const { rows, organizationId, signIn, member } = await workspace({
			email: 'invited@example.com',
			role: null,
			password: PASSWORD,
		});
		const { userId } = rows.prepare("SELECT userId FROM member WHERE role = 'owner'").get() as {
			userId: string;
		};
		rows
			.prepare(
				"INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId, createdAt) VALUES ('invited', ?, 'invited@example.com', 'member', 'pending', ?, ?, ?)"
			)
			.run(
				organizationId,
				new Date(Date.now() + 3_600_000).toISOString(),
				userId,
				new Date().toISOString()
			);
		const accepted = await (await signIn('invited@example.com')).call(
			'/organization/accept-invitation',
			{ body: { invitationId: 'invited' } }
		);
		expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
		expect(member('invited@example.com')?.role).toBe('member');
	});
});
