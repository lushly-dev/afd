/**
 * @fileoverview Tests for DirectTransport and DirectClient
 *
 * These tests validate zero-overhead in-process command execution.
 */

import type {
	CommandContext,
	CommandMiddleware,
	CommandResult,
	McpResponse,
} from '@lushly-dev/afd-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	type CommandDefinition,
	createDirectClient,
	DirectClient,
	type DirectRegistry,
	DirectTransport,
	type UnknownToolError,
} from './direct.js';

type CallResult<T> = CommandResult<T> | CommandResult<UnknownToolError>;

function isUnknownToolError(value: unknown): value is UnknownToolError {
	return (
		typeof value === 'object' &&
		value !== null &&
		'error' in value &&
		value.error === 'UNKNOWN_TOOL'
	);
}

/** The command's own data from a `call()` result, or undefined for an unknown tool. */
function commandData<T>(result: CallResult<T>): T | undefined {
	return isUnknownToolError(result.data) ? undefined : result.data;
}

/** The UnknownToolError payload from a `call()` result for a missing tool. */
function unknownToolData(result: CallResult<unknown>): UnknownToolError {
	if (!isUnknownToolError(result.data)) {
		throw new Error(`Expected UnknownToolError data, got ${JSON.stringify(result.data)}`);
	}
	return result.data;
}

interface ToolCallContent {
	isError: boolean;
	content: Array<{ type: string; text: string }>;
}

/** Narrow an MCP `tools/call` response to its result content. */
function toolCallContent(response: McpResponse): ToolCallContent {
	const { result } = response;
	if (
		typeof result !== 'object' ||
		result === null ||
		!('isError' in result) ||
		typeof result.isError !== 'boolean' ||
		!('content' in result) ||
		!Array.isArray(result.content)
	) {
		throw new Error(`Expected a tools/call result, got ${JSON.stringify(response)}`);
	}
	return { isError: result.isError, content: result.content };
}

/** Parse the JSON text of the first content item of a `tools/call` response. */
function firstContentJson(response: McpResponse): unknown {
	const [first] = toolCallContent(response).content;
	if (!first) throw new Error('tools/call result has no content');
	return JSON.parse(first.text);
}

/**
 * Mock registry for testing - basic version without validation support
 */
class MockRegistry implements DirectRegistry {
	private todos = new Map<string, { id: string; title: string; completed: boolean }>();
	private idCounter = 0;
	public lastContext?: CommandContext;

	async execute<T>(
		name: string,
		input?: unknown,
		context?: CommandContext
	): Promise<CommandResult<T>> {
		// Capture context for testing
		this.lastContext = context;
		const params = (input ?? {}) as Record<string, unknown>;

		switch (name) {
			case 'todo-create': {
				const id = `todo-${++this.idCounter}`;
				const todo = {
					id,
					title: params.title as string,
					completed: false,
				};
				this.todos.set(id, todo);
				return { success: true, data: todo as T };
			}

			case 'todo-list': {
				const items = Array.from(this.todos.values());
				return {
					success: true,
					data: { items, total: items.length } as T,
				};
			}

			case 'todo-get': {
				const todo = this.todos.get(params.id as string);
				if (!todo) {
					return {
						success: false,
						error: { code: 'NOT_FOUND', message: `Todo ${params.id} not found` },
					};
				}
				return { success: true, data: todo as T };
			}

			case 'todo-toggle': {
				const todo = this.todos.get(params.id as string);
				if (!todo) {
					return {
						success: false,
						error: { code: 'NOT_FOUND', message: `Todo ${params.id} not found` },
					};
				}
				todo.completed = !todo.completed;
				return { success: true, data: todo as T };
			}

			case 'todo-delete': {
				const deleted = this.todos.delete(params.id as string);
				return { success: true, data: { deleted } as T };
			}

			case 'todo-clear': {
				const count = this.todos.size;
				this.todos.clear();
				return { success: true, data: { cleared: count } as T };
			}

			default:
				return {
					success: false,
					error: { code: 'COMMAND_NOT_FOUND', message: `Unknown command: ${name}` },
				};
		}
	}

