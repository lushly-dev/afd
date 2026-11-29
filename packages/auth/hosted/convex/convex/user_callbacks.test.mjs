import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeContext } from './fake_db.test-helper.mjs';
import {
	createGithubUser,
	createPasswordUser,
	onGithubSignIn,
	onPasswordSignIn,
} from './user_callbacks.mjs';

const runId = 'run-12345678';
const primaryEmail = `${runId}-a@fixture.example`;
const oauthEmail = `${runId}-oauth@fixture.example`;
const env = { AFD_AUTH_TEST_RUN_ID: runId, AFD_AUTH_TEST_EMAIL_SUFFIX: '@fixture.example' };

/** The email component's verified addresses, per user. */
function emailsOf(map) {
	return { verifiedEmails: async (_ctx, userId) => map[userId] ?? [] };
}

function github(profile = {}) {
	return {
		name: 'github',
		profile: { id: '7654321', login: 'owner', email: oauthEmail, emailVerified: true, ...profile },
	};
}

test('a Password user starts without an address and takes its verified one at sign-in', async () => {
	const { ctx, rows } = fakeContext();
	const userId = await createPasswordUser(ctx, env);
	assert.deepEqual(rows('users')[0], { _id: userId, method: 'emailPassword' });
	await onPasswordSignIn(ctx, { userId }, emailsOf({ [userId]: [primaryEmail] }), env);
	assert.equal(rows('users')[0].email, primaryEmail);
	await onPasswordSignIn(ctx, { userId }, emailsOf({ [userId]: [primaryEmail] }), env);
});

test('a Password sign-in needs exactly one verified address in scope, matching the row', async () => {
	const { ctx } = fakeContext();
	const userId = await createPasswordUser(ctx, env);
	for (const emails of [
		[],
		[primaryEmail, `${runId}-b@fixture.example`],
		['owner@outside.example'],
	]) {
		await assert.rejects(
			() => onPasswordSignIn(ctx, { userId }, emailsOf({ [userId]: emails }), env),
			/run scope/
		);
	}
	await onPasswordSignIn(ctx, { userId }, emailsOf({ [userId]: [primaryEmail] }), env);
	await assert.rejects(
		() =>
			onPasswordSignIn(
				ctx,
				{ userId },
				emailsOf({ [userId]: [`${runId}-b@fixture.example`] }),
				env
			),
		/outside the configured identity scope/
	);
});

test('a Password sign-in refuses a GitHub user and an address another user holds', async () => {
	const { ctx } = fakeContext({
		users: [
			{ _id: 'users-gh', method: 'github', email: oauthEmail, githubAccountId: '7654321' },
			{ _id: 'users-other', method: 'emailPassword', email: primaryEmail },
		],
	});
	await assert.rejects(
		() =>
			onPasswordSignIn(ctx, { userId: 'users-gh' }, emailsOf({ 'users-gh': [oauthEmail] }), env),
		/outside the configured identity scope/
	);
	const userId = await createPasswordUser(ctx, env);
	await assert.rejects(
		() => onPasswordSignIn(ctx, { userId }, emailsOf({ [userId]: [primaryEmail] }), env),
		/cannot link by email/
	);
});

test('a GitHub user is created only from a verified profile in scope, without linking', async () => {
	const { ctx, rows } = fakeContext();
	const userId = await createGithubUser(ctx, { method: github({ avatarUrl: 'https://a/x' }) }, env);
	assert.deepEqual(rows('users')[0], {
		_id: userId,
		method: 'github',
		email: oauthEmail,
		githubAccountId: '7654321',
		image: 'https://a/x',
	});
	await assert.rejects(
		() => createGithubUser(ctx, { method: github({ emailVerified: false }) }, env),
		/not a verified identity/
	);
	await assert.rejects(
		() => createGithubUser(ctx, { method: github({ email: 'owner@outside.example' }) }, env),
		/run scope/
	);
	await assert.rejects(
		() => createGithubUser(ctx, { method: github({ id: '1234567' }) }, env),
		/cannot link by email/
	);
});

test('a GitHub sign-in needs the same account and address as the users row', async () => {
	const { ctx } = fakeContext();
	const userId = await createGithubUser(ctx, { method: github() }, env);
	await onGithubSignIn(ctx, { method: github(), userId }, env);
	await assert.rejects(
		() => onGithubSignIn(ctx, { method: github({ id: '1234567' }), userId }, env),
		/outside the configured identity scope/
	);
	await assert.rejects(
		() =>
			onGithubSignIn(
				ctx,
				{ method: github({ email: `${runId}-other@fixture.example` }), userId },
				env
			),
		/outside the configured identity scope/
	);
	const passwordUser = await createPasswordUser(ctx, env);
	await assert.rejects(
		() => onGithubSignIn(ctx, { method: github(), userId: passwordUser }, env),
		/outside the configured identity scope/
	);
});
