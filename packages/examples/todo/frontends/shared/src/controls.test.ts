/**
 * @fileoverview Unit tests for {@link TodoControls} multi-call take-back, partial restore, and
 * failure preservation (Controls Phase D, #2490).
 */

import { describe, expect, it } from 'vitest';
import { createMockField, mockForm } from '../test/mock-controls.ts';
import { TodoControls } from './controls.js';

describe('TodoControls', () => {
	it('accumulates pending restores across multiple control-set calls and restores every filled control on takeBack', async () => {
		const title = createMockField('violet-text-field', 'title', 'New todo', '');
		const priority = createMockField('violet-select', 'priority', 'Priority', 'medium', [
			{ value: 'low', labelText: 'Low' },
			{ value: 'medium', labelText: 'Medium' },
			{ value: 'high', labelText: 'High' },
		]);
		const controls = new TodoControls();
		const unbind = controls.bindForm(mockForm([title, priority]));

		const list = (await controls.execute('control-list', {})) as {
			success: boolean;
			data?: { controls: Array<{ id: string; rev: string }> };
		};
		expect(list.success).toBe(true);
		const titleRev = list.data?.controls.find((c) => c.id === 'title')?.rev ?? '';
		const priorityRev = list.data?.controls.find((c) => c.id === 'priority')?.rev ?? '';

		// Fill title and priority in two separate control-set calls.
		const set1 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Buy potting soil', rev: titleRev }],
		});
		const set2 = await controls.execute('control-set', {
			values: [{ id: 'priority', value: 'High', rev: priorityRev }],
		});
		expect(set1.success).toBe(true);
		expect(set2.success).toBe(true);
		expect(title.value).toBe('Buy potting soil');
		expect(priority.value).toBe('high');
		expect([...controls.current.filledIds].sort()).toEqual(['priority', 'title']);
		expect(controls.current.canTakeBack).toBe(true);

		// Taking back reverts BOTH controls, not just the second call.
		const restored = await controls.takeBack();
		expect(restored?.success).toBe(true);
		expect(title.value).toBe('');
		expect(priority.value).toBe('medium');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		unbind();
	});

	it('clears only restored marks on a partial agent control-restore and keeps marks when restore fails', async () => {
		const title = createMockField('violet-text-field', 'title', 'New todo', '');
		const priority = createMockField('violet-select', 'priority', 'Priority', 'medium', [
			{ value: 'low', labelText: 'Low' },
			{ value: 'medium', labelText: 'Medium' },
			{ value: 'high', labelText: 'High' },
		]);
		const controls = new TodoControls();
		const unbind = controls.bindForm(mockForm([title, priority]));

		const list = (await controls.execute('control-list', {})) as {
			data?: { controls: Array<{ id: string; rev: string }> };
		};
		const titleRev = list.data?.controls.find((c) => c.id === 'title')?.rev ?? '';
		const priorityRev = list.data?.controls.find((c) => c.id === 'priority')?.rev ?? '';

		const set1 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Water tomatoes', rev: titleRev }],
		});
		const set2 = await controls.execute('control-set', {
			values: [{ id: 'priority', value: 'High', rev: priorityRev }],
		});
		expect(set1.success).toBe(true);
		expect(set2.success).toBe(true);

		// Agent restores only priority: title must keep its mark and stay take-backable.
		const partial = await controls.execute(
			'control-restore',
			set2.undoArgs as Record<string, unknown>
		);
		expect(partial.success).toBe(true);
		expect(priority.value).toBe('medium');
		expect(title.value).toBe('Water tomatoes');
		expect(controls.current.filledIds).toEqual(['title']);
		expect(controls.current.canTakeBack).toBe(true);

		// If takeBack fails while writing back, marks and pending restore stay intact.
		title.failNextWrite = true;
		const failed = await controls.takeBack();
		expect(failed?.success).toBe(false);
		expect(title.value).toBe('Water tomatoes');
		expect(controls.current.filledIds).toEqual(['title']);
		expect(controls.current.canTakeBack).toBe(true);

		// Retrying takeBack now succeeds and clears the remaining mark.
		const retried = await controls.takeBack();
		expect(retried?.success).toBe(true);
		expect(title.value).toBe('');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		unbind();
	});

	it('restores the person pre-copilot value when the copilot fills the same control twice and keeps the mark if only one step is restored', async () => {
		const title = createMockField('violet-text-field', 'title', 'New todo', '');
		title.required = true;
		const controls = new TodoControls();
		const unbind = controls.bindForm(mockForm([title]));

		const list1 = (await controls.execute('control-list', {})) as {
			data?: { controls: Array<{ id: string; rev: string }> };
		};
		const rev0 = list1.data?.controls.find((c) => c.id === 'title')?.rev ?? '';

		// First copilot fill: '' -> 'Buy soil'
		const set1 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Buy soil', rev: rev0 }],
		});
		expect(set1.success).toBe(true);
		const rev1 = (set1.undoArgs as { controls: Array<{ rev: string }> }).controls[0]?.rev ?? '';

		// Second copilot fill on the same control: 'Buy soil' -> 'Buy potting soil'
		const set2 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Buy potting soil', rev: rev1 }],
		});
		expect(set2.success).toBe(true);
		expect(title.value).toBe('Buy potting soil');

		// Person clicks Take back: control must return all the way to '' (not 'Buy soil'), clearing mark.
		const restored = await controls.takeBack();
		expect(restored?.success).toBe(true);
		expect(title.value).toBe('');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		// If the agent itself calls control-restore after filling twice, the control holds the
		// copilot's first value ('First draft') and must keep its agent-filled mark.
		const list2 = (await controls.execute('control-list', {})) as {
			data?: { controls: Array<{ id: string; rev: string }> };
		};
		const revA = list2.data?.controls.find((c) => c.id === 'title')?.rev ?? '';
		const a1 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'First draft', rev: revA }],
		});
		const revB = (a1.undoArgs as { controls: Array<{ rev: string }> }).controls[0]?.rev ?? '';
		const a2 = await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Second draft', rev: revB }],
		});
		await controls.execute('control-restore', a2.undoArgs as Record<string, unknown>);
		expect(title.value).toBe('First draft');
		expect(controls.current.filledIds).toEqual(['title']);
		expect(controls.current.canTakeBack).toBe(true);

		// Person can still click Take back to finish restoring all the way to ''.
		const finished = await controls.takeBack();
		expect(finished?.success).toBe(true);
		expect(title.value).toBe('');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		unbind();
	});

	it('keeps agent-filled mark and pending restore when control-restore skips a control as not-editable', async () => {
		const title = createMockField('violet-text-field', 'title', 'New todo', '');
		const controls = new TodoControls();
		const unbind = controls.bindForm(mockForm([title]));

		const list = (await controls.execute('control-list', {})) as {
			data?: { controls: Array<{ id: string; rev: string }> };
		};
		const titleRev = list.data?.controls.find((c) => c.id === 'title')?.rev ?? '';
		await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Locked draft', rev: titleRev }],
		});
		expect(title.value).toBe('Locked draft');
		expect(controls.current.filledIds).toEqual(['title']);

		// Control becomes disabled before takeBack runs: restore skips it as 'not-editable'.
		// The copilot's value is still there, so the mark and Take back must remain.
		title.effectiveDisabled = true;
		const skipped = await controls.takeBack();
		expect(skipped?.success).toBe(true);
		expect(title.value).toBe('Locked draft');
		expect(controls.current.filledIds).toEqual(['title']);
		expect(controls.current.canTakeBack).toBe(true);

		// Once re-enabled, Take back restores it and clears the mark.
		title.effectiveDisabled = false;
		const restored = await controls.takeBack();
		expect(restored?.success).toBe(true);
		expect(title.value).toBe('');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		unbind();
	});

	it('clears only marks at or before throughVersion and keeps post-submit fills take-backable to their pre-post-submit value', async () => {
		const title = createMockField('violet-text-field', 'title', 'New todo', '');
		const priority = createMockField('violet-select', 'priority', 'Priority', 'medium', [
			{ value: 'low', labelText: 'Low' },
			{ value: 'medium', labelText: 'Medium' },
			{ value: 'high', labelText: 'High' },
		]);
		const controls = new TodoControls();
		const unbind = controls.bindForm(mockForm([title, priority]));

		const listRevs = async () => {
			const list = (await controls.execute('control-list', {})) as {
				data?: { controls: Array<{ id: string; rev: string }> };
			};
			return new Map((list.data?.controls ?? []).map((c) => [c.id, c.rev]));
		};

		// Pre-submit copilot fills on both controls.
		let revs = await listRevs();
		await controls.execute('control-set', {
			values: [
				{ id: 'title', value: 'First draft', rev: revs.get('title') },
				{ id: 'priority', value: 'High', rev: revs.get('priority') },
			],
		});
		const submitVersion = controls.markVersion;

		// Copilot fills title twice while the first save is in flight; priority is untouched.
		revs = await listRevs();
		await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Second draft', rev: revs.get('title') }],
		});
		revs = await listRevs();
		await controls.execute('control-set', {
			values: [{ id: 'title', value: 'Third draft', rev: revs.get('title') }],
		});

		// First save succeeds: priority clears, while title stays marked and take-backable.
		controls.clearMarks(submitVersion);
		expect(controls.current.filledIds).toEqual(['title']);
		expect(controls.current.canTakeBack).toBe(true);

		// Take back undoes only the post-submit fills on title, restoring 'First draft' and
		// leaving priority at its submitted 'high'.
		const restored = await controls.takeBack();
		expect(restored?.success).toBe(true);
		expect(title.value).toBe('First draft');
		expect(priority.value).toBe('high');
		expect(controls.current.filledIds).toEqual([]);
		expect(controls.current.canTakeBack).toBe(false);

		unbind();
	});
});
