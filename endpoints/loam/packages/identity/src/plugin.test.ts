/**
 * `loamServerPlugin` in this process (phase 3 specification, 2.3, 4.2 and 7.5), through Better Auth's own
 * handler, so coverage sees what the test-only host's child runs. `provider.test.ts` holds the same rules
 * over HTTP against the host.
 */

import { DatabaseSync } from 'node:sqlite';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
} from '@lushly-dev/loam-kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { avatarContentHash, avatarServedPath } from './avatar-import.js';
import { createTestProvider } from './testing/provider.js';

const ORIGIN = 'https://acme.example';
const PASSWORD = 'correct horse battery staple';
const PNG_FIXTURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const PNG_HASH = avatarContentHash(PNG_FIXTURE);
const database = new DatabaseSync(':memory:');
let provider: Awaited<ReturnType<typeof createTestProvider>>;

beforeAll(async () => {
	provider = await createTestProvider({
		baseURL: `${ORIGIN}/api/auth`,
		secret: 'y'.repeat(32),
		database,
		workspace: 'acme',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{ email: 'olu@example.com', role: 'owner', password: PASSWORD },
			{ email: 'ada@example.com', role: 'admin', password: PASSWORD },
			{ email: 'bea@example.com', role: 'member', password: PASSWORD },
			{ email: 'nobody@example.com', role: null, password: PASSWORD },
		],
		methods: ['passkey', 'password'],
		send: async () => {},
		avatar: {
			rateLimit: { windowSeconds: 3600, max: 100 },
			importer: async (sourceUrl) => ({
				ok: true,
				sourceUrl,
				contentType: 'image/png',
				bytes: PNG_FIXTURE,
				hash: PNG_HASH,
			}),
		},
	});
});
afterAll(() => database.close());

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
	const text = await response.text();
	const json = response.headers.get('content-type')?.includes('json');
	return {
		status: response.status,
		body: (text && json ? JSON.parse(text) : null) as Record<string, unknown> | null,
		cookie: response.headers
			.getSetCookie()
			.map((line) => line.split(';')[0])
			.join('; '),
	};
}
const signIn = async (email: string) =>
	(await call('/sign-in/email', { body: { email, password: PASSWORD } })).cookie;
const memberId = (email: string) =>
	(
		database
			.prepare('SELECT id FROM member WHERE userId = ?')
			.get(provider.people[email] as string) as { id: string }
	).id;

describe('loamServerPlugin, in process', () => {
	it('answers whoami: null signed out, the bound membership signed in, null for a non-member', async () => {
		expect((await call('/loam/whoami')).body).toBeNull();
		const bea = await call('/loam/whoami', { cookie: await signIn('bea@example.com') });
		expect(bea.body).toMatchObject({
			user: { email: 'bea@example.com', image: null },
			membership: { organization: { id: provider.organizationId, slug: 'acme' }, role: 'member' },
		});
		const nobody = await call('/loam/whoami', { cookie: await signIn('nobody@example.com') });
		expect(nobody.body?.membership).toBeNull();
	});

	it('answers a session whose user id starts `agt_` as none (3.2)', async () => {
		const cookie = await signIn('nobody@example.com');
		// A forged or misconfigured provider: the user's id rewritten under its live session.
		const id = provider.people['nobody@example.com'] as string;
		database.exec('PRAGMA foreign_keys = OFF');
		for (const table of ['user', 'session', 'account'])
			database
				.prepare(
					`UPDATE ${table} SET ${table === 'user' ? 'id' : 'userId'} = ? WHERE ${table === 'user' ? 'id' : 'userId'} = ?`
				)
				.run('agt_forged', id);
		database.exec('PRAGMA foreign_keys = ON');
		expect((await call('/loam/whoami', { cookie })).body).toBeNull();
	});

	it('serves the binding to owners alone', async () => {
		const owner = await call('/loam/binding', { cookie: await signIn('olu@example.com') });
		expect(owner.body).toMatchObject({ organization: { slug: 'acme' } });
		const member = await call('/loam/binding', { cookie: await signIn('bea@example.com') });
		expect([member.status, member.body?.code]).toEqual([403, 'OWNER_REQUIRED']);
	});

	it('checks the caller of the role endpoints: an admin never touches the owner role', async () => {
		const ada = await signIn('ada@example.com');
		const organizationId = provider.organizationId;
		const promote = await call('/organization/update-member-role', {
			cookie: ada,
			body: { organizationId, memberId: memberId('bea@example.com'), role: ['owner'] },
		});
		expect(promote.body?.code).toBe('OWNER_REQUIRED');
		const byEmail = await call('/organization/remove-member', {
			cookie: ada,
			body: { organizationId, memberIdOrEmail: 'OLU@example.com' },
		});
		expect(byEmail.body?.code).toBe('OWNER_REQUIRED');
		const byId = await call('/organization/remove-member', {
			cookie: ada,
			body: { organizationId, memberIdOrEmail: memberId('olu@example.com') },
		});
		expect(byId.body?.code).toBe('OWNER_REQUIRED');
		// A member of another organization's id, or no organization named: the plugin's own refusal.
		const elsewhere = await call('/organization/remove-member', {
			cookie: ada,
			body: { organizationId: 'org_nowhere', memberIdOrEmail: memberId('olu@example.com') },
		});
		expect(elsewhere.body?.code).not.toBe('OWNER_REQUIRED');
		const unnamed = await call('/organization/update-member-role', {
			cookie: ada,
			body: { memberId: memberId('bea@example.com'), role: 'owner' },
		});
		expect(unnamed.status).toBeGreaterThanOrEqual(400);
		// The owner may.
		const olu = await signIn('olu@example.com');
		const granted = await call('/organization/update-member-role', {
			cookie: olu,
			body: { organizationId, memberId: memberId('ada@example.com'), role: 'owner' },
		});
		expect(granted.status, JSON.stringify(granted.body)).toBe(200);
	});
});

