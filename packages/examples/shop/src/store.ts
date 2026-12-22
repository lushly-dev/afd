/**
 * @fileoverview The shop's records: four orders, and the refunds made for them. All of it is
 * invented, and lives in memory.
 */

export interface Order {
	id: string;
	customer: string;
	item: string;
	price: number;
	/** The day it was delivered, as an ISO date. */
	delivered: string;
	/** The last four digits of the card it was paid with. */
	card: string;
}

export type RefundStatus = 'waiting' | 'sent' | 'returned' | 'cancelled' | 'credited';

export interface Refund {
	id: string;
	orderId: string;
	item: string;
	amount: number;
	reason: string;
	status: RefundStatus;
	/** What last happened to it, in words. */
	note: string;
}

const DANA = { customer: 'Dana Reed', card: '4417' };

export const ORDERS: readonly Order[] = [
	{
		id: 'ord-1042',
		...DANA,
		item: 'Wireless headphones, black',
		price: 240,
		delivered: '2030-03-04',
	},
	{ id: 'ord-1038', ...DANA, item: "Kids' headphones, blue", price: 35, delivered: '2030-02-27' },
	{ id: 'ord-0990', ...DANA, item: 'Phone case', price: 18, delivered: '2030-01-11' },
	{
		id: 'ord-1051',
		customer: 'Sam Ortiz',
		card: '2093',
		item: 'Laptop, 14-inch',
		price: 900,
		delivered: '2030-03-01',
	},
];

export class ShopStore {
	readonly refunds: Refund[] = [];
	/** Orders given back as store credit. */
	readonly credited = new Set<string>();
	/** Cards the bank says are closed. */
	readonly closedCards = new Set(['4417']);
	/**
	 * A card each customer has added since they ordered, by name. They add it on their account page,
	 * which is not one of this example's commands.
	 */
	readonly newCards = new Map<string, string>();

	order(id: string): Order | undefined {
		return ORDERS.find((order) => order.id === id);
	}

	/** A customer's orders, latest first. */
	ordersOf(customer: string): Order[] {
		return ORDERS.filter((order) => order.customer === customer).sort((a, b) =>
			b.delivered.localeCompare(a.delivered)
		);
	}

	/**
	 * Where a refund goes: the card the order was paid with. Once the bank has turned it back, it goes
	 * to the card the customer has added since, if there is one.
	 */
	cardFor(refund: Refund, order: Order): string {
		const added = refund.status === 'returned' && this.newCards.get(order.customer);
		return added || order.card;
	}

	refund(id: string): Refund | undefined {
		return this.refunds.find((refund) => refund.id === id);
	}

	/** The refund that already covers an order, if one does. */
	refundFor(orderId: string): Refund | undefined {
		return this.refunds.find(
			(refund) => refund.orderId === orderId && refund.status !== 'cancelled'
		);
	}

	addRefund(order: Order, reason: string): Refund {
		const refund: Refund = {
			id: `ref-${this.refunds.length + 1}`,
			orderId: order.id,
			item: order.item,
			amount: order.price,
			reason,
			status: 'waiting',
			note: 'Waiting to go to the bank',
		};
		this.refunds.push(refund);
		return refund;
	}
}
