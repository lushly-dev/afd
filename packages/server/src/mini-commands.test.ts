/**
 * @fileoverview Zod Mini commands at `createMcpServerFor` and `createMcpHandlerFor` (#3104): what the
 * factories infer and refuse, with classic callers unchanged, and Mini commands served for real.
 * `pnpm typecheck` checks the type cases; the bodies marked so never run.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { success } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import * as m from 'zod/mini';
import {
	type AnyZodCommandDefinition,
	defineCommand,
	defineCommandWithSchema,
	type ZodCommandDefinition,
} from './schema.js';
import {
	createMcpHandler,
	createMcpHandlerFor,
	createMcpServer,
	createMcpServerFor,
} from './server.js';
import type {
	McpHandler,
	McpHandlerOptions,
	McpServer,
	McpServerOptions,
	McpServerOptionsFor,
} from './server-types.js';
import {
	InMemoryAnyTaskStore,
	InMemoryTaskStore,
	TASKS_EXTENSION_ID,
	type TaskCall,
	type TaskCallFor,
	type TaskRecord,
	type TaskStore,
	type TaskStoreFor,
} from './tasks.js';

const base = { name: 'mini', version: '1.0.0' };

const classic = defineCommand({
	name: 'note-get',
	description: 'Read a note',
	input: z.object({ id: z.string() }),
	expose: { mcp: true },
	handler: async (input) => success({ id: input.id }),
});

const mini = defineCommandWithSchema({
	name: 'job-run',
	description: 'Run a job',
	input: m.object({ title: m.string(), count: m._default(m.number(), 1) }),
	jsonSchema: {
		type: 'object',
		properties: { title: { type: 'string' }, count: { type: 'number' } },
		required: ['title'],
	},
	expose: { mcp: true },
	task: 'optional',
	handler: async (input) => success({ title: input.title, count: input.count }),
});

/** Reads classic Zod's own `describe`, which a Mini schema does not have. */
class ClassicStore extends InMemoryTaskStore {
	override async create(record: TaskRecord, call: TaskCall): Promise<void> {
		call.command.inputSchema.describe('read');
		await super.create(record, call);
	}
}

/** Accepts every command, and keeps the calls it was given. */
class AnyStore extends InMemoryAnyTaskStore {
	readonly calls: TaskCallFor<AnyZodCommandDefinition>[] = [];

	override async create(
		record: TaskRecord,
		call: TaskCallFor<AnyZodCommandDefinition>
	): Promise<void> {
		this.calls.push(call);
		await super.create(record, call);
	}
}

