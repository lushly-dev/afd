/** The Documents tree's branches (documents specification, 8.1): nothing made here before is left without one (#5769). */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it } from 'vitest';
import { typesHere } from './types-here.js';

const type = (id: string) => ({ id, title: id });
/** Three types, those `made` here, and how many documents of each are here. */
const kernelOf = (made: string[], holds: Record<string, number>, failing?: string) => {
	const calls: unknown[] = [];
	const call = async (name: string, input: { all?: boolean; type?: string } = {}) => {
		calls.push([name, input]);
		if (name === 'document-list' && failing === input.type)
			return { success: false, error: { code: 'FAILED', message: 'Not now' } };
		if (name === 'document-list')
			return { success: true, data: { documents: [], total: holds[input.type as string] ?? 0 } };
		if (failing === (input.all ? 'all' : 'here'))
			return { success: false, error: { code: 'FAILED', message: 'Not now' } };
		const ids = ['memos', 'sheet', 'list'].filter((id) => input.all || made.includes(id));
		return { success: true, data: { types: ids.map(type) } };
	};
	return { kernel: { call } as unknown as LoamKernel, calls };
};
const idsOf = async (kernel: LoamKernel) =>
	(await typesHere(kernel)).data?.types.map(({ id }) => id);

describe('the types the Documents tree has a branch for', () => {
	it('are those made here and those that still hold a document, in their one order', async () => {
		const { kernel, calls } = kernelOf(['list'], { memos: 11 });
		expect(await idsOf(kernel)).toEqual(['memos', 'list']);
		// Only what is not made here is counted, one row each.
		expect(calls.filter((call) => (call as string[])[0] === 'document-list')).toEqual([
			['document-list', { type: 'memos', limit: 1 }],
			['document-list', { type: 'sheet', limit: 1 }],
		]);
		expect(await idsOf(kernelOf([], {}).kernel)).toEqual([]);
	});

	it('are those made here when the rest cannot be read, and a failure when those cannot', async () => {
		expect(await idsOf(kernelOf(['list'], { memos: 1 }, 'all').kernel)).toEqual(['list']);
		expect((await typesHere(kernelOf(['list'], {}, 'here').kernel)).error?.message).toBe('Not now');
		// One whose documents cannot be counted keeps its branch.
		expect(await idsOf(kernelOf(['list'], {}, 'memos').kernel)).toEqual(['memos', 'list']);
	});
});
