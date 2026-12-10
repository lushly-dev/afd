import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	unlockedDirs: new Set<string>(),
	chmodCalls: [] as Array<[string, number]>,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		chmod: vi.fn(async (path: string, mode: number) => {
			state.chmodCalls.push([path, mode]);
			if (mode === 0o700) state.unlockedDirs.add(path);
		}),
		readdir: vi.fn(async (dir: string) => {
			if (!state.unlockedDirs.has(dir)) {
				const err = new Error(
					`EACCES: permission denied, scandir '${dir}'`
				) as NodeJS.ErrnoException;
				err.code = 'EACCES';
				throw err;
			}
			if (dir === '/locked-root') {
				return [
					{ name: 'nested', isDirectory: () => true, isFile: () => false },
					{ name: 'a.txt', isDirectory: () => false, isFile: () => true },
				];
			}
			return [{ name: 'b.txt', isDirectory: () => false, isFile: () => true }];
		}),
	};
});

import { makePrivate } from './data.js';

describe('makePrivate directory permission ordering', () => {
	it('restores 0700 on each directory before enumerating its entries', async () => {
		state.unlockedDirs.clear();
		state.chmodCalls.length = 0;
		await expect(makePrivate('/locked-root')).resolves.toBeUndefined();
		expect(state.chmodCalls[0]).toEqual(['/locked-root', 0o700]);
		expect(state.chmodCalls.some(([p, m]) => p.endsWith('nested') && m === 0o700)).toBe(true);
		expect(state.chmodCalls.some(([p, m]) => p.endsWith('a.txt') && m === 0o600)).toBe(true);
		expect(state.chmodCalls.some(([p, m]) => p.endsWith('b.txt') && m === 0o600)).toBe(true);
	});
});