describe('types', () => {
	it('reads as before for classic callers', () => {
		expectTypeOf<Parameters<typeof createMcpServer>>().toEqualTypeOf<[options: McpServerOptions]>();
		expectTypeOf<ReturnType<typeof createMcpServer>>().toEqualTypeOf<McpServer>();
		expectTypeOf<Parameters<typeof createMcpHandler>>().toEqualTypeOf<
			[options: McpHandlerOptions]
		>();
		expectTypeOf<ReturnType<typeof createMcpHandler>>().toEqualTypeOf<McpHandler>();
		expectTypeOf<NonNullable<McpServerOptions['taskStore']>>().toEqualTypeOf<TaskStore>();
		expectTypeOf<TaskCall['command']>().toEqualTypeOf<ZodCommandDefinition>();

		const typeOnly = () => {
			const server = createMcpServer({
				...base,
				commands: [classic],
				groupByFn: (command) =>
					command.inputSchema.safeParse({}).success ? command.category : undefined,
				taskStore: new ClassicStore(),
			});
			expectTypeOf(server).toEqualTypeOf<McpServer>();
			createMcpHandler({ ...base, commands: [classic], taskStore: new ClassicStore() });
		};
		expect(typeOnly).toBeTypeOf('function');
	});

	it('types the parameter of an unannotated stand-in for a classic factory', () => {
		const typeOnly = (server: McpServer, handler: McpHandler) => {
			const fakeServer: typeof createMcpServer = (options) => {
				for (const command of options.commands) command.inputSchema.describe('read');
				return server;
			};
			const fakeHandler: typeof createMcpHandler = (options) => {
				options.commands.map((command) => command.inputSchema.safeParse({}));
				return handler;
			};
			const wrapServer: typeof createMcpServer = (options) =>
				createMcpServer({ ...options, name: 'wrapped' });
			const wrapHandler: typeof createMcpHandler = (options) => createMcpHandler(options);
			const injected = (deps: { create: typeof createMcpServer }) => deps.create;
			injected({ create: (options) => wrapServer({ ...options, version: '2' }) });

			// @ts-expect-error a Mini command needs createMcpServerFor
			createMcpServer({ ...base, commands: [mini] });
			// @ts-expect-error a Mini command needs createMcpHandlerFor
			createMcpHandler({ ...base, commands: [mini] });
			return [fakeServer, fakeHandler, wrapHandler];
		};
		expect(typeOnly).toBeTypeOf('function');
	});

	it('infers the commands given, and refuses what reads only some of them', () => {
		const typeOnly = () => {
			const server = createMcpServerFor({ ...base, commands: [mini] });
			expectTypeOf(server.getCommands()).toEqualTypeOf<(typeof mini)[]>();
			// @ts-expect-error a server of Mini commands does not read as a classic one
			const asClassic: McpServer = server;

			const commands = [classic, mini];
			expectTypeOf(createMcpServerFor({ ...base, commands }).getCommands()).toEqualTypeOf<
				(typeof classic | typeof mini)[]
			>();
			createMcpServerFor({ ...base, commands, groupByFn: (command) => command.category });
			createMcpHandlerFor({ ...base, commands, groupByFn: (c: AnyZodCommandDefinition) => c.name });

			// @ts-expect-error the server's own classic commands reach the function too
			createMcpServerFor({ ...base, commands: [mini], groupByFn: (c: typeof mini) => c.name });
			// @ts-expect-error
			createMcpHandlerFor({ ...base, commands: [mini], groupByFn: (c: typeof mini) => c.name });
			// @ts-expect-error Mini commands reach it
			createMcpServerFor({ ...base, commands, groupByFn: (c: ZodCommandDefinition) => c.name });
			// @ts-expect-error a group name is a string
			createMcpServerFor({ ...base, commands, groupByFn: () => 1 });
			return asClassic;
		};
		expect(typeOnly).toBeTypeOf('function');
	});

	it('refuses a task store that reads classic schemas, however it was typed', () => {
		const typeOnly = () => {
			const typed: TaskStore = new ClassicStore();
			const commands = [classic, mini];
			// @ts-expect-error
			createMcpServerFor({ ...base, commands: [mini], taskStore: new ClassicStore() });
			// @ts-expect-error
			createMcpServerFor({ ...base, commands: [mini], taskStore: typed });
			// @ts-expect-error
			createMcpServerFor({ ...base, commands, taskStore: typed });
			// @ts-expect-error
			createMcpHandlerFor({ ...base, commands: [mini], taskStore: typed });
			// @ts-expect-error
			createMcpHandlerFor({ ...base, commands, taskStore: new ClassicStore() });
			// @ts-expect-error
			const options: McpServerOptionsFor<typeof mini> = { ...base, commands: [], taskStore: typed };

			const any: TaskStoreFor<AnyZodCommandDefinition> = new AnyStore();
			createMcpServerFor({ ...base, commands, taskStore: any });
			createMcpHandlerFor({ ...base, commands: [mini], taskStore: new AnyStore() });
			return options;
		};
		expect(typeOnly).toBeTypeOf('function');
	});
});