describe('/update-user bounds (5.4, #5217)', () => {
	const whoami = async (cookie: string) =>
		(
			(await call('/loam/whoami', { cookie })).body as {
				user: { name: unknown; image: unknown };
			} | null
		)?.user;

	it('lets Better Auth refuse an unauthenticated call as 401 before validating fields', async () => {
		const refused = await call('/update-user', { body: { name: 42 } });
		expect(refused.status).toBe(401);
	});

	it('keeps /update-user bounds in parity with kernel account-update schema', async () => {
		const workspace = await createScopedWorkspace({
			deployment: documentsDeployment(),
			ports: documentsPorts(),
			empty: true,
		});
		try {
			const command = workspace.registries.palette
				.listCommands()
				.find((entry) => entry.name === 'account-update');
			const schema =
				(command as { jsonSchema?: unknown; inputSchema?: unknown } | undefined)?.jsonSchema ??
				(command as { inputSchema?: unknown } | undefined)?.inputSchema;
			expect(schema).toMatchObject({
				properties: {
					name: { type: 'string', minLength: 1, maxLength: 80 },
					image: { anyOf: [{ type: 'string', maxLength: 2048 }, { type: 'null' }] },
				},
			});
		} finally {
			await workspace.kernel.dispose();
		}
	});

	it('accepts name and image at account-update boundaries, including null image and empty string image', async () => {
		const bea = await signIn('bea@example.com');
		const beaId = provider.people['bea@example.com'] as string;
		const servedPath = avatarServedPath('/api/auth', beaId, PNG_HASH);
		const maxName = 'a'.repeat(80);
		const maxImage = `https://avatars.example/${'x'.repeat(2048 - 'https://avatars.example/'.length)}`;

		// Min name (1 char)
		const minRes = await call('/update-user', { cookie: bea, body: { name: 'B' } });
		expect(minRes.status, JSON.stringify(minRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ name: 'B', image: null });

		// Max name (80 chars) and max image (2,048 chars) together: imported to the served path (#2774).
		const maxRes = await call('/update-user', {
			cookie: bea,
			body: { name: maxName, image: maxImage },
		});
		expect(maxRes.status, JSON.stringify(maxRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ name: maxName, image: servedPath });
		const members = (await call('/loam/members', { cookie: bea })).body as {
			people: { id: string; name: unknown; image: unknown }[];
		};
		expect(members.people.find((person) => person.id === beaId)).toMatchObject({
			name: maxName,
			image: servedPath,
		});

		// Empty string image is accepted by account-update (`z.string().check(z.maxLength(2048))`) and clears the avatar.
		const emptyImageRes = await call('/update-user', { cookie: bea, body: { image: '' } });
		expect(emptyImageRes.status, JSON.stringify(emptyImageRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ name: maxName, image: null });

		// Restore an imported copy, then verify explicit `null` clears both `user.image` and the stored copy.
		const restoredRes = await call('/update-user', { cookie: bea, body: { image: maxImage } });
		expect(restoredRes.status, JSON.stringify(restoredRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ name: maxName, image: servedPath });

		const clearRes = await call('/update-user', { cookie: bea, body: { image: null } });
		expect(clearRes.status, JSON.stringify(clearRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ name: maxName, image: null });
		expect((await call(`/loam/avatar/${beaId}`, { cookie: bea })).status).toBe(404);
	});

	it('refuses disallowed extra fields on /update-user before clearing or mutating the stored avatar', async () => {
		const bea = await signIn('bea@example.com');
		const beaId = provider.people['bea@example.com'] as string;
		const servedPath = avatarServedPath('/api/auth', beaId, PNG_HASH);
		const setRes = await call('/update-user', {
			cookie: bea,
			body: { image: 'https://avatars.example/extra-field.png' },
		});
		expect(setRes.status, JSON.stringify(setRes.body)).toBe(200);
		expect(await whoami(bea)).toMatchObject({ image: servedPath });

		const disallowedFieldRes = await call('/update-user', {
			cookie: bea,
			body: { image: null, recoveredAt: new Date().toISOString() },
		});
		expect([disallowedFieldRes.status, disallowedFieldRes.body?.code]).toEqual([
			400,
			'FIELD_NOT_ALLOWED',
		]);
		expect(await whoami(bea)).toMatchObject({ image: servedPath });
		expect((await call(`/loam/avatar/${beaId}`, { cookie: bea })).status).toBe(200);
	});

	it.each([
		['empty string', ''],
		['81 characters', 'a'.repeat(81)],
		['null', null],
		['number', 42],
		['boolean', true],
		['array', ['Bea']],
		['object', { first: 'Bea' }],
	])(
		'refuses invalid name (%s) with 400 VALIDATION_ERROR and leaves the stored user unchanged',
		async (_label, name) => {
			const bea = await signIn('bea@example.com');
			expect((await call('/update-user', { cookie: bea, body: { name: 'Bea Kept' } })).status).toBe(
				200
			);
			const refused = await call('/update-user', { cookie: bea, body: { name } });
			expect([refused.status, refused.body?.code], JSON.stringify(refused.body)).toEqual([
				400,
				'VALIDATION_ERROR',
			]);
			expect(await whoami(bea)).toMatchObject({ name: 'Bea Kept' });
		}
	);

	it.each([
		['2,049 characters', 'x'.repeat(2049)],
		['number', 42],
		['boolean', false],
		['array', ['https://avatars.example/a.png']],
		['object', { url: 'https://avatars.example/a.png' }],
	])(
		'refuses invalid image (%s) with 400 VALIDATION_ERROR and leaves the stored user unchanged',
		async (_label, image) => {
			const bea = await signIn('bea@example.com');
			const beaId = provider.people['bea@example.com'] as string;
			const servedPath = avatarServedPath('/api/auth', beaId, PNG_HASH);
			const keptImage = 'https://avatars.example/kept.png';
			expect(
				(
					await call('/update-user', {
						cookie: bea,
						body: { name: 'Bea Kept', image: keptImage },
					})
				).status
			).toBe(200);
			const refused = await call('/update-user', { cookie: bea, body: { image } });
			expect([refused.status, refused.body?.code], JSON.stringify(refused.body)).toEqual([
				400,
				'VALIDATION_ERROR',
			]);
			expect(await whoami(bea)).toMatchObject({ name: 'Bea Kept', image: servedPath });
		}
	);

	it('refuses atomically when one field is valid and the other is out of bounds, and preserves Better Auth body checks', async () => {
		const bea = await signIn('bea@example.com');
		const beaId = provider.people['bea@example.com'] as string;
		const servedPath = avatarServedPath('/api/auth', beaId, PNG_HASH);
		const keptImage = 'https://avatars.example/atomic.png';
		expect(
			(
				await call('/update-user', {
					cookie: bea,
					body: { name: 'Bea Atomic', image: keptImage },
				})
			).status
		).toBe(200);

		const badImage = await call('/update-user', {
			cookie: bea,
			body: { name: 'Should Not Write', image: 42 },
		});
		expect([badImage.status, badImage.body?.code]).toEqual([400, 'VALIDATION_ERROR']);
		expect(await whoami(bea)).toMatchObject({ name: 'Bea Atomic', image: servedPath });

		const badName = await call('/update-user', {
			cookie: bea,
			body: { name: '', image: null },
		});
		expect([badName.status, badName.body?.code]).toEqual([400, 'VALIDATION_ERROR']);
		expect(await whoami(bea)).toMatchObject({ name: 'Bea Atomic', image: servedPath });

		// Better Auth's own guards remain intact for empty objects, non-object bodies, and email updates.
		expect((await call('/update-user', { cookie: bea, body: {} })).status).toBe(400);
		expect((await call('/update-user', { cookie: bea, body: ['not-an-object'] })).status).toBe(400);
		const email = await call('/update-user', {
			cookie: bea,
			body: { email: 'other@example.com' },
		});
		expect(email.status).toBe(400);
		expect(await whoami(bea)).toMatchObject({ name: 'Bea Atomic', image: servedPath });
	});
});
