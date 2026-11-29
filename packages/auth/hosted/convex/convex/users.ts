import { type GenericMutationCtx, internalMutationGeneric, queryGeneric } from 'convex/server';
import { v } from 'convex/values';
import { currentUserProfile } from './principal.mjs';
import type { DataModel } from './schema.js';
import {
	createGithubUser as createGithubUserFor,
	createPasswordUser as createPasswordUserFor,
	onGithubSignIn as onGithubSignInFor,
	onPasswordSignIn as onPasswordSignInFor,
} from './user_callbacks.mjs';

type Writer = GenericMutationCtx<DataModel>;

export const me = queryGeneric({
	args: {},
	returns: v.union(
		v.null(),
		v.object({
			id: v.string(),
			email: v.string(),
			name: v.optional(v.string()),
			image: v.optional(v.string()),
		})
	),
	async handler(ctx) {
		return await currentUserProfile(ctx);
	},
});

// The profile each method hands the callbacks, whose logic is in user_callbacks.mjs. Email and
// password passes none: the address lives in the email component, which records it only after
// the user opens the sign-up link.
const vPasswordMethod = v.object({ name: v.literal('emailPassword'), profile: v.object({}) });
const vGithubMethod = v.object({
	name: v.literal('github'),
	profile: v.object({
		id: v.string(),
		login: v.string(),
		name: v.optional(v.string()),
		email: v.optional(v.string()),
		emailVerified: v.boolean(),
		avatarUrl: v.optional(v.string()),
	}),
});

export const createPasswordUser = internalMutationGeneric({
	args: { method: vPasswordMethod },
	returns: v.id('users'),
	handler: (ctx: Writer) => createPasswordUserFor(ctx),
});

export const onPasswordSignIn = internalMutationGeneric({
	args: { method: vPasswordMethod, userId: v.id('users') },
	returns: v.null(),
	handler: (ctx: Writer, args) => onPasswordSignInFor(ctx, args),
});

export const createGithubUser = internalMutationGeneric({
	args: { method: vGithubMethod },
	returns: v.id('users'),
	handler: (ctx: Writer, args) => createGithubUserFor(ctx, args),
});

export const onGithubSignIn = internalMutationGeneric({
	args: { method: vGithubMethod, userId: v.id('users') },
	returns: v.null(),
	handler: (ctx: Writer, args) => onGithubSignInFor(ctx, args),
});
