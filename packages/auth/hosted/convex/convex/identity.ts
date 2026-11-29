export type OAuthIdentityMode = 'run-scoped' | 'verified-github-account';
export type PrincipalKind = 'password' | 'github-run-scoped' | 'github-verified-primary';
export type SignInMethod = 'emailPassword' | 'github';

export interface AuthIdentityConfig {
	runId: string;
	emailSuffix: string;
	oauthMode: OAuthIdentityMode;
	githubAccountId?: string;
	githubEmail?: string;
	primaryEmail?: string;
	secondaryEmail?: string;
}

/**
 * What the backend knows about a signed-in user. Convex Auth 2.x keeps each
 * method's identities in that method's component, so the facts come from the
 * app's users row and from the components:
 *
 * - `verifiedEmails`: the addresses the email component holds for the user
 *   (email and password users only).
 * - `githubAccountUserId`: the user the GitHub component maps the row's
 *   `githubAccountId` to (GitHub users only).
 */
export interface PrincipalFacts {
	method: unknown;
	email: unknown;
	githubAccountId?: unknown;
	verifiedEmails: readonly string[];
	githubAccountUserId?: string | null;
	userId: string;
}

export type ExpectedPrincipalIdentity =
	| { principalKind: 'password'; email: string }
	| { principalKind: 'github-run-scoped'; email: string }
	| { principalKind: 'github-verified-primary'; email: string; githubAccountId: string };

const RUN_ID_PATTERN = /^[a-z0-9-]{8,64}$/i;
const GITHUB_ACCOUNT_ID_PATTERN = /^[1-9]\d*$/;

export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const email = value.trim().toLowerCase();
	if (
		!email ||
		/\s/.test(email) ||
		email.indexOf('@') <= 0 ||
		email.indexOf('@') !== email.lastIndexOf('@')
	) {
		return null;
	}
	return email;
}

export function isRunScopedEmail(value: unknown, runId: string, emailSuffix: string): boolean {
	const email = normalizeEmail(value);
	if (!email) return false;
	return email.endsWith(emailSuffix.toLowerCase()) && email.includes(runId.toLowerCase());
}

function requiredValue(env: Record<string, string | undefined>, key: string): string {
	const value = env[key];
	if (!value) throw new Error('Hosted auth fixture scope is not configured');
	return value;
}

export function loadAuthIdentityConfig(
	env: Record<string, string | undefined>
): AuthIdentityConfig {
	const runId = requiredValue(env, 'AFD_AUTH_TEST_RUN_ID');
	const emailSuffix = requiredValue(env, 'AFD_AUTH_TEST_EMAIL_SUFFIX').trim().toLowerCase();
	if (!RUN_ID_PATTERN.test(runId) || !emailSuffix) {
		throw new Error('Hosted auth fixture scope is invalid');
	}
	const mode = env.AFD_AUTH_TEST_OAUTH_IDENTITY_MODE ?? 'run-scoped';
	if (mode !== 'run-scoped' && mode !== 'verified-github-account') {
		throw new Error('Hosted OAuth identity mode is invalid');
	}
	if (mode === 'run-scoped') return { runId, emailSuffix, oauthMode: mode };

	const githubAccountId = requiredValue(env, 'AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID');
	const githubEmail = normalizeEmail(requiredValue(env, 'AFD_AUTH_TEST_OAUTH_EMAIL'));
	const primaryEmail = normalizeEmail(requiredValue(env, 'AFD_AUTH_TEST_PRIMARY_EMAIL'));
	const secondaryEmail = normalizeEmail(requiredValue(env, 'AFD_AUTH_TEST_SECONDARY_EMAIL'));
	if (
		!GITHUB_ACCOUNT_ID_PATTERN.test(githubAccountId) ||
		!Number.isSafeInteger(Number(githubAccountId))
	) {
		throw new Error('Hosted OAuth GitHub account ID is invalid');
	}
	if (!githubEmail || !primaryEmail || !secondaryEmail) {
		throw new Error('Hosted OAuth identity emails are invalid');
	}
	if (
		!isRunScopedEmail(primaryEmail, runId, emailSuffix) ||
		!isRunScopedEmail(secondaryEmail, runId, emailSuffix) ||
		primaryEmail === secondaryEmail ||
		githubEmail === primaryEmail ||
		githubEmail === secondaryEmail
	) {
		throw new Error('Hosted OAuth identity must be separate from the Password identities');
	}
	return {
		runId,
		emailSuffix,
		oauthMode: mode,
		githubAccountId,
		githubEmail,
		primaryEmail,
		secondaryEmail,
	};
}

