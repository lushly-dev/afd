import { describe, expect, it, vi } from 'vitest';
import type { PaletteResult } from './palette.js';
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

	/** A host over `call`, and what its shell was asked to copy. */
	const hosted = async (call: (name: string, input?: unknown) => Promise<unknown>) => {
		const palette = {
			host: undefined as
				| { search(q: string): Promise<PaletteResult[]>; run(name: string): Promise<unknown> }
				| undefined,
		};
		const copyForAgent = vi.fn(async (_what?: unknown) => {});
		const shell = {
			kernel: { call, personCall: () => call, listCommands: () => [] },
			palette,
			copyForAgent,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];
		await new ShellPalette(shell, async () => {}).prepare();
		return { ...(palette.host as NonNullable<typeof palette.host>), copyForAgent };
	};
	const document = (name: string, title: string) => ({
		kind: 'document',
		name,
		title,
		description: 'Memos',
	});

	it('offers to copy what is open for an agent, whatever that is as it is pressed (D262)', async () => {
		const call = vi.fn(async (_name: string, _input?: unknown) => ({
			success: true,
			data: { items: [document('doc_1', 'Copyright notes')] },
		}));
		const host = await hosted(call);
		const titles = async (query: string) => (await host.search(query)).map((row) => row.title);
		for (const query of ['copy', 'Copy for an a', ' copy ']) {
			expect((await titles(query))[0], query).toBe('Copy for an agent');
		}
		// Other words that begin so are what they say: "cop" is as much the copilot's.
		for (const query of ['', 'cop', 'copyright', 'copy of budget', 'homepage copy', 'referral']) {
			expect(await titles(query), query).toEqual(['Copyright notes']);
		}
		await titles('copy');
		call.mockClear();
		await host.run('here:copy');
		// The shell reads it, and nothing was read for the row.
		expect(host.copyForAgent.mock.calls).toEqual([[]]);
		expect(call.mock.calls.map(([name]) => name)).toEqual(['palette-close']);
	});

	it('runs a row it still shows while the next search is on its way', async () => {
		const call = vi.fn(async (_name: string, _input?: unknown) => ({
			success: true,
			data: { items: [document('doc_1', 'Copyright notes')] },
		}));
		const host = await hosted(call);
		// At each moment of that search.
		for (let moments = 0; moments < 24; moments += 1) {
			await host.search('cop');
			const next = host.search('copy');
			for (let moment = 0; moment < moments; moment += 1) await null;
			call.mockClear();
			await host.run('doc_1');
			expect(call.mock.calls[0]?.[0], `${moments}`).toBe('document-open');
			await next;
		}
	});

	it('runs the rows it shows when an earlier search ends last', async () => {
		const ends: Array<() => void> = [];
		const call = vi.fn(async (name: string, input?: unknown) => {
			const { query } = (input ?? {}) as { query?: string };
			if (query === 'no') await new Promise<void>((end) => ends.push(end));
			const items = [query === 'no' ? document('doc_1', 'Note') : document('doc_2', 'Notice')];
			return { success: true, data: { items: name === 'palette-search' ? items : [] } };
		});
		const host = await hosted(call);
		const earlier = host.search('no');
		expect((await host.search('not')).map((row) => row.name)).toEqual(['doc_2']);
		for (const end of ends) end();
		await earlier;
		await host.run('doc_2');
		expect(call).toHaveBeenCalledWith('document-open', { document: 'doc_2', preview: false });
	});

	it('opens the app of its row, though a command has the same name (D272)', async () => {
		const call = vi.fn(async (_name: string, _input?: unknown) => ({
			success: true,
			data: {
				items: [
					{ kind: 'app', name: 'stationer', title: 'Open Stationer', description: 'Not connected' },
					document('stationer', 'Stationer'),
				],
			},
		}));
		const host = await hosted(call);
		const [app, named] = await host.search('stationer');
		expect(app).toMatchObject({ title: 'Open Stationer', description: 'Not connected' });
		expect(app?.disabled).toBe(false);
		expect(app?.name).not.toBe(named?.name);
		await host.run(app?.name ?? '');
		expect(call).toHaveBeenCalledWith('app-open', { instance: 'stationer' });
		await host.run(named?.name ?? '');
		expect(call).toHaveBeenCalledWith('document-open', {
			document: 'stationer',
			preview: false,
		});
	});

	it('dims the row of an app that does not open here, which says why (D272)', async () => {
		const description = 'Choose a project to open Stationer';
		const app = { kind: 'app', name: 'work', title: 'Open Stationer', description, disabled: true };
		const host = await hosted(vi.fn(async () => ({ success: true, data: { items: [app] } })));
		expect(await host.search('stationer')).toMatchObject([{ description, disabled: true }]);
	});

	it('gives what New makes the same row in every search', async () => {
		const made = ['alpha', 'beta'].map((template) => ({
			kind: 'document',
			type: 'memos',
			template,
			title: template,
			icon: 'note',
			recent: false,
		}));
		vi.doMock('../new/new-menu.js', () => ({ readNew: async () => made }));
		const host = await hosted(async () => ({ success: true, data: { items: [] } }));
		const [alpha, beta] = await host.search('new');
		expect([alpha?.title, beta?.title]).toEqual(['New: alpha', 'New: beta']);
		expect(await host.search('new b')).toEqual([beta]);
		vi.doUnmock('../new/new-menu.js');
	});
});
