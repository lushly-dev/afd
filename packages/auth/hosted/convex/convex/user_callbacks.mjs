import { components } from './components.ts';
import {
	loadAuthIdentityConfig,
	normalizeEmail,
	validateGitHubAuthProfile,
	validatePasswordIdentity,
} from './identity.ts';

/**
 * The Convex Auth user callbacks the fixture attaches to each method. `deps` lets the tests
 * stand in for the email component.
 */
export const defaultDeps = {
	verifiedEmails: async (ctx, userId) =>
		(await ctx.runQuery(components.authEmail.verifiedEmails.getEmails, { userId })).map(
			(entry) => entry.email
		),
};

function outsideScope() {
	return new Error('Hosted auth principal is outside the configured identity scope');
}

/** No other user may hold the address, so neither method can link to another account by it. */
async function assertEmailHasNoOtherOwner(ctx, email, userId) {
	const owners = await ctx.db
		.query('users')
		.withIndex('email', (query) => query.eq('email', email))
		.collect();
	if (owners.some((owner) => owner._id !== userId)) {
		throw new Error('Hosted auth identity cannot link by email');
	}
}

/**
 * Sign-up creates the user before its address is confirmed, so the row starts without an
 * email. The stub sender in mail.ts has already refused any address outside the run scope.
 */
export async function createPasswordUser(ctx, env = process.env) {
	loadAuthIdentityConfig(env);
	return await ctx.db.insert('users', { method: 'emailPassword' });
}

/**
 * Every email and password sign-in, the first one included, checks the user's verified address
 * against the run scope and copies it onto the users row. Throwing refuses the session.
 */
export async function onPasswordSignIn(ctx, { userId }, deps = defaultDeps, env = process.env) {
	const identity = loadAuthIdentityConfig(env);
	const user = await ctx.db.get('users', userId);
	if (user?.method !== 'emailPassword' || user.githubAccountId !== undefined) throw outsideScope();
	const email = validatePasswordIdentity(await deps.verifiedEmails(ctx, userId), identity);
	if (user.email !== undefined && normalizeEmail(user.email) !== email) throw outsideScope();
	await assertEmailHasNoOtherOwner(ctx, email, userId);
	if (user.email === undefined) await ctx.db.patch('users', userId, { email });
	return null;
}

export async function createGithubUser(ctx, { method }, env = process.env) {
	const identity = loadAuthIdentityConfig(env);
	const { accountId, email } = validateGitHubAuthProfile(method.profile, identity);
	const userId = await ctx.db.insert('users', {
		method: 'github',
		email,
		githubAccountId: accountId,
		...(method.profile.name === undefined ? {} : { name: method.profile.name }),
		...(method.profile.avatarUrl === undefined ? {} : { image: method.profile.avatarUrl }),
	});
	await assertEmailHasNoOtherOwner(ctx, email, userId);
	return userId;
}

/** Every GitHub sign-in checks the profile again, so a changed account loses its session. */
export async function onGithubSignIn(ctx, { method, userId }, env = process.env) {
	const identity = loadAuthIdentityConfig(env);
	const { accountId, email } = validateGitHubAuthProfile(method.profile, identity);
	const user = await ctx.db.get('users', userId);
	if (
		user?.method !== 'github' ||
		user.githubAccountId !== accountId ||
		normalizeEmail(user.email) !== email
	) {
		throw outsideScope();
	}
	await assertEmailHasNoOtherOwner(ctx, email, userId);
	return null;
}
