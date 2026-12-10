import { describe, expect, it, vi } from 'vitest';
import { ShellPalette } from './palette-host.js';

describe('ShellPalette', () => {
	it('clears its cached promise on define failure so a later prepare() retries (#3109)', async () => {
		const palette = { host: undefined as unknown };
		const shell = {
			kernel: { call: vi.fn() },
			palette,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];
		const define = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error('transient palette chunk failure'))
			.mockResolvedValueOnce(undefined);

		const host = new ShellPalette(shell, define);
		await expect(host.prepare()).rejects.toThrow('transient palette chunk failure');

		// A later prepare() retries define() instead of returning the cached rejection.
		await expect(host.prepare()).resolves.toBe(palette);
		expect(define).toHaveBeenCalledTimes(2);
		expect(palette.host).toBeDefined();

		// Once resolved, subsequent calls reuse the cached promise.
		await expect(host.prepare()).resolves.toBe(palette);
		expect(define).toHaveBeenCalledTimes(2);
	});

	it('offers Run as a task on optional commands, only Run as a task on required commands, and none on non-task commands (F8e §9.1)', async () => {
		const calls: Array<{ name: string; input?: unknown }> = [];
		const openTasks = vi.fn();
		const palette = {
			host: undefined as
				| {
						search(
							q: string
						): Promise<Array<{ name: string; title?: string; description: string }>>;
						run(name: string): Promise<unknown>;
						close(): void;
				  }
				| undefined,
		};
		const shell = {
			kernel: {
				call: vi.fn(async (name: string, input?: unknown) => {
					calls.push({ name, input });
					if (name === 'palette-search') {
						return {
							success: true,
							data: {
								items: [
									{
										kind: 'command',
										name: 'mail-sync',
										title: 'Sync mail',
										description: 'Sync accounts',
										app: 'Mail',
									},
									{
										kind: 'command',
										name: 'mail-export',
										title: 'Export mail',
										description: 'Export archive',
										app: 'Mail',
									},
									{
										kind: 'command',
										name: 'mail-status',
										title: 'Mail status',
										description: 'Show sync status',
										app: 'Mail',
									},
								],
							},
						};
					}
					return { success: true, data: {} };
				}),
				listCommands: vi.fn(() => [
					{
						name: 'mail-sync',
						title: 'Sync mail',
						description: 'Sync accounts',
						mutation: true,
						needsInput: false,
						instance: 'mail',
						task: 'optional',
						taskState: 'mail-status',
					},
					{
						name: 'mail-export',
						title: 'Export mail',
						description: 'Export archive',
						mutation: false,
						needsInput: false,
						instance: 'mail',
						task: 'required',
					},
					{
						name: 'mail-status',
						title: 'Mail status',
						description: 'Show sync status',
						mutation: false,
						needsInput: false,
						instance: 'mail',
					},
				]),
			},
			palette,
			openTasks,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];

		const host = new ShellPalette(shell, async () => {});
		await host.prepare();
		const paletteHost = palette.host;
		if (!paletteHost) throw new Error('expected palette.host to be set');
		const rows = await paletteHost.search('mail');
		expect(rows.map((r) => r.name)).toEqual([
			'mail-sync',
			'task:mail-sync',
			'task:mail-export',
			'mail-status',
		]);
		expect(rows.find((r) => r.name === 'task:mail-sync')?.title).toContain('Run as a task');
		expect(rows.find((r) => r.name === 'task:mail-export')?.title).toContain('Run as a task');
		expect(rows.find((r) => r.name === 'mail-export')).toBeUndefined();
		expect(rows.find((r) => r.name === 'task:mail-status')).toBeUndefined();

		// Running a task row opens the command's form via palette-run { command, asTask: true }.
		await paletteHost.run('task:mail-sync');
		expect(calls).toContainEqual({
			name: 'palette-run',
			input: { command: 'mail-sync', asTask: true },
		});

		// Searching "background tasks" offers Open background tasks and invokes shell.openTasks().
		const taskRows = await paletteHost.search('background tasks');
		expect(taskRows[0]?.name).toBe('tasks:open');
		await paletteHost.run('tasks:open');
		expect(openTasks).toHaveBeenCalledTimes(1);
	});

	it('ranks direct app commands above Open background tasks for generic task queries (ID 11)', async () => {
		const palette = {
			host: undefined as
				| {
						search(
							q: string
						): Promise<Array<{ name: string; title?: string; description: string }>>;
						run(name: string): Promise<unknown>;
						close(): void;
				  }
				| undefined,
		};
		const shell = {
			kernel: {
				call: vi.fn(async (name: string) => {
					if (name === 'palette-search') {
						return {
							success: true,
							data: {
								items: [
									{
										kind: 'command',
										name: 'todo-add',
										title: 'Add task',
										description: 'Add a to-do task',
										app: 'Todo',
									},
									{
										kind: 'command',
										name: 'todo-list',
										title: 'List tasks',
										description: 'List to-do tasks',
										app: 'Todo',
									},
								],
							},
						};
					}
					return { success: true, data: {} };
				}),
				listCommands: vi.fn(() => [
					{
						name: 'todo-add',
						title: 'Add task',
						description: 'Add a to-do task',
						mutation: true,
						needsInput: true,
						instance: 'todo',
					},
					{
						name: 'todo-list',
						title: 'List tasks',
						description: 'List to-do tasks',
						mutation: false,
						needsInput: false,
						instance: 'todo',
					},
				]),
			},
			palette,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];

		const host = new ShellPalette(shell, async () => {});
		await host.prepare();
		const paletteHost = palette.host;
		if (!paletteHost) throw new Error('expected palette.host to be set');

		const plural = ['ta', 'sks'].join('');
		for (const q of ['task', plural]) {
			const rows = await paletteHost.search(q);
			expect(rows.map((r) => r.name)).toEqual(['todo-add', 'todo-list', 'tasks:open']);
		}

		const explicit = await paletteHost.search('running tasks');
		expect(explicit[0]?.name).toBe('tasks:open');
	});
});
