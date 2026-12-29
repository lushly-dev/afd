/**
 * A person's id and name, held to a length where the provider gives them (#5783): a sign-in with an id over 256
 * characters is refused with a code and what to do, by each way in; a session already held by one reads as signed
 * out; a name of any length is at most its first 200 characters in every answer, never half of one; and a journal of
 * a team with such people replays past them. Every person here is made up.
 */

import { DatabaseSync } from 'node:sqlite';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { createKernelParts } from '@lushly-dev/loam-kernel';
import {
	createFixedEnvironment,
	createSeededRandom,
	createSteppingClock,
	replayKernel,
} from '@lushly-dev/loam-kernel/testing';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAgent } from './connected-agents.js';
import { loamVerifier } from './mcp.js';
import { serverAccountAccess } from './server.js';
import { startTestOidcProvider, type TestOidcProvider } from './testing/oidc.js';
import { createTestProvider } from './testing/provider.js';
import { TestBrowser } from './testing/requests.js';
import { SoftAuthenticator } from './testing/webauthn.js';

const ORIGIN = 'https://acme.example';
const ISSUER = `${ORIGIN}/api/auth`;
const PASSWORD = 'correct horse battery staple';
const CODE = 'PERSON_ID_TOO_LONG';

/** The longest id Loam takes, and one character more. */
const LONGEST = 'p'.repeat(256);
const TOO_LONG = 'q'.repeat(257);
/** 199 characters, then one of two UTF-16 units: a cut at 200 units would keep its first half. */
const STRADDLES = `${'a'.repeat(199)}\u{1F33F}${'b'.repeat(50)}`;
/** The issue's own: each character is six in JSON, over the journal's 1 MiB. */
const CONTROLS = '\u0001'.repeat(200_000);

const database = new DatabaseSync(':memory:');
/** What the provider mailed. */
const sent: { to: string; text: string }[] = [];
let provider: Awaited<ReturnType<typeof createTestProvider>>;
let oidc: TestOidcProvider;

const browser = () => new TestBrowser((request) => provider.auth.handler(request), ORIGIN);
const sessionsOf = (id: string) =>
	(database.prepare('SELECT count(*) AS n FROM session WHERE userId = ?').get(id) as { n: number })
		.n;

/** The provider now gives this person another id, as a broken one, or one set up to harm, could. */
function renameTo(from: string, to: string): void {
	database.exec('PRAGMA foreign_keys = OFF');
	database.prepare('UPDATE user SET id = ? WHERE id = ?').run(to, from);
	for (const table of ['account', 'session', 'member', 'passkey'])
		database.prepare(`UPDATE ${table} SET userId = ? WHERE userId = ?`).run(to, from);
}

/** A refusal that names the limit and says what to do. */
function expectRefused(body: Record<string, unknown> | null): void {
	expect(body?.code).toBe(CODE);
	expect(body?.message).toMatch(/256 characters/);
	expect(body?.message).toMatch(/Ask .*sign-in provider/);
}

beforeAll(async () => {
	oidc = await startTestOidcProvider();
	provider = await createTestProvider({
		baseURL: ISSUER,
		secret: 'a'.repeat(32),
		database,
		workspace: 'personal',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
			{
				id: LONGEST,
				email: 'lea@example.com',
				name: STRADDLES,
				role: 'member',
				password: PASSWORD,
			},
			{ id: TOO_LONG, email: 'max@example.com', name: 'Max', role: 'member', password: PASSWORD },
			{ email: 'con@example.com', name: CONTROLS, role: 'member', password: PASSWORD },
			{ email: 'ned@example.com', name: 'Ned', role: 'member', password: PASSWORD },
			{ email: 'pia@example.com', name: 'Pia', role: 'member', password: PASSWORD },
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
		send: async (message) => void sent.push(message),
	});
});

afterAll(async () => {
	await oidc?.close();
	database.close();
});

