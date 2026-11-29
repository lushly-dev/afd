import { isPasswordIdentityEmail, loadAuthIdentityConfig, normalizeEmail } from './identity.ts';

/** The first link in a message that points at the fixture's own origin, or null. */
export function fixtureLink(text, returnUrl) {
	if (!returnUrl || !URL.canParse(returnUrl)) return null;
	const origin = new URL(returnUrl).origin;
	for (const match of text.matchAll(/https?:\/\/\S+/g)) {
		const candidate = URL.canParse(match[0]) ? new URL(match[0]) : null;
		if (candidate?.origin === origin) return candidate.href;
	}
	return null;
}

/**
 * The single recipient of a message, when it may hold a Password account in this run. Any
 * other address, or several recipients, throws.
 */
function scopedRecipient(to, identity) {
	const recipients = Array.isArray(to) ? to : [to];
	const email = recipients.length === 1 ? normalizeEmail(recipients.at(0)) : null;
	if (!email || !isPasswordIdentityEmail(email, identity)) {
		throw new Error('Hosted auth fixture mail is limited to the run-scoped addresses');
	}
	return email;
}

/**
 * Keep a message the email component would have sent through Resend. Throwing rolls back the
 * sign-up that tried to send it, so an address outside the run never gets an account.
 */
export async function keepFixtureMail(ctx, args, env = process.env) {
	const identity = loadAuthIdentityConfig(env);
	const to = scopedRecipient(args.to, identity);
	await ctx.db.insert('fixtureMail', {
		runId: identity.runId,
		to,
		subject: typeof args.subject === 'string' ? args.subject : '',
		link: fixtureLink(typeof args.text === 'string' ? args.text : '', env.AFD_AUTH_TEST_RETURN_URL),
	});
	return `fixture-mail-${crypto.randomUUID()}`;
}

/**
 * The newest link sent to one of the run's Password addresses. Reading leaves the messages in
 * place, so one caller cannot take a link from another; cleanup removes them.
 */
export async function latestFixtureLink(ctx, { runId, email }, env = process.env) {
	const identity = loadAuthIdentityConfig(env);
	if (runId !== identity.runId) {
		throw new Error('Hosted auth fixture scope is not configured for this run');
	}
	const to = scopedRecipient(email, identity);
	const messages = await ctx.db
		.query('fixtureMail')
		.withIndex('run_to', (query) => query.eq('runId', runId).eq('to', to))
		.collect();
	return messages.findLast((message) => message.link !== null)?.link ?? null;
}
