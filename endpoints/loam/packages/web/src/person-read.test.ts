/**
 * A person's id and name, held to a length where the page reads them from the provider (#5783), over a stubbed one
 * that holds to neither, as a broken provider or one set up to harm would: a sign-in with an id over 256 characters is
 * refused with a code and what to do, and never becomes the page's session; a name is at most its first 200
 * characters, never half of one; and a journal of a team with such people replays past them. Every person is made up.
 */

import { type AuthAdapter, type AuthSessionState, UNAUTHENTICATED } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { createKernelParts, type LoamAccountAccessV1 } from '@lushly-dev/loam-kernel';
import {
	createFixedEnvironment,
	createSeededRandom,
	createSteppingClock,
	replayKernel,
} from '@lushly-dev/loam-kernel/testing';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOAuthProvider, createProviderAdapter } from './auth.js';
import { readWhoami } from './identity.js';

const BASE = 'https://acme.example/api/auth';
const CODE = 'PERSON_ID_TOO_LONG';
const LONGEST = 'p'.repeat(256);
const TOO_LONG = 'q'.repeat(257);
/** 199 characters, then one of two UTF-16 units: a cut at 200 units would keep its first half. */
const STRADDLES = `${'a'.repeat(199)}\u{1F33F}${'b'.repeat(50)}`;
const CONTROLS = '\u0001'.repeat(200_000);

interface Person {
	email?: string;
	id: string;
	name: string;
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});

const sessionOf = ({ id, name, email }: Person) => ({
	session: { id: 's1', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
	user: { id, name, email: email ?? 'lea@example.com' },
});

const rowOf = ({ id, name, email }: Person, index: number) => ({
	id,
	memberId: `m${index}`,
	email,
	name,
	image: null,
	role: 'owner',
	digest: `d${index}`,
});

const agentOf = ({ id }: Person, index: number) => ({
	id: `agt_${index}`,
	workspace: 'personal',
	kind: 'connected',
	name: 'Helper',
	sponsor: id,
	installedBy: id,
	client: { id: `client-${index}`, host: 'helper.example' },
	access: { workspace: true, projects: [] },
	status: 'active',
	scopes: ['loam:read'],
	createdAt: 1,
	updatedAt: 1,
	updatedBy: id,
});

/** A provider that signs `person` in and answers a team of `team`; `refuse` answers its sign-in with a refusal. */
function stubProvider(
	person: Person,
	team: Person[] = [person],
	refuse?: object,
	updatedBy?: string
) {
	const held = { signedIn: false, asked: [] as string[], sent: {} as Record<string, unknown> };
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const path = url.pathname.slice('/api/auth'.length);
		held.asked.push(path);
		if (path === '/sign-in/social') {
			held.sent = JSON.parse(String(init?.body ?? (await (input as Request).text())));
			return json({ url: 'https://corp.example/authorize', redirect: false });
		}
		if (path === '/sign-in/email') {
			if (refuse) return json(refuse, 403);
			held.signedIn = true;
			return json({ redirect: false, token: 't', user: sessionOf(person).user });
		}
		if (path === '/sign-out') {
			held.signedIn = false;
			return json({ success: true });
		}
		if (path === '/get-session' || path === '/loam/whoami')
			return json(held.signedIn ? sessionOf(person) : null);
		if (path === '/loam/account')
			return json({
				...sessionOf(person).user,
				image: null,
				organizations: [],
				workspace: { member: true, role: 'owner', owner: true },
				methods: ['password'],
				recovery: 'email',
				recoveredAt: null,
			});
		if (path === '/loam/account/export')
			return json({ provider: { account: sessionOf(person).user, passkeys: [] } });
		if (path === '/loam/members') return json({ people: team.map(rowOf), total: team.length });
		if (path === '/loam/connected-agents')
			return json({
				agents: team.map((each, index) => ({
					...agentOf(each, index),
					...(updatedBy ? { updatedBy } : {}),
				})),
			});
		return json({ message: 'Not found' }, 404);
	});
	return held;
}

const view = () =>
	Object.assign(new EventTarget(), {
		document: Object.assign(new EventTarget(), { visibilityState: 'hidden' }),
		setInterval: () => 0,
	}) as unknown as Window;

const page = (initial: AuthSessionState = UNAUTHENTICATED) =>
	createProviderAdapter(BASE, initial, { membershipMayHaveChanged() {} }, view()) as AuthAdapter & {
		account: LoamAccountAccessV1;
	};

