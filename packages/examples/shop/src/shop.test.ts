import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDirectClient } from '@lushly-dev/afd-client';
import { replayJournal } from '@lushly-dev/afd-server/direct';
import {
	createInProcessExecutor,
	parseScenarioFile,
	validateCommandSurface,
} from '@lushly-dev/afd-testing';
import { describe, expect, it } from 'vitest';
import { MANAGER_OVER, REFUND_DAYS } from './commands.js';
import { createShop } from './shop.js';
import type { Refund } from './store.js';
import { ASSISTANT, playStory, requestLogLine } from './story.js';

const SCENARIOS = fileURLToPath(new URL('../scenarios/', import.meta.url));
const context = { actor: ASSISTANT };

describe('the jobs', () => {
	it.each(readdirSync(SCENARIOS).sort())('%s', async (file) => {
		const parsed = await parseScenarioFile(`${SCENARIOS}${file}`);
		if (!parsed.success) throw new Error(`${file}: ${parsed.error}`);
		const { registry, clock } = createShop();
		const result = await createInProcessExecutor({
			handler: (command, input, stepContext) => registry.execute(command, input ?? {}, stepContext),
			stopOnFailure: false,
			context: { ...context, clock },
		}).execute(parsed.scenario);
		const failed = result.stepResults.filter((step) => step.outcome !== 'pass');
		expect(failed.map((step) => [step.command, step.error?.message])).toEqual([]);
		expect(result.passedSteps).toBe(parsed.scenario.steps.length);
	});
});

describe('the commands', () => {
	it('names its real limits in its descriptions', () => {
		const { commands } = createShop();
		const words = (name: string) => commands.find((command) => command.name === name)?.description;
		expect(words('refund-create')).toContain(`close ${REFUND_DAYS} days after delivery`);
		expect(words('refund-create')).toContain(`over $${MANAGER_OVER} waits`);
		expect(words('credit-create')).toContain(`over $${MANAGER_OVER} waits`);
	});

	it('is sure when only one order fits', async () => {
		const result = await createShop().registry.execute(
			'order-find',
			{ customer: 'Dana Reed', item: 'phone case' },
			context
		);
		expect(result).toMatchObject({ data: { order: { id: 'ord-0990' } }, confidence: 1 });
		expect(result.alternatives).toBeUndefined();
	});

	it('keeps the card out of every order it returns', async () => {
		const { registry } = createShop();
		const list = await registry.execute('order-list', { customer: 'Dana Reed' }, context);
		const found = await registry.execute(
			'order-find',
			{ customer: 'Dana Reed', item: 'headphones' },
			context
		);
		expect(JSON.stringify([list, found])).not.toContain('4417');
	});

	it('refunds a big order once a manager agrees', async () => {
		const { registry, store } = createShop();
		const asked: unknown[] = [];
		const client = createDirectClient(registry, {
			onApprovalNeeded: async (request) => {
				asked.push(request);
				return true;
			},
		});
		const result = await client.call(
			'refund-create',
			{ orderId: 'ord-1051', reason: 'The screen arrived cracked' },
			context
		);
		expect(asked).toHaveLength(1);
		expect(result.success).toBe(true);
		expect(store.refunds).toHaveLength(1);
	});

	it('refunds an order once', async () => {
		const { registry } = createShop();
		const input = { orderId: 'ord-1042', reason: 'The headband arrived cracked' };
		await registry.execute('refund-create', input, context);
		const again = await registry.execute('refund-create', input, context);
		expect(again).toMatchObject({ success: false, error: { code: 'CONFLICT' } });
	});

	it('sends a returned refund again once the customer has added a card', async () => {
		const { registry, store } = createShop();
		await registry.execute(
			'refund-create',
			{ orderId: 'ord-1042', reason: 'The headband arrived cracked' },
			context
		);
		const send = () => registry.execute('refund-send', { id: 'ref-1' }, context);
		expect(await send()).toMatchObject({ success: false, error: { code: 'CARD_CLOSED' } });
		store.newCards.set('Dana Reed', '8120');
		expect(await send()).toMatchObject({
			success: true,
			reasoning: 'Sent to the card ending 8120',
		});
	});

	it('sends a waiting refund to the card that paid, whatever card was added since', async () => {
		const { registry, store } = createShop();
		const made = await registry.execute(
			'refund-create',
			{ orderId: 'ord-1038', reason: 'They arrived broken' },
			context
		);
		expect(made.warnings?.[0]?.message).toContain('the card ending 4417');
		store.newCards.set('Dana Reed', '8120');
		store.closedCards.clear();
		expect(await registry.execute('refund-send', { id: 'ref-1' }, context)).toMatchObject({
			success: true,
			reasoning: 'Sent to the card ending 4417',
		});
	});

	it('keeps its records apart from what it returns', async () => {
		const { registry } = createShop();
		const input = { orderId: 'ord-1042', reason: 'The headband arrived cracked' };
		await registry.execute('refund-create', input, context);
		const list = await registry.execute('refund-list', { customer: 'Dana Reed' }, context);
		const [refund] = (list.data as { refunds: Refund[] }).refunds;
		if (!refund) throw new Error('The refund is missing');
		refund.status = 'cancelled';
		const again = await registry.execute('refund-create', input, context);
		expect(again).toMatchObject({ success: false, error: { code: 'CONFLICT' } });
	});

	it('gives no store credit while the order can still be refunded', async () => {
		const result = await createShop().registry.execute(
			'credit-create',
			{ orderId: 'ord-1042', reason: 'Dana asked for credit' },
			context
		);
		expect(result).toMatchObject({
			success: false,
			error: {
				code: 'REFUND_WINDOW_OPEN',
				suggestion: 'Call refund-create with orderId ord-1042 instead',
			},
		});
	});

	it('holds a big credit for a manager, as it holds a big refund', async () => {
		const { registry, store, clock } = createShop();
		clock.set('2030-06-01T09:00:00Z');
		const result = await registry.execute(
			'credit-create',
			{ orderId: 'ord-1051', reason: 'The screen arrived cracked' },
			{ ...context, clock }
		);
		expect(result).toMatchObject({
			success: false,
			error: {
				code: 'APPROVAL_REQUIRED',
				details: {
					summary:
						'Give $900 of store credit to Sam Ortiz for Laptop, 14-inch. It is over $300, so a manager has to agree',
				},
			},
		});
		expect(store.credited.size).toBe(0);
	});

	it('gives store credit once, and no refund after it', async () => {
		const { registry } = createShop();
		const input = { orderId: 'ord-0990', reason: 'The case no longer closes' };
		expect(await registry.execute('credit-create', input, context)).toMatchObject({
			success: true,
		});
		for (const command of ['credit-create', 'refund-create']) {
			const again = await registry.execute(command, input, context);
			expect(again).toMatchObject({ success: false, error: { code: 'CONFLICT' } });
		}
	});

	it('has names and descriptions an agent can tell apart', () => {
		// Pairs such as order-list and refund-list take the same input on purpose.
		const { findings } = validateCommandSurface(createShop().commands);
		const rules = findings
			.filter(({ severity }) => severity !== 'info')
			.map(({ rule }) => rule)
			.filter((rule) => rule !== 'schema-overlap');
		expect(rules).toEqual([]);
	});
});