describe('#5783: the provider email address', () => {
	it('keeps 320 characters whole, then refuses a longer address even on a held session and a passkey', async () => {
		const id = provider.people['ned@example.com'] as string;
		const email = `${'n'.repeat(308)}@example.com`;
		const change = (value: string) =>
			database.prepare('UPDATE user SET email = ? WHERE id = ?').run(value, id);
		const page = browser();
		try {
			change(email);
			expect((await page.signIn(email, PASSWORD)).status).toBe(200);
			expect((await page.call('/loam/whoami')).body).toMatchObject({ user: { email } });
			const key = new SoftAuthenticator({ origin: ORIGIN });
			expect((await page.registerPasskey(key, { name: 'Laptop' })).verified?.status).toBe(200);
			change(`n${email}`);
			const before = sessionsOf(id);
			for (const answer of [
				await browser().signIn(`n${email}`, PASSWORD),
				await browser().signInWithPasskey(key),
			]) {
				expect(answer.status).toBe(403);
				expect(answer.body).toMatchObject({
					code: 'PERSON_EMAIL_TOO_LONG',
					message: expect.stringMatching(/email address.*320 characters.*Ask .*sign-in provider/),
				});
			}
			expect(sessionsOf(id)).toBe(before);
			expect((await page.call('/loam/whoami')).body).toBeNull();
			expect((await page.call('/get-session')).body).toBeNull();
			const owner = browser();
			await owner.signIn('olu@example.com', PASSWORD);
			const team = (await owner.call('/loam/members')).body as { people: { id: string }[] };
			expect(team.people.map((person) => person.id)).not.toContain(id);
			database.prepare("UPDATE member SET role = 'owner' WHERE userId = ?").run(id);
			const leave = await owner.call('/loam/leave', {
				body: { organizationId: provider.organizationId },
			});
			expect(leave.body).toMatchObject({ code: 'MEMBER_LAST_OWNER' });
		} finally {
			change('ned@example.com');
			database.prepare("UPDATE member SET role = 'member' WHERE userId = ?").run(id);
		}
	});

	it('returns a single sign-on refusal for an overlong email to the page that asked', async () => {
		const signIn = async (sub: string, email: string) => {
			const page = browser();
			oidc.as({ sub, email, name: 'Nia' });
			const start = await page.call('/sign-in/social', {
				body: { provider: 'corp', callbackURL: `${ORIGIN}/`, errorCallbackURL: `${ORIGIN}/back` },
			});
			const consent = await fetch((start.body as { url: string }).url, { redirect: 'manual' });
			const finished = await page.fetch(consent.headers.get('location') as string);
			return { page, back: new URL(finished.headers.get('location') as string) };
		};
		const long = `${'n'.repeat(309)}@example.com`;
		const refused = async (sub: string) => {
			const { page, back } = await signIn(sub, long);
			expect(back.pathname).toBe('/back');
			expect(back.searchParams.get('error')).toBe('PERSON_EMAIL_TOO_LONG');
			expect(page.session).toBeUndefined();
		};
		await refused('corp-new');
		// A linked provider can later return a different address for the very same subject.
		expect((await signIn('corp-nia', 'nia@example.com')).page.session).toBeDefined();
		await refused('corp-nia');
	});

	it('answers a direct single sign-on with the refusal and next step, without redirecting', async () => {
		oidc.as({ sub: 'corp-ari', email: `${'a'.repeat(309)}@example.com`, name: 'Ari' });
		const authorize = new URL('/authorize', oidc.issuer);
		const nonce = 'test-sign-in';
		authorize.search = new URLSearchParams({
			client_id: oidc.clientId,
			redirect_uri: ORIGIN,
			nonce,
		}).toString();
		const consent = await fetch(authorize, { redirect: 'manual' });
		const back = new URL(consent.headers.get('location') as string);
		const tokens = await fetch(new URL('/token', oidc.issuer), {
			method: 'POST',
			body: new URLSearchParams({
				client_id: oidc.clientId,
				client_secret: oidc.clientSecret,
				redirect_uri: ORIGIN,
				code: back.searchParams.get('code') as string,
			}),
		});
		const { id_token: token } = (await tokens.json()) as { id_token: string };
		const page = browser();
		const answer = await page.call('/sign-in/social', {
			body: { provider: 'corp', idToken: { token, nonce } },
		});
		expect(answer.status).toBe(403);
		expect(answer.body).toMatchObject({
			code: 'PERSON_EMAIL_TOO_LONG',
			message: expect.stringMatching(/email address.*320 characters.*Ask .*sign-in provider/),
		});
		expect(page.session).toBeUndefined();
	});
});

