/**
 * Regressions for #6062 review finding 2 and #6819: stale mutation successes and earlier failed
 * reads must never clear or overwrite a newer error in the checklist editor's `#status` line,
 * delayed adds must keep drafts edited after submission, and read recovery must clear only
 * superseded read errors without erasing a newer validation message.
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

	it('keeps a newer draft typed before a delayed checklist-item-add resolves', async () => {
		const adds: Array<Deferred<CommandResult<Read>>> = [];
		const eggs = { id: 'itm_cccccccccc', text: 'Eggs', done: false };
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
			}
			if (command === 'checklist-item-add') {
				const next = deferred<CommandResult<Read>>();
				adds.push(next);
				return next.promise;
			}
			throw new Error(`unexpected command ${command}`);
		});

		editor.field.value = 'Bread';
		editor.field.trigger('input');
		editor.form.trigger('submit');
		expect(adds).toHaveLength(1);

		// User starts typing the next item before the first add reply arrives.
		editor.field.value = 'Eggs';
		editor.field.trigger('input');

		adds[0]?.resolve({
			success: true,
			data: { item: bread, items: [milk, bread], done: 0 },
		});
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);
		expect(editor.field.value, 'delayed add erased the next draft').toBe('Eggs');
		expect(editor.status.textContent).toBe('Added Bread.');

		// Retyping the exact same text while an add is in flight still preserves the new draft.
		editor.form.trigger('submit');
		expect(adds).toHaveLength(2);
		editor.field.value = '';
		editor.field.trigger('input');
		editor.field.value = 'Eggs';
		editor.field.trigger('input');
		adds[1]?.resolve({
			success: true,
			data: { item: eggs, items: [milk, bread, eggs], done: 0 },
		});
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread', '[ ] Eggs']);
		expect(editor.field.value, 'delayed add erased a retyped identical draft').toBe('Eggs');
		expect(editor.status.textContent).toBe('Added Eggs.');

		// Submitting without further edits clears the field once it succeeds.
		editor.form.trigger('submit');
		expect(adds).toHaveLength(3);
		adds[2]?.resolve({
			success: true,
			data: { item: eggs, items: [milk, bread, eggs], done: 0 },
		});
		await flush();

		expect(editor.field.value).toBe('');
		expect(editor.status.textContent).toBe('Added Eggs.');
	});

	it('keeps newer empty-field validation state when an earlier delayed add resolves', async () => {
		let pendingAdd: Deferred<CommandResult<Read>> | undefined;
		const editor = await mountEditor((command) => {
			if (command === 'checklist-get') {
				return Promise.resolve({ success: true, data: { items: [milk], done: 0 } });
			}
			if (command === 'checklist-item-add') {
				pendingAdd = deferred<CommandResult<Read>>();
				return pendingAdd.promise;
			}
			throw new Error(`unexpected command ${command}`);
		});

		editor.field.value = 'Bread';
		editor.field.trigger('input');
		editor.form.trigger('submit');
		expect(pendingAdd).toBeDefined();

		editor.field.value = '';
		editor.field.trigger('input');
		editor.form.trigger('submit');
		expect(editor.field.getAttribute('aria-invalid')).toBe('true');
		expect(editor.field.getAttribute('aria-describedby')).toBe('status');
		expect(editor.status.textContent).toBe('Write the item first.');

		pendingAdd?.resolve({
			success: true,
			data: { item: bread, items: [milk, bread], done: 0 },
		});
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);
		expect(editor.field.getAttribute('aria-invalid')).toBe('true');
		expect(editor.field.getAttribute('aria-describedby')).toBe('status');
		expect(editor.status.textContent).toBe('Write the item first.');
		expect(editor.status.dataset.tone).toBe('danger');
	});

	it('clears a failed initial read error after a subsequent refresh succeeds', async () => {
		let readCount = 0;
		const editor = await mountEditor((command) => {
			expect(command).toBe('checklist-get');
			readCount += 1;
			if (readCount === 1) {
				return Promise.resolve({
					success: false,
					error: { code: 'TIMEOUT', message: 'timed out' },
				});
			}
			return Promise.resolve({
				success: true,
				data: { items: [milk], done: 0 },
			});
		});

		expect(editor.status.textContent).toBe('Could not read this checklist: timed out.');
		expect(editor.status.dataset.tone).toBe('danger');

		editor.triggerDocumentChanged();
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk']);
		expect(editor.status.textContent, 'successful refresh left the old read error visible').toBe(
			''
		);
		expect(editor.status.dataset.tone).toBeUndefined();
	});

	it('keeps a newer validation message when a refresh succeeds after a failed read', async () => {
		let readCount = 0;
		let inFlightRefresh: Deferred<CommandResult<Read>> | undefined;
		const editor = await mountEditor((command) => {
			expect(command).toBe('checklist-get');
			readCount += 1;
			if (readCount === 1) {
				return Promise.resolve({
					success: false,
					error: { code: 'TIMEOUT', message: 'timed out' },
				});
			}
			if (readCount === 2) {
				inFlightRefresh = deferred<CommandResult<Read>>();
				return inFlightRefresh.promise;
			}
			return Promise.resolve({
				success: true,
				data: { items: [milk, bread], done: 0 },
			});
		});

		expect(editor.status.textContent).toBe('Could not read this checklist: timed out.');

		// A refresh starts, then the user triggers empty-field validation before it resolves.
		editor.triggerDocumentChanged();
		expect(inFlightRefresh).toBeDefined();

		editor.field.value = '';
		editor.form.trigger('submit');
		expect(editor.status.textContent).toBe('Write the item first.');
		expect(editor.status.dataset.tone).toBe('danger');
		expect(editor.field.getAttribute('aria-invalid')).toBe('true');
		expect(editor.field.getAttribute('aria-describedby')).toBe('status');

		inFlightRefresh?.resolve({
			success: true,
			data: { items: [milk], done: 0 },
		});
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk']);
		expect(editor.status.textContent).toBe('Write the item first.');
		expect(editor.status.dataset.tone).toBe('danger');
		expect(editor.field.getAttribute('aria-invalid')).toBe('true');
		expect(editor.field.getAttribute('aria-describedby')).toBe('status');

		// A later refresh started after the validation message must also leave it intact.
		editor.triggerDocumentChanged();
		await flush();

		expect(editor.shown()).toEqual(['[ ] Milk', '[ ] Bread']);
		expect(editor.status.textContent).toBe('Write the item first.');
		expect(editor.status.dataset.tone).toBe('danger');
		expect(editor.field.getAttribute('aria-invalid')).toBe('true');
		expect(editor.field.getAttribute('aria-describedby')).toBe('status');
	});
});
