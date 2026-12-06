/**
 * @fileoverview Test helpers for command testing
 *
 * These helpers make it easy to test commands in isolation.
 */

import type {
	CommandContext,
	CommandDefinition,
	CommandHandler,
	CommandResult,
	ExposeOptions,
} from '@lushly-dev/afd-core';
import {
	createCommandRegistry,
	defaultExpose,
	failure,
	fixedClock,
	isFailure,
	isSuccess,
	success,
	systemClock,
	systemRandom,
	wrapError,
} from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	createDirectRegistry,
	createDirectToolSurface,
	type DirectCommandRegistry,
	type DirectRegistryOptions,
} from '@lushly-dev/afd-server/direct';
import { serverCommand } from './server-command.js';
import {
	type ResultValidationOptions,
	type ValidationResult,
	validateCommandDefinition,
	validateResult,
} from './validators.js';

/**
 * Test context for command execution.
 */
export interface TestContext extends CommandContext {
	/** Mock current time. When no `clock` is given, the context gets `fixedClock(now)`. */
	now?: Date;
	/** Mock user ID */
	userId?: string;
	/** Additional test data */
	testData?: Record<string, unknown>;
}

/**
 * Create a test context: `actor` is `{ kind: 'test' }`, and `clock` and `random` are the
 * real ones unless overridden (a `now` without a `clock` stops the clock at `now`).
 *
 * @example
 * ```typescript
 * const context = createTestContext({
 *   clock: fixedClock('2026-01-01T00:00:00Z'),
 *   random: seededRandom('abc'),
 * });
 * await command.handler(input, context);
 * ```
 */