describe('served', () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const close of cleanups.splice(0)) await close();
	});

	async function serve(handler: McpHandler) {
		const server = createServer((req, res) => void handler(req, res));
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			handler.dispose();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		});
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
		return async (method: string, params: Record<string, unknown>, tasks = false) => {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
					'MCP-Protocol-Version': '2026-07-28',
					'Mcp-Method': method,
					...(params.name || params.taskId
						? { 'Mcp-Name': String(params.name ?? params.taskId) }
						: {}),
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method,
					params: {
						...params,
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'io.modelcontextprotocol/clientCapabilities': tasks
								? { extensions: { [TASKS_EXTENSION_ID]: {} } }
								: {},
							'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
						},
					},
				}),
			});
			return ((await response.json()) as { result: Record<string, unknown> }).result;
		};
	}

	it('runs a Mini task, and gives the store the registered definition', async () => {
		const taskStore = new AnyStore();
		const call = await serve(
			createMcpHandlerFor({
				...base,
				commands: [classic, mini],
				taskStore,
				createContext: () => ({ actor: { kind: 'human', id: 'ada' } }),
				taskOptions: { callersIdentifiedByHook: true },
			})
		);

		// Mini validates before anything is recorded.
		const refused = await call('tools/call', { name: 'job-run', arguments: { title: 7 } }, true);
		expect(refused).toMatchObject({ isError: true });
		expect(JSON.stringify(refused)).toContain('VALIDATION_ERROR');
		expect(taskStore.calls).toEqual([]);

		const started = await call(
			'tools/call',
			{ name: 'job-run', arguments: { title: 'Index' } },
			true
		);
		expect(started.resultType).toBe('task');
		expect(taskStore.calls).toHaveLength(1);
		expect(taskStore.calls[0]?.command).toBe(mini);
		expect(taskStore.calls[0]?.input).toEqual({ title: 'Index', count: 1 });

		await expect
			.poll(() => call('tasks/get', { taskId: started.taskId }, true))
			.toMatchObject({
				status: 'completed',
				result: { structuredContent: { success: true, data: { title: 'Index', count: 1 } } },
			});
	});

	it('lets only the built-in store itself, not a subclass, keep task input', () => {
		const taskStore = new InMemoryAnyTaskStore();
		expect(taskStore.keepsInput).toBe(true);
		expect(new AnyStore().keepsInput).toBe(false);
		createMcpHandlerFor({ ...base, commands: [classic, mini], taskStore }).dispose();
	});

	it('groups and routes mixed commands, and gives groupByFn each registered one', async () => {
		const seen = new Map<string, unknown>();
		const call = await serve(
			createMcpHandlerFor({
				...base,
				commands: [classic, mini],
				toolStrategy: 'grouped',
				contexts: [{ name: 'work' }],
				bootstrap: true,
				groupByFn: (command) => {
					seen.set(command.name, command);
					return command.name.startsWith('afd-') ? 'built-in' : 'mine';
				},
			})
		);

		const { tools } = (await call('tools/list', {})) as { tools: Array<{ name: string }> };
		expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['mine', 'built-in']));
		expect(seen.get('note-get')).toBe(classic);
		expect(seen.get('job-run')).toBe(mini);
		expect([...seen.keys()]).toEqual(expect.arrayContaining(['afd-context-enter', 'afd-help']));

		const run = (action: string, params: unknown) =>
			call('tools/call', { name: 'mine', arguments: { action, params } });
		expect(await run('run', { title: 'Index' })).toMatchObject({
			structuredContent: { success: true, data: { title: 'Index', count: 1 } },
		});
		expect(await run('get', { id: 'n1' })).toMatchObject({
			structuredContent: { success: true, data: { id: 'n1' } },
		});
		for (const refused of [await run('run', { title: 7 }), await run('get', { id: 7 })]) {
			expect(refused).toMatchObject({ isError: true });
			expect(JSON.stringify(refused)).toContain('VALIDATION_ERROR');
		}
	});
});
