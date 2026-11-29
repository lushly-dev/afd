import type { DocumentByName, GenericMutationCtx, GenericQueryCtx } from 'convex/server';
import type { GenericId } from 'convex/values';
import type { AuthIdentityConfig, PrincipalFacts, PrincipalKind } from './identity.js';
import type { DataModel } from './schema.js';

type Reader = GenericQueryCtx<DataModel> | GenericMutationCtx<DataModel>;
type UserDocument = DocumentByName<DataModel, 'users'>;
type UserProfile = { id: string; email: string; name?: string; image?: string };
type CurrentPrincipal =
	| { kind: 'unauthenticated' }
	| { kind: 'forbidden' }
	| {
			kind: 'authenticated';
			principalKind: PrincipalKind;
			userId: GenericId<'users'>;
			user: UserDocument | null;
			identity: AuthIdentityConfig;
	  };

export interface PrincipalDeps {
	getAuthUserId(ctx: Reader): Promise<GenericId<'users'> | null>;
	getEmails(ctx: Reader, userId: string): Promise<Array<{ email: string; isPrimary: boolean }>>;
	githubAccountUserId(ctx: Reader, providerAccountId: string): Promise<string | null>;
}

export const defaultDeps: PrincipalDeps;
export function principalFacts(
	ctx: Reader,
	userId: GenericId<'users'>,
	user: UserDocument | null,
	deps?: PrincipalDeps
): Promise<PrincipalFacts>;
export function resolveCurrentPrincipal(
	ctx: Reader,
	configuredIdentity?: AuthIdentityConfig,
	deps?: PrincipalDeps
): Promise<CurrentPrincipal>;
export function currentUserProfile(
	ctx: Reader,
	configuredIdentity?: AuthIdentityConfig,
	deps?: PrincipalDeps
): Promise<UserProfile | null>;
