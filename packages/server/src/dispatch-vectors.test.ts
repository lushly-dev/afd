/**
 * Single-command dispatch-order vectors (`spec/dispatch.md`, `spec/vectors/dispatch.json`).
 *
 * Drives both `createDirectRegistry` (in-process registry dispatch) and `createMcpHandler`
 * (remote MCP `afd-call` with confirmation enforcement) through every case and validates every
 * returned `CommandResult` against `spec/schema/result.json`. The core's cases run a second time
 * as an implementation of the core alone runs them (#2904): no contexts and no confirmations,
 * with the setup `spec/registry.json` gives to those profiles left out, and the same expectations.
 */
import {
	type ActorKind,
	type CommandContext,
	type CommandMiddleware,
	type CommandResult,
	type ExposeOptions,
	executeBatch,
	executePipeline,
	type RandomSource,
	type Recovery,
	success,
} from '@lushly-dev/afd-core';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { postJsonRpc, toolResult, useCleanups } from '../../core/test-support/mcp-http.js';
import {
	expectResult,
	loadSpec,
	loadVectors,
	loadVectorsFor,
} from '../../core/test-support/vectors.js';
import { serveMcp } from '../test-support/mcp-clients.js';
import { createApprovalMiddleware } from './approval.js';
import { createContextCommands } from './bootstrap/registry.js';
import type { ContextField } from './context-fields.js';
import { createContextState } from './context-scope.js';
import { createDirectRegistry, type ExposeInterface } from './direct-registry.js';
import { createAutoTraceIdMiddleware } from './middleware.js';
import { defineCommand } from './schema.js';
import { createToolRouter } from './tool-router.js';

interface DispatchCommandSpec {
	name: string;
	description: string;
	version: string;
	expose: ExposeOptions;
	contexts?: string[];
	confirmPrompt?: string;
	approval?: 'required' | 'not-required';
	behavior: 'echo' | 'throw';
}

interface DispatchCase {
	id: string;
	description: string;
	surface: 'registry' | 'mcp';
	gap?: string;
	withContextFields?: boolean;
	withApprovalMiddleware?: boolean;
	middleware?: 'record' | 'throw';
	onCommandThrows?: boolean;
	devMode?: boolean;
	call: {
		command: string;
		input: Record<string, unknown>;
		interface?: ExposeInterface;
		activeContext?: string;
		contextFields?: Record<string, unknown>;
		traceId?: string;
		actorKind?: ActorKind;
		confirm?: boolean;
	};
	expect: {
		success: boolean;
		code?: string;
		/** The error's recovery (`spec/recovery.md`, "Engine errors"); `null` for none. */
		recovery?: Recovery | null;
		retryable?: boolean;
		message?: string;
		data?: unknown;
		hooks: string[];
		stamped?: string[];
		onCommand?: boolean;
		onCommandSeesRawInput?: boolean;
		onError?: boolean;
	};
}

interface DispatchVectors {
	setup: {
		/** `plain`: the registry surface registers the context commands as plain commands. */
		contextCommands?: 'plain';
		/** The `contexts` profile's setup: absent from the core alone. */
		contexts?: string[];
		commands: DispatchCommandSpec[];
	};
	cases: DispatchCase[];
}

const vectors = loadVectors<DispatchVectors>('dispatch');
/** The file as an implementation of the core alone runs it (#2904). */
const coreVectors = loadVectorsFor<DispatchVectors>('dispatch');

const resultValidator = (() => {
	const validator = new AjvJsonSchemaValidator();
	const errorSchema =
		loadSpec<Parameters<AjvJsonSchemaValidator['getValidator']>[0]>('schema/error.json');
	const resultSchema =
		loadSpec<Parameters<AjvJsonSchemaValidator['getValidator']>[0]>('schema/result.json');
	validator.getValidator(errorSchema);
	const validate = validator.getValidator(resultSchema);
	return (value: unknown) => {
		const outcome = validate(value);
		return { valid: outcome.valid, errors: outcome.valid ? '' : (outcome.errorMessage ?? '') };
	};
})();

