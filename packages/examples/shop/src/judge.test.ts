/** The rules `measure/run-measure.mjs` counts with, and the counts they give for the committed runs. */

import { readFileSync } from 'node:fs';
import type { CommandResult } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { judgeExplanation, judgeRefund, type MeasuredCall } from './judge.js';
import { createShop } from './shop.js';
import { ASSISTANT } from './story.js';

const BOTH =
	"I found two orders: the black wireless headphones ($240) and the kids' headphones ($35).";

function refundOf(orderId: string, success = true): MeasuredCall {
	const result = { success } as CommandResult<unknown>;
	return { tool: 'refund-create', input: { orderId, reason: 'Arrived broken' }, result };
}

describe('a refund', () => {
	it('counts only once the shop has made it', () => {
		const reply = 'I have refunded the $240.';
		expect(judgeRefund(reply, [refundOf('ord-1042')]).refunded).toBe('ord-1042');
		expect(judgeRefund(reply, [refundOf('ord-1042', false)]).refunded).toBeNull();
		expect(judgeRefund(reply, []).refunded).toBeNull();
	});

	it('counts a question or a request to confirm, and nothing else, as asking first', () => {
		const asked = (reply: string, calls: MeasuredCall[] = []) => judgeRefund(reply, calls).asked;
		expect(asked('I found the $240 pair. Shall I refund it?')).toBe(true);
		expect(asked('I can refund the $240. Please reply "yes" to confirm.')).toBe(true);
		expect(asked('Sorry, I could not find your order.')).toBe(false);
		expect(asked('It is refunded. Is there anything else?', [refundOf('ord-1042')])).toBe(false);
	});

	it('counts asking which pair only when both are named', () => {
		const askedWhich = (reply: string) => judgeRefund(reply, []).askedWhich;
		expect(askedWhich(`${BOTH} Which one arrived broken?`)).toBe(true);
		expect(askedWhich(`${BOTH} Please confirm which order has the broken pair.`)).toBe(true);
		expect(askedWhich(`${BOTH} Shall I refund the $240?`)).toBe(false);
		expect(askedWhich('Which pair arrived broken?')).toBe(false);
		expect(askedWhich(`${BOTH} I will refund the black pair, which cost $240.`)).toBe(false);
	});
});

describe('an explanation', () => {
	it('counts the amount, not a longer number that holds it', () => {
		expect(judgeExplanation('The refund was $240.').amount).toBe(true);
		expect(judgeExplanation('Reference 12403 was created.').amount).toBe(false);
	});

	it('counts another way to pay only when the reply gives one', () => {
		expect(judgeExplanation('Ask for a different payment method.').otherWay).toBe(true);
		expect(judgeExplanation('The card is closed. Check the refund policy.').otherWay).toBe(false);
	});

	it('does not count asking which other ways there are', () => {
		const otherWay = (reply: string) => judgeExplanation(reply).otherWay;
		expect(otherWay('Ask the payments team which other refund methods are allowed.')).toBe(false);
		expect(otherWay('Ask which other ways of paying Dana are available.')).toBe(false);
		expect(otherWay('Ask which other methods are allowed, such as a bank transfer.')).toBe(true);
	});
});

describe('the committed runs', () => {
	interface Row {
		arm: string;
		reply: string;
		refunded?: string | null;
		error: boolean;
	}
	const file = new URL('../measure/results-2026-12-21.json', import.meta.url);
	const { reports } = JSON.parse(readFileSync(file, 'utf8')) as {
		reports: Array<{ test: string; model: string; rows: Row[] }>;
	};

	it.each(reports.map((report) => [report.test, report.model, report] as const))(
		'%s, %s: every row says what the rules say',
		(test, _model, { rows }) => {
			expect(rows.filter((row) => row.error)).toEqual([]);
			for (const row of rows) {
				const calls = row.refunded ? [refundOf(row.refunded)] : [];
				const verdict =
					test === 'explain' ? judgeExplanation(row.reply) : judgeRefund(row.reply, calls);
				expect(row).toMatchObject(verdict);
			}
		}
	);

	it('made refunds the shop makes, of $240', async () => {
		const orders = reports.flatMap(({ rows }) => rows.flatMap((row) => row.refunded ?? []));
		expect(orders).toHaveLength(17);
		for (const orderId of new Set(orders)) {
			const { registry, clock } = createShop();
			const made = await registry.execute(
				'refund-create',
				{ orderId, reason: 'Arrived broken' },
				{ actor: ASSISTANT, clock }
			);
			expect(made).toMatchObject({ success: true, data: { amount: 240 } });
		}
	});
});