const signIn = (adapter: AuthAdapter) =>
	adapter
		.signIn({ method: 'credentials', email: 'lea@example.com', password: 'x' })
		.then(() => undefined)
		.catch((cause: unknown) => cause as { code: string; message: string; suggestion: string });

/** A refusal that names the limit and says what to do. */
function expectRefused(refused: { code: string; message: string; suggestion: string } | undefined) {
	expect(refused?.code).toBe(CODE);
	expect(refused?.message).toMatch(/256 characters/);
	expect(refused?.suggestion).toMatch(/Ask .*sign-in provider/);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('#5783: the provider email address in the page', () => {
	const email = `${'n'.repeat(308)}@example.com`;
	const person = { id: 'nia', name: 'Nia', email: `n${email}` };
	const refusal = {
		code: 'PERSON_EMAIL_TOO_LONG',
		message: expect.stringMatching(/email address.*320 characters/),
		suggestion: expect.stringMatching(/Ask .*sign-in provider/),
	};

	it('keeps the entire address at the limit and rejects a longer one on every session read', async () => {
		expect(readWhoami(sessionOf({ ...person, email })).state.user?.email).toBe(email);
		expect(readWhoami(sessionOf(person)).state).toEqual(UNAUTHENTICATED);
		const provider = stubProvider(person);
		provider.signedIn = true;
		const adapter = page();
		await adapter.refresh?.();
		expect(adapter.getSession().status).toBe('unauthenticated');
		expect((await createOAuthProvider(BASE).whoami()).signedIn).toBe(false);
		await expect(adapter.account.get()).rejects.toMatchObject(refusal);
		await expect(adapter.account.exportAccount?.()).rejects.toMatchObject(refusal);
		expect((await adapter.account.members({})).people).toEqual([]);
	});

	it('signs out a provider that accepted a longer address, and keeps a provider refusal too', async () => {
		const provider = stubProvider(person);
		expect(await signIn(page())).toMatchObject(refusal);
		expect(provider.signedIn).toBe(false);
		stubProvider(person, [], { code: refusal.code, message: 'Provider refusal' });
		expect(await signIn(page())).toMatchObject(refusal);
	});
});

describe('#5783: an id over 256 characters, in the page', () => {
	it('reads as signed out in the first probe, and 256 characters is taken whole', () => {
		const membership = { role: 'owner', digest: 'd' };
		expect(readWhoami({ ...sessionOf({ id: TOO_LONG, name: 'Max' }), membership })).toEqual({
			state: UNAUTHENTICATED,
			membership: null,
		});
		expect(readWhoami({ ...sessionOf({ id: LONGEST, name: 'Lea' }), membership })).toMatchObject({
			state: { status: 'authenticated', user: { id: LONGEST, name: 'Lea' } },
			membership,
		});
	});

	it('refuses the sign-in with a code and what to do, signs out, and never holds the session', async () => {
		const provider = stubProvider({ id: TOO_LONG, name: 'Max' });
		const adapter = page();
		const seen: AuthSessionState[] = [];
		adapter.onAuthStateChange((state) => seen.push(state));
		expectRefused(await signIn(adapter));
		await adapter.refresh?.();
		expect(provider.asked).toContain('/sign-out');
		expect(provider.signedIn).toBe(false);
		expect(adapter.getSession().status).toBe('unauthenticated');
		expect(seen.filter((state) => state.status === 'authenticated')).toEqual([]);
	});

	it('reads a session already held as signed out', async () => {
		const provider = stubProvider({ id: TOO_LONG, name: 'Max' });
		provider.signedIn = true;
		const adapter = page();
		await adapter.refresh?.();
		expect(adapter.getSession().status).toBe('unauthenticated');
	});

	it("keeps the provider's own refusal: its code, its reason and what to do", async () => {
		stubProvider({ id: TOO_LONG, name: 'Max' }, [], {
			code: CODE,
			message:
				'The sign-in provider gave you an id of over 256 characters. Ask whoever runs the sign-in provider for a shorter one',
		});
		expectRefused(await signIn(page()));
	});

	it('leaves such a person, and an agent they sponsor, out of what the page reads', async () => {
		const lea = { id: LONGEST, name: 'Lea' };
		stubProvider(lea, [lea, { id: TOO_LONG, name: 'Max' }]);
		const { account } = page();
		expect((await account.members({})).people.map((person) => person.id)).toEqual([LONGEST]);
		expect((await account.agents?.())?.map((agent) => agent.sponsor)).toEqual([LONGEST]);
	});

	it('names nobody as who last changed an agent, when their id is too long', async () => {
		const lea = { id: LONGEST, name: 'Lea' };
		stubProvider(lea, [lea], undefined, TOO_LONG);
		expect(await page().account.agents?.()).toMatchObject([{ sponsor: LONGEST, updatedBy: '' }]);
	});

	it("refuses the account's own answer, and its export, with a code and what to do", async () => {
		stubProvider({ id: TOO_LONG, name: 'Max' });
		const { account } = page();
		const refused = (cause: unknown) => cause as never;
		expectRefused(await account.get().then(() => undefined, refused));
		expectRefused(await account.exportAccount?.().then(() => undefined, refused));
	});

	it('asks single sign-on to return a refusal to where it was started, not to the provider', async () => {
		const provider = stubProvider({ id: TOO_LONG, name: 'Max' });
		const redirectTo = 'https://acme.example/loam/personal';
		await page().signIn({ method: 'oauth', provider: 'corp', redirectTo } as never);
		expect(provider.sent).toMatchObject({ callbackURL: redirectTo, errorCallbackURL: redirectTo });
	});

	it('is refused, and never read as signed in, on the page that connects an app', async () => {
		const provider = stubProvider({ id: TOO_LONG, name: 'Max' });
		const oauth = createOAuthProvider(BASE);
		const answer = await oauth.signInWithPassword('lea@example.com', 'x');
		expect(answer.success).toBe(false);
		expectRefused(answer.error as never);
		expect(provider.signedIn).toBe(false);
		provider.signedIn = true;
		expect((await oauth.whoami()).signedIn).toBe(false);
	});
});

describe('#5783: a name of any length, in the page', () => {
	it.each([
		['a cut that would fall inside a character', STRADDLES, 'a'.repeat(199)],
		['200,000 control characters', CONTROLS, '\u0001'.repeat(200)],
		['200 characters exactly', 'c'.repeat(200), 'c'.repeat(200)],
	])('keeps at most the first 200 characters everywhere: %s', async (_case, given, name) => {
		const lea = { id: 'lea', name: given };
		expect(readWhoami(sessionOf(lea)).state.user?.name).toBe(name);
		stubProvider(lea);
		const adapter = page();
		expect(await signIn(adapter)).toBeUndefined();
		await adapter.refresh?.();
		expect(adapter.getSession().user?.name).toBe(name);
		expect((await adapter.account.get()).name).toBe(name);
		expect((await adapter.account.members({})).people.map((person) => person.name)).toEqual([name]);
		const exported = (await adapter.account.exportAccount?.()) as {
			provider: { account: { name: string } };
		};
		expect(exported.provider.account.name).toBe(name);
	});
});

describe('#5783: a journal of a team with such people, in the page', () => {
	it('replays past the member-list that read them', async () => {
		// As the replay's own stand-in signs them in, so the two sign-ins compare.
		const lea = { id: 'mock-user-lea@example.com', name: 'lea' };
		stubProvider(lea, [lea, { id: 'con', name: CONTROLS }, { id: TOO_LONG, name: 'Max' }]);
		const journal = new MemoryJournalSink();
		// No app deployed: with one, the kernel keeps a large recorded answer as its size alone, and the list is lost.
		const { kernel } = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth: page(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(),
			random: createSeededRandom('people'),
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['password'],
			},
			membership: { mode: 'provider', members: new Map([[lea.id, 'owner']]), digest: 'd0' },
			identityPorts: {
				readMembership: async () => ({ role: 'owner', digest: 'd0' }),
				watchMembership: () => () => undefined,
			},
		});
		try {
			const signed = await kernel.call('auth-sign-in', {
				method: 'credentials',
				email: 'lea@example.com',
				password: 'x',
			});
			expect(signed.success, JSON.stringify(signed.error)).toBe(true);
			const listed = await kernel.call<{ people: Person[] }>('member-list');
			expect(listed.success, JSON.stringify(listed.error)).toBe(true);
			expect((await kernel.call('account-get')).success).toBe(true);
			const entries = (await journal.read()) as JournalEntry[];
			const kept = entries.find((entry) => entry.command === 'member-list');
			// The answer itself, whole: a truncated entry holds no people.
			expect(kept?.result.data).toEqual(listed.data);
			const { report } = await replayKernel(entries);
			expect(report.diverged).toBe(false);
			expect(listed.data?.people.map((person) => person.id)).toEqual([lea.id, 'con']);
			const after = entries.findLast((entry) => entry.command === 'account-get');
			expect(report.entries.map((entry) => entry.seq)).toContain(after?.seq);
		} finally {
			await kernel.dispose();
		}
	});
});