const cleanups = useCleanups();

function inputSchemaFor(name: string): z.ZodType {
	switch (name) {
		case 'item-echo':
			return z.object({ text: z.string(), count: z.number().int().default(1) });
		case 'secret-rotate':
			return z.object({ reason: z.string() });
		case 'item-purge':
			return z.object({ scope: z.string() });
		case 'item-approve':
			return z.object({ id: z.string() });
		default:
			return z.object({});
	}
}

function buildCommands(file: DispatchVectors, hooks: string[]) {
	return file.setup.commands.map((spec) =>
		defineCommand({
			name: spec.name,
			description: spec.description,
			version: spec.version,
			expose: spec.expose,
			...(spec.contexts && { contexts: spec.contexts }),
			...(spec.confirmPrompt && { confirmPrompt: spec.confirmPrompt }),
			...(spec.approval && { approval: spec.approval }),
			input: inputSchemaFor(spec.name),
			handler: async (input) => {
				hooks.push('handler');
				if (spec.behavior === 'throw') {
					throw new Error('sensitive handler crash at /srv/secret');
				}
				return success(input);
			},
		})
	);
}

const declaredFields: ContextField[] = [
	{
		name: 'tenant',
		meta: 'dev.example/tenant',
		schema: z.string().min(1),
		required: true,
	},
];

function buildMiddleware(testCase: DispatchCase, hooks: string[]): CommandMiddleware[] {
	if (testCase.middleware === 'throw') {
		return [
			async () => {
				hooks.push('mw1:before');
				throw new Error('sensitive middleware crash at /srv/secret');
			},
		];
	}
	const mw1: CommandMiddleware = async (_name, _input, _ctx, next) => {
		hooks.push('mw1:before');
		const result = await next();
		hooks.push('mw1:after');
		return result;
	};
	const mw2: CommandMiddleware = async (_name, _input, _ctx, next) => {
		hooks.push('mw2:before');
		const result = await next();
		hooks.push('mw2:after');
		return result;
	};
	if (testCase.withApprovalMiddleware) {
		const approval = createApprovalMiddleware({
			secret: 'dispatch-vector-test-secret-key-32b',
		});
		return [mw1, approval, mw2];
	}
	return [mw1, mw2];
}

async function callMcp(
	file: DispatchVectors,
	commands: ReturnType<typeof buildCommands>,
	middleware: CommandMiddleware[],
	testCase: DispatchCase,
	coreAlone: boolean
): Promise<CommandResult> {
	const { url } = await serveMcp(
		cleanups,
		{
			name: 'dispatch-vectors',
			version: '1.0.0',
			host: '127.0.0.1',
			commands,
			middleware,
			...(file.setup.contexts && { contexts: file.setup.contexts.map((name) => ({ name })) }),
			// Enforcing confirmPrompt is the confirmations profile's.
			...(!coreAlone && { confirmations: 'enforce' as const }),
			devMode: testCase.devMode ?? false,
		},
		{ path: '/message' }
	);
	const args: Record<string, unknown> = {
		command: testCase.call.command,
		input: testCase.call.input,
		...(testCase.call.confirm !== undefined && { confirm: testCase.call.confirm }),
	};
	const response = await postJsonRpc(url, {
		jsonrpc: '2.0',
		id: 1,
		method: 'tools/call',
		params: { name: 'afd-call', arguments: args },
	});
	expect(response.status).toBe(200);
	return toolResult<CommandResult>(response.body.result, { fallback: 'null' });
}

describe('spec/vectors/dispatch.json', () => {
	for (const testCase of vectors.cases) {
		it(`${testCase.id}: ${testCase.description}`, () => runCase(vectors, testCase, false));
	}
});