	listCommandNames(): string[] {
		return ['todo-create', 'todo-list', 'todo-get', 'todo-toggle', 'todo-delete', 'todo-clear'];
	}

	listCommands(): Array<{ name: string; description: string }> {
		return [
			{ name: 'todo-create', description: 'Create a new todo' },
			{ name: 'todo-list', description: 'List all todos' },
			{ name: 'todo-get', description: 'Get a todo by ID' },
			{ name: 'todo-toggle', description: 'Toggle todo completion' },
			{ name: 'todo-delete', description: 'Delete a todo' },
			{ name: 'todo-clear', description: 'Clear all todos' },
		];
	}

	hasCommand(name: string): boolean {
		return this.listCommandNames().includes(name);
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// DirectClient Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('DirectClient', () => {
	let registry: MockRegistry;
	let client: DirectClient;

	beforeEach(() => {
		registry = new MockRegistry();
		client = new DirectClient(registry);
	});

	describe('listCommands', () => {
		it('returns all available commands', () => {
			const commands = client.listCommands();
			expect(commands).toHaveLength(6);
			expect(commands.map((c) => c.name)).toContain('todo-create');
		});

		it('preserves full command summary metadata from the registry', () => {
			const richRegistry: DirectRegistry = {
				execute: async () => ({ success: true }),
				listCommandNames: () => ['todo-delete'],
				listCommands: () => [
					{
						name: 'todo-delete',
						title: 'Delete todo',
						description: 'Delete a todo item',
						category: 'todo',
						mutation: true,
						destructive: true,
						confirmPrompt: 'Delete this todo permanently?',
						undoable: false,
						requires: ['todo-get'],
						tags: ['cleanup', 'destructive'],
						examples: [{ title: 'Delete by id', input: { id: 'todo-1' } }],
					},
				],
				hasCommand: (name) => name === 'todo-delete',
			};
			const richClient = createDirectClient(richRegistry);
			expect(richClient.listCommands()).toEqual([
				expect.objectContaining({
					name: 'todo-delete',
					title: 'Delete todo',
					confirmPrompt: 'Delete this todo permanently?',
					requires: ['todo-get'],
					tags: ['cleanup', 'destructive'],
					examples: [{ title: 'Delete by id', input: { id: 'todo-1' } }],
				}),
			]);
		});
	});

	describe('listCommandNames', () => {
		it('returns command names as strings', () => {
			const names = client.listCommandNames();
			expect(names).toEqual([
				'todo-create',
				'todo-list',
				'todo-get',
				'todo-toggle',
				'todo-delete',
				'todo-clear',
			]);
		});
	});

	describe('hasCommand', () => {
		it('returns true for existing commands', () => {
			expect(client.hasCommand('todo-create')).toBe(true);
			expect(client.hasCommand('todo-list')).toBe(true);
		});

		it('returns false for non-existent commands', () => {
			expect(client.hasCommand('unknown-command')).toBe(false);
		});
	});

	describe('call', () => {
		it('executes create command successfully', async () => {
			const result = await client.call<{ id: string; title: string }>('todo-create', {
				title: 'Test todo',
			});

			expect(result.success).toBe(true);
			expect(commandData(result)?.title).toBe('Test todo');
			expect(commandData(result)?.id).toBeDefined();
		});

		it('executes list command and returns items', async () => {
			// Create some todos first
			await client.call('todo-create', { title: 'First' });
			await client.call('todo-create', { title: 'Second' });

			const result = await client.call<{ items: unknown[]; total: number }>('todo-list', {});

			expect(result.success).toBe(true);
			expect(commandData(result)?.total).toBe(2);
			expect(commandData(result)?.items).toHaveLength(2);
		});

		it('handles not found errors correctly', async () => {
			const result = await client.call('todo-get', { id: 'non-existent' });

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('NOT_FOUND');
		});

		it('executes toggle command', async () => {
			const createResult = await client.call<{ id: string; completed: boolean }>('todo-create', {
				title: 'Toggle test',
			});
			const id = commandData(createResult)?.id;

			const toggleResult = await client.call<{ completed: boolean }>('todo-toggle', { id });

			expect(toggleResult.success).toBe(true);
			expect(commandData(toggleResult)?.completed).toBe(true);

			// Toggle again
			const toggleResult2 = await client.call<{ completed: boolean }>('todo-toggle', { id });
			expect(commandData(toggleResult2)?.completed).toBe(false);
		});

		it('returns UnknownToolError for unknown commands', async () => {
			const result = await client.call('unknown-command', {});

			expect(result.success).toBe(false);

			// Check for UnknownToolError structure
			const errorData = unknownToolData(result);
			expect(errorData.error).toBe('UNKNOWN_TOOL');
			expect(errorData.requested_tool).toBe('unknown-command');
			expect(errorData.available_tools).toContain('todo-create');
			expect(errorData.available_tools).toHaveLength(6);
		});

		it('provides fuzzy match suggestions for similar commands', async () => {
			const result = await client.call('todo-creat', {}); // typo

			expect(result.success).toBe(false);

			const errorData = unknownToolData(result);
			expect(errorData.suggestions).toContain('todo-create');
			expect(errorData.hint).toBe("Did you mean 'todo-create'?");
		});

		it('answers a 100 KB unknown name quickly with a truncated message', async () => {
			const name = 'todo-'.repeat(20 * 1024);
			const start = performance.now();
			const result = await client.call(name, {});
			// Generous for loaded CI runners; a quadratic fuzzy match takes far longer.
			expect(performance.now() - start).toBeLessThan(1_000);

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('UNKNOWN_TOOL');
			expect(result.error?.message).toBe(`Tool '${name.slice(0, 128)}…' not found in registry`);
			const errorData = unknownToolData(result);
			expect(errorData.suggestions).toEqual([]);
			expect(errorData.hint).toBeNull();
		});
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// DirectTransport Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('DirectTransport', () => {
	let registry: MockRegistry;
	let transport: DirectTransport;

	beforeEach(() => {
		registry = new MockRegistry();
		transport = new DirectTransport(registry);
	});

	describe('connect/disconnect', () => {
		it('connects immediately', async () => {
			expect(transport.isConnected()).toBe(false);
			await transport.connect();
			expect(transport.isConnected()).toBe(true);
		});

		it('disconnects and calls close handler', async () => {
			let closeCalled = false;
			transport.onClose(() => {
				closeCalled = true;
			});

			await transport.connect();
			transport.disconnect();

			expect(transport.isConnected()).toBe(false);
			expect(closeCalled).toBe(true);
		});
	});

	describe('send - initialize', () => {
		it('handles initialize request', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {},
			});

			expect(response.id).toBe(1);
			expect(response.result).toMatchObject({
				protocolVersion: '2024-11-05',
				serverInfo: { name: 'direct-transport' },
			});
		});
	});

