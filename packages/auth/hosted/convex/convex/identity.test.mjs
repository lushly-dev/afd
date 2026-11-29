import assert from 'node:assert/strict';
import test from 'node:test';
import {
	classifyAuthPrincipal,
	hasForeignRunRecords,
	isPasswordIdentityEmail,
	loadAuthIdentityConfig,
	preflightIdentityMatches,
	validateGitHubAuthProfile,
	validatePasswordIdentity,
} from './identity.ts';

const runId = 'run-12345678';
const primaryEmail = `${runId}-a@fixture.example`;
const secondaryEmail = `${runId}-b@fixture.example`;
const defaultEnvironment = {
	AFD_AUTH_TEST_RUN_ID: runId,
	AFD_AUTH_TEST_EMAIL_SUFFIX: '@fixture.example',
};
const stableEnvironment = {
	...defaultEnvironment,
	AFD_AUTH_TEST_OAUTH_IDENTITY_MODE: 'verified-github-account',
	AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '7654321',
	AFD_AUTH_TEST_OAUTH_EMAIL: 'Owner@External.Example',
	AFD_AUTH_TEST_PRIMARY_EMAIL: primaryEmail,
	AFD_AUTH_TEST_SECONDARY_EMAIL: secondaryEmail,
};
const runScoped = loadAuthIdentityConfig(defaultEnvironment);
const stable = loadAuthIdentityConfig(stableEnvironment);

/** A GitHub profile in the shape @convex-dev/auth 2.x's `normalizeGithubProfile` produces. */
function githubProfile(overrides = {}) {
	return {
		id: '7654321',
		login: 'owner',
		email: 'owner@external.example',
		emailVerified: true,
		...overrides,
	};
}

function passwordFacts(overrides = {}) {
	return {
		userId: 'user-a',
		method: 'emailPassword',
		email: primaryEmail,
		verifiedEmails: [primaryEmail],
		...overrides,
	};
}

function githubFacts(overrides = {}) {
	return {
		userId: 'user-g',
		method: 'github',
		email: 'owner@external.example',
		githubAccountId: '7654321',
		githubAccountUserId: 'user-g',
		verifiedEmails: [],
		...overrides,
	};
}

test('the scope configuration fails closed', () => {
	assert.equal(runScoped.oauthMode, 'run-scoped');
	assert.throws(() => loadAuthIdentityConfig({}), /not configured/);
	assert.throws(
		() => loadAuthIdentityConfig({ ...defaultEnvironment, AFD_AUTH_TEST_RUN_ID: 'short' }),
		/invalid/
	);
	assert.throws(
		() =>
			loadAuthIdentityConfig({ ...defaultEnvironment, AFD_AUTH_TEST_OAUTH_IDENTITY_MODE: 'any' }),
		/mode is invalid/
	);
	assert.equal(stable.githubEmail, 'owner@external.example');
	assert.throws(
		() => loadAuthIdentityConfig({ ...stableEnvironment, AFD_AUTH_TEST_OAUTH_EMAIL: primaryEmail }),
		/separate from the Password identities/
	);
	assert.throws(
		() =>
			loadAuthIdentityConfig({ ...stableEnvironment, AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '0' }),
		/account ID is invalid/
	);
});

test('reusable mode requires a canonical GitHub ID and three distinct configured identities', () => {
	assert.equal(stable.oauthMode, 'verified-github-account');
	assert.equal(stable.githubAccountId, '7654321');
	for (const overrides of [
		{ AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '' },
		{ AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '07654321' },
		{ AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID: '999999999999999999999' },
		{ AFD_AUTH_TEST_OAUTH_EMAIL: 'not-an-email' },
		{ AFD_AUTH_TEST_OAUTH_EMAIL: secondaryEmail },
		{ AFD_AUTH_TEST_PRIMARY_EMAIL: 'primary@fixture.example' },
		{ AFD_AUTH_TEST_PRIMARY_EMAIL: 'not-an-email' },
		{ AFD_AUTH_TEST_SECONDARY_EMAIL: primaryEmail },
	]) {
		assert.throws(() => loadAuthIdentityConfig({ ...stableEnvironment, ...overrides }));
	}
});

test('a Password address must carry the run and, in the stable mode, be configured', () => {
	assert.equal(isPasswordIdentityEmail(primaryEmail, runScoped), true);
	assert.equal(isPasswordIdentityEmail(`${runId}-z@fixture.example`, runScoped), true);
	assert.equal(isPasswordIdentityEmail('owner@external.example', runScoped), false);
	assert.equal(isPasswordIdentityEmail(`${runId}-z@fixture.example`, stable), false);
	assert.equal(isPasswordIdentityEmail(secondaryEmail.toUpperCase(), stable), true);
});

test('a Password user has exactly one verified address in scope', () => {
	assert.equal(validatePasswordIdentity([primaryEmail], runScoped), primaryEmail);
	assert.throws(() => validatePasswordIdentity([], runScoped), /run scope/);
	assert.throws(
		() => validatePasswordIdentity([primaryEmail, secondaryEmail], runScoped),
		/run scope/
	);
	assert.throws(() => validatePasswordIdentity(['owner@external.example'], runScoped), /run scope/);
});