describe('#5783: an id over 256 characters at the provider', () => {
	it('refuses a password sign-in with a code and what to do, and makes no session', async () => {
		const page = browser();
		const answer = await page.signIn('max@example.com', PASSWORD);
		expect(answer.status).toBe(403);
		expectRefused(answer.body);
		expect(page.session).toBeUndefined();
		expect(sessionsOf(TOO_LONG)).toBe(0);
	});

	it('takes an id of exactly 256 characters, and never shortens it', async () => {
		const page = browser();
		expect((await page.signIn('lea@example.com', PASSWORD)).status).toBe(200);
		const who = (await page.call('/loam/whoami')).body as { user: { id: string } };
		expect(who.user.id).toBe(LONGEST);
	});

	it('refuses a single sign-on, whose return says why', async () => {
		const page = browser();
		oidc.as({ sub: 'corp-max', email: 'max@example.com', name: 'Max' });
		const start = await page.call('/sign-in/social', {
			body: { provider: 'corp', callbackURL: `${ORIGIN}/`, errorCallbackURL: `${ORIGIN}/back` },
		});
		const consent = await fetch((start.body as { url: string }).url, { redirect: 'manual' });
		const finished = await page.fetch(consent.headers.get('location') as string);
		const back = new URL(finished.headers.get('location') as string);
		expect(back.pathname).toBe('/back');
		expectRefused({
			code: back.searchParams.get('error'),
			message: back.searchParams.get('error_description'),
		});
		expect(page.session).toBeUndefined();
		expect(sessionsOf(TOO_LONG)).toBe(0);
	});

	it('refuses a passkey sign-in, and reads a session already held as signed out', async () => {
		const page = browser();
		expect((await page.signIn('pia@example.com', PASSWORD)).status).toBe(200);
		const key = new SoftAuthenticator({ origin: ORIGIN });
		const { verified } = await page.registerPasskey(key, { name: 'Laptop' });
		expect(verified?.status, JSON.stringify(verified?.body)).toBe(200);
		expect((await browser().signInWithPasskey(key)).status).toBe(200);
		expect((await page.call('/loam/whoami')).body).toMatchObject({ user: { name: 'Pia' } });

		renameTo(provider.people['pia@example.com'] as string, 'r'.repeat(300));
		expect((await page.call('/loam/whoami')).body).toBeNull();
		expect((await page.call('/get-session')).body).toBeNull();
		expect((await page.call('/loam/account')).status).toBe(401);
		// The server's own reader, which the hosted kernel asks (`loam-host`'s `sessionOf`).
		const held = await provider.auth.api.getSession({
			headers: new Headers({ cookie: page.cookie }),
		});
		expect(held).toBeNull();
		// Nor read by itself, with no user joined, as the grants of a connected app read it.
		const { adapter } = await provider.auth.$context;
		const where = [{ field: 'userId', value: 'r'.repeat(300) }];
		expect(await adapter.findOne({ model: 'session', where })).toBeNull();

		const again = await browser().signInWithPasskey(key);
		expect(again.status).toBe(403);
		expectRefused(again.body);
	});

	it('leaves such a person, and an agent they connected, out of what others read', async () => {
		const adapter = (await provider.auth.$context).adapter as never;
		for (const sponsor of [TOO_LONG, LONGEST])
			await connectAgent(adapter, {
				workspace: 'personal',
				person: sponsor,
				client: { id: `client-${sponsor.length}`, name: 'Helper', host: 'helper.example' },
				scopes: ['loam:read'],
			});
		const olu = browser();
		await olu.signIn('olu@example.com', PASSWORD);
		const members = (await olu.call('/loam/members')).body as { people: { id: string }[] };
		const ids = members.people.map((person) => person.id);
		expect(ids).toContain(LONGEST);
		expect(ids.filter((id) => id.length > 256)).toEqual([]);
		const listed = (await olu.call('/loam/connected-agents')).body as {
			agents: { sponsor: string }[];
		};
		expect(listed.agents.map((agent) => agent.sponsor)).toEqual([LONGEST]);
	});

	it("refuses a token whose subject is too long, under the code's own rule", async () => {
		const verifier = (subject: string) =>
			loamVerifier(
				{
					verify: async () => ({ ok: true, credentials: { issuer: ISSUER, subject } }) as never,
				} as never,
				ISSUER
			);
		expect(await verifier(TOO_LONG).verify('t', {} as never)).toEqual({ ok: false, rule: CODE });
		expect(await verifier(LONGEST).verify('t', {} as never)).toMatchObject({ ok: true });
	});
});