	describe('send - tools/list', () => {
		it('lists available tools', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/list',
				params: {},
			});

			expect(response.result).toHaveProperty('tools.length', 6);
			expect(response.result).toHaveProperty('tools.0.name', 'todo-create');
		});

		it('puts title at tool top level and keeps confirmPrompt, tags, and undefined fields out of _meta', async () => {
			const richTransport = new DirectTransport({
				execute: async () => ({ success: true }),
				listCommandNames: () => ['todo-delete'],
				listCommands: () => [
					{
						name: 'todo-delete',
						title: 'Delete todo',
						description: 'Delete a todo',
						category: undefined,
						destructive: true,
						confirmPrompt: 'Delete permanently?',
						requires: ['todo-get'],
						tags: ['cleanup'],
						examples: [{ title: 'Delete one', input: { id: '1' } }],
					},
				],
				hasCommand: (name) => name === 'todo-delete',
			});
			await richTransport.connect();
			const response = await richTransport.send({
				jsonrpc: '2.0',
				id: 20,
				method: 'tools/list',
				params: {},
			});
			const tools = (response.result as { tools: Array<Record<string, unknown>> }).tools;
			expect(tools[0]).toMatchObject({
				name: 'todo-delete',
				title: 'Delete todo',
				description: 'Delete a todo',
				_meta: {
					destructive: true,
					requires: ['todo-get'],
					examples: [{ title: 'Delete one', input: { id: '1' } }],
				},
			});
			expect(tools[0]?._meta).not.toHaveProperty('title');
			expect(tools[0]?._meta).not.toHaveProperty('confirmPrompt');
			expect(tools[0]?._meta).not.toHaveProperty('tags');
			expect(tools[0]?._meta).not.toHaveProperty('category');
		});
	});

	describe('send - tools/call', () => {
		it('executes tool and returns result', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'todo-create',
					arguments: { title: 'Transport test' },
				},
			});

			const result = toolCallContent(response);
			expect(result.isError).toBe(false);
			expect(result.content).toHaveLength(1);

			expect(firstContentJson(response)).toMatchObject({
				success: true,
				data: { title: 'Transport test' },
			});
		});

		it('calls message handler after response', async () => {
			let messageReceived = false;
			transport.onMessage(() => {
				messageReceived = true;
			});

			await transport.connect();
			await transport.send({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: { name: 'todo-list', arguments: {} },
			});

			expect(messageReceived).toBe(true);
		});
	});

	describe('send - unknown method', () => {
		it('returns error for unknown methods', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 5,
				method: 'unknown/method',
				params: {},
			});

			expect(response.error).toBeDefined();
			expect(response.error?.code).toBe(-32601);
		});
	});

	describe('error handling', () => {
		it('calls error handler on exceptions', async () => {
			// Create a registry that throws when executing
			const errorRegistry: DirectRegistry = {
				execute: async () => {
					throw new Error('Intentional test error');
				},
				listCommandNames: () => ['test-command'],
				listCommands: () => [{ name: 'test-command', description: 'Test' }],
				hasCommand: (name) => name === 'test-command', // Must return true to reach execute
			};

			const errorTransport = new DirectTransport(errorRegistry);
			const errorsCaught: Error[] = [];
			errorTransport.onError((err) => {
				errorsCaught.push(err);
			});

			await errorTransport.connect();
			const response = await errorTransport.send({
				jsonrpc: '2.0',
				id: 6,
				method: 'tools/call',
				params: { name: 'test-command', arguments: {} },
			});

			// The exception becomes a sanitized CommandResult failure, not a JSON-RPC error
			expect(response.error).toBeUndefined();
			expect(toolCallContent(response).isError).toBe(true);
			expect(firstContentJson(response)).toMatchObject({
				success: false,
				error: { code: 'COMMAND_EXECUTION_ERROR' },
			});
			expect(JSON.stringify(response)).not.toContain('Intentional test error');
			expect(errorsCaught[0]?.message).toBe('Intentional test error');
		});

		it('returns UNKNOWN_TOOL as a CommandResult failure with a suggestion', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 7,
				method: 'tools/call',
				params: { name: 'todo-creat', arguments: {} },
			});

			// Should return as a result with isError=true, not as an MCP error
			expect(toolCallContent(response).isError).toBe(true);

			const content = firstContentJson(response);
			expect(content).toMatchObject({
				success: false,
				error: {
					code: 'UNKNOWN_TOOL',
					suggestion: "Did you mean 'todo-create'?",
					retryable: false,
				},
				data: {
					error: 'UNKNOWN_TOOL',
					requested_tool: 'todo-creat',
					available_tools: expect.arrayContaining(['todo-create']),
				},
			});
		});

		it('rejects tools/call without a string name as invalid params', async () => {
			await transport.connect();

			const response = await transport.send({
				jsonrpc: '2.0',
				id: 8,
				method: 'tools/call',
				params: { arguments: {} },
			});

			expect(response.error?.code).toBe(-32602);
		});

		it('answers -32603 without the exception text when listing throws', async () => {
			const errors: Error[] = [];
			const broken = new DirectTransport({
				execute: async () => ({ success: true }),
				listCommandNames: () => [],
				listCommands: () => {
					throw new Error('secret path /etc/x');
				},
				hasCommand: () => false,
			});
			broken.onError((error) => errors.push(error));

			const response = await broken.send({ jsonrpc: '2.0', id: 9, method: 'tools/list' });

			expect(response.error?.code).toBe(-32603);
			expect(response.error?.message).not.toContain('secret');
			expect(errors[0]?.message).toBe('secret path /etc/x');
		});
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// createDirectClient Factory Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('createDirectClient', () => {
	it('creates a DirectClient instance', () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry);

		expect(client).toBeInstanceOf(DirectClient);
		expect(client.hasCommand('todo-create')).toBe(true);
	});

	it('creates a DirectClient with options', () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry, {
			source: 'test-agent',
			debug: false,
			validateInputs: true,
		});

		expect(client.getSource()).toBe('test-agent');
	});

	it('propagates source to command context', async () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry, { source: 'my-agent' });

		await client.call('todo-list', {});

		expect(registry.lastContext?.source).toBe('my-agent');
	});

	it('propagates custom traceId to command context', async () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry);

		await client.call('todo-list', {}, { traceId: 'custom-trace-123' });

		expect(registry.lastContext?.traceId).toBe('custom-trace-123');
	});

	it('generates traceId when not provided', async () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry);

		await client.call('todo-list', {});

		expect(registry.lastContext?.traceId).toBeDefined();
		expect(registry.lastContext?.traceId).toMatch(/^[0-9a-f]{32}$/);
		expect(registry.lastContext?.traceId).not.toBe('0'.repeat(32));
	});

	it('generates opaque traceId when caller supplies empty string', async () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry);

		await client.call('todo-list', {}, { traceId: '' });

		expect(registry.lastContext?.traceId).toMatch(/^[0-9a-f]{32}$/);
		expect(registry.lastContext?.traceId).not.toBe('0'.repeat(32));
	});

	it('returns COMMAND_EXECUTION_ERROR when trace entropy fails in DirectClient.call', async () => {
		const registry = new MockRegistry();
		const client = createDirectClient(registry);
		const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
			throw new Error('entropy unavailable');
		});
		try {
			const result = await client.call('todo-list', {});
			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('COMMAND_EXECUTION_ERROR');
		} finally {
			spy.mockRestore();
		}
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// Input Validation Tests
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Mock registry with validation support
 */