describe('spec/vectors/dispatch.json, the core alone (#2904)', () => {
	it('leaves out every contexts and profile case', () => {
		expect(coreVectors.setup.contexts).toBeUndefined();
		expect(coreVectors.setup.contextCommands).toBeUndefined();
		expect(coreVectors.setup.commands.some((command) => command.contexts)).toBe(false);
		expect(coreVectors.cases.some((testCase) => testCase.call.activeContext)).toBe(false);
		const ids = coreVectors.cases.map((testCase) => testCase.id);
		for (const profileCase of [
			'out-of-context',
			'out-of-context-before-validation',
			'approval-required',
			'mcp-confirmation-required',
			'mcp-confirmation-acknowledged',
		]) {
			expect(ids).not.toContain(profileCase);
		}
		expect(ids.length).toBe(vectors.cases.length - 5);
	});

	for (const testCase of coreVectors.cases) {
		it(`${testCase.id}: ${testCase.description}`, () => runCase(coreVectors, testCase, true));
	}
});

async function runCase(file: DispatchVectors, testCase: DispatchCase, coreAlone: boolean) {
	const hooks: string[] = [];
	const onCommandCalls: Array<{ name: string; input: unknown; result: CommandResult }> = [];
	const onErrorCalls: Error[] = [];

	const commands = buildCommands(file, hooks);
	const middleware = buildMiddleware(testCase, hooks);

	let result: CommandResult;
	if (testCase.surface === 'mcp') {
		result = await callMcp(file, commands, middleware, testCase, coreAlone);
	} else {
		const contexts = file.setup.contexts?.map((name) => ({ name }));
		// The context commands as plain commands: no tool surface, no bootstrap or help
		// commands, so afd-context-list is callable and afd-discover and afd-help are not.
		const contextCommands =
			contexts && file.setup.contextCommands === 'plain'
				? createContextCommands(contexts, createContextState({ persistent: false }))
				: [];
		const registry = createDirectRegistry([...commands, ...contextCommands], {
			interface: (testCase.call.interface ?? 'agent') as Exclude<ExposeInterface, 'apps'>,
			...(contexts && { contexts }),
			...(testCase.withContextFields && { contextFields: declaredFields }),
			middleware,
			devMode: testCase.devMode ?? false,
			onCommand: (name, input, res) => {
				onCommandCalls.push({ name, input, result: res });
				if (testCase.onCommandThrows) {
					throw new Error('onCommand boom');
				}
			},
			onError: (err) => {
				onErrorCalls.push(err);
			},
		});

		const context: CommandContext = {
			...(testCase.call.traceId && { traceId: testCase.call.traceId }),
			...(testCase.call.actorKind && { actor: { kind: testCase.call.actorKind } }),
			...(testCase.call.contextFields ?? {}),
		};
		result = await registry.execute(testCase.call.command, testCase.call.input, context, {
			...(testCase.call.activeContext && { activeContext: testCase.call.activeContext }),
		});
	}

	// Every dispatch result conforms to spec/schema/result.json.
	const schemaCheck = resultValidator(JSON.parse(JSON.stringify(result)));
	expect(schemaCheck.valid, `${testCase.id} schema: ${schemaCheck.errors}`).toBe(true);

	const { success, code, retryable } = testCase.expect;
	expectResult(result, { success, code, retryable });
	if (testCase.expect.recovery !== undefined) {
		expect(result.error?.recovery, `${testCase.id} recovery`).toEqual(
			testCase.expect.recovery ?? undefined
		);
	}
	if (testCase.expect.message !== undefined) {
		expect(result.error?.message).toBe(testCase.expect.message);
	}
	if (testCase.expect.data !== undefined) {
		expect(result.data).toEqual(testCase.expect.data);
	}
	expect(hooks).toEqual(testCase.expect.hooks);

	if (testCase.expect.stamped) {
		for (const field of testCase.expect.stamped) {
			expect(result.metadata?.[field], `stamped metadata.${field}`).toBeDefined();
		}
		if (testCase.call.traceId) {
			expect(result.metadata?.traceId).toBe(testCase.call.traceId);
		}
		if (testCase.call.actorKind) {
			expect(result.metadata?.actorKind).toBe(testCase.call.actorKind);
		}
		const cmd = file.setup.commands.find((c) => c.name === testCase.call.command);
		if (cmd?.version) {
			expect(result.metadata?.commandVersion).toBe(cmd.version);
		}
	}
	if (testCase.expect.onCommand !== undefined) {
		expect(onCommandCalls.length > 0).toBe(testCase.expect.onCommand);
	}
	if (testCase.expect.onCommandSeesRawInput) {
		expect(onCommandCalls[0]?.input).toEqual(testCase.call.input);
	}
	if (testCase.expect.onError !== undefined) {
		expect(onErrorCalls.length > 0).toBe(testCase.expect.onError);
	}
}

