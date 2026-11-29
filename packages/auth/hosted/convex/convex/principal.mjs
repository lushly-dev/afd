import { getAuthUserId } from '@convex-dev/auth/server';
import { components } from './components.ts';
import { classifyAuthPrincipal, loadAuthIdentityConfig } from './identity.ts';

/**
 * The facts identity.ts classifies, read from the users row and from the Convex Auth
 * components that hold the user's identities. `deps` lets the tests stand in for the
 * session lookup and the components.
 */
export async function principalFacts(ctx, userId, user, deps = defaultDeps) {
	const verifiedEmails = (await deps.getEmails(ctx, userId)).map((entry) => entry.email);
	const githubAccountUserId =
		typeof user?.githubAccountId === 'string'
			? await deps.githubAccountUserId(ctx, user.githubAccountId)
			: undefined;
	return {
		userId,
		method: user?.method,
		email: user?.email,
		githubAccountId: user?.githubAccountId,
		verifiedEmails,
		...(githubAccountUserId === undefined ? {} : { githubAccountUserId }),
	};
}

export const defaultDeps = {
	getAuthUserId: (ctx) => getAuthUserId(ctx, components.auth),
	getEmails: (ctx, userId) =>
		ctx.runQuery(components.authEmail.verifiedEmails.getEmails, { userId }),
	githubAccountUserId: (ctx, providerAccountId) =>
		ctx.runQuery(components.authGithub.provider.getUserIdByAccount, { providerAccountId }),
};

export async function resolveCurrentPrincipal(ctx, configuredIdentity, deps = defaultDeps) {
	const userId = await deps.getAuthUserId(ctx);
	if (userId === null) return { kind: 'unauthenticated' };

	const identity = configuredIdentity ?? loadAuthIdentityConfig(process.env);
	const user = await ctx.db.get('users', userId);
	const facts = await principalFacts(ctx, userId, user, deps);
	const principalKind = classifyAuthPrincipal(facts, identity);
	if (!principalKind) return { kind: 'forbidden' };
	return { kind: 'authenticated', principalKind, userId, user, identity };
}

export async function currentUserProfile(ctx, configuredIdentity, deps = defaultDeps) {
	const principal = await resolveCurrentPrincipal(ctx, configuredIdentity, deps);
	if (principal.kind !== 'authenticated' || typeof principal.user?.email !== 'string') return null;
	return {
		id: principal.userId,
		email: principal.user.email,
		...(typeof principal.user.name === 'string' ? { name: principal.user.name } : {}),
		...(typeof principal.user.image === 'string' ? { image: principal.user.image } : {}),
	};
}