class ValidatingMockRegistry implements DirectRegistry {
	private todos = new Map<string, { id: string; title: string; completed: boolean }>();
	private idCounter = 0;

	private commandDefs: Map<string, CommandDefinition> = new Map([
		[
			'todo-create',
			{
				name: 'todo-create',
				description: 'Create a new todo',
				parameters: [
					{ name: 'title', type: 'string', description: 'Todo title', required: true },
					{ name: 'priority', type: 'number', description: 'Priority level' },
				],
			},
		],
		[
			'todo-list',
			{
				name: 'todo-list',
				description: 'List all todos',
				parameters: [],
			},
		],
		[
			'todo-status',
			{
				name: 'todo-status',
				description: 'Get todo status',
				parameters: [
					{
						name: 'status',
						type: 'string',
						description: 'Status filter',
						enum: ['pending', 'completed', 'all'],
					},
				],
			},
		],
	]);

	async execute<T>(name: string, input?: unknown): Promise<CommandResult<T>> {
		const params = (input ?? {}) as Record<string, unknown>;

		switch (name) {
			case 'todo-create': {
				const id = `todo-${++this.idCounter}`;
				const todo = {
					id,
					title: params.title as string,
					completed: false,
				};
				this.todos.set(id, todo);
				return { success: true, data: todo as T };
			}

			case 'todo-list': {
				const items = Array.from(this.todos.values());
				return { success: true, data: { items, total: items.length } as T };
			}

			case 'todo-status': {
				return { success: true, data: { status: params.status } as T };
			}

			default:
				return {
					success: false,
					error: { code: 'COMMAND_NOT_FOUND', message: `Unknown command: ${name}` },
				};
		}
	}

