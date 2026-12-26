/**
 * Regressions for #6062: the checklist editor must ignore out-of-order `checklist-get` reads
 * and stale mutation responses so an earlier slow response never reverts the rendered list,
 * while a failed newer read never blocks an earlier good read or pending mutation from rendering.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
	bread,
	breadDone,
	cleanupEditorDom,
	type Deferred,
	deferred,
	type FakeElement,
	flush,
	milk,
	milkDone,
	mountEditor,
	type Read,
} from './editor-harness.js';

afterEach(cleanupEditorDom);

describe('checklist editor out-of-order reads', () => {
	it('keeps the newer list when an earlier checklist-get resolves after a newer read', async () => {
		const reads: Array<Deferred<CommandResult<Read>>> = [];
		let readCount = 0;
		const editor = await mountEditor((command) => {
			expect(command).toBe('checklist-get');
			readCount += 1;
			if (readCount === 1) {
				return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
			}
			const next = deferred<CommandResult<Read>>();
			reads.push(next);
			return next.promise;
		});

		expect(editor.shown()).toEqual(['[ ] Milk']);

		// Two reads overlap: the second returns first with [Milk, Bread], then the stale first returns [Milk].
		editor.triggerDocumentChanged();
		editor.triggerDocumentChanged();
		expect(reads).toHaveLength(2);

		reads[1]?.resolve({ success: true, data: { items: [milk, bread], done: 0 } });
		await flush();
		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);

		reads[0]?.resolve({ success: true, data: { items: [milk], done: 0 } });
		await flush();
		expect(editor.shown(), 'stale read reverted the rendered list').toEqual([
			'[ ] Milk',
			'[ ] Bread',
		]);
		expect(editor.summary.textContent).toBe('0 of 2 done');
	});

	it('keeps a mutation result when an earlier slow checklist-get resolves afterward', async () => {
		let staleRead: Deferred<CommandResult<Read>> | undefined;
		let readCount = 0;
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				readCount += 1;
				if (readCount === 1) {
					return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
				}
				staleRead = deferred<CommandResult<Read>>();
				return staleRead.promise;
			}
			if (command === 'checklist-item-toggle') {
				return Promise.resolve({
					success: true,
					data: { item: milkDone, items: [milkDone], done: 1 },
				});
			}
			throw new Error(`unexpected command ${command}`);
		});

		expect(editor.shown()).toEqual(['[ ] Milk']);

		// A background read starts, then the user ticks Milk and it finishes before the slow read resolves.
		editor.triggerDocumentChanged();
		expect(staleRead).toBeDefined();

		const toggleButton = editor.list.children[0]?.querySelector('button.item') as FakeElement;
		toggleButton.trigger('click');
		await flush();
		expect(editor.shown()).toEqual(['[x] Milk']);

		staleRead?.resolve({ success: true, data: { items: [milk], done: 0 } });
		await flush();
		expect(editor.shown(), 'stale read reverted the toggled item').toEqual(['[x] Milk']);
		expect(editor.summary.textContent).toBe('1 of 1 done');
	});

	it('ignores an earlier failed checklist-get after a newer read succeeds', async () => {
		const reads: Array<Deferred<CommandResult<Read>>> = [];
		let readCount = 0;
		const editor = await mountEditor(() => {
			readCount += 1;
			if (readCount === 1) {
				return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
			}
			const next = deferred<CommandResult<Read>>();
			reads.push(next);
			return next.promise;
		});

		editor.triggerDocumentChanged();
		editor.triggerDocumentChanged();

		reads[1]?.resolve({ success: true, data: { items: [milk, bread], done: 0 } });
		await flush();
		expect(editor.status.textContent).toBe('');

		reads[0]?.resolve({
			success: false,
			error: { code: 'TIMEOUT', message: 'timed out' },
		});
		await flush();
		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);
		expect(editor.status.textContent, 'stale failed read overwrote status').toBe('');
	});

	it('keeps the newer mutation when two editor mutations resolve out of order', async () => {
		const toggles: Array<Deferred<CommandResult<Read>>> = [];
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				return Promise.resolve({ success: true, data: { items: [milk, bread], done: 0 } });
			}
			if (command === 'checklist-item-toggle') {
				const next = deferred<CommandResult<Read>>();
				toggles.push(next);
				return next.promise;
			}
			throw new Error(`unexpected command ${command}`);
		});

		const milkButton = editor.list.children[0]?.querySelector('button.item') as FakeElement;
		const breadButton = editor.list.children[1]?.querySelector('button.item') as FakeElement;
		milkButton.trigger('click');
		breadButton.trigger('click');
		expect(toggles).toHaveLength(2);

		// Second toggle resolves first with both done; first toggle resolves later with only Milk done.
		toggles[1]?.resolve({
			success: true,
			data: { item: breadDone, items: [milkDone, breadDone], done: 2 },
		});
		await flush();
		expect(editor.shown()).toEqual(['[x] Milk', '[x] Bread']);

		toggles[0]?.resolve({
			success: true,
			data: { item: milkDone, items: [milkDone, bread], done: 1 },
		});
		await flush();
		expect(editor.shown(), 'earlier mutation response reverted a newer toggle').toEqual([
			'[x] Milk',
			'[x] Bread',
		]);
		expect(editor.summary.textContent).toBe('2 of 2 done');
	});

	it('keeps a form add result when an earlier slow checklist-get resolves afterward', async () => {
		let staleRead: Deferred<CommandResult<Read>> | undefined;
		let readCount = 0;
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				readCount += 1;
				if (readCount === 1) {
					return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
				}
				staleRead = deferred<CommandResult<Read>>();
				return staleRead.promise;
			}
			if (command === 'checklist-item-add') {
				return Promise.resolve({
					success: true,
					data: { item: bread, items: [milk, bread], done: 0 },
				});
			}
			throw new Error(`unexpected command ${command}`);
		});

		editor.triggerDocumentChanged();
		expect(staleRead).toBeDefined();

		editor.field.value = 'Bread';
		editor.form.trigger('submit');
		await flush();
		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);

		staleRead?.resolve({ success: true, data: { items: [milk], done: 0 } });
		await flush();
		expect(editor.shown(), 'stale read reverted the added item').toEqual(['[ ] Milk', '[ ] Bread']);
		expect(editor.summary.textContent).toBe('0 of 2 done');
	});

	it('renders an earlier read when a newer checklist-get fails', async () => {
		const reads: Array<Deferred<CommandResult<Read>>> = [];
		let readCount = 0;
		const editor = await mountEditor(() => {
			readCount += 1;
			if (readCount === 1) {
				return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
			}
			const next = deferred<CommandResult<Read>>();
			reads.push(next);
			return next.promise;
		});

		editor.triggerDocumentChanged();
		editor.triggerDocumentChanged();
		expect(reads).toHaveLength(2);

		// Newer read fails first; earlier read still carries valid data and should update the list.
		reads[1]?.resolve({
			success: false,
			error: { code: 'RATE_LIMITED', message: 'too many calls' },
		});
		await flush();
		expect(editor.status.textContent).toBe('Could not read this checklist: too many calls.');

		reads[0]?.resolve({ success: true, data: { items: [milk, bread], done: 0 } });
		await flush();
		expect(editor.shown(), 'failed newer read blocked earlier good read from rendering').toEqual([
			'[ ] Milk',
			'[ ] Bread',
		]);
		expect(editor.status.textContent).toBe('Could not read this checklist: too many calls.');
	});

	it('renders a pending add when a newer checklist-get fails first without clearing the read error', async () => {
		let pendingAdd: Deferred<CommandResult<Read>> | undefined;
		let failingRead: Deferred<CommandResult<Read>> | undefined;
		let readCount = 0;
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				readCount += 1;
				if (readCount === 1) {
					return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
				}
				failingRead = deferred<CommandResult<Read>>();
				return failingRead.promise;
			}
			if (command === 'checklist-item-add') {
				pendingAdd = deferred<CommandResult<Read>>();
				return pendingAdd.promise;
			}
			throw new Error(`unexpected command ${command}`);
		});

		editor.field.value = 'Bread';
		editor.form.trigger('submit');
		editor.triggerDocumentChanged();
		expect(pendingAdd).toBeDefined();
		expect(failingRead).toBeDefined();

		failingRead?.resolve({
			success: false,
			error: { code: 'RATE_LIMITED', message: 'too many calls' },
		});
		await flush();
		expect(editor.status.textContent).toBe('Could not read this checklist: too many calls.');

		pendingAdd?.resolve({
			success: true,
			data: { item: bread, items: [milk, bread], done: 0 },
		});
		await flush();
		expect(editor.shown(), 'failed newer read blocked pending add from rendering').toEqual([
			'[ ] Milk',
			'[ ] Bread',
		]);
		expect(editor.status.textContent, 'earlier add cleared newer read error').toBe(
			'Could not read this checklist: too many calls.'
		);
	});
});
