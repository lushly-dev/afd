import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	FASTElement: class {
		connectedCallback(): void {}
		disconnectedCallback(): void {}
	},
	css: () => '',
	html: () => '',
	observable: () => {},
	repeat: () => '',
}));

import { TallyHistory, TallyMain } from '../src/elements.js';
import { handlers as tallyHandlers } from '../src/handlers.js';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('TallyMain & TallyHistory', () => {
	it('out-of-order tally-get overwrites newer total, history and status item with stale values', async () => {
		const main = new TallyMain();
		const history = new TallyHistory();
		const mainPending: Array<() => void> = [];
		const histPending: Array<() => void> = [];
		const statusUpdates: string[] = [];
		let held = { total: 1, history: [1] };
		const store = {
			get: async () => held,
			put: async (_k: string, v: { total: number; history: number[] }) => {
				held = v;
			},
			delete: async () => {},
			list: async () => [],
		};
		main.context = {
			client: {
				call: async (name: string, input?: { value?: string }) => {
					if (name === 'status-item-set') {
						statusUpdates.push(input?.value ?? '');
						return { success: true };
					}
					const snap = { ...held, history: [...held.history] };
					await new Promise<void>((r) => mainPending.push(r));
					return { success: true, data: snap };
				},
			},
		} as never;
		history.context = {
			client: {
				call: async () => {
					const snap = { ...held, history: [...held.history] };
					await new Promise<void>((r) => histPending.push(r));
					return { success: true, data: snap };
				},
			},
		} as never;

		main.connectedCallback();
		history.connectedCallback();
		await tallyHandlers['tally-add']({ by: 4 }, { store } as never);
		mainPending[1]?.();
		histPending[1]?.();
		await settled();
		expect(main.total).toBe(5);
		expect(history.entries).toEqual([1, 4]);
		expect(statusUpdates).toEqual(['5']);

		mainPending[0]?.();
		histPending[0]?.();
		await settled();
		main.disconnectedCallback();
		history.disconnectedCallback();

		expect(main.total, 'stale read overwrote newer total').toBe(5);
		expect(history.entries, 'stale read overwrote newer history').toEqual([1, 4]);
		expect(statusUpdates.at(-1), 'stale read overwrote status bar').toBe('5');
	});

	it('ignores tally-get responses that resolve after disconnect and skips status-item-set', async () => {
		const main = new TallyMain();
		const history = new TallyHistory();
		let finishMain: (() => void) | undefined;
		let finishHistory: (() => void) | undefined;
		const statusUpdates: string[] = [];
		main.context = {
			client: {
				call: async (name: string, input?: { value?: string }) => {
					if (name === 'status-item-set') {
						statusUpdates.push(input?.value ?? '');
						return { success: true };
					}
					await new Promise<void>((r) => {
						finishMain = r;
					});
					return { success: true, data: { total: 7, history: [7] } };
				},
			},
		} as never;
		history.context = {
			client: {
				call: async () => {
					await new Promise<void>((r) => {
						finishHistory = r;
					});
					return { success: true, data: { total: 7, history: [7] } };
				},
			},
		} as never;

		main.connectedCallback();
		history.connectedCallback();
		main.disconnectedCallback();
		history.disconnectedCallback();
		finishMain?.();
		finishHistory?.();
		await settled();

		expect(main.total).toBe(0);
		expect(history.entries).toEqual([]);
		expect(statusUpdates).toEqual([]);
	});
});
