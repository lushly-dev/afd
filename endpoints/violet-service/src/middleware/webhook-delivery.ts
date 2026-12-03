/**
 * Webhook delivery for every write a request makes (#3816).
 *
 * Runs after auth and the rate limit on `/api/v1/*`, so it covers the REST write routes and the
 * command route alike, and any route added later that writes through `getDb(c)`. It puts a journal
 * (`journalTreeChanges`) in front of the request's store, lets the route run, then delivers what the
 * writes committed before the response is sent, bounded by `WEBHOOK_DISPATCH_DEADLINE_MS`. A request
 * that wrote nothing (a read, a refusal, a dry run or a no-op) delivers nothing, and a delivery
 * failure never changes the response to a write that applied.
 */

import type { Context, Next } from 'hono';
import type { Bindings, Variables } from '../types.js';
import { deliverTreeChanges, journalTreeChanges } from '../webhooks.js';
import { peekDb, replaceDb } from './context.js';

export async function webhookDelivery(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	next: Next,
): Promise<void> {
	const db = peekDb(c);
	if (!db) {
		await next();
		return;
	}

	const journal = journalTreeChanges(db);
	replaceDb(c, journal.db);
	try {
		await next();
	} finally {
		replaceDb(c, db);
		const changes = journal.changes();
		if (changes.length > 0) {
			try {
				await deliverTreeChanges({
					db,
					changes,
					beforeRemoval: await journal.beforeRemoval(),
					env: c.env,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[violet-api] webhook delivery failed: ${message}`);
			}
		}
	}
}