/**
 * Whether an address may hold an email and password account in this run: it
 * carries the run ID and suffix, and in the verified-account mode it is one of
 * the two configured Password identities.
 */
export function isPasswordIdentityEmail(value: unknown, identity: AuthIdentityConfig): boolean {
	const email = normalizeEmail(value);
	if (!email || !isRunScopedEmail(email, identity.runId, identity.emailSuffix)) return false;
	if (identity.oauthMode === 'verified-github-account') {
		return email === identity.primaryEmail || email === identity.secondaryEmail;
	}
	return true;
}

/** The email address of an email and password user: exactly one verified address, in scope. */
export function validatePasswordIdentity(
	verifiedEmails: readonly string[],
	identity: AuthIdentityConfig
): string {
	const email = verifiedEmails.length === 1 ? normalizeEmail(verifiedEmails.at(0)) : null;
	if (!email || !isPasswordIdentityEmail(email, identity)) {
		throw new Error('Password identity is outside the run scope');
	}
	return email;
}

/**
 * The GitHub profile Convex Auth 2.x hands the user callbacks
 * (`GithubProfile` from `@convex-dev/auth/methods/github/server`). `emailVerified`
 * is true only when the address came from a verified `/user/emails` entry,
 * the primary one when GitHub marks it verified.
 */
export function validateGitHubAuthProfile(
	profile: Record<string, unknown>,
	identity: AuthIdentityConfig
): { accountId: string; email: string } {
	const accountId = profile.id;
	const email = normalizeEmail(profile.email);
	if (
		typeof accountId !== 'string' ||
		!GITHUB_ACCOUNT_ID_PATTERN.test(accountId) ||
		profile.emailVerified !== true ||
		!email
	) {
		throw new Error('GitHub OAuth profile is not a verified identity');
	}
	if (identity.oauthMode === 'verified-github-account') {
		if (accountId !== identity.githubAccountId || email !== identity.githubEmail) {
			throw new Error('GitHub OAuth identity is outside the exact account allowlist');
		}
	} else if (!isRunScopedEmail(email, identity.runId, identity.emailSuffix)) {
		throw new Error('GitHub OAuth identity is outside the run scope');
	}
	return { accountId, email };
}

export function classifyAuthPrincipal(
	facts: PrincipalFacts,
	identity: AuthIdentityConfig
): PrincipalKind | null {
	const email = normalizeEmail(facts.email);
	if (!email) return null;

	if (facts.method === 'emailPassword') {
		if (facts.githubAccountId !== undefined || facts.verifiedEmails.length !== 1) return null;
		if (normalizeEmail(facts.verifiedEmails.at(0)) !== email) return null;
		return isPasswordIdentityEmail(email, identity) ? 'password' : null;
	}

	if (facts.method === 'github') {
		const accountId = facts.githubAccountId;
		if (
			typeof accountId !== 'string' ||
			!GITHUB_ACCOUNT_ID_PATTERN.test(accountId) ||
			facts.verifiedEmails.length !== 0 ||
			facts.githubAccountUserId !== facts.userId
		) {
			return null;
		}
		if (identity.oauthMode === 'verified-github-account') {
			return email === identity.githubEmail && accountId === identity.githubAccountId
				? 'github-verified-primary'
				: null;
		}
		return isRunScopedEmail(email, identity.runId, identity.emailSuffix)
			? 'github-run-scoped'
			: null;
	}

	return null;
}

export function preflightIdentityMatches(
	{
		expected,
		actualEmail,
		actualPrincipalKind,
		githubAccountId,
	}: {
		expected: ExpectedPrincipalIdentity;
		actualEmail: unknown;
		actualPrincipalKind: PrincipalKind;
		githubAccountId?: unknown;
	},
	identity: AuthIdentityConfig
): boolean {
	const email = normalizeEmail(actualEmail);
	if (
		!email ||
		normalizeEmail(expected.email) !== email ||
		expected.principalKind !== actualPrincipalKind
	) {
		return false;
	}
	if (actualPrincipalKind === 'password') return isPasswordIdentityEmail(email, identity);
	if (actualPrincipalKind === 'github-run-scoped') {
		return (
			identity.oauthMode === 'run-scoped' &&
			isRunScopedEmail(email, identity.runId, identity.emailSuffix)
		);
	}
	return (
		expected.principalKind === 'github-verified-primary' &&
		identity.oauthMode === 'verified-github-account' &&
		expected.githubAccountId === identity.githubAccountId &&
		githubAccountId === identity.githubAccountId &&
		email === identity.githubEmail
	);
}

export function hasForeignRunRecords(
	records: readonly { runId: string }[],
	runId: string
): boolean {
	return records.some((record) => record.runId !== runId);
}
