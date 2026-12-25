/** A rename and a completion of the same task that arrive together. */

import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function withTask() {
	const { kernel } = await createAppTestKernel({
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/native.js'),
		scope: { project: 'atlas' },
	});
	await kernel.call('tasks-add', { title: 'Plan' });
	return kernel;
}

const RENAMED_AND_DONE = [{ id: 't-1', title: 'Review', description: 'Done' }];

it('keeps both when one follows the other', async () => {
	const kernel = await withTask();
	await kernel.call('tasks-rename', { task: 't-1', title: 'Review' });
	await kernel.call('tasks-complete', { task: 't-1' });
	expect((await kernel.call('tasks-list')).data).toEqual({ items: RENAMED_AND_DONE });
});

it('keeps both when they arrive together', async () => {
	const kernel = await withTask();
	const results = await Promise.all([
		kernel.call('tasks-rename', { task: 't-1', title: 'Review' }),
		kernel.call('tasks-complete', { task: 't-1' }),
	]);
	expect(results.map(({ success }) => success)).toEqual([true, true]);
	expect((await kernel.call('tasks-list')).data, 'the rename is lost').toEqual({
		items: RENAMED_AND_DONE,
	});
});
