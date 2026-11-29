import type { GenericMutationCtx, GenericQueryCtx } from 'convex/server';
import type { DataModel } from './schema.js';

type Env = Record<string, string | undefined>;

export function fixtureLink(text: string, returnUrl: string | undefined): string | null;
export function keepFixtureMail(
	ctx: GenericMutationCtx<DataModel>,
	args: Record<string, unknown>,
	env?: Env
): Promise<string>;
export function latestFixtureLink(
	ctx: GenericQueryCtx<DataModel>,
	args: { runId: string; email: string },
	env?: Env
): Promise<string | null>;
