/**
 * @fileoverview The shop, put together: its commands, the rule that holds a big refund for a
 * manager, and the journal that keeps the calls that ran.
 */

import { fixedClock, type ManualClock, MemoryJournalSink } from '@lushly-dev/afd-core';
import {
	createApprovalMiddleware,
	createDirectRegistry,
	createJournalMiddleware,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/direct';
import { createShopCommands, MANAGER_OVER } from './commands.js';
import { ShopStore } from './store.js';

/** When Dana writes in: 6 March 2030. The shop's clock starts here. */
export const OPENING = Date.parse('2030-03-06T10:02:00Z');

export interface Shop {
	store: ShopStore;
	clock: ManualClock;
	journal: MemoryJournalSink;
	commands: ZodCommandDefinition[];
	registry: ReturnType<typeof createDirectRegistry>;
}

export function createShop(): Shop {
	const store = new ShopStore();
	const clock = fixedClock(OPENING);
	const journal = new MemoryJournalSink();
	const commands = createShopCommands(store);
	const approval = createApprovalMiddleware({
		secret: globalThis.crypto.getRandomValues(new Uint8Array(32)),
		commands,
		clock,
		summarize(command, input) {
			const order = store.order((input as { orderId: string }).orderId);
			if (!order) return undefined;
			const amount = `$${order.price}`;
			const action =
				command === 'credit-create' ? `Give ${amount} of store credit` : `Refund ${amount}`;
			return `${action} to ${order.customer} for ${order.item}. It is over $${MANAGER_OVER}, so a manager has to agree`;
		},
	});
	const registry = createDirectRegistry(commands, {
		clock,
		// The journal comes last, so it keeps the calls that ran. One held for a manager is not in it
		// until the manager agrees. Without `recordFailures` it would keep only those that worked.
		middleware: [approval, createJournalMiddleware(journal, { recordFailures: true })],
	});
	return { store, clock, journal, commands, registry };
}