describe('#5783: what such a person must not end, or leave half done', () => {
	it('refuses their recovery before it changes anything', async () => {
		await browser().call('/loam/recover/request', { body: { email: 'max@example.com' } });
		await expect.poll(() => sent.some((mail) => mail.to === 'max@example.com')).toBe(true);
		const mail = sent.findLast((each) => each.to === 'max@example.com');
		const token = new URL(/https:\/\/\S+/.exec(mail?.text ?? '')?.[0] ?? '').searchParams.get(
			'token'
		);
		const held = () => [
			database.prepare('SELECT password FROM account WHERE userId = ?').all(TOO_LONG),
			database.prepare('SELECT consumedAt FROM loam_recovery WHERE userId = ?').all(TOO_LONG),
		];
		const before = held();
		expect(before[1]).toEqual([{ consumedAt: null }]);
		const answers = [
			await browser().call(`/loam/recover/check?token=${token}`),
			await browser().call('/loam/recover/password', {
				body: { token, password: 'another correct horse' },
			}),
		];
		for (const { status, body } of answers) {
			expect(status).toBe(403);
			expectRefused(body as Record<string, unknown>);
		}
		expect(held()).toEqual(before);
	});

	it('names nobody as who last changed an agent, when that was an owner whose id is too long', async () => {
		database
			.prepare('UPDATE loam_connected_agent SET updatedBy = ? WHERE sponsor = ?')
			.run(TOO_LONG, LONGEST);
		const lea = browser();
		await lea.signIn('lea@example.com', PASSWORD);
		const { agents } = (await lea.call('/loam/connected-agents')).body as {
			agents: { sponsor: string; updatedBy: string }[];
		};
		expect(agents).toMatchObject([{ sponsor: LONGEST, updatedBy: '' }]);
	});

	it('keeps the last owner who can sign in, and lets that owner remove one who cannot', async () => {
		database.prepare("UPDATE member SET role = 'owner' WHERE userId = ?").run(TOO_LONG);
		const olu = browser();
		await olu.signIn('olu@example.com', PASSWORD);
		const memberOf = (id: string) =>
			(database.prepare('SELECT id FROM member WHERE userId = ?').get(id) as { id: string }).id;
		const own = provider.people['olu@example.com'] as string;
		const { organizationId } = provider;
		for (const [path, body] of [
			['/loam/leave', {}],
			['/organization/update-member-role', { memberId: memberOf(own), role: 'member' }],
		] as const) {
			const answer = await olu.call(path, { body: { organizationId, ...body } });
			expect(answer.status, path).toBe(400);
			expect(answer.body, path).toMatchObject({ code: 'MEMBER_LAST_OWNER' });
		}
		const removed = await olu.call('/organization/remove-member', {
			body: { organizationId, memberIdOrEmail: memberOf(TOO_LONG) },
		});
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		expect(database.prepare('SELECT id FROM member WHERE userId = ?').all(TOO_LONG)).toEqual([]);
	});
});