test('a GitHub profile must be verified and inside the mode scope', () => {
	const scopedEmail = `${runId}-oauth@fixture.example`;
	assert.deepEqual(validateGitHubAuthProfile(githubProfile({ email: scopedEmail }), runScoped), {
		accountId: '7654321',
		email: scopedEmail,
	});
	assert.throws(() => validateGitHubAuthProfile(githubProfile(), runScoped), /run scope/);
	assert.throws(
		() =>
			validateGitHubAuthProfile(
				githubProfile({ email: scopedEmail, emailVerified: false }),
				runScoped
			),
		/not a verified identity/
	);
	assert.throws(
		() => validateGitHubAuthProfile(githubProfile({ id: 7654321 }), runScoped),
		/not a verified identity/
	);
	assert.deepEqual(validateGitHubAuthProfile(githubProfile(), stable), {
		accountId: '7654321',
		email: 'owner@external.example',
	});
	assert.throws(
		() => validateGitHubAuthProfile(githubProfile({ id: '1234567' }), stable),
		/exact account allowlist/
	);
	assert.throws(
		() => validateGitHubAuthProfile(githubProfile({ email: 'other@external.example' }), stable),
		/exact account allowlist/
	);
});

test('a Password principal needs its users row and the email component to agree', () => {
	assert.equal(classifyAuthPrincipal(passwordFacts(), stable), 'password');
	assert.equal(classifyAuthPrincipal(passwordFacts({ email: undefined }), stable), null);
	assert.equal(classifyAuthPrincipal(passwordFacts({ verifiedEmails: [] }), stable), null);
	assert.equal(
		classifyAuthPrincipal(passwordFacts({ verifiedEmails: [secondaryEmail] }), stable),
		null
	);
	assert.equal(classifyAuthPrincipal(passwordFacts({ githubAccountId: '7654321' }), stable), null);
	const outside = `${runId}-z@fixture.example`;
	assert.equal(
		classifyAuthPrincipal(passwordFacts({ email: outside, verifiedEmails: [outside] }), stable),
		null
	);
	assert.equal(
		classifyAuthPrincipal(passwordFacts({ email: outside, verifiedEmails: [outside] }), runScoped),
		'password'
	);
});

test('a GitHub principal needs the GitHub component to map its account to the user', () => {
	assert.equal(classifyAuthPrincipal(githubFacts(), stable), 'github-verified-primary');
	assert.equal(classifyAuthPrincipal(githubFacts({ githubAccountUserId: null }), stable), null);
	assert.equal(
		classifyAuthPrincipal(githubFacts({ githubAccountUserId: 'user-other' }), stable),
		null
	);
	assert.equal(
		classifyAuthPrincipal(githubFacts({ verifiedEmails: ['owner@external.example'] }), stable),
		null
	);
	assert.equal(classifyAuthPrincipal(githubFacts({ githubAccountId: '1234567' }), stable), null);
	assert.equal(classifyAuthPrincipal(githubFacts(), runScoped), null);
	assert.equal(
		classifyAuthPrincipal(githubFacts({ email: `${runId}-oauth@fixture.example` }), runScoped),
		'github-run-scoped'
	);
	assert.equal(classifyAuthPrincipal(githubFacts({ method: 'anonymous' }), stable), null);
});

test('preflight matches only the exact expected identity', () => {
	assert.equal(
		preflightIdentityMatches(
			{
				expected: { principalKind: 'password', email: primaryEmail },
				actualEmail: primaryEmail,
				actualPrincipalKind: 'password',
			},
			stable
		),
		true
	);
	assert.equal(
		preflightIdentityMatches(
			{
				expected: { principalKind: 'password', email: secondaryEmail },
				actualEmail: primaryEmail,
				actualPrincipalKind: 'password',
			},
			stable
		),
		false
	);
	const expectedGithub = {
		principalKind: 'github-verified-primary',
		email: 'owner@external.example',
		githubAccountId: '7654321',
	};
	assert.equal(
		preflightIdentityMatches(
			{
				expected: expectedGithub,
				actualEmail: 'owner@external.example',
				actualPrincipalKind: 'github-verified-primary',
				githubAccountId: '7654321',
			},
			stable
		),
		true
	);
	assert.equal(
		preflightIdentityMatches(
			{
				expected: expectedGithub,
				actualEmail: 'owner@external.example',
				actualPrincipalKind: 'github-verified-primary',
				githubAccountId: '1234567',
			},
			stable
		),
		false
	);
	assert.equal(
		preflightIdentityMatches(
			{
				expected: { principalKind: 'github-run-scoped', email: `${runId}-o@fixture.example` },
				actualEmail: `${runId}-o@fixture.example`,
				actualPrincipalKind: 'github-run-scoped',
			},
			stable
		),
		false
	);
});

test('cleanup refuses records from another run', () => {
	assert.equal(hasForeignRunRecords([{ runId }, { runId }], runId), false);
	assert.equal(hasForeignRunRecords([{ runId }, { runId: 'run-other-run' }], runId), true);
});
