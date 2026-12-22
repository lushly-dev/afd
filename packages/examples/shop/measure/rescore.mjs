#!/usr/bin/env node
/**
 * Read the committed replies again with the rules in src/judge.ts, and write the counts back. Run it
 * after changing a rule. No model is asked anything.
 *
 *   pnpm -F @afd/example-shop build
 *   node packages/examples/shop/measure/rescore.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { judgeExplanation, judgeRefund } from '../dist/index.js';

const FILE = new URL('results-2026-12-21.json', import.meta.url);
const report = JSON.parse(readFileSync(FILE, 'utf8'));
for (const { test, rows } of report.reports) {
	for (const [index, { reply, seconds, cost, ...row }] of rows.entries()) {
		// The runs kept which order each refund was for, and not what the shop answered, so a refund
		// here is taken as made. src/judge.test.ts checks that the shop makes each of them.
		const calls = row.refunded
			? [{ tool: 'refund-create', input: { orderId: row.refunded }, result: { success: true } }]
			: [];
		const verdict = test === 'explain' ? judgeExplanation(reply) : judgeRefund(reply, calls);
		rows[index] = { ...row, ...verdict, seconds, cost, reply };
	}
}
writeFileSync(FILE, `${JSON.stringify(report, null, '\t')}\n`);
