import type { GenericMutationCtx } from 'convex/server';
import type { GenericId } from 'convex/values';
import type { DataModel } from './schema.js';

type Writer = GenericMutationCtx<DataModel>;
type Env = Record<string, string | undefined>;
type GithubMethod = {
	name: 'github';
	profile: {
		id: string;
		login: string;
		name?: string;
		email?: string;
		emailVerified: boolean;
		avatarUrl?: string;
	};
};

export interface UserCallbackDeps {
	verifiedEmails(ctx: Writer, userId: string): Promise<string[]>;
}

export const defaultDeps: UserCallbackDeps;
export function createPasswordUser(ctx: Writer, env?: Env): Promise<GenericId<'users'>>;
export function onPasswordSignIn(
	ctx: Writer,
	args: { userId: GenericId<'users'> },
	deps?: UserCallbackDeps,
	env?: Env
): Promise<null>;
export function createGithubUser(
	ctx: Writer,
	args: { method: GithubMethod },
	env?: Env
): Promise<GenericId<'users'>>;
export function onGithubSignIn(
	ctx: Writer,
	args: { method: GithubMethod; userId: GenericId<'users'> },
	env?: Env
): Promise<null>;