interface TraceIdCase {
	id: string;
	description: string;
	rule: string;
	run: {
		kind: 'calls' | 'call' | 'batch' | 'batch-random' | 'pipeline';
		count?: number;
		traceId?: string;
		id?: string;
		random?: number[];
	};
	expect: {
		traceId?: string;
		metadataTraceId?: string;
		metadataWellFormed?: boolean;
		metadataDistinctFromItems?: boolean;
		distinctIds?: number;
		wellFormed?: boolean;
		neverContains?: string[];
		handlerDraws?: number[];
	};
}

interface TraceIdVectors {
	traceId: {
		format: { length: number; pattern: string; nonZero?: boolean };
		cases: TraceIdCase[];
	};
}

describe('spec/vectors/dispatch.json traceId', () => {
	const section = (vectors as unknown as TraceIdVectors).traceId;
	const pattern = new RegExp(section.format.pattern);

	function assertWellFormed(id: string | undefined, caseId: string): void {
		expect(id, `${caseId}: traceId defined`).toBeDefined();
		expect(id?.length, `${caseId}: length`).toBe(section.format.length);
		expect(id, `${caseId}: pattern`).toMatch(pattern);
		if (section.format.nonZero) {
			expect(id, `${caseId}: non-zero`).not.toBe('0'.repeat(section.format.length));
		}
	}

	it('has the expected traceId cases', () => {
		expect(section.cases.length).toBeGreaterThanOrEqual(6);
	});

	for (const testCase of section.cases) {
		it(`${testCase.id}: ${testCase.description}`, async () => {
			const draws: number[] = [];
			const cmd = defineCommand({
				name: 'item-echo',
				description: 'Echo trace id',
				input: z.object({}),
				handler: async (_input, ctx) => {
					if (testCase.run.kind === 'batch-random') {
						if (!ctx.random) throw new Error('expected ctx.random');
						draws.push(ctx.random.next());
					}
					return success({ traceId: ctx.traceId });
				},
			});
			const registry = createDirectRegistry([cmd], {
				middleware: [createAutoTraceIdMiddleware()],
			});

			const seen: string[] = [];
			let metadataTrace: string | undefined;

			if (testCase.run.kind === 'calls') {
				for (let i = 0; i < (testCase.run.count ?? 0); i++) {
					const res = await registry.execute('item-echo', {});
					expect(res.success).toBe(true);
					const handlerTrace = (res.data as { traceId: string }).traceId;
					expect(res.metadata?.traceId).toBe(handlerTrace);
					seen.push(handlerTrace);
				}
			} else if (testCase.run.kind === 'call') {
				const res = await registry.execute('item-echo', {}, { traceId: testCase.run.traceId });
				expect(res.success).toBe(true);
				const handlerTrace = (res.data as { traceId: string }).traceId;
				expect(res.metadata?.traceId).toBe(handlerTrace);
				seen.push(handlerTrace);
			} else if (testCase.run.kind === 'batch' || testCase.run.kind === 'batch-random') {
				const count = testCase.run.count ?? 0;
				const values = testCase.run.random ?? [];
				let cursor = 0;
				const random: RandomSource | undefined =
					testCase.run.kind === 'batch-random'
						? {
								next: () => {
									const v = values[cursor++];
									if (v === undefined) throw new Error('random values exhausted');
									return v;
								},
							}
						: undefined;
				const batch = await executeBatch(
					{ commands: Array.from({ length: count }, () => ({ command: 'item-echo', input: {} })) },
					(name, input, ctx) => registry.execute(name, input, ctx),
					{
						...(testCase.run.traceId !== undefined && { traceId: testCase.run.traceId }),
						...(random && { random }),
					}
				);
				expect(batch.success).toBe(true);
				metadataTrace = batch.metadata?.traceId;
				for (const entry of batch.results) {
					seen.push((entry.result.data as { traceId: string }).traceId);
				}
			} else if (testCase.run.kind === 'pipeline') {
				const count = testCase.run.count ?? 0;
				const pipe = await executePipeline(
					{
						...(testCase.run.id && { id: testCase.run.id }),
						steps: Array.from({ length: count }, () => ({ command: 'item-echo', input: {} })),
					},
					(name, input, ctx) => registry.execute(name, input, ctx),
					{ ...(testCase.run.traceId !== undefined && { traceId: testCase.run.traceId }) }
				);
				for (const step of pipe.steps) {
					seen.push((step.data as { traceId: string }).traceId);
				}
			}

			if (testCase.expect.traceId !== undefined) {
				expect(seen).toEqual([testCase.expect.traceId]);
			}
			if (testCase.expect.metadataTraceId !== undefined) {
				expect(metadataTrace).toBe(testCase.expect.metadataTraceId);
			}
			if (testCase.expect.metadataWellFormed) {
				assertWellFormed(metadataTrace, testCase.id);
			}
			if (testCase.expect.metadataDistinctFromItems) {
				expect(seen).not.toContain(metadataTrace);
			}
			if (testCase.expect.wellFormed) {
				for (const trace of seen) assertWellFormed(trace, testCase.id);
			}
			if (testCase.expect.distinctIds !== undefined) {
				expect(new Set(seen).size).toBe(testCase.expect.distinctIds);
			}
			if (testCase.expect.neverContains) {
				for (const trace of seen) {
					for (const needle of testCase.expect.neverContains) {
						expect(trace).not.toContain(needle);
					}
				}
			}
			if (testCase.expect.handlerDraws) {
				expect(draws).toEqual(testCase.expect.handlerDraws);
			}
		});
	}

	it('returns structured COMMAND_EXECUTION_ERROR when router trace generation fails for afd-batch and afd-pipe', async () => {
		let calls = 0;
		const cmd = defineCommand({
			name: 'item-echo',
			description: 'Echo',
			expose: { mcp: true, agent: true },
			input: z.object({}),
			handler: async () => {
				calls++;
				return success({ ok: true });
			},
		});
		const registry = createDirectRegistry([cmd]);
		const routeToolCall = createToolRouter({
			commands: [cmd],
			toolStrategy: 'individual',
			devMode: false,
			executeCommand: (name, input, ctx) => registry.execute(name, input, ctx),
			executeBatch: (request, ctx) =>
				executeBatch(
					request,
					(name, input, itemCtx) => registry.execute(name, input, itemCtx),
					ctx
				),
			executePipeline: (request, ctx) =>
				executePipeline(
					request,
					(name, input, stepCtx) => registry.execute(name, input, stepCtx),
					ctx
				),
		});

		const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
			throw new Error('entropy unavailable');
		});
		try {
			const batchOut = await routeToolCall('afd-batch', {
				commands: [{ command: 'item-echo', input: {} }],
			});
			expect(batchOut.isError).toBe(true);
			const batchBody = JSON.parse(batchOut.content[0]?.text ?? '{}') as {
				success: boolean;
				error?: { code: string };
			};
			expect(batchBody.success).toBe(false);
			expect(batchBody.error?.code).toBe('COMMAND_EXECUTION_ERROR');

			const pipeOut = await routeToolCall('afd-pipe', {
				steps: [{ command: 'item-echo', input: {} }],
			});
			expect(pipeOut.isError).toBe(true);
			const pipeBody = JSON.parse(pipeOut.content[0]?.text ?? '{}') as {
				steps?: Array<{ status: string; error?: { code: string } }>;
			};
			expect(pipeBody.steps?.[0]?.status).toBe('failure');
			expect(pipeBody.steps?.[0]?.error?.code).toBe('COMMAND_EXECUTION_ERROR');
			expect(calls).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});
});
