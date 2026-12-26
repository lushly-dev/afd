/**
 * Regressions for #6062 review finding 2: stale mutation successes and earlier failed reads
 * must never clear or overwrite a newer error in the checklist editor's `#status` line.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
	bread,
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

describe('checklist editor status turn guard', () => {
	it('keeps a newer mutation error when an earlier toggle succeeds afterward', async () => {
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

		// Newer toggle fails first; earlier toggle then succeeds and updates the list without erasing the error.
		toggles[1]?.resolve({
			success: false,
			error: { code: 'RATE_LIMITED', message: 'too many calls' },
		});
		await flush();
		expect(editor.status.textContent).toBe('Not changed: too many calls.');

		toggles[0]?.resolve({
			success: true,
			data: { item: milkDone, items: [milkDone, bread], done: 1 },
		});
		await flush();
		expect(editor.shown()).toEqual(['[x] Milk', '[ ] Bread']);
		expect(editor.status.textContent, 'earlier toggle success erased newer refusal').toBe(
			'Not changed: too many calls.'
		);
	});

	it('keeps a newer mutation error when an earlier slow checklist-get fails afterward', async () => {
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
					success: false,
					error: { code: 'RATE_LIMITED', message: 'too many calls' },
				});
			}
			throw new Error(`unexpected command ${command}`);
		});

		editor.triggerDocumentChanged();
		expect(staleRead).toBeDefined();

		const toggleButton = editor.list.children[0]?.querySelector('button.item') as FakeElement;
		toggleButton.trigger('click');
		await flush();
		expect(editor.status.textContent).toBe('Not changed: too many calls.');

		staleRead?.resolve({
			success: false,
			error: { code: 'TIMEOUT', message: 'timed out' },
		});
		await flush();
		expect(editor.status.textContent, 'earlier failed read overwrote newer mutation error').toBe(
			'Not changed: too many calls.'
		);
	});
});
