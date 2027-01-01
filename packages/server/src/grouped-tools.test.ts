/**
 * Grouped tool strategy: afd-detail is listed, per-action schemas and metadata are
 * discoverable in `_meta.actions`, and small groups inline them as `params.anyOf`.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createContextState } from './context-scope.js';
import { defineCommand, type ZodCommandDefinition } from './schema.js';
import { listedCommands } from './scope-view.js';
import { createToolRouter } from './tool-router.js';
import { GROUPED_PARAMS_SCHEMA_BUDGET, getToolsList } from './tools.js';

const create = defineCommand({
	name: 'todo-create',
	description: 'Create a todo',
	category: 'todo',
	expose: { mcp: true },
	mutation: true,
	requires: ['auth-sign-in'],
	examples: [{ title: 'Basic', input: { title: 'Buy milk' } }],
	input: z.object({
		title: z.string().describe('Todo title'),
		priority: z.enum(['low', 'high']).default('low'),
	}),
	output: z.object({ id: z.string() }),
	handler: async (input) => ({ success: true, data: { id: input.title } }),
});
const list = defineCommand({
	name: 'todo-list',
	description: 'List todos',
	category: 'todo',
	expose: { mcp: true },
	input: z.object({}),
	handler: async () => ({ success: true, data: [] }),
});

function groupTool(commands: ZodCommandDefinition[], name = 'todo') {
	const tool = getToolsList(commands, 'grouped').find((t) => t.name === name);
	if (!tool) throw new Error(`No grouped tool ${name}`);
	return tool;
}

describe('grouped strategy tool list', () => {
	it('lists the five meta-tools, then the groups', () => {
		const names = getToolsList([create, list], 'grouped').map((t) => t.name);
		expect(names).toEqual([
			'afd-discover',
			'afd-detail',
			'afd-call',
			'afd-batch',
			'afd-pipe',
			'todo',
		]);
	});

	it('puts every action with its schema and metadata in _meta.actions', () => {
		const tool = groupTool([create, list]);
		expect(tool._meta?.actions).toEqual([
			{
				action: 'create',
				command: 'todo-create',
				description: 'Create a todo',
				inputSchema: {
					type: 'object',
					properties: {
						title: { type: 'string', description: 'Todo title' },
						priority: { type: 'string', enum: ['low', 'high'], default: 'low' },
					},
					required: ['title'],
				},
				category: 'todo',
				requires: ['auth-sign-in'],
				mutation: true,
				examples: [{ title: 'Basic', input: { title: 'Buy milk' } }],
				outputSchema: create.outputJsonSchema,
			},
			{
				action: 'list',
				command: 'todo-list',
				description: 'List todos',
				inputSchema: { type: 'object', properties: {} },
				category: 'todo',
			},
		]);
	});

	it('inlines small per-action params schemas as anyOf branches under params', () => {
		const { inputSchema } = groupTool([create, list]);
		expect(inputSchema).not.toHaveProperty('oneOf');
		expect(inputSchema).not.toHaveProperty('anyOf');
		expect(inputSchema.required).toEqual(['action']);
		const properties = inputSchema.properties as Record<string, Record<string, unknown>>;
		expect(properties.action).toMatchObject({ type: 'string', enum: ['create', 'list'] });
		expect(properties.params?.type).toBe('object');
		expect(properties.params?.anyOf).toEqual([
			{
				title: 'create',
				description: "Parameters for action 'create' (todo-create)",
				...create.jsonSchema,
			},
			{
				title: 'list',
				description: "Parameters for action 'list' (todo-list)",
				...list.jsonSchema,
			},
		]);
	});

	it('keeps large or $ref schemas out of params and points to _meta and afd-detail', () => {
		const noop = async () => ({ success: true, data: null });
		const wide = defineCommand({
			...list,
			name: 'todo-import',
			input: z.object(
				Object.fromEntries(
					Array.from({ length: 200 }, (_, i) => [`field${i}`, z.string().describe('x'.repeat(40))])
				)
			),
			handler: noop,
		});
		const large = groupTool([list, wide]);
		const params = (large.inputSchema.properties as Record<string, Record<string, unknown>>).params;
		expect(JSON.stringify(wide.jsonSchema).length).toBeGreaterThan(GROUPED_PARAMS_SCHEMA_BUDGET);
		expect(params).not.toHaveProperty('anyOf');
		expect(params?.description).toContain('afd-detail');
		expect(large._meta?.actions?.[1]?.inputSchema).toEqual({ ...wide.jsonSchema, type: 'object' });

		const Node: z.ZodType<{ name: string; children?: unknown[] }> = z.object({
			name: z.string(),
			get children() {
				return z.array(Node).optional();
			},
		});
		const tree = defineCommand({
			name: 'todo-tree',
			description: 'Store a tree',
			category: 'todo',
			expose: { mcp: true },
			input: z.object({ root: Node }),
			handler: noop,
		});
		const withRef = groupTool([tree]);
		const refParams = (withRef.inputSchema.properties as Record<string, Record<string, unknown>>)
			.params;
		expect(refParams).not.toHaveProperty('anyOf');
	});

	it('dedupes the action enum and lists ambiguous actions with their full names', () => {
		const other = defineCommand({
			...list,
			name: 'item-list',
			category: 'todo',
			input: z.object({}),
		});
		const tool = groupTool([list, other]);
		const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
		expect(properties.action?.enum).toEqual(['list']);
		expect(tool._meta?.actions?.map((action) => action.command)).toEqual([
			'todo-list',
			'item-list',
		]);
	});
});

describe('grouped strategy routing', () => {
	function router(commands: ZodCommandDefinition[]) {
		return createToolRouter({
			executeCommand: async (name, input) => ({ success: true, data: { name, input } }),
			executeBatch: async () => {
				throw new Error('unused');
			},
			executePipeline: async () => {
				throw new Error('unused');
			},
			commands,
			toolStrategy: 'grouped',
			devMode: false,
		});
	}

	it('answers the listed afd-detail tool', async () => {
		const result = await router([create, list])('afd-detail', { command: 'todo-create' });
		const parsed = JSON.parse(result.content[0]?.text ?? '{}');
		expect(parsed.data[0]).toMatchObject({ name: 'todo-create', found: true, callable: true });
		expect(parsed.data[0].inputSchema).toEqual(create.jsonSchema);
	});

	it('routes an action to its command with params', async () => {
		const result = await router([create, list])('todo', {
			action: 'create',
			params: { title: 'x' },
		});
		expect(JSON.parse(result.content[0]?.text ?? '{}').data).toEqual({
			name: 'todo-create',
			input: { title: 'x' },
		});
	});
});

describe('grouped tool names under every strategy (#2632)', () => {
	function router(
		commands: ZodCommandDefinition[],
		toolStrategy: 'individual' | 'lazy' | 'hybrid'
	) {
		return createToolRouter({
			executeCommand: async (name, input) => ({ success: true, data: { name, input } }),
			executeBatch: async () => {
				throw new Error('unused');
			},
			executePipeline: async () => {
				throw new Error('unused');
			},
			commands,
			toolStrategy,
			devMode: false,
		});
	}
	const parse = (result: { content: { text?: string }[] }) =>
		JSON.parse(result.content[0]?.text ?? '{}');

	it.each(['individual', 'lazy', 'hybrid'] as const)(
		'routes a group name and action to its command under %s',
		async (strategy) => {
			const result = await router([create, list], strategy)('todo', {
				action: 'create',
				params: { title: 'x' },
			});
			expect(parse(result).data).toEqual({ name: 'todo-create', input: { title: 'x' } });
			const missing = parse(await router([create, list], strategy)('todo', {}));
			expect(missing.error.code).toBe('INVALID_GROUPED_CALL');
			const empty = parse(await router([create, list], strategy)('todo', { action: '' }));
			expect(empty.error.code).toBe('INVALID_GROUPED_CALL');
		}
	);

	it('checks grouped action ambiguity across contexts before context filtering (#3302)', async () => {
		const opsRun = defineCommand({
			name: 'ops-run',
			description: 'Run in alpha',
			category: 'ops',
			contexts: ['alpha'],
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => ({ success: true, data: 'ops-run' }),
		});
		const extraRun = defineCommand({
			name: 'extra-run',
			description: 'Run in beta',
			category: 'ops',
			contexts: ['beta'],
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => ({ success: true, data: 'extra-run' }),
		});
		const opsOnly = defineCommand({
			name: 'ops-only',
			description: 'Only in alpha',
			category: 'ops',
			contexts: ['alpha'],
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => ({ success: true, data: 'ops-only' }),
		});

		const contextState = createContextState();
		contextState.enter('alpha');
		const call = createToolRouter({
			executeCommand: async (name, input) => ({ success: true, data: { name, input } }),
			executeBatch: async () => {
				throw new Error('unused');
			},
			executePipeline: async () => {
				throw new Error('unused');
			},
			commands: [opsRun, extraRun, opsOnly],
			toolStrategy: 'grouped',
			devMode: false,
			contextState,
		});

		const ambiguous = parse(await call('ops', { action: 'run', params: {} }));
		expect(ambiguous.error.code).toBe('AMBIGUOUS_ACTION');

		const empty = parse(await call('ops', { action: '' }));
		expect(empty.error.code).toBe('INVALID_GROUPED_CALL');

		contextState.exit();
		contextState.enter('beta');
		const wrongContext = parse(await call('ops', { action: 'only', params: {} }));
		expect(wrongContext.error.code).toBe('COMMAND_NOT_IN_CONTEXT');

		expect(parse(await call('ops', {})).error.suggestion).not.toContain('only');
	});

	it('offers only listed matches when an omitted group has a same-named command', async () => {
		const call = createToolRouter({
			executeCommand: async () => {
				throw new Error('unexpected dispatch');
			},
			executeBatch: async () => {
				throw new Error('unused');
			},
			executePipeline: async () => {
				throw new Error('unused');
			},
			commands: [
				{ ...list, name: 'todo-lit', category: 'todo-lis' },
				{ ...list, name: 'todo-lis' },
				list,
			],
			listCommands: (items, ctx) => listedCommands(items, ctx, (cmd) => cmd.name !== 'todo-lit'),
			toolStrategy: 'grouped',
			devMode: false,
		});
		const { error } = parse(await call('todo-lis', {}));
		expect(error.code).toBe('COMMAND_NOT_FOUND');
		expect(error.suggestion).toContain('todo-list');
		expect(error.suggestion).not.toContain('todo-lit');
	});

	it.each([false, true])('omits groups outside the context (filter: %s)', async (filtered) => {
		const docRead = defineCommand({
			name: 'doc-read',
			description: 'Read in edit',
			category: 'doc',
			contexts: ['edit'],
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => ({ success: true, data: 'doc-read' }),
		});
		const docContextState = createContextState();
		docContextState.enter('review');
		const docCall = createToolRouter({
			executeCommand: async (name, input) => ({ success: true, data: { name, input } }),
			executeBatch: async () => {
				throw new Error('unused');
			},
			executePipeline: async () => {
				throw new Error('unused');
			},
			commands: [docRead],
			...(filtered && {
				listCommands: (items, ctx) => listedCommands(items, ctx, () => true),
			}),
			toolStrategy: 'grouped',
			devMode: false,
			contextState: docContextState,
		});
		const emptyOtherCtx = parse(await docCall('doc', { action: '' }));
		expect(emptyOtherCtx.error.code).toBe('COMMAND_NOT_FOUND');
		expect(emptyOtherCtx.error.suggestion).not.toContain('read');
	});

	it('still runs a command by its own name, with its own input', async () => {
		const result = await router([create, list], 'individual')('todo-create', { title: 'y' });
		expect(parse(result).data).toEqual({ name: 'todo-create', input: { title: 'y' } });
	});

	it('runs a command whose name is also a group name, not the group', async () => {
		const todo = defineCommand({
			name: 'todo',
			description: 'Summarize todos',
			category: 'todo',
			expose: { mcp: true },
			input: z.object({ action: z.string().optional() }),
			handler: async () => ({ success: true, data: null }),
		});
		const result = await router([create, todo], 'individual')('todo', { action: 'create' });
		expect(parse(result).data).toEqual({ name: 'todo', input: { action: 'create' } });
	});

	it('passes a name that is neither a command nor a group to the command path', async () => {
		const result = parse(await router([create, list], 'individual')('nothing', { action: 'x' }));
		expect(result.data).toEqual({ name: 'nothing', input: { action: 'x' } });
	});
});

describe('grouped _meta.actions under a scope qualifier (spec/authorization.md, M6; #3995)', () => {
	const purge = defineCommand({
		name: 'todo-purge',
		description: 'Purge todos',
		category: 'todo',
		expose: { mcp: true },
		scopes: ['todo:admin'],
		input: z.object({}),
		handler: async () => ({ success: true, data: {} }),
	});
	const actions = (scopeQualifier?: string) => {
		const tool = getToolsList([purge], 'grouped', undefined, undefined, {
			...(scopeQualifier !== undefined && { scopeQualifier }),
		}).find((t) => t.name === 'todo');
		if (!tool) throw new Error('No grouped tool todo');
		return (tool._meta as { actions: Array<{ scopes?: string[] }> }).actions;
	};

	it('names a hybrid first-class tool’s scopes qualified', () => {
		const tool = getToolsList([purge], 'hybrid', undefined, undefined, {
			firstClassTools: ['todo-purge'],
			scopeQualifier: 'api://todo/',
		}).find((t) => t.name === 'todo-purge');
		expect(tool?._meta?.scopes).toEqual(['api://todo/todo:admin']);
	});

	it('names each action’s scopes qualified, and bare without a qualifier', () => {
		expect(actions('api://todo/')[0]?.scopes).toEqual(['api://todo/todo:admin']);
		expect(actions()[0]?.scopes).toEqual(['todo:admin']);
		expect(purge.scopes).toEqual(['todo:admin']);
	});
});
