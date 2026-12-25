import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewStateRegistry } from './registry.js';

const records = [
	{ id: 'panel-a', category: 'view-state', value: { open: true } },
	{ id: 'panel-b', category: 'view-state', value: { open: true } },
];

function hydrating(setA: (state: unknown) => void) {
	const adapter = { list: async () => ({ data: records, total: records.length }) };
	const registry = new ViewStateRegistry({ adapter: adapter as never });
	const applied: unknown[] = [];
	registry.register('panel-a', { get: () => ({ open: false }), set: setA });
	registry.register('panel-b', {
		get: () => ({ open: false }),
		set: (state) => applied.push(state),
	});
	return { registry, applied };
}

describe('hydrating several handlers', () => {
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('control: gives each handler its saved state', async () => {
		const { registry, applied } = hydrating(() => {});
		await registry.hydrate();
		expect(applied).toEqual([{ open: true }]);
	});

	it('restores the others when one handler refuses its saved state', async () => {
		const { registry, applied } = hydrating(() => {
			throw new Error('saved by an older version');
		});
		await registry.hydrate();
		expect(applied, 'the next panel did not get its saved state').toEqual([{ open: true }]);
	});

	it('names the handler that refused its saved state in the warning', async () => {
		const refusal = new Error('saved by an older version');
		const { registry } = hydrating(() => {
			throw refusal;
		});
		await registry.hydrate();
		expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'panel-a', refusal);
	});
});
