import { describe, expect, it, vi } from 'vitest';

const nextUpdateHooks = vi.hoisted(() => [] as Array<() => void>);

vi.mock('@lushly-dev/fast-element', () => ({
	FASTElement: class {
		$fastController = { isConnected: true };
		connectedCallback(): void {}
		disconnectedCallback(): void {}
	},
	css: () => '',
	html: () => '',
	observable: () => {},
	ref: () => {},
	repeat: () => '',
	Updates: {
		next: () =>
			Promise.resolve().then(() => {
				for (const hook of nextUpdateHooks.splice(0)) hook();
			}),
	},
	when: () => '',
}));

import { TasksMain } from '../src/elements.js';
import { handlers as taskHandlers } from '../src/handlers.js';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('TasksMain', () => {
	it('control: add() clears the field when tasks-add succeeds', async () => {
		const el = new TasksMain();
		el.field = { value: 'Ship feature' } as never;
		el.context = {
			client: {
				call: async () => ({
					success: true,
					data: { task: { id: 't-1', title: 'Ship feature' } },
				}),
			},
		} as never;
		await el.add();
		expect(el.field.value).toBe('');
		expect(el.outcome).toBe('Added Ship feature');
	});

	it('add() wipes the user input field even when tasks-add fails (e.g. >120 chars)', async () => {
		const el = new TasksMain();
		const longTitle = 'a'.repeat(121);
		el.field = { value: longTitle } as never;
		el.context = {
			client: {
				call: async () => ({
					success: false,
					error: { code: 'VALIDATION_ERROR', message: 'title must be at most 120 characters' },
				}),
			},
		} as never;
		await el.add();
		expect(el.outcome).toContain('120');
		expect(el.field.value, 'failed add cleared the input field').toBe(longTitle);
	});

	it('out-of-order tasks-list read overwrites newer task state with stale title/status', async () => {
		const el = new TasksMain();
		const pending: Array<() => void> = [];
		let items: Array<{ id: string; title: string; description?: string }> = [
			{ id: 't-1', title: 'Plan' },
		];
		el.context = {
			client: {
				call: async () => {
					const snap = items.map((i) => ({ ...i }));
					await new Promise<void>((r) => pending.push(r));
					return { success: true, data: { items: snap } };
				},
			},
		} as never;
		el.selection = 't-1';
		el.connectedCallback();
		items = [{ id: 't-1', title: 'Review', description: 'Done' }];
		el.selectionChanged();
		pending[1]?.();
		await settled();
		expect(el.task).toEqual({ id: 't-1', title: 'Review', description: 'Done' });
		pending[0]?.();
		await settled();
		expect(el.task, 'stale read overwrote newer task').toEqual({
			id: 't-1',
			title: 'Review',
			description: 'Done',
		});
		el.disconnectedCallback();
	});

	it('unrelated task add clobbers the rename field while the user is typing a new title', async () => {
		const el = new TasksMain();
		const storeMap = new Map<string, unknown>([
			['next', 1],
			['t-1', { id: 't-1', title: 'Plan', done: false, seq: 1 }],
		]);
		const store = {
			get: async <T>(k: string) => storeMap.get(k) as T | undefined,
			put: async (k: string, v: unknown) => {
				storeMap.set(k, v);
			},
			delete: async (k: string) => {
				storeMap.delete(k);
			},
			list: async (prefix = '') =>
				[...storeMap.entries()]
					.filter(([k]) => k.startsWith(prefix))
					.map(([key, value]) => ({ key, value })),
		};
		el.context = {
			client: {
				call: async (name: string) =>
					name === 'tasks-list'
						? taskHandlers['tasks-list']({}, { store } as never)
						: { success: false },
			},
		} as never;
		el.rename = { value: '' } as never;
		el.selection = 't-1';
		el.connectedCallback();
		await settled();
		expect(el.rename.value).toBe('Plan');

		el.rename.value = 'Plan Q4 launch';
		await taskHandlers['tasks-add']({ title: 'Other task' }, { store } as never);
		await settled();
		el.disconnectedCallback();

		expect(el.rename.value, 'unrelated tasks-add clobbered user rename input').toBe(
			'Plan Q4 launch'
		);
	});

	it('add() keeps newer text typed while tasks-add is in flight', async () => {
		const el = new TasksMain();
		let finish: (() => void) | undefined;
		el.field = { value: 'First task' } as never;
		el.context = {
			client: {
				call: async () => {
					await new Promise<void>((r) => {
						finish = r;
					});
					return { success: true, data: { task: { id: 't-1', title: 'First task' } } };
				},
			},
		} as never;

		const adding = el.add();
		el.field.value = 'Next task';
		finish?.();
		await adding;

		expect(el.outcome).toBe('Added First task');
		expect(el.field.value).toBe('Next task');
	});

	it('populates the rename field on first selection, task switch, and deselect-reselect', async () => {
		const el = new TasksMain();
		const field = { value: '' };
		const storeMap = new Map<string, unknown>([
			['next', 2],
			['t-1', { id: 't-1', title: 'Plan', done: false, seq: 1 }],
			['t-2', { id: 't-2', title: 'Review', done: false, seq: 2 }],
		]);
		const store = {
			get: async <T>(k: string) => storeMap.get(k) as T | undefined,
			put: async (k: string, v: unknown) => {
				storeMap.set(k, v);
			},
			delete: async (k: string) => {
				storeMap.delete(k);
			},
			list: async (prefix = '') =>
				[...storeMap.entries()]
					.filter(([k]) => k.startsWith(prefix))
					.map(([key, value]) => ({ key, value })),
		};
		el.context = {
			client: {
				call: async (name: string) =>
					name === 'tasks-list'
						? taskHandlers['tasks-list']({}, { store } as never)
						: { success: false },
			},
		} as never;

		// First selection: `when` binds `ref('rename')` on the next Updates flush.
		nextUpdateHooks.push(() => {
			el.rename = field as never;
		});
		el.selection = 't-1';
		el.connectedCallback();
		await settled();
		expect(field.value).toBe('Plan');

		// Switching tasks replaces a held rename draft with the newly selected task's title.
		field.value = 't1 draft';
		el.selection = 't-2';
		el.selectionChanged();
		await settled();
		expect(field.value).toBe('Review');

		// Deselecting then reselecting reuses the bound control and overwrites any abandoned draft.
		field.value = 'abandoned draft';
		el.selection = null;
		el.selectionChanged();
		await settled();
		expect(el.task).toBeNull();

		el.selection = 't-2';
		el.selectionChanged();
		await settled();
		el.disconnectedCallback();
		expect(field.value).toBe('Review');
	});

	it('follows external renames while unmodified, preserves drafts, and syncs again once submitted', async () => {
		const el = new TasksMain();
		const storeMap = new Map<string, unknown>([
			['next', 1],
			['t-1', { id: 't-1', title: 'Plan', done: false, seq: 1 }],
		]);
		const store = {
			get: async <T>(k: string) => storeMap.get(k) as T | undefined,
			put: async (k: string, v: unknown) => {
				storeMap.set(k, v);
			},
			delete: async (k: string) => {
				storeMap.delete(k);
			},
			list: async (prefix = '') =>
				[...storeMap.entries()]
					.filter(([k]) => k.startsWith(prefix))
					.map(([key, value]) => ({ key, value })),
		};
		el.context = {
			client: {
				call: async (name: string, input?: Record<string, string>) => {
					if (name === 'tasks-list') return taskHandlers['tasks-list']({}, { store } as never);
					if (name === 'tasks-rename')
						return taskHandlers['tasks-rename'](
							input as { task: string; title: string },
							{ store } as never
						);
					return { success: false };
				},
			},
		} as never;
		el.rename = { value: '' } as never;
		el.selection = 't-1';
		el.connectedCallback();
		await settled();
		expect(el.rename.value).toBe('Plan');

		// Repeated external renames keep an unmodified field in sync.
		await taskHandlers['tasks-rename']({ task: 't-1', title: 'Plan v1' }, { store } as never);
		await settled();
		expect(el.rename.value).toBe('Plan v1');

		await taskHandlers['tasks-rename']({ task: 't-1', title: 'Plan v2' }, { store } as never);
		await settled();
		expect(el.rename.value).toBe('Plan v2');

		// User starts typing; an external rename must not clobber their draft.
		el.rename.value = '  Plan Q4  ';
		await taskHandlers['tasks-rename']({ task: 't-1', title: 'Plan v3' }, { store } as never);
		await settled();
		expect(el.rename.value).toBe('  Plan Q4  ');

		// Submitting trims and syncs the field; a later external rename updates it again.
		await el.renameTask();
		await settled();
		expect(el.rename.value).toBe('Plan Q4');

		await taskHandlers['tasks-rename']({ task: 't-1', title: 'Plan Q4 final' }, { store } as never);
		await settled();
		el.disconnectedCallback();
		expect(el.rename.value).toBe('Plan Q4 final');
	});

	it('ignores a tasks-list response that resolves after disconnect', async () => {
		const el = new TasksMain();
		let finish: (() => void) | undefined;
		el.context = {
			client: {
				call: async () => {
					await new Promise<void>((r) => {
						finish = r;
					});
					return { success: true, data: { items: [{ id: 't-1', title: 'Plan' }] } };
				},
			},
		} as never;
		el.selection = 't-1';
		el.connectedCallback();
		el.disconnectedCallback();
		finish?.();
		await settled();
		expect(el.task).toBeNull();
	});

	it('keeps the selected task and draft on a failed refresh, and clears them on genuine removal', async () => {
		const el = new TasksMain();
		let listResult:
			| { success: true; data: { items: Array<{ id: string; title: string }> } }
			| { success: false; error: { code: string; message: string } } = {
			success: true,
			data: { items: [{ id: 't-1', title: 'Plan' }] },
		};
		el.context = {
			client: {
				call: async (name: string) => (name === 'tasks-list' ? listResult : { success: false }),
			},
		} as never;
		el.rename = { value: '' } as never;
		el.selection = 't-1';
		el.connectedCallback();
		await settled();
		expect(el.task).toEqual({ id: 't-1', title: 'Plan' });
		expect(el.rename.value).toBe('Plan');

		el.rename.value = 'Plan Q4';
		listResult = {
			success: false,
			error: { code: 'STORE_UNAVAILABLE', message: 'Temporary read failure' },
		};
		el.selectionChanged();
		await settled();
		expect(el.task, 'failed refresh hid the selected task').toEqual({ id: 't-1', title: 'Plan' });
		expect(el.rename.value, 'failed refresh lost the rename draft').toBe('Plan Q4');

		// A later successful refresh still preserves the unsaved draft.
		listResult = { success: true, data: { items: [{ id: 't-1', title: 'Plan v2' }] } };
		el.selectionChanged();
		await settled();
		expect(el.task).toEqual({ id: 't-1', title: 'Plan v2' });
		expect(el.rename.value).toBe('Plan Q4');

		// Switching to another task when the read fails clears the previous task.
		listResult = {
			success: false,
			error: { code: 'STORE_UNAVAILABLE', message: 'Temporary read failure' },
		};
		el.selection = 't-2';
		el.selectionChanged();
		await settled();
		expect(el.task).toBeNull();

		// Re-select t-1, then genuinely remove it from the list.
		listResult = { success: true, data: { items: [{ id: 't-1', title: 'Plan' }] } };
		el.selection = 't-1';
		el.selectionChanged();
		await settled();
		expect(el.task).toEqual({ id: 't-1', title: 'Plan' });
		expect(el.rename.value).toBe('Plan');

		el.rename.value = 'Plan Q4';
		listResult = { success: true, data: { items: [] } };
		el.selectionChanged();
		await settled();
		expect(el.task).toBeNull();

		// Restoring the same task ID after genuine removal syncs to its stored title rather than the stale draft.
		listResult = { success: true, data: { items: [{ id: 't-1', title: 'Plan' }] } };
		el.selectionChanged();
		await settled();
		expect(el.task).toEqual({ id: 't-1', title: 'Plan' });
		expect(el.rename.value).toBe('Plan');
		el.disconnectedCallback();
	});

	it('ignores an action response that resolves after disconnect', async () => {
		const el = new TasksMain();
		let finishAdd: (() => void) | undefined;
		el.field = { value: 'Follow up' } as never;
		el.context = {
			client: {
				call: async () => {
					await new Promise<void>((r) => {
						finishAdd = r;
					});
					return { success: true, data: { task: { id: 't-2', title: 'Follow up' } } };
				},
			},
		} as never;
		const adding = el.add();
		el.disconnectedCallback();
		finishAdd?.();
		await adding;
		expect(el.outcome).toBe('');
	});

	it('keeps the newer action error when an earlier successful action resolves later', async () => {
		const el = new TasksMain();
		let finishAdd: (() => void) | undefined;
		let finishComplete: (() => void) | undefined;
		el.field = { value: 'Follow up' } as never;
		el.task = { id: 't-1', title: 'Plan' };
		el.context = {
			client: {
				call: async (name: string) => {
					if (name === 'tasks-add') {
						await new Promise<void>((r) => {
							finishAdd = r;
						});
						return { success: true, data: { task: { id: 't-2', title: 'Follow up' } } };
					}
					if (name === 'tasks-complete') {
						await new Promise<void>((r) => {
							finishComplete = r;
						});
						return {
							success: false,
							error: { code: 'TASK_NOT_FOUND', message: 'No task t-1 in this project' },
						};
					}
					return { success: false };
				},
			},
		} as never;

		const adding = el.add();
		const completing = el.complete();

		finishComplete?.();
		await completing;
		expect(el.outcome).toBe('No task t-1 in this project');

		finishAdd?.();
		await adding;
		expect(el.outcome, 'earlier success overwrote newer error').toBe('No task t-1 in this project');
	});

	it('keeps a newer validation error when an earlier action resolves later', async () => {
		const el = new TasksMain();
		let finishAdd: (() => void) | undefined;
		el.field = { value: 'Follow up' } as never;
		el.context = {
			client: {
				call: async () => {
					await new Promise<void>((r) => {
						finishAdd = r;
					});
					return { success: true, data: { task: { id: 't-2', title: 'Follow up' } } };
				},
			},
		} as never;

		const adding = el.add();
		el.field.value = '   ';
		await el.add();
		expect(el.outcome).toBe('Name the task first');

		finishAdd?.();
		await adding;
		expect(el.outcome, 'earlier success overwrote newer validation error').toBe(
			'Name the task first'
		);
	});
});
