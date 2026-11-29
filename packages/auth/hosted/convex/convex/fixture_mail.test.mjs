import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeContext } from './fake_db.test-helper.mjs';
import { fixtureLink, keepFixtureMail, latestFixtureLink } from './fixture_mail.mjs';

const runId = 'run-12345678';
const returnUrl = 'http://127.0.0.1:43123/';
const primaryEmail = `${runId}-a@fixture.example`;
const runScoped = {
	AFD_AUTH_TEST_RUN_ID: runId,
	AFD_AUTH_TEST_EMAIL_SUFFIX: '@fixture.example',
	AFD_AUTH_TEST_RETURN_URL: returnUrl,
};
const stable = {
	...runScoped,
	AFD_AUTH_TEST_OAUTH_IDENTITY_MODE: 'verified-github-account',
	AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '7654321',
	AFD_AUTH_TEST_OAUTH_EMAIL: 'owner@external.example',
	AFD_AUTH_TEST_PRIMARY_EMAIL: primaryEmail,
	AFD_AUTH_TEST_SECONDARY_EMAIL: `${runId}-b@fixture.example`,
};

function signUpMail(to, code = 'abc123') {
	return {
		options: { apiKey: 'hosted-fixture-stub', testMode: false },
		from: 'AFD hosted fixture <fixture@example.invalid>',
		to: [to],
		subject: 'Confirm your email',
		text: `Open this link:\n\n${returnUrl}?afd-email-flow=sign-up&code=${code}\n\nIt expires soon.`,
	};
}

test('the stub sender keeps the first link to the fixture origin', () => {
	const text =
		'Open this link to confirm:\n\nhttps://evil.example/?code=x\n\n' +
		'http://127.0.0.1:43123/?afd-email-flow=sign-up&code=abc123\n\nThe link stops working soon.';
	assert.equal(fixtureLink(text, returnUrl), `${returnUrl}?afd-email-flow=sign-up&code=abc123`);
	assert.equal(fixtureLink('Your password was changed.', returnUrl), null);
	assert.equal(fixtureLink('http://127.0.0.1:9/?code=abc', returnUrl), null);
	assert.equal(fixtureLink(`${returnUrl}?code=abc`, undefined), null);
});

test('mail to a run address is kept, and reading it leaves it in place', async () => {
	const { ctx, rows } = fakeContext();
	await keepFixtureMail(ctx, signUpMail(primaryEmail.toUpperCase(), 'first'), runScoped);
	await keepFixtureMail(ctx, signUpMail(primaryEmail, 'second'), runScoped);
	assert.equal(rows('fixtureMail').length, 2);
	assert.equal(rows('fixtureMail')[0].to, primaryEmail);
	const link = await latestFixtureLink(ctx, { runId, email: primaryEmail }, runScoped);
	assert.equal(new URL(link).searchParams.get('code'), 'second');
	assert.equal(rows('fixtureMail').length, 2);
});

test('mail outside the run, or to several recipients, is refused and rolls back the sign-up', async () => {
	const { ctx, rows } = fakeContext();
	for (const args of [
		signUpMail('owner@outside.example'),
		signUpMail(`someone@fixture.example`),
		{ ...signUpMail(primaryEmail), to: [primaryEmail, `${runId}-b@fixture.example`] },
		{ ...signUpMail(primaryEmail), to: [] },
	]) {
		await assert.rejects(() => keepFixtureMail(ctx, args, runScoped), /run-scoped addresses/);
	}
	assert.equal(rows('fixtureMail').length, 0);
});

test('in the stable mode only the two configured Password addresses receive mail', async () => {
	const { ctx } = fakeContext();
	await keepFixtureMail(ctx, signUpMail(primaryEmail), stable);
	await assert.rejects(
		() => keepFixtureMail(ctx, signUpMail(`${runId}-c@fixture.example`), stable),
		/run-scoped addresses/
	);
	await assert.rejects(
		() => latestFixtureLink(ctx, { runId, email: `${runId}-c@fixture.example` }, stable),
		/run-scoped addresses/
	);
});

test('reading needs the configured run ID and a run address', async () => {
	const { ctx } = fakeContext();
	await keepFixtureMail(ctx, signUpMail(primaryEmail), runScoped);
	await assert.rejects(
		() => latestFixtureLink(ctx, { runId: 'run-other-run', email: primaryEmail }, runScoped),
		/not configured for this run/
	);
	await assert.rejects(
		() => latestFixtureLink(ctx, { runId, email: 'owner@outside.example' }, runScoped),
		/run-scoped addresses/
	);
	assert.equal(
		await latestFixtureLink(ctx, { runId, email: `${runId}-b@fixture.example` }, runScoped),
		null
	);
});
