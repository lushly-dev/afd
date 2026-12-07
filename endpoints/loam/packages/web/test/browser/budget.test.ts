/**
 * E9 (phase 0 specification, 8.1 and 8.2): A1 to A3 measured in Chromium against their budgets, and
 * A4, the link index's rebuild (documents specification, 9.3; D9), reported with each run. The bundle
 * budget is the `budget` script, a step of its own in loam.yml.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	acceleratorBound,
	acceleratorMargin,
	assertsAcceleratorBudgets,
	ACCELERATOR_BUDGETS as BUDGETS,
} from './accelerator-budget';
import { bundlePage } from './bundle';
import { serveDist } from './harness';

let browser: Browser;
let site: Awaited<ReturnType<typeof serveDist>>;
beforeAll(async () => {
	site = await serveDist();
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe('P2-E13: E9: the accelerator operations A1 to A4', () => {
	it('P2-E2: P2-D9: P2-E13: A1 to A3, and A4 for 2,000 documents and 20,000 links, stay within budget on the reference workspace', async () => {
		const source = await bundlePage('accelerators');
		const context = await browser.newContext();
		const page = await context.newPage();
		// The journal digests context with WebCrypto, which needs a secure context: loopback is one.
		await page.goto(`${site.origin}/__accelerators__`);
		await page.evaluate(source);
		const result = await page.evaluate(() =>
			(
				window as unknown as {
					loamAccelerators: () => Promise<{
						a4: {
							documents: number;
							links: number;
							totalMs: number;
							memoryMs: number;
							found: number;
							expected: number;
						};
						a1: { queries: number; entries: number; p95Ms: number };
						a2: { entries: number; totalMs: number; diverged: boolean };
						a3: { entries: number[]; totalMs: number; equal: boolean };
					}>;
				}
			).loamAccelerators()
		);
		const browserVersion = browser.version();
		// Recorded with each run: test-results/ is uploaded by loam.yml, and printed here.
		const results = fileURLToPath(new URL('../../test-results/', import.meta.url));
		mkdirSync(results, { recursive: true });
		writeFileSync(
			`${results}accelerators.json`,
			`${JSON.stringify({ chromium: browserVersion, budgets: BUDGETS, asserted: assertsAcceleratorBudgets(), ...result }, null, '\t')}\n`
		);
		process.stderr.write(
			`A1 p95 ${result.a1.p95Ms.toFixed(2)} ms over ${result.a1.queries} queries on ${result.a1.entries} entries (budget ${BUDGETS.a1P95}); ` +
				`A2 ${result.a2.totalMs.toFixed(0)} ms for ${result.a2.entries} entries (budget ${BUDGETS.a2Total}); ` +
				`A3 ${result.a3.totalMs.toFixed(0)} ms for 2 × ${result.a3.entries[0]} entries (budget ${BUDGETS.a3Total}); ` +
				`A4 ${result.a4.totalMs.toFixed(0)} ms over IndexedDB, ${result.a4.memoryMs.toFixed(0)} ms over memory, for ${result.a4.documents} documents and ${result.a4.links} links (budget ${BUDGETS.a4Total}); Chromium ${browserVersion}\n`
		);
		expect(result.a1).toMatchObject({ queries: 200, entries: 5_000 });
		expect(result.a2).toMatchObject({ entries: 10_000, diverged: false });
		// 8.2's budgets on the CI runner, a backstop elsewhere (`accelerator-budget.ts`), each failure saying how far over.
		const figures = [
			['A1 p95', result.a1.p95Ms, BUDGETS.a1P95],
			['A2', result.a2.totalMs, BUDGETS.a2Total],
			['A3', result.a3.totalMs, BUDGETS.a3Total],
			['A4', result.a4.totalMs, BUDGETS.a4Total],
		] as const;
		for (const [name, measured, budget] of figures)
			process.stderr.write(`${acceleratorMargin(name, measured, budget)}\n`);
		expect(result.a4).toMatchObject({ documents: 2_000, links: 20_000 });
		expect(result.a4.found).toBe(result.a4.expected);
		for (const [name, measured, budget] of figures)
			expect(measured, acceleratorMargin(name, measured, budget)).toBeLessThanOrEqual(
				acceleratorBound(budget)
			);
		await context.close();
	}, 180_000);
});
