import assert from 'node:assert/strict';
import test from 'node:test';
import { loadAuthIdentityConfig } from './identity.ts';
import { currentUserProfile, resolveCurrentPrincipal } from './principal.mjs';

const runId = 'run-12345678';
const primaryEmail = `${runId}-a@fixture.example`;
const stableIdentity = loadAuthIdentityConfig({
	AFD_AUTH_TEST_RUN_ID: runId,
	AFD_AUTH_TEST_EMAIL_SUFFIX: '@fixture.example',
	AFD_AUTH_TEST_OAUTH_IDENTITY_MODE: 'verified-github-account',
	AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '7654321',
	AFD_AUTH_TEST_OAUTH_EMAIL: 'owner@external.example',
	AFD_AUTH_TEST_PRIMARY_EMAIL: primaryEmail,
	AFD_AUTH_TEST_SECONDARY_EMAIL: `${runId}-b@fixture.example`,
});

/**
 * A query context whose users table holds `user`, with stand-ins for the session lookup and
 * the Convex Auth components, which the principal reads through `deps`.
 */
function fixture({ userId = 'user-fixture', user = null, emails = [], githubOwner = null } = {}) {
	const ctx = {
		db: {
			async get(table, id) {
				return table === 'users' && id === userId ? user : null;
			},
		},
	};
	const deps = {
		getAuthUserId: async () => userId,
		getEmails: async (_ctx, id) =>
			id === userId ? emails.map((email, index) => ({ email, isPrimary: index === 0 })) : [],
		githubAccountUserId: async () => githubOwner,
	};
	return { ctx, deps };
}

test('no session is unauthenticated', async () => {
	const { ctx, deps } = fixture({ userId: null });
	assert.deepEqual(await resolveCurrentPrincipal(ctx, stableIdentity, deps), {
		kind: 'unauthenticated',
	});
	assert.equal(await currentUserProfile(ctx, stableIdentity, deps), null);
});

test('a Password user reads as its profile once the email component holds its address', async () => {
	const user = { method: 'emailPassword', email: primaryEmail, name: 'Primary' };
	const { ctx, deps } = fixture({ user, emails: [primaryEmail] });
	assert.deepEqual(await currentUserProfile(ctx, stableIdentity, deps), {
		id: 'user-fixture',
		email: primaryEmail,
		name: 'Primary',
	});
	const principal = await resolveCurrentPrincipal(ctx, stableIdentity, deps);
	assert.equal(principal.kind, 'authenticated');
	assert.equal(principal.principalKind, 'password');
});

test('a Password user whose address was removed is forbidden', async () => {
	const user = { method: 'emailPassword', email: primaryEmail };
	const { ctx, deps } = fixture({ user, emails: [] });
	assert.deepEqual(await resolveCurrentPrincipal(ctx, stableIdentity, deps), { kind: 'forbidden' });
	assert.equal(await currentUserProfile(ctx, stableIdentity, deps), null);
});

test('a GitHub user is authenticated only while the GitHub component maps it back', async () => {
	const user = {
		method: 'github',
		email: 'owner@external.example',
		githubAccountId: '7654321',
		image: 'https://avatars.example/owner',
	};
	const mapped = fixture({ user, githubOwner: 'user-fixture' });
	assert.deepEqual(await currentUserProfile(mapped.ctx, stableIdentity, mapped.deps), {
		id: 'user-fixture',
		email: 'owner@external.example',
		image: 'https://avatars.example/owner',
	});
	const unmapped = fixture({ user, githubOwner: 'user-other' });
	assert.deepEqual(await resolveCurrentPrincipal(unmapped.ctx, stableIdentity, unmapped.deps), {
		kind: 'forbidden',
	});
});

test('a session whose users row is gone is forbidden', async () => {
	const { ctx, deps } = fixture({ user: null, emails: [primaryEmail] });
	assert.deepEqual(await resolveCurrentPrincipal(ctx, stableIdentity, deps), { kind: 'forbidden' });
});
