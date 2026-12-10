import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	mkdirImpl: null as ((dir: string) => Promise<void>) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		mkdir: vi.fn((dir: string, opts?: unknown) =>
			state.mkdirImpl ? state.mkdirImpl(dir) : actual.mkdir(dir, opts as never)
		),
	};
});

import { copyListed } from './tree.js';

describe('copyListed directory creation drain', () => {
	it('waits for sibling mkdir operations to settle before propagating a failure', async () => {
		let resolveSibling!: () => void;
		let siblingSettled = false;
		const sibling = new Promise<void>((resolve) => {
			resolveSibling = () => {
				siblingSettled = true;
				resolve();
			};
		});
		let call = 0;
		state.mkdirImpl = () => {
			call += 1;
			if (call === 1) return Promise.reject(new Error('disk full'));
			return sibling;
		};
		let settled = false;
		const run = copyListed(
			[
				{ source: '/src/a/one.txt', path: 'a/one.txt' },
				{ source: '/src/b/two.txt', path: 'b/two.txt' },
			],
			'/out'
		).finally(() => {
			settled = true;
		});
		// Give the immediate rejection a turn to propagate if Promise.all were used.
		await new Promise((r) => setTimeout(r, 20));
		expect(settled).toBe(false);
		expect(siblingSettled).toBe(false);
		resolveSibling();
		await expect(run).rejects.toThrow('disk full');
		expect(siblingSettled).toBe(true);
	});
});