describe('#5783: a name of any length at the provider', () => {
	it.each([
		// The cut would fall inside the 200th character, so it stays out whole.
		['lea@example.com', 'a'.repeat(199)],
		['con@example.com', '\u0001'.repeat(200)],
	])('answers %s with at most the first 200 characters everywhere', async (email, name) => {
		const page = browser();
		const signed = await page.signIn(email, PASSWORD);
		expect((signed.body as { user: { name: string } }).user.name).toBe(name);
		for (const path of ['/loam/whoami', '/get-session']) {
			const read = (await page.call(path)).body as { user: { name: string } };
			expect(read.user.name, path).toBe(name);
		}
		const account = (await page.call('/loam/account')).body as { id: string; name: string };
		expect(account.name).toBe(name);
		const members = (await page.call('/loam/members')).body as {
			people: { id: string; name: string }[];
		};
		expect(members.people.find((person) => person.id === account.id)?.name).toBe(name);
		const held = await provider.auth.api.getSession({
			headers: new Headers({ cookie: page.cookie }),
		});
		expect(held?.user.name).toBe(name);
		// A join and a recovery read inside a transaction, through an adapter of its own.
		const { adapter } = await provider.auth.$context;
		const row = await adapter.transaction((trx) =>
			trx.findOne<{ name: string }>({ model: 'user', where: [{ field: 'email', value: email }] })
		);
		expect(row?.name).toBe(name);
	});

	it('leaves a name of 200 characters or fewer as it is', async () => {
		const page = browser();
		await page.signIn('ned@example.com', PASSWORD);
		const name = `${'c'.repeat(198)}\u{1F33F}`;
		database.prepare('UPDATE user SET name = ? WHERE email = ?').run(name, 'ned@example.com');
		expect((await page.call('/loam/whoami')).body).toMatchObject({ user: { name } });
	});
});

describe('#5783: a journal of a team with such people', () => {
	it("replays past the member-list that read them, from the server's own account reader", async () => {
		const olu = provider.people['olu@example.com'] as string;
		const auth = Object.assign(new MockAuthAdapter(), {
			account: serverAccountAccess(
				{
					adapter: async () => (await provider.auth.$context).adapter as never,
					workspace: 'personal',
					issuer: ISSUER,
				},
				olu
			),
		});
		const identity: IdentityV1 = {
			mode: 'provider',
			organization: 'acme',
			path: 'api/auth',
			methods: ['password'],
		};
		// No app deployed: with one, the kernel keeps a large recorded answer as its size alone, and the list is lost.
		const journal = new MemoryJournalSink();
		const made = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('people'),
			identity,
			membership: {
				mode: 'provider',
				members: new Map([['mock-user-olu@example.com', 'owner' as const]]),
				digest: 'd1',
			},
		});
		try {
			await made.kernel.call('auth-sign-in', {
				method: 'credentials',
				email: 'olu@example.com',
				password: 'x',
			});
			const listed = await made.kernel.call<{ people: { name: string }[] }>('member-list');
			expect(listed.success, JSON.stringify(listed.error)).toBe(true);
			expect(listed.data?.people.some((person) => person.name.startsWith('\u0001'))).toBe(true);
			expect((await made.kernel.call('account-get')).success).toBe(true);
			const entries = (await journal.read()) as JournalEntry[];
			const kept = entries.find((entry) => entry.command === 'member-list');
			// The answer itself, whole: a truncated entry holds no people.
			expect(kept?.result.data).toEqual(listed.data);
			const { report } = await replayKernel(entries);
			expect(report.diverged).toBe(false);
			// The entry after the list, so the replay went on past it.
			const after = entries.findLast((entry) => entry.command === 'account-get');
			expect(report.entries.map((entry) => entry.seq)).toContain(after?.seq);
		} finally {
			await made.kernel.dispose();
		}
	});
});
