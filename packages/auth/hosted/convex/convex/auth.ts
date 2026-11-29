import type { EmailPasswordProfile } from '@convex-dev/auth/methods/email-password/server';
import { setupEmailPassword } from '@convex-dev/auth/methods/email-password/server';
import type { GithubProfile } from '@convex-dev/auth/methods/github/server';
import { setupGithub } from '@convex-dev/auth/methods/github/server';
import { setupConvexAuth } from '@convex-dev/auth/server';
import { makeFunctionReference } from 'convex/server';
import type { GenericId } from 'convex/values';
import { components } from './components.js';

type CreateUser<Name extends string, Profile> = {
	method: { name: Name; profile: Profile };
};
type OnSignIn<Name extends string, Profile> = CreateUser<Name, Profile> & {
	userId: GenericId<'users'>;
};

function callback<Args extends Record<string, unknown>, Result>(name: string) {
	return makeFunctionReference<'mutation', Args, Result>(name) as never;
}

/**
 * The fixture's only allowed return origin. The OAuth method checks `redirectTo` against it,
 * and the emailed sign-up link points at it. Read at deploy, so a deployment without it fails
 * to deploy instead of failing the first sign-in.
 */
function returnOrigin(): string {
	const value = process.env.AFD_AUTH_TEST_RETURN_URL;
	if (!value || !URL.canParse(value)) {
		throw new Error('AFD_AUTH_TEST_RETURN_URL must be set before deploying the fixture');
	}
	return new URL(value).origin;
}

const origin = returnOrigin();

const core = setupConvexAuth({ component: components.auth });
export const { signOut, refreshSession, isAuthenticated } = core;

export const { signUpWithEmailPassword, completeSignUpWithEmailPassword, signInWithEmailPassword } =
	setupEmailPassword(core, {
		component: components.authEmail,
		passwordComponent: components.authPassword,
		// The stub in mail.ts takes the place of the Resend component (it is not installed).
		emailSender: {
			kind: 'resend',
			sendEmail: makeFunctionReference<'mutation'>('mail:send') as never,
			apiKey: 'hosted-fixture-stub',
			from: 'AFD hosted fixture <fixture@example.invalid>',
		},
		urls: {
			signUp: `${origin}/?afd-email-flow=sign-up`,
			changeEmail: `${origin}/?afd-email-flow=change-email`,
			recovery: `${origin}/?afd-email-flow=recovery`,
		},
	}).attachUserCallbacks({
		createUser: callback<CreateUser<'emailPassword', EmailPasswordProfile>, GenericId<'users'>>(
			'users:createPasswordUser'
		),
		onSignIn: callback<OnSignIn<'emailPassword', EmailPasswordProfile>, null>(
			'users:onPasswordSignIn'
		),
	});

export const { startSignInWithGithub, completeSignInWithGithub } = setupGithub(core, {
	component: components.authGithub,
	allowedRedirectOrigins: [origin],
}).attachUserCallbacks({
	createUser: callback<CreateUser<'github', GithubProfile>, GenericId<'users'>>(
		'users:createGithubUser'
	),
	onSignIn: callback<OnSignIn<'github', GithubProfile>, null>('users:onGithubSignIn'),
});
