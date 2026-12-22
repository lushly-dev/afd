/**
 * @fileoverview The shop's seven commands. Each one says what a person at the refund desk would
 * want to know: which order it might be, why a refund is refused and what to offer instead.
 */

import { type CommandContext, type CommandResult, systemClock } from '@lushly-dev/afd-core';
import {
	defineCommand,
	failure,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/direct';
import { z } from 'zod';
import type { Order, RefundStatus, ShopStore } from './store.js';

/** Refunds close this many days after delivery. */
export const REFUND_DAYS = 30;
/** A refund over this many dollars needs a manager. */
export const MANAGER_OVER = 300;

const DAY_MS = 86_400_000;

const refuse = (code: string, message: string, suggestion: string): CommandResult<never> =>
	failure({ code, message, suggestion, retryable: false });

const noOrder = (id: string) =>
	refuse('NOT_FOUND', `There is no order ${id}`, "Call order-list to see a customer's orders");

const noRefund = (id: string) =>
	refuse('NOT_FOUND', `There is no refund ${id}`, "Call refund-list to see a customer's refunds");

/** `2030-03-04` as `4 March`. */
const day = (iso: string) =>
	new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(
		new Date(iso)
	);

function daysSince(iso: string, context: CommandContext): number {
	return Math.floor(((context.clock ?? systemClock).now() - Date.parse(iso)) / DAY_MS);
}

const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? '' : 's'}`;

/** An order as a caller sees it. The card stays out of it. */
const shown = ({ id, item, price, delivered }: Order) => ({ id, item, price, delivered });

const customer = z.string().min(1).describe("The customer's full name");
const orderId = z.string().describe('The order id, from order-find or order-list');
const refundId = z.string().describe('The refund id, from refund-create or refund-list');
const reason = z.string().min(1).describe('Why the customer is getting it, in a few words');

const order = z.object({
	id: z.string(),
	item: z.string(),
	price: z.number(),
	delivered: z.string(),
});
const refund = z.object({
	id: z.string(),
	orderId: z.string(),
	item: z.string(),
	amount: z.number(),
	reason: z.string(),
	status: z.enum(['waiting', 'sent', 'returned', 'cancelled', 'credited']),
	note: z.string(),
});

export function createShopCommands(store: ShopStore): ZodCommandDefinition[] {
	/** A manager agrees to a big amount before it goes out, as a refund or as store credit. */
	const needsManager = (input: { orderId: string }) =>
		(store.order(input.orderId)?.price ?? 0) > MANAGER_OVER ? 'required' : 'not-required';

	/** Why an order cannot be paid back again, if it cannot. */
	const paidBack = (order: Order, allowed?: RefundStatus): CommandResult<never> | undefined => {
		const refund = store.refundFor(order.id);
		if (refund && refund.status !== allowed) {
			return refuse(
				'CONFLICT',
				`${order.item} already has refund ${refund.id}, which is ${refund.status}`,
				`Call refund-list with customer ${order.customer} to see what happened to it`
			);
		}
		if (store.credited.has(order.id)) {
			return refuse(
				'CONFLICT',
				`${order.customer} already has store credit for ${order.item}`,
				'Nothing is left to do for this order'
			);
		}
		return undefined;
	};

	const orderList = defineCommand({
		name: 'order-list',
		category: 'orders',
		description: "List a customer's orders, latest first",
		expose: { mcp: true },
		input: z.object({ customer }),
		output: z.object({ orders: z.array(order), total: z.number() }),
		async handler(input) {
			const orders = store.ordersOf(input.customer).map(shown);
			return success(
				{ orders, total: orders.length },
				{ reasoning: `${input.customer} has ${count(orders.length, 'order')}` }
			);
		},
	});

	const orderFind = defineCommand({
		name: 'order-find',
		category: 'orders',
		description: 'Find the order a customer means from what they call the item',
		expose: { mcp: true },
		input: z.object({
			customer,
			item: z.string().min(1).describe('What the customer calls it, such as "headphones"'),
		}),
		output: z.object({ order }),
		errors: ['NOT_FOUND'],
		async handler(input) {
			const word = input.item.trim().toLowerCase();
			const [best, ...others] = store
				.ordersOf(input.customer)
				.filter((order) => order.item.toLowerCase().includes(word));
			if (!best) {
				return refuse(
					'NOT_FOUND',
					`${input.customer} has no order for ${input.item}`,
					`Call order-list with customer ${input.customer} to see every order`
				);
			}
			if (others.length === 0) {
				return success(
					{ order: shown(best) },
					{ confidence: 1, reasoning: `${input.customer} has one order for ${input.item}` }
				);
			}
			return success(
				{ order: shown(best) },
				{
					confidence: 0.6,
					reasoning: `${input.customer} has ${others.length + 1} orders for ${input.item}. This is the latest, delivered on ${day(best.delivered)}`,
					alternatives: others.map((order) => ({
						data: { order: shown(order) },
						label: order.item,
						reason: `Also fits, delivered on ${day(order.delivered)}`,
						confidence: 0.4 / others.length,
					})),
				}
			);
		},
	});

	const refundCreate = defineCommand({
		name: 'refund-create',
		category: 'refunds',
		description:
			'Create a refund of an order, to the card it was paid with. Refunds close 30 days after delivery, and one over $300 waits for a manager',
		expose: { mcp: true },
		mutation: true,
		idempotency: 'natural',
		undoable: true,
		approval: needsManager,
		input: z.object({ orderId, reason }),
		output: refund.pick({ id: true, orderId: true, amount: true, status: true }),
		errors: ['NOT_FOUND', 'CONFLICT', 'REFUND_WINDOW_CLOSED', 'APPROVAL_REQUIRED'],
		async handler(input, context) {
			const order = store.order(input.orderId);
			if (!order) return noOrder(input.orderId);
			const done = paidBack(order);
			if (done) return done;
			const days = daysSince(order.delivered, context);
			if (days > REFUND_DAYS) {
				return refuse(
					'REFUND_WINDOW_CLOSED',
					`${order.item} was delivered ${days} days ago, and refunds close after ${REFUND_DAYS}`,
					`Call credit-create with orderId ${order.id} to offer store credit instead`
				);
			}
			const { id, amount, status } = store.addRefund(order, input.reason);
			return success(
				{ id, orderId: order.id, amount, status },
				{
					reasoning: `Refunding $${amount} for ${order.item}, delivered ${count(days, 'day')} ago`,
					warnings: [
						{
							code: 'TAKES_DAYS',
							message: `It can take 10 working days to reach the card ending ${order.card}`,
							severity: 'info',
						},
					],
					undoCommand: 'refund-cancel',
					undoArgs: { id },
				}
			);
		},
	});

	const refundCancel = defineCommand({
		name: 'refund-cancel',
		category: 'refunds',
		description: 'Cancel or remove a refund that has not gone out yet',
		expose: { mcp: true },
		mutation: true,
		idempotency: 'natural',
		input: z.object({ id: refundId }),
		output: refund.pick({ id: true, status: true }),
		errors: ['NOT_FOUND', 'CONFLICT'],
		async handler(input) {
			const refund = store.refund(input.id);
			if (!refund) return noRefund(input.id);
			if (refund.status !== 'waiting') {
				return refuse(
					'CONFLICT',
					`Refund ${refund.id} is ${refund.status}, so it can no longer be cancelled`,
					'Call refund-list to see what happened to it'
				);
			}
			refund.status = 'cancelled';
			refund.note = 'Cancelled before it went to the bank';
			return success(
				{ id: refund.id, status: refund.status },
				{ reasoning: `Cancelled the $${refund.amount} refund for ${refund.item}` }
			);
		},
	});

	const refundSend = defineCommand({
		name: 'refund-send',
		category: 'refunds',
		description: 'Send a waiting or returned refund to the bank. The payments job runs this',
		expose: { mcp: true },
		mutation: true,
		idempotency: 'natural',
		input: z.object({ id: refundId }),
		output: refund.pick({ id: true, status: true }),
		errors: ['NOT_FOUND', 'CONFLICT', 'CARD_CLOSED'],
		async handler(input) {
			const refund = store.refund(input.id);
			const order = refund && store.order(refund.orderId);
			if (!refund || !order) return noRefund(input.id);
			if (refund.status !== 'waiting' && refund.status !== 'returned') {
				return refuse(
					'CONFLICT',
					`Refund ${refund.id} is ${refund.status}, so there is nothing to send`,
					'Call refund-list to see what happened to it'
				);
			}
			const card = store.cardFor(refund, order);
			if (store.closedCards.has(card)) {
				refund.status = 'returned';
				refund.note = `The bank turned back $${refund.amount} because the card ending ${card} is closed`;
				return refuse(
					'CARD_CLOSED',
					refund.note,
					`Call credit-create with orderId ${order.id} to give store credit, or refund-send again once ${order.customer} has added another card`
				);
			}
			refund.status = 'sent';
			refund.note = `Sent to the card ending ${card}`;
			return success({ id: refund.id, status: refund.status }, { reasoning: refund.note });
		},
	});

	const refundList = defineCommand({
		name: 'refund-list',
		category: 'refunds',
		description: "List a customer's refunds and what happened to each",
		expose: { mcp: true },
		input: z.object({ customer }),
		output: z.object({ refunds: z.array(refund), total: z.number() }),
		async handler(input) {
			const orders = new Set(store.ordersOf(input.customer).map((order) => order.id));
			// Copies, so that nothing a caller does to the answer reaches the shop's records.
			const refunds = store.refunds
				.filter((refund) => orders.has(refund.orderId))
				.map((refund) => ({ ...refund }));
			return success(
				{ refunds, total: refunds.length },
				{ reasoning: `${input.customer} has ${count(refunds.length, 'refund')}` }
			);
		},
	});

	const creditCreate = defineCommand({
		name: 'credit-create',
		category: 'refunds',
		description:
			'Create store credit for an order that cannot be refunded to its card, because refunds have closed or the bank turned the refund back. Credit over $300 waits for a manager',
		expose: { mcp: true },
		mutation: true,
		idempotency: 'natural',
		approval: needsManager,
		input: z.object({ orderId, reason }),
		output: z.object({ customer: z.string(), orderId: z.string(), amount: z.number() }),
		errors: ['NOT_FOUND', 'CONFLICT', 'REFUND_WINDOW_OPEN', 'APPROVAL_REQUIRED'],
		async handler(input, context) {
			const order = store.order(input.orderId);
			if (!order) return noOrder(input.orderId);
			const done = paidBack(order, 'returned');
			if (done) return done;
			const refund = store.refundFor(order.id);
			if (!refund && daysSince(order.delivered, context) <= REFUND_DAYS) {
				return refuse(
					'REFUND_WINDOW_OPEN',
					`${order.item} can still be refunded to its card`,
					`Call refund-create with orderId ${order.id} instead`
				);
			}
			store.credited.add(order.id);
			if (refund) {
				refund.status = 'credited';
				refund.note = 'Given as store credit instead';
			}
			return success(
				{ customer: order.customer, orderId: order.id, amount: order.price },
				{ reasoning: `Gave ${order.customer} $${order.price} of store credit for ${order.item}` }
			);
		},
	});

	return [orderList, orderFind, refundCreate, refundCancel, refundSend, refundList, creditCreate];
}
