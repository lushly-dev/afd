import {
	type CommandDefinition,
	failure,
	fixedClock,
	seededRandom,
	success,
	systemClock,
	systemRandom,
} from '@lushly-dev/afd-core';
import { defineCommand } from '@lushly-dev/afd-server/define';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	createDirectTestRegistry,
	createFailureCommand,
	createMockCommand,
	createSuccessCommand,
	createTestContext,
	createTestRegistry,
	testCommand,
	testCommandDefinition,
	testCommandMultiple,
} from './test-helpers.js';

describe('test helpers', () => {
	it('creates an isolated context and applies overrides', () => {
		const now = new Date('2026-09-05T00:00:00Z');
		const context = createTestContext({ traceId: 'known', timeout: 20, userId: 'u1', now });

		expect(context).toMatchObject({ traceId: 'known', timeout: 20, userId: 'u1', now });
		expect(createTestContext().traceId).toMatch(/^test-/);
	});

	it('calls as a test actor, and stops the clock at `now` unless a clock is given', () => {
		const context = createTestContext();
		expect(context.actor).toEqual({ kind: 'test' });
		expect(context.clock).toBe(systemClock);
		expect(context.random).toBe(systemRandom);

		const now = new Date('2026-01-01T00:00:00Z');
		expect(createTestContext({ now }).clock?.now()).toBe(now.getTime());

		const clock = fixedClock(5);
		const random = seededRandom('abc');
		const custom = createTestContext({ now, clock, random, actor: { kind: 'script' } });
		expect(custom.clock).toBe(clock);
		expect(custom.random).toBe(random);
		expect(custom.actor).toEqual({ kind: 'script' });
	});

	it('executes and validates a successful handler with the supplied context', async () => {
		const result = await testCommand(
			async (input: { value: number }, context) =>
				success({ value: input.value, traceId: context?.traceId }),
			{ value: 3 },
			{ context: createTestContext({ traceId: 'trace-3' }) }
		);

		expect(result.result.data).toEqual({ value: 3, traceId: 'trace-3' });
		expect(result).toMatchObject({ isValid: true, isSuccess: true, isFailure: false });
		expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
	});

	it('turns thrown handler errors into validated failures', async () => {
		const result = await testCommand(async () => {
			throw new Error('database unavailable');
		}, {});

		expect(result.isFailure).toBe(true);
		expect(result.result.error?.message).toBe('database unavailable');
		expect(result.validation.valid).toBe(true);
	});

	it('validates a full definition and its result', async () => {
		const command: CommandDefinition<{ name: string }, { greeting: string }> = {
			name: 'user-greet',
			description: 'Create a greeting',
			category: 'users',
			parameters: [{ name: 'name', type: 'string', description: 'Person name' }],
			errors: ['INVALID_NAME'],
			handler: async ({ name }) => success({ greeting: `Hello ${name}` }),
		};

		const result = await testCommandDefinition(command, { name: 'Ada' });

		expect(result.definitionValidation.valid).toBe(true);
		expect(result.resultValidation.valid).toBe(true);
		expect(result.result.data).toEqual({ greeting: 'Hello Ada' });
	});

	it('evaluates expected outcomes across multiple cases', async () => {
		const results = await testCommandMultiple(
			async ({ valid }: { valid: boolean }) =>
				valid ? success({ saved: true }) : failure({ code: 'INVALID', message: 'Invalid input' }),
			[
				{ input: { valid: true }, expectSuccess: true, description: 'valid input' },
				{ input: { valid: false }, expectSuccess: false, expectError: 'INVALID' },
				{ input: { valid: false }, expectError: 'OTHER' },
			]
		);

		expect(results.map((result) => result.passed)).toEqual([true, true, false]);
		expect(results[0]?.description).toBe('valid input');
	});

	it('fails a case whose expected error does not occur', async () => {
		const results = await testCommandMultiple(
			async () => success({ saved: true }),
			[
				{ input: {}, expectError: 'INVALID' },
				{ input: {}, expectSuccess: true, expectError: 'INVALID' },
			]
		);

		expect(results.map((result) => result.passed)).toEqual([false, false]);
	});

	it('creates mock commands for success, failure, and thrown errors', async () => {
		const echo = createMockCommand<{ value: number }, number>('test-echo', ({ value }) => value);
		const throws = createMockCommand('test-throw', () => {
			throw new TypeError('bad mock');
		});
		const succeeds = createSuccessCommand('test-success', { id: '1' });
		const fails = createFailureCommand('test-failure', { code: 'EXPECTED', message: 'Expected' });

		expect((await echo.handler({ value: 4 }, createTestContext())).data).toBe(4);
		expect((await throws.handler({}, createTestContext())).error?.message).toBe('bad mock');
		expect((await succeeds.handler({}, createTestContext())).data).toEqual({ id: '1' });
		expect((await fails.handler({}, createTestContext())).error?.code).toBe('EXPECTED');
	});

	it('reports a void command result as a success', async () => {
		const result = await testCommand(async () => success(undefined), {});

		expect(result).toMatchObject({ isSuccess: true, isFailure: false });
	});

	it('exposes mock commands to MCP so MockMcpServer can call them', async () => {
		const commands = [
			createMockCommand('test-echo', () => 1),
			createSuccessCommand('test-success', 1),
			createFailureCommand('test-failure', { code: 'EXPECTED', message: 'Expected' }),
		];

		for (const command of commands) {
			expect(command.expose).toMatchObject({ mcp: true, palette: true, agent: true, cli: false });
		}
		const registry = createTestRegistry(commands);
		expect((await registry.execute('test-echo', {}, { interface: 'mcp' })).data).toBe(1);
		const direct = createDirectTestRegistry(commands, { interface: 'mcp' });
		expect((await direct.execute('test-echo', {})).data).toBe(1);
	});

	it('wraps thrown system errors without leaking their fields', async () => {
		const result = await testCommand(async () => {
			throw Object.assign(new Error('ENOENT: no such file'), {
				code: 'ENOENT',
				syscall: 'open',
				path: '/srv/app/.env',
			});
		}, {});

		expect(result.isFailure).toBe(true);
		expect(result.result.error?.code).toBe('ENOENT');
		expect(JSON.stringify(result.result)).not.toContain('/srv/app/.env');
	});

	it('registers all mock commands for executable lookup', async () => {
		const registry = createTestRegistry([
			createSuccessCommand('first-run', 1),
			createSuccessCommand('second-run', 2),
		]);

		expect(registry.list().map((command) => command.name)).toEqual(['first-run', 'second-run']);
		expect((await registry.execute('second-run', {})).data).toBe(2);
	});

	it('registers all mock commands on the engine registry', async () => {
		const registry = createDirectTestRegistry([
			createSuccessCommand('first-run', 1),
			createSuccessCommand('second-run', 2),
		]);

		expect(registry.listCommands().map((command) => command.name)).toEqual([
			'first-run',
			'second-run',
		]);
		expect((await registry.execute('second-run', {})).data).toBe(2);
	});

	describe('createDirectTestRegistry runs the server engine', () => {
		const hidden: CommandDefinition = {
			...createSuccessCommand('hidden-run', 1),
			expose: { agent: false, palette: true, mcp: false, cli: false },
		};

		it('checks exposure to its interface when the call names none', async () => {
			const registry = createDirectTestRegistry([hidden]);

			const result = await registry.execute('hidden-run', {});

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('COMMAND_NOT_EXPOSED');
			expect(registry.hasCommand('hidden-run')).toBe(false);
		});

		it('serves its own interface whatever the call context names', async () => {
			const paletteOnly: CommandDefinition = {
				...createSuccessCommand('palette-run', 1),
				expose: { agent: false, palette: true, mcp: false, cli: false },
			};
			const registry = createDirectTestRegistry([paletteOnly]);

			const result = await registry.execute('palette-run', {}, { interface: 'palette' });

			expect(result.error?.code).toBe('COMMAND_NOT_EXPOSED');
		});

		it('stamps result metadata and runs middleware', async () => {
			const seen: string[] = [];
			const registry = createDirectTestRegistry([createSuccessCommand('meta-run', 1)], {
				actor: { kind: 'test' },
				middleware: [
					async (name, _input, _context, next) => {
						seen.push(name);
						return next();
					},
				],
			});

			const result = await registry.execute('meta-run', {}, { traceId: 'trace-1' });

			expect(seen).toEqual(['meta-run']);
			expect(result.metadata).toMatchObject({ traceId: 'trace-1', actorKind: 'test' });
			expect(result.metadata?.executionTimeMs).toBeGreaterThanOrEqual(0);
		});

		it('validates the input of a defineCommand definition before its handler runs', async () => {
			let ran = false;
			const registry = createDirectTestRegistry([
				defineCommand({
					name: 'doc-create',
					description: 'Create a document',
					input: z.object({ title: z.string() }),
					async handler(input) {
						ran = true;
						return success(input);
					},
				}),
			]);

			const result = await registry.execute('doc-create', { title: 3 });

			expect(ran).toBe(false);
			expect(result.error?.code).toBe('VALIDATION_ERROR');
			expect(result.error?.suggestion).toBeTruthy();
		});

		it('routes the meta-tools through the MCP tool surface', async () => {
			const registry = createDirectTestRegistry([createSuccessCommand('tool-run', 7)]);

			const viaCall = await registry.execute('afd-call', { command: 'tool-run', input: {} });

			expect(viaCall.success).toBe(true);
			expect(viaCall.data).toBe(7);
			expect(registry.listTools().map((tool) => tool.name)).toContain('afd-call');
		});

		it('keeps the MCP tool surface when a caller passes its own tools', async () => {
			const options = { interface: 'mcp', tools: undefined } as unknown as Parameters<
				typeof createDirectTestRegistry
			>[1];
			const registry = createDirectTestRegistry([createSuccessCommand('tool-run', 7)], options);

			expect(registry.listTools().map((tool) => tool.name)).toContain('afd-call');
			expect((await registry.execute('afd-call', { command: 'tool-run', input: {} })).data).toBe(7);
		});

		it('runs a batch through the afd-batch tool', async () => {
			const registry = createDirectTestRegistry([
				createSuccessCommand('one-run', 1),
				createSuccessCommand('two-run', 2),
			]);

			const batch = (await registry.execute('afd-batch', {
				commands: [
					{ command: 'one-run', input: {} },
					{ command: 'two-run', input: {} },
				],
			})) as unknown as { results: Array<{ result: { data?: unknown } }> };

			expect(batch.results.map((entry) => entry.result.data)).toEqual([1, 2]);
		});
	});
});
