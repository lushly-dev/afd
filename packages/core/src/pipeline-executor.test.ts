import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadVectors } from '../test-support/vectors.js';
import type { CommandError } from './errors.js';
import { createError } from './errors.js';
import type { PipelineRequest, PipelineResult } from './pipeline.js';
import type { CommandExecutor } from './pipeline-executor.js';
import { executePipeline } from './pipeline-executor.js';
import type { CommandResult } from './result.js';
import { failure, success } from './result.js';

// ═══════════════════════════════════════════════════════════════════════════════
// CORE PIPELINE EXECUTOR TESTS
// ═══════════════════════════════════════════════════════════════════════════════

describe('executePipeline', () => {
	/** Simple executor that maps command names to results */
	function createMockExecutor(
		handlers: Record<string, (input: unknown) => CommandResult | Promise<CommandResult>>
	): CommandExecutor {
		return async (name, input, _ctx) => {
			const handler = handlers[name];
			if (!handler) {
				return failure({
					code: 'COMMAND_NOT_FOUND',
					message: `Command '${name}' not found`,
				});
			}
			return handler(input);
		};
	}

	it('returns empty result for empty steps', async () => {
		const executor = createMockExecutor({});
		const result = await executePipeline({ steps: [] }, executor);

		expect(result.steps).toHaveLength(0);
		expect(result.metadata.totalSteps).toBe(0);
		expect(result.metadata.completedSteps).toBe(0);
	});

	it('executes a single step', async () => {
		const executor = createMockExecutor({
			'user-get': () => success({ id: 1, name: 'Alice' }, { confidence: 0.9 }),
		});

		const result = await executePipeline(
			{ steps: [{ command: 'user-get', input: { id: 1 } }] },
			executor
		);

		expect(result.data).toEqual({ id: 1, name: 'Alice' });
		expect(result.steps).toHaveLength(1);
		expect(result.steps[0]?.status).toBe('success');
		expect(result.metadata.completedSteps).toBe(1);
		expect(result.metadata.totalSteps).toBe(1);
	});

	it('chains steps with $prev variable resolution', async () => {
		const executor = createMockExecutor({
			'user-get': () => success({ id: 42, name: 'Bob' }),
			'order-list': (input) => {
				const typedInput = input as { userId: number };
				return success([{ orderId: 1, userId: typedInput.userId }]);
			},
		});

		const result = await executePipeline(
			{
				steps: [
					{ command: 'user-get', input: { id: 42 } },
					{ command: 'order-list', input: { userId: '$prev.id' } },
				],
			},
			executor
		);

		expect(result.data).toEqual([{ orderId: 1, userId: 42 }]);
		expect(result.steps).toHaveLength(2);
		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('success');
	});

	const warning = { code: 'STALE', message: 'Cache is stale' };
	const source = { type: 'cache' };
	const alternative = { data: 'snapshot', reason: 'Last known value' };

	function failedLookup() {
		return failure(
			{ code: 'FAIL', message: 'Lookup failed', suggestion: 'Retry' },
			{ confidence: 0.1, warnings: [warning], sources: [source], alternatives: [alternative] }
		);
	}

	function expectLookupDiagnostics(result: PipelineResult) {
		expect(result.metadata).toMatchObject({
			confidence: 0.9,
			warnings: [{ ...warning, stepIndex: 1, stepAlias: 'lookup' }],
			sources: [{ ...source, stepIndex: 1 }],
			alternatives: [{ ...alternative, stepIndex: 1 }],
		});
	}

	it('stops on failure by default', async () => {
		const executor = createMockExecutor({
			'step-a': () => success('a', { confidence: 0.9 }),
			'step-b': failedLookup,
			'step-c': () => success({ ok: true }),
		});

		const result = await executePipeline(
			{
				steps: [{ command: 'step-a' }, { command: 'step-b', as: 'lookup' }, { command: 'step-c' }],
			},
			executor
		);

		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('failure');
		expect(result.steps[2]?.status).toBe('skipped');
		expect(result.metadata.completedSteps).toBe(1);
		expect(result.metadata.totalSteps).toBe(3);
		expect(result.data).toBe('a');
		expectLookupDiagnostics(result);
	});

	it('continues on failure when continueOnFailure is true', async () => {
		const executor = createMockExecutor({
			'step-a': () => success('a', { confidence: 0.9 }),
			'step-b': failedLookup,
			'step-c': () => success('c'),
		});

		const result = await executePipeline(
			{
				steps: [{ command: 'step-a' }, { command: 'step-b', as: 'lookup' }, { command: 'step-c' }],
				options: { continueOnFailure: true },
			},
			executor
		);

		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('failure');
		expect(result.steps[2]?.status).toBe('success');
		expect(result.data).toBe('c');
		expectLookupDiagnostics(result);
		expect(result.metadata.completedSteps).toBe(2);
	});

	it('skips steps when when condition is false', async () => {
		const executor = createMockExecutor({
			'step-a': () => success({ hasEmail: false }),
			'send-email': () => success({ sent: true }),
		});

		const result = await executePipeline(
			{
				steps: [
					{ command: 'step-a' },
					{
						command: 'send-email',
						when: { $eq: ['$prev.hasEmail', true] },
					},
				],
			},
			executor
		);

		expect(result.steps[0]?.status).toBe('success');
		expect(result.steps[1]?.status).toBe('skipped');
	});

	it('supports step aliases with $steps.alias', async () => {
		const executor = createMockExecutor({
			'user-get': () => success({ id: 7, name: 'Charlie' }),
			'order-list': (input) => {
				const typedInput = input as { userId: number };
				return success([{ userId: typedInput.userId }]);
			},
		});

		const result = await executePipeline(
			{
				steps: [
					{ command: 'user-get', input: { id: 7 }, as: 'user' },
					{ command: 'order-list', input: { userId: '$steps.user.id' } },
				],
			},
			executor
		);

		expect(result.data).toEqual([{ userId: 7 }]);
	});

	it('aggregates confidence using weakest-link principle', async () => {
		const executor = createMockExecutor({
			'step-a': () => success('a', { confidence: 0.95 }),
			'step-b': () => success('b', { confidence: 0.7 }),
			'step-c': () => success('c', { confidence: 0.85 }),
		});

		const result = await executePipeline(
			{
				steps: [{ command: 'step-a' }, { command: 'step-b' }, { command: 'step-c' }],
			},
			executor
		);

		expect(result.metadata.confidence).toBe(0.7);
	});

	it('returns data from last successful step', async () => {
		const executor = createMockExecutor({
			'step-a': () => success('first'),
			'step-b': () => success('second'),
		});

		const result = await executePipeline(
			{
				steps: [{ command: 'step-a' }, { command: 'step-b' }],
			},
			executor
		);

		expect(result.data).toBe('second');
	});

	it('passes context through to executor', async () => {
		let receivedCtx: Record<string, unknown> | undefined;
		const executor: CommandExecutor = async (_name, _input, ctx) => {
			receivedCtx = ctx;
			return success('ok');
		};

		await executePipeline({ steps: [{ command: 'test' }] }, executor, {
			traceId: 'custom-trace',
			userId: 'u1',
		});

		expect(receivedCtx?.traceId).toMatch(/^[0-9a-f]{32}$/);
		expect(receivedCtx?.traceId).not.toBe('custom-trace');
		expect(receivedCtx?.userId).toBe('u1');
	});

	it('skips remaining steps when timeoutMs is exceeded', async () => {
		const executor = createMockExecutor({
			'slow-step': async () => {
				await new Promise((r) => setTimeout(r, 50));
				return success('done');
			},
			'step-after': () => success('after'),
		});

		const result = await executePipeline(
			{
				steps: [{ command: 'slow-step' }, { command: 'step-after' }],
				options: { timeoutMs: 10 },
			},
			executor
		);

		expect(result.steps[0]?.status).toBe('failure');
		expect(result.steps[0]?.error?.code).toBe('PIPELINE_TIMEOUT');
		expect(result.steps[1]?.status).toBe('skipped');
		expect(result.steps[1]?.error?.code).toBe('PIPELINE_TIMEOUT');
		expect(result.steps[1]?.error?.retryable).toBe(true);
		expect(result.steps[1]?.error?.suggestion).toBeDefined();
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// REQUESTED STEP INSPECTION (packages/core/README.md EXAMPLES & VECTORS)
// ═══════════════════════════════════════════════════════════════════════════════

type RequestedStepOutcome =
	| { outcome: 'success'; hasData: boolean; data: unknown }
	| {
			outcome: 'skipped';
			error: CommandError | undefined;
			hasLastSuccessfulData: boolean;
			lastSuccessfulData: unknown;
	  }
	| {
			outcome: 'failed';
			error: CommandError | undefined;
			hasLastSuccessfulData: boolean;
			lastSuccessfulData: unknown;
	  }
	| {
			outcome: 'missing';
			rejectionError: CommandError | undefined;
			hasLastSuccessfulData: boolean;
			lastSuccessfulData: unknown;
	  };

function checkRequestedStep(
	result: PipelineResult,
	alias: string,
	command: string
): RequestedStepOutcome {
	const hasLastSuccessfulData = result.data !== undefined;
	const rejectionError = result.steps[0]?.index === -1 ? result.steps[0].error : undefined;
	const step = result.steps.find((s) => s.alias === alias);
	if (!step || step.command !== command) {
		return {
			outcome: 'missing',
			rejectionError,
			hasLastSuccessfulData,
			lastSuccessfulData: result.data,
		};
	}
	if (step.status === 'success') {
		return { outcome: 'success', hasData: step.data !== undefined, data: step.data };
	}
	if (step.status === 'skipped') {
		return {
			outcome: 'skipped',
			error: step.error,
			hasLastSuccessfulData,
			lastSuccessfulData: result.data,
		};
	}
	if (step.status === 'failure') {
		return {
			outcome: 'failed',
			error: step.error,
			hasLastSuccessfulData,
			lastSuccessfulData: result.data,
		};
	}
	return {
		outcome: 'missing',
		rejectionError,
		hasLastSuccessfulData,
		lastSuccessfulData: result.data,
	};
}

function createInvoiceStub(options: {
	items: Array<{ id: string }>;
	invoiceResult?: CommandResult;
}): { execute: CommandExecutor; calls: Array<{ command: string; input: unknown }> } {
	const calls: Array<{ command: string; input: unknown }> = [];
	const execute: CommandExecutor = async (name, input) => {
		calls.push({ command: name, input });
		if (name === 'user-get') return success({ id: 'u-1', email: 'ada@example.com' });
		if (name === 'order-list') {
			const { currency } = input as { currency: string };
			return success({ items: options.items, currency });
		}
		if (name === 'invoice-send') {
			return options.invoiceResult ?? success({ sent: true });
		}
		return failure(
			createError('COMMAND_NOT_FOUND', `Unknown command: ${name}`, {
				suggestion: 'Check the step command name and try again',
			})
		);
	};
	return { execute, calls };
}

const invoiceRequest: PipelineRequest = {
	input: { userId: 'u-1' },
	steps: [
		{ command: 'user-get', input: { id: '$input.userId' }, as: 'user' },
		{ command: 'order-list', input: { userId: '$prev.id', currency: '$$USD' } },
		{
			command: 'invoice-send',
			input: { email: '$steps.user.email' },
			as: 'invoice',
			when: { $exists: '$prev.items[0]' },
		},
	],
};

describe('checkRequestedStep (README invoice-send example)', () => {
	it('reports success when the aliased conditional step runs and succeeds', async () => {
		const { execute, calls } = createInvoiceStub({ items: [{ id: 'ord-1' }] });
		const result = await executePipeline(invoiceRequest, execute);

		expect(calls).toEqual([
			{ command: 'user-get', input: { id: 'u-1' } },
			{ command: 'order-list', input: { userId: 'u-1', currency: '$USD' } },
			{ command: 'invoice-send', input: { email: 'ada@example.com' } },
		]);
		expect(result.metadata.confidence).toBe(1);
		expect(result.metadata.completedSteps).toBe(3);
		expect(checkRequestedStep(result, 'invoice', 'invoice-send')).toEqual({
			outcome: 'success',
			hasData: true,
			data: { sent: true },
		});
	});

	it('distinguishes a skipped conditional step while preserving the earlier answer and confidence 1', async () => {
		const { execute, calls } = createInvoiceStub({ items: [] });
		const result = await executePipeline(invoiceRequest, execute);

		expect(calls.map((c) => c.command)).toEqual(['user-get', 'order-list']);
		expect(result.data).toEqual({ items: [], currency: '$USD' });
		expect(result.metadata.confidence).toBe(1);
		expect(result.metadata.completedSteps).toBe(2);
		expect(result.metadata.totalSteps).toBe(3);
		expect(checkRequestedStep(result, 'invoice', 'invoice-send')).toEqual({
			outcome: 'skipped',
			error: undefined,
			hasLastSuccessfulData: true,
			lastSuccessfulData: { items: [], currency: '$USD' },
		});
	});

	it('distinguishes a failed conditional step while preserving the earlier answer and confidence 1', async () => {
		const deliveryError = createError(
			'INVOICE_DELIVERY_FAILED',
			'Mailbox temporarily unavailable',
			{
				suggestion: 'Retry invoice-send once mail delivery recovers',
				retryable: true,
			}
		);
		const { execute } = createInvoiceStub({
			items: [{ id: 'ord-1' }],
			invoiceResult: failure(deliveryError),
		});
		const result = await executePipeline(invoiceRequest, execute);

		expect(result.data).toEqual({ items: [{ id: 'ord-1' }], currency: '$USD' });
		expect(result.metadata.confidence).toBe(1);
		expect(result.metadata.completedSteps).toBe(2);
		expect(result.metadata.totalSteps).toBe(3);
		expect(checkRequestedStep(result, 'invoice', 'invoice-send')).toEqual({
			outcome: 'failed',
			error: deliveryError,
			hasLastSuccessfulData: true,
			lastSuccessfulData: { items: [{ id: 'ord-1' }], currency: '$USD' },
		});
	});

	it('reports missing with rejectionError when rejected, and undefined for absent or mismatched alias', async () => {
		const { execute } = createInvoiceStub({ items: [{ id: 'ord-1' }] });
		const result = await executePipeline(invoiceRequest, execute);

		expect(checkRequestedStep(result, 'nonexistent', 'invoice-send')).toEqual({
			outcome: 'missing',
			rejectionError: undefined,
			hasLastSuccessfulData: true,
			lastSuccessfulData: { sent: true },
		});
		expect(checkRequestedStep(result, 'user', 'invoice-send')).toEqual({
			outcome: 'missing',
			rejectionError: undefined,
			hasLastSuccessfulData: true,
			lastSuccessfulData: { sent: true },
		});

		const batchControls = loadVectors<{
			pipeline: Array<{ name: string; request: unknown }>;
		}>('batch-controls');
		const blankCommand = batchControls.pipeline.find(
			(entry) => entry.name === 'invalid envelope: a blank command name; no step runs'
		);
		expect(blankCommand).toBeDefined();
		const rejected = await executePipeline(blankCommand?.request as PipelineRequest, execute);
		expect(rejected.steps[0]?.index).toBe(-1);
		expect(rejected.steps[0]?.command).toBe('');
		const checkedRejected = checkRequestedStep(rejected, 'invoice', 'invoice-send');
		expect(checkedRejected.outcome).toBe('missing');
		if (checkedRejected.outcome === 'missing') {
			expect(checkedRejected.rejectionError?.code).toBe('INVALID_PIPELINE_REQUEST');
			expect(checkedRejected.rejectionError?.suggestion).toBeDefined();
			expect(checkedRejected.hasLastSuccessfulData).toBe(false);
			expect(checkedRejected.lastSuccessfulData).toBeUndefined();
		}
	});

	it('surfaces timeout errors on skipped steps and attributes later successes to lastSuccessfulData', async () => {
		const timedOut = await executePipeline(
			{
				steps: [
					{ command: 'order-list' },
					{ command: 'slow-prepare' },
					{ command: 'invoice-send', as: 'invoice' },
				],
				options: { timeoutMs: 50 },
			},
			async (name, _input, context) => {
				if (name === 'order-list') return success({ items: [{ id: 'ord-1' }] });
				if (name === 'slow-prepare') {
					const signal = context.signal as AbortSignal;
					await new Promise<void>((resolve) => {
						if (signal.aborted) resolve();
						else signal.addEventListener('abort', () => resolve(), { once: true });
					});
					return success({ prepared: true });
				}
				return success({ sent: true });
			}
		);
		const checkedTimeout = checkRequestedStep(timedOut, 'invoice', 'invoice-send');
		expect(checkedTimeout.outcome).toBe('skipped');
		if (checkedTimeout.outcome === 'skipped') {
			expect(checkedTimeout.error?.code).toBe('PIPELINE_TIMEOUT');
			expect(checkedTimeout.error?.retryable).toBe(true);
			expect(checkedTimeout.hasLastSuccessfulData).toBe(true);
			expect(checkedTimeout.lastSuccessfulData).toEqual({ items: [{ id: 'ord-1' }] });
		}

		const continued = await executePipeline(
			{
				steps: [
					{ command: 'order-list' },
					{ command: 'invoice-send', as: 'invoice', when: { $exists: '$prev.items[0]' } },
					{ command: 'summary-build' },
				],
			},
			async (name) => {
				if (name === 'order-list') return success({ items: [] });
				if (name === 'summary-build') return success({ summary: 'no-items' });
				return success({ sent: true });
			}
		);
		expect(checkRequestedStep(continued, 'invoice', 'invoice-send')).toEqual({
			outcome: 'skipped',
			error: undefined,
			hasLastSuccessfulData: true,
			lastSuccessfulData: { summary: 'no-items' },
		});
	});

	it.each([
		['false', false],
		['zero', 0],
		['explicit null', null],
	])(
		'preserves %s as present data on success without relying on truthiness',
		async (_label, value) => {
			const { execute } = createInvoiceStub({
				items: [{ id: 'ord-1' }],
				invoiceResult: success(value),
			});
			const result = await executePipeline(invoiceRequest, execute);
			const checked = checkRequestedStep(result, 'invoice', 'invoice-send');

			expect(checked).toEqual({ outcome: 'success', hasData: true, data: value });
			const wire = JSON.parse(JSON.stringify(result)) as PipelineResult;
			expect(checkRequestedStep(wire, 'invoice', 'invoice-send')).toEqual({
				outcome: 'success',
				hasData: true,
				data: value,
			});
		}
	);

	it('distinguishes omitted data on a void successful step from explicit null', async () => {
		const { execute } = createInvoiceStub({
			items: [{ id: 'ord-1' }],
			invoiceResult: success(undefined),
		});
		const result = await executePipeline(invoiceRequest, execute);

		expect(checkRequestedStep(result, 'invoice', 'invoice-send')).toEqual({
			outcome: 'success',
			hasData: false,
			data: undefined,
		});
		const wire = JSON.parse(JSON.stringify(result)) as PipelineResult;
		expect(Object.hasOwn(wire.steps[2] ?? {}, 'data')).toBe(false);
		expect(checkRequestedStep(wire, 'invoice', 'invoice-send')).toEqual({
			outcome: 'success',
			hasData: false,
			data: undefined,
		});
	});

	it.each([
		['object', { ready: false }],
		['false', false],
		['zero', 0],
		['explicit null', null],
	])(
		'retains a previous successful %s answer when a second step is skipped or fails',
		async (_label, firstValue) => {
			const twoStepSkip: PipelineRequest = {
				steps: [
					{ command: 'check-ready', as: 'ready' },
					{
						command: 'invoice-send',
						as: 'invoice',
						when: { $eq: ['$prev', 'run-now'] },
					},
				],
			};
			const skippedResult = await executePipeline(twoStepSkip, async (name) => {
				if (name === 'check-ready') return success(firstValue);
				return success({ sent: true });
			});
			expect(skippedResult.metadata.confidence).toBe(1);
			expect(checkRequestedStep(skippedResult, 'invoice', 'invoice-send')).toEqual({
				outcome: 'skipped',
				error: undefined,
				hasLastSuccessfulData: true,
				lastSuccessfulData: firstValue,
			});

			const twoStepFail: PipelineRequest = {
				steps: [
					{ command: 'check-ready', as: 'ready' },
					{ command: 'invoice-send', as: 'invoice' },
				],
			};
			const failErr = createError('INVOICE_DELIVERY_FAILED', 'Delivery failed', {
				suggestion: 'Retry invoice-send',
			});
			const failedResult = await executePipeline(twoStepFail, async (name) => {
				if (name === 'check-ready') return success(firstValue);
				return failure(failErr);
			});
			expect(failedResult.metadata.confidence).toBe(1);
			expect(checkRequestedStep(failedResult, 'invoice', 'invoice-send')).toEqual({
				outcome: 'failed',
				error: failErr,
				hasLastSuccessfulData: true,
				lastSuccessfulData: firstValue,
			});
		}
	);
});

describe('executePipeline timeout bounds', () => {
	// 2_147_483_647 is the control: the largest delay a timer takes.
	for (const timeout of [2_147_483_647, 3_000_000_000]) {
		it(`pipeline: a 50 ms step finishes inside timeoutMs ${timeout}`, async () => {
			const slow = async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return success('done');
			};
			const result = await executePipeline(
				{ steps: [{ command: 'item-get', input: {} }], options: { timeoutMs: timeout } },
				slow
			);
			expect(result.steps[0]).toMatchObject({ status: 'success', data: 'done' });
		});
	}
});

describe('executePipeline deadline checks before timer callback', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('accepts a step finishing at 9 ms inside a 10 ms deadline and runs later steps', async () => {
		vi.useFakeTimers();
		let now = 100;
		vi.spyOn(performance, 'now').mockImplementation(() => now);

		let firstSignal: AbortSignal | undefined;
		let secondRan = false;
		const result = await executePipeline(
			{
				steps: [{ command: 'first-step' }, { command: 'second-step' }],
				options: { timeoutMs: 10 },
			},
			async (name, _input, context) => {
				if (name === 'first-step') {
					firstSignal = context.signal as AbortSignal;
					now += 9;
					return success('first');
				}
				secondRan = true;
				return success('second');
			}
		);

		expect(firstSignal?.aborted).toBe(false);
		expect(secondRan).toBe(true);
		expect(result.steps[0]).toMatchObject({ status: 'success', data: 'first' });
		expect(result.steps[1]).toMatchObject({ status: 'success', data: 'second' });
		expect(result.metadata.completedSteps).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports PIPELINE_TIMEOUT, aborts the signal and skips later steps at 11 ms before the 10 ms timer runs', async () => {
		vi.useFakeTimers();
		let now = 100;
		vi.spyOn(performance, 'now').mockImplementation(() => now);

		let firstSignal: AbortSignal | undefined;
		let secondRan = false;
		const result = await executePipeline(
			{
				steps: [{ command: 'first-step' }, { command: 'second-step' }],
				options: { timeoutMs: 10 },
			},
			async (name, _input, context) => {
				if (name === 'first-step') {
					firstSignal = context.signal as AbortSignal;
					now += 11;
					return success('late');
				}
				secondRan = true;
				return success('second');
			}
		);

		expect(firstSignal?.aborted).toBe(true);
		expect(secondRan).toBe(false);
		expect(result.steps[0]).toMatchObject({
			status: 'failure',
			error: { code: 'PIPELINE_TIMEOUT', retryable: true },
		});
		expect(result.steps[1]).toMatchObject({
			status: 'skipped',
			error: { code: 'PIPELINE_TIMEOUT', retryable: true },
		});
		expect(result.metadata.completedSteps).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});