export function createTestContext(overrides?: Partial<TestContext>): TestContext {
	return {
		traceId: `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		timeout: 5000,
		actor: { kind: 'test' },
		...overrides,
		clock: overrides?.clock ?? (overrides?.now ? fixedClock(overrides.now) : systemClock),
		random: overrides?.random ?? systemRandom,
	};
}

/**
 * Result of running a command test.
 */
export interface CommandTestResult<T> {
	/** The command result */
	result: CommandResult<T>;
	/** Validation results */
	validation: ValidationResult;
	/** Execution time in ms */
	executionTimeMs: number;
	/** Whether the result passed validation */
	isValid: boolean;
	/** Convenience checks */
	isSuccess: boolean;
	isFailure: boolean;
}

/**
 * Test a command handler with input and validate the result.
 *
 * @example
 * ```typescript
 * const test = await testCommand(createDocument.handler, {
 *   title: 'Test Document'
 * });
 *
 * expect(test.isSuccess).toBe(true);
 * expect(test.isValid).toBe(true);
 * expect(test.result.data?.id).toBeDefined();
 * ```
 */
export async function testCommand<TInput, TOutput>(
	handler: CommandHandler<TInput, TOutput>,
	input: TInput,
	options?: {
		context?: TestContext;
		validation?: ResultValidationOptions;
	}
): Promise<CommandTestResult<TOutput>> {
	const context = options?.context ?? createTestContext();
	const start = performance.now();

	let result: CommandResult<TOutput>;
	try {
		result = await handler(input, context);
	} catch (error) {
		result = failure(wrapError(error));
	}

	const executionTimeMs = performance.now() - start;
	const validation = validateResult(result, options?.validation);

	return {
		result,
		validation,
		executionTimeMs,
		isValid: validation.valid,
		isSuccess: isSuccess(result),
		isFailure: isFailure(result),
	};
}

/**
 * Test a full command definition (validates both definition and handler).
 */
export async function testCommandDefinition<TInput, TOutput>(
	command: CommandDefinition<TInput, TOutput>,
	input: TInput,
	options?: {
		context?: TestContext;
		resultValidation?: ResultValidationOptions;
	}
): Promise<{
	definitionValidation: ValidationResult;
	resultValidation: ValidationResult;
	result: CommandResult<TOutput>;
	executionTimeMs: number;
}> {
	// Validate definition
	const definitionValidation = validateCommandDefinition(command as CommandDefinition);

	// Execute and validate result
	const testResult = await testCommand(command.handler, input, {
		context: options?.context,
		validation: options?.resultValidation,
	});

	return {
		definitionValidation,
		resultValidation: testResult.validation,
		result: testResult.result,
		executionTimeMs: testResult.executionTimeMs,
	};
}

/**
 * Test multiple inputs against a command.
 *
 * A case passes when the result is valid and matches its expectations:
 * `expectSuccess` compares the success flag, and `expectError` requires the
 * command to fail with exactly that error code (a success does not pass).
 *
 * @example
 * ```typescript
 * const results = await testCommandMultiple(createDocument.handler, [
 *   { input: { title: 'Doc 1' }, expectSuccess: true },
 *   { input: { title: '' }, expectError: 'VALIDATION_ERROR' },
 *   { input: {}, expectSuccess: false },
 * ]);
 * ```
 */
export async function testCommandMultiple<TInput, TOutput>(
	handler: CommandHandler<TInput, TOutput>,
	testCases: Array<{
		input: TInput;
		expectSuccess?: boolean;
		expectError?: string;
		description?: string;
	}>,
	options?: {
		context?: TestContext;
		validation?: ResultValidationOptions;
	}
): Promise<
	Array<
		CommandTestResult<TOutput> & {
			input: TInput;
			passed: boolean;
			description?: string;
		}
	>
> {
	const results: Array<
		CommandTestResult<TOutput> & {
			input: TInput;
			passed: boolean;
			description?: string;
		}
	> = [];

	for (const testCase of testCases) {
		const testResult = await testCommand(handler, testCase.input, options);

		let passed = testResult.isValid;

		if (testCase.expectSuccess !== undefined) {
			passed = passed && testResult.isSuccess === testCase.expectSuccess;
		}

		// An expected error must actually occur, with the expected code
		if (testCase.expectError !== undefined) {
			passed =
				passed && testResult.isFailure && testResult.result.error?.code === testCase.expectError;
		}

		results.push({
			...testResult,
			input: testCase.input,
			passed,
			description: testCase.description,
		});
	}

	return results;
}

/**
 * Exposure for mock commands: the defaults plus MCP, so they can be called
 * through `MockMcpServer`, which enforces MCP exposure like the real server.
 */
const MOCK_EXPOSE: ExposeOptions = { ...defaultExpose, mcp: true };

/**
 * Create a mock command for testing.
 *
 * The command is exposed to MCP (and to the default interfaces).
 */
export function createMockCommand<TInput = unknown, TOutput = unknown>(
	name: string,
	mockHandler: (input: TInput) => TOutput | Promise<TOutput>
): CommandDefinition<TInput, TOutput> {
	return {
		name,
		description: `Mock command: ${name}`,
		category: 'mock',
		parameters: [],
		expose: { ...MOCK_EXPOSE },
		handler: async (input) => {
			try {
				const data = await mockHandler(input);
				return success(data);
			} catch (error) {
				return failure(wrapError(error));
			}
		},
	};
}

/**
 * Create a mock command that always succeeds.
 */
export function createSuccessCommand<T>(name: string, data: T): CommandDefinition<unknown, T> {
	return createMockCommand(name, () => data);
}

/**
 * Create a mock command that always fails.
 *
 * The command is exposed to MCP (and to the default interfaces).
 */
export function createFailureCommand(
	name: string,
	error: { code: string; message: string }
): CommandDefinition<unknown, never> {
	return {
		name,
		description: `Mock failing command: ${name}`,
		category: 'mock',
		parameters: [],
		expose: { ...MOCK_EXPOSE },
		handler: async () => failure(error),
	};
}

/**
 * Options for {@link createDirectTestRegistry}: `createDirectRegistry`'s, less `tools`.
 */
export interface DirectTestRegistryOptions
	extends Omit<DirectRegistryOptions, 'interface' | 'tools'> {
	/** The interface the registry serves (default `agent`); a call's context cannot change it. */
	interface?: DirectRegistryOptions['interface'];
}

/**
 * Create a test registry that runs the production server engine.
 *
 * It is a `createDirectRegistry` registry with the MCP tool surface
 * (`createDirectToolSurface()`), so calls run what production runs: exposure to the registry's
 * interface (`agent` unless `options.interface` names another, whatever the call's context
 * names), validation, middleware, contexts, approval and result metadata, and the
 * meta-tools (`afd-call`, `afd-batch`, `afd-pipe`) route as on an MCP server. Core definitions
 * such as those from {@link createMockCommand} have no Zod schema, so their input is not
 * validated; pass `defineCommand` definitions to test validation. Per-command deadlines
 * (`context.timeout`) are not enforced in process: they belong to `createMcpServer` and
 * `DirectClient`.
 *
 * @example
 * ```typescript
 * const registry = createDirectTestRegistry([createSuccessCommand('user-get', { id: 'user-1' })]);
 * const result = await registry.execute('user-get', {});
 * ```
 */
export function createDirectTestRegistry(
	commands: Array<CommandDefinition | AnyZodCommandDefinition>,
	options: DirectTestRegistryOptions = {}
): DirectCommandRegistry {
	return createDirectRegistry(commands.map(serverCommand), {
		...options,
		tools: createDirectToolSurface(),
	});
}

/**
 * Create a test registry with mock commands.
 *
 * @deprecated It is core's `createCommandRegistry`, whose `execute` runs none of the server
 * engine's steps (validation, middleware, contexts, approval, metadata) and checks
 * exposure only when the context names an interface, so tests built on it can pass where
 * production fails. Use {@link createDirectTestRegistry}, which runs the server engine.
 */
export function createTestRegistry(
	commands: CommandDefinition[]
): ReturnType<typeof createCommandRegistry> {
	const registry = createCommandRegistry();
	for (const command of commands) {
		registry.register(command);
	}
	return registry;
}