describe('the journal', () => {
	it('keeps the calls that ran, and none that were refused before they could', async () => {
		const { registry, journal } = createShop();
		const reason = 'The screen arrived cracked';
		await registry.execute('refund-create', { orderId: 'ord-1051', reason }, context);
		await registry.execute('refund-create', { orderId: 42 }, context);
		await registry.execute('refund-make', { orderId: 'ord-1042', reason }, context);
		await registry.execute('refund-create', { orderId: 'ord-0990', reason }, context);
		const codes: unknown[] = [];
		for await (const { result } of await journal.read()) codes.push(result.error?.code);
		expect(codes).toEqual(['REFUND_WINDOW_CLOSED']);
	});

	it('keeps the reasons, and the request log only how each call ended', async () => {
		const entries = await playStory();
		expect(entries.map((entry) => entry.command)).toEqual([
			'order-find',
			'refund-create',
			'refund-send',
		]);
		expect(entries.map(requestLogLine).at(-1)).toBe(
			'2030-03-07T09:15:02Z ERROR 422 CARD_CLOSED refund-send user=payments'
		);
		expect(entries.at(-1)?.result.error?.suggestion).toContain('credit-create');
	});

	it('plays back to the same results, and shows which call a change to the code affects', async () => {
		const entries = await playStory();
		const same = await replayJournal(createShop().registry, entries);
		expect(same.diverged).toBe(false);

		const changed = createShop();
		changed.store.closedCards.clear();
		const report = await replayJournal(changed.registry, entries);
		expect(report.entries.filter((entry) => entry.status !== 'same')).toMatchObject([
			{ command: 'refund-send' },
		]);
	});
});