	listCommandNames(): string[] {
		return Array.from(this.commandDefs.keys());
	}

	listCommands(): Array<{ name: string; description: string }> {
		return Array.from(this.commandDefs.values()).map((cmd) => ({
			name: cmd.name,
			description: cmd.description,
		}));
	}

	hasCommand(name: string): boolean {
		return this.commandDefs.has(name);
	}

	getCommand(name: string): CommandDefinition | undefined {
		return this.commandDefs.get(name);
	}
}

describe('DirectClient Input Validation', () => {
	let registry: ValidatingMockRegistry;
	let client: DirectClient;

	beforeEach(() => {
		registry = new ValidatingMockRegistry();
		client = createDirectClient(registry, { validateInputs: true });
	});

	it('passes validation for valid input', async () => {
		const result = await client.call('todo-create', { title: 'Test' });
		expect(result.success).toBe(true);
	});

	it('fails validation for missing required parameter', async () => {
		const result = await client.call('todo-create', {});

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(result.error?.message).toContain("Required parameter 'title' is missing");
	});

	it('fails validation for wrong type', async () => {
		const result = await client.call('todo-create', { title: 123 });

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(result.error?.message).toContain('wrong type');
	});

	it('fails validation for invalid enum value', async () => {
		const result = await client.call('todo-status', { status: 'invalid' });

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(result.error?.message).toContain('must be one of');
	});

	it('passes validation for valid enum value', async () => {
		const result = await client.call('todo-status', { status: 'pending' });
		expect(result.success).toBe(true);
	});

	it('skips validation when validateInputs is false', async () => {
		const noValidationClient = createDirectClient(registry, { validateInputs: false });

		// This would fail validation but should execute since validation is disabled
		const result = await noValidationClient.call('todo-create', {});

		// Will execute but handler might fail - point is validation didn't block it
		// The registry handler will still work with undefined title
		expect(result).toBeDefined();
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// Performance Tests - Benchmark Suite
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The fastest batch's median call time, after a warm-up. A loaded machine stalls some calls and
 * some batches, but it can't make every batch slow unless the code is, so an absolute bound on
 * this catches a real regression without failing on a noisy runner (#619).
 */
async function bestMedianMs(call: (i: number) => Promise<unknown>): Promise<number> {
	for (let i = 0; i < 50; i++) await call(i);
	const medians: number[] = [];
	for (let batch = 0; batch < 5; batch++) {
		const latencies: number[] = [];
		for (let i = 0; i < 100; i++) {
			const start = performance.now();
			await call(i);
			latencies.push(performance.now() - start);
		}
		medians.push(latencies.sort((a, b) => a - b)[50] ?? Number.POSITIVE_INFINITY);
	}
	return Math.min(...medians);
}

describe('DirectClient Performance', () => {
	it('meets <0.5ms latency requirement (issue #12)', async () => {
		const client = createDirectClient(new MockRegistry(), { validateInputs: false });
		const median = await bestMedianMs(() => client.call('todo-list', {}));
		expect(median).toBeLessThan(0.5);
		console.log(`DirectClient best median: ${median.toFixed(4)}ms`);
	});

	it('maintains low latency with validation enabled', async () => {
		const client = createDirectClient(new ValidatingMockRegistry(), { validateInputs: true });
		const median = await bestMedianMs((i) => client.call('todo-create', { title: `Todo ${i}` }));
		expect(median).toBeLessThan(0.5);
		console.log(`DirectClient with validation, best median: ${median.toFixed(4)}ms`);
	});

	it('is significantly faster than MCP transport would be', async () => {
		const client = new DirectClient(new MockRegistry());
		const median = await bestMedianMs(() => client.call('todo-list', {}));
		// At least 10x faster than typical MCP over HTTP or SSE (~2-10ms).
		expect(median).toBeLessThan(0.2);
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// DirectClient Middleware Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('DirectClient middleware', () => {
	let registry: MockRegistry;

	beforeEach(() => {
		registry = new MockRegistry();
	});

	it('executes middleware in correct order (onion pattern)', async () => {
		const order: string[] = [];

		const mw1: CommandMiddleware = async (_name, _input, _ctx, next) => {
			order.push('mw1-before');
			const result = await next();
			order.push('mw1-after');
			return result;
		};

		const mw2: CommandMiddleware = async (_name, _input, _ctx, next) => {
			order.push('mw2-before');
			const result = await next();
			order.push('mw2-after');
			return result;
		};

		const client = createDirectClient(registry, { middleware: [mw1, mw2] });
		await client.call('todo-list', {});

		expect(order).toEqual(['mw1-before', 'mw2-before', 'mw2-after', 'mw1-after']);
	});

	it('middleware can modify context', async () => {
		const mw: CommandMiddleware = async (_name, _input, context, next) => {
			context.traceId = 'middleware-trace';
			return next();
		};

		const client = createDirectClient(registry, { middleware: [mw] });
		await client.call('todo-list', {});

		expect(registry.lastContext?.traceId).toBe('middleware-trace');
	});

	it('no middleware = zero-overhead path (existing behavior)', async () => {
		const client = createDirectClient(registry);

		const result = await client.call<{ items: unknown[]; total: number }>('todo-list', {});

		expect(result.success).toBe(true);
		expect(commandData(result)?.total).toBe(0);
	});

	it('middleware applies to each call() invocation', async () => {
		let callCount = 0;

		const mw: CommandMiddleware = async (_name, _input, _ctx, next) => {
			callCount++;
			return next();
		};

		const client = createDirectClient(registry, { middleware: [mw] });
		await client.call('todo-list', {});
		await client.call('todo-list', {});
		await client.call('todo-list', {});

		expect(callCount).toBe(3);
	});
});

// ═══════════════════════════════════════════════════════════════════════════
// Pipeline Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('DirectClient pipeline', () => {
	let registry: MockRegistry;
	let client: DirectClient;

	beforeEach(() => {
		registry = new MockRegistry();
		client = new DirectClient(registry);
	});

	it('executes a simple two-step pipeline', async () => {
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'Pipeline Todo' } },
			{ command: 'todo-list', input: {} },
		]);

		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('success');
		expect(result.data).toBeDefined();
	});

	it('resolves $prev variable between steps', async () => {
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'First' }, as: 'created' },
			{ command: 'todo-get', input: { id: '$prev.id' } },
		]);

		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('success');
		// The second step should have retrieved the todo created in step 1
		const getData = result.data as { id: string; title: string };
		expect(getData.title).toBe('First');
	});

	it('resolves $steps alias variable', async () => {
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'Aliased' }, as: 'created' },
			{ command: 'todo-create', input: { title: 'Second' } },
			{ command: 'todo-get', input: { id: '$steps.created.id' } },
		]);

		expect(result.steps).toHaveLength(3);
		expect(result.steps[2]?.status).toBe('success');
		const getData = result.data as { id: string; title: string };
		expect(getData.title).toBe('Aliased');
	});

	it('stops on failure by default', async () => {
		const result = await client.pipe([
			{ command: 'todo-get', input: { id: 'non-existent' } },
			{ command: 'todo-list', input: {} },
		]);

		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('failure');
		expect(result.steps[1]?.status).toBe('skipped');
	});

	it('continues on failure when continueOnFailure is true', async () => {
		const result = await client.pipe({
			steps: [
				{ command: 'todo-get', input: { id: 'non-existent' } },
				{ command: 'todo-create', input: { title: 'After failure' } },
			],
			options: { continueOnFailure: true },
		});

		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('failure');
		expect(result.steps[1]?.status).toBe('success');
	});

	it('skips steps when condition is not met', async () => {
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'Test' }, as: 'todo' },
			{
				command: 'todo-delete',
				input: { id: '$steps.todo.id' },
				when: { $eq: ['$steps.todo.completed', true] },
			},
		]);

		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('success');
		// Todo is not completed (false), so delete should be skipped
		expect(result.steps[1]?.status).toBe('skipped');
	});

	it('executes steps when condition is met', async () => {
		// Create and toggle to complete
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'Test' }, as: 'created' },
			{ command: 'todo-toggle', input: { id: '$steps.created.id' }, as: 'toggled' },
			{
				command: 'todo-delete',
				input: { id: '$steps.created.id' },
				when: { $eq: ['$steps.toggled.completed', true] },
			},
		]);

		expect(result.steps).toHaveLength(3);
		expect(result.steps[2]?.status).toBe('success');
	});

	it('respects pipeline timeout', async () => {
		// Create a slow registry that delays
		const slowRegistry: DirectRegistry = {
			execute: async <T>(_name: string): Promise<CommandResult<T>> => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return { success: true, data: {} as T };
			},
			listCommandNames: () => ['slow-cmd'],
			listCommands: () => [{ name: 'slow-cmd', description: 'Slow' }],
			hasCommand: () => true,
		};

		const slowClient = new DirectClient(slowRegistry);

		const result = await slowClient.pipe({
			steps: [
				{ command: 'slow-cmd', input: {} },
				{ command: 'slow-cmd', input: {} },
				{ command: 'slow-cmd', input: {} },
			],
			options: { timeoutMs: 80 },
		});

		// At least the first step should succeed, but not all three
		const successSteps = result.steps.filter((s) => s.status === 'success');
		const skippedSteps = result.steps.filter((s) => s.status === 'skipped');

		expect(successSteps.length).toBeGreaterThan(0);
		expect(skippedSteps.length).toBeGreaterThan(0);
	});

	it('aggregates pipeline metadata', async () => {
		const result = await client.pipe([
			{ command: 'todo-create', input: { title: 'First' } },
			{ command: 'todo-create', input: { title: 'Second' } },
			{ command: 'todo-list', input: {} },
		]);

		expect(result.metadata).toBeDefined();
		expect(result.metadata.completedSteps).toBe(3);
		expect(result.metadata.totalSteps).toBe(3);
		expect(result.metadata.executionTimeMs).toBeGreaterThan(0);
	});

	it('handles concurrent pipeline calls', async () => {
		const [result1, result2] = await Promise.all([
			client.pipe([
				{ command: 'todo-create', input: { title: 'Pipeline A' } },
				{ command: 'todo-list', input: {} },
			]),
			client.pipe([
				{ command: 'todo-create', input: { title: 'Pipeline B' } },
				{ command: 'todo-list', input: {} },
			]),
		]);

		expect(result1.steps).toHaveLength(2);
		expect(result2.steps).toHaveLength(2);
		expect(result1.steps[0]?.status).toBe('success');
		expect(result2.steps[0]?.status).toBe('success');
	});

	it('returns empty pipeline result for no steps', async () => {
		const result = await client.pipe([]);

		expect(result.steps).toHaveLength(0);
		expect(result.metadata.completedSteps).toBe(0);
		expect(result.metadata.totalSteps).toBe(0);
	});

	it('gives pipeline steps independent opaque traceIds', async () => {
		await client.pipe([{ command: 'todo-list', input: {} }], { traceId: 'pipeline-trace-123' });

		expect(registry.lastContext?.traceId).toMatch(/^[0-9a-f]{32}$/);
		expect(registry.lastContext?.traceId).not.toContain('pipeline-trace-123');
		expect(registry.lastContext?.traceId).not.toContain('-step-');
	});

	it('fails closed without invoking handlers when the first pipe entropy draw fails', async () => {
		let calls = 0;
		const spy = vi.spyOn(registry, 'execute').mockImplementation(async (name, input, ctx) => {
			calls++;
			return { success: true, data: { name, input, traceId: ctx?.traceId } };
		});
		let draws = 0;
		const cryptoSpy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((arr) => {
			draws++;
			if (draws === 1) {
				throw new Error('entropy unavailable');
			}
			const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
			bytes.fill(draws);
			return arr;
		});
		try {
			const result = await client.pipe([{ command: 'todo-list', input: {} }]);
			expect(calls).toBe(0);
			expect(result.steps).toHaveLength(1);
			expect(result.steps[0]?.status).toBe('failure');
			expect(result.steps[0]?.error?.code).toBe('COMMAND_EXECUTION_ERROR');
		} finally {
			cryptoSpy.mockRestore();
			spy.mockRestore();
		}
	});
});
