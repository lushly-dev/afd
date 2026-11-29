import { internalMutationGeneric, queryGeneric } from 'convex/server';
import { v } from 'convex/values';
import { keepFixtureMail, latestFixtureLink } from './fixture_mail.mjs';

/**
 * A stand-in for the Resend component's `lib.sendEmail`, which the email and password method
 * calls to send the sign-up link. The hosted run has no inbox, so this keeps the message for the
 * run's Password addresses and throws for any other, which rolls back the sign-up.
 *
 * No args validator: the email component passes Resend's argument shape, and the handler reads
 * only `to`, `subject` and `text`.
 */
export const send = internalMutationGeneric((ctx, args: Record<string, unknown>) =>
	keepFixtureMail(ctx, args)
);

/**
 * The newest sign-up link sent to one of the run's Password addresses. The run ID and suffix are
 * the boundary: anyone who knows them can read the run's links. A link still does not finish
 * another browser's sign-up, which also takes the secret Convex Auth stored in that browser.
 */
export const latestLink = queryGeneric({
	args: { runId: v.string(), email: v.string() },
	returns: v.union(v.string(), v.null()),
	handler: (ctx, args) => latestFixtureLink(ctx, args),
});
