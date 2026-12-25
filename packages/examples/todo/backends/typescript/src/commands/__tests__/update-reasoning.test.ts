import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../../store/index.js';
import { updateTodo } from '../update.js';

let id: string;

beforeEach(async () => {
	await store.clear();
	id = (await store.create({ title: 'Net the brassicas' })).id;
});

describe('what todo-update says it did', () => {
	it('control: names a changed priority', async () => {
		const result = await updateTodo.handler({ id, priority: 'high' }, {});
		expect(result.reasoning).toBe('Updated priority to high for todo "Net the brassicas"');
	});

	it('names a changed completion', async () => {
		const result = await updateTodo.handler({ id, completed: true }, {});
		expect(result.data?.completed).toBe(true);
		expect(result.reasoning, 'the message names no change').not.toMatch(/^Updated {2}for/);
	});

	it.each([
		[{ completed: true }, 'status to completed'],
		[{ completed: false }, 'status to pending'],
		[
			{ title: 'Net the kale', description: 'Fine mesh', completed: true, priority: 'high' },
			'title to "Net the kale", description, status to completed, priority to high',
		],
	] as const)('names every change in %j', async (updates, changes) => {
		const result = await updateTodo.handler({ id, ...updates }, {});
		expect(result.reasoning).toBe(`Updated ${changes} for todo "${result.data?.title}"`);
	});
});
