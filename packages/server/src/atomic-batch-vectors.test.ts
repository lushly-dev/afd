/**
 * @fileoverview Shared vector suite and edge-case tests for the `atomic-batch` 1.0 profile
 * (`spec/atomic-batch.md`, `spec/vectors/atomic-batch.json`, #276).
 */

import {
	AFD_CONTRACT_META_KEY,
	type BatchRequest,
	type BatchResult,
	type ExecutorOptions,
	executeBatch,
	failure,
	MemoryJournalSink,
	success,
} from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { postModern, toolResult, useCleanups } from '../../core/test-support/mcp-http.js';
import { loadVectors } from '../../core/test-support/vectors.js';
import { serveMcp } from '../test-support/mcp-clients.js';
import { createApprovalMiddleware } from './approval.js';
import { createDirectRegistry } from './direct-registry.js';
import { createDirectToolSurface } from './direct-tool-surface.js';
import { createJournalMiddleware } from './journal.js';
import { defineCommand } from './schema.js';
import { createSharedHttpRuntime } from './server.js';

interface EnvelopeRejectionCase {
	id: string;
	description: string;
	request: unknown;
	expectCode: string;
}

interface ExecutionCase {
	id: string;
	description: string;
	idempotencyKey?: string;
	request: BatchRequest;
	expect: {
		success: boolean;
		errorCode?: string;
		resultsLength?: number;
		skippedIndices?: number[];
		peakConcurrency?: number;
		summary: Record<string, unknown>;
		omitSummaryKeys?: string[];
		executed?: string[];
		idempotencyKeys?: Array<{ call: string; key: string }>;
	};
}

interface SequenceCall {
	idempotencyKey: string;
	request: BatchRequest;
	/** Calls sent while this call's `item-hold` handler runs. */
	during?: SequenceCall[];
	expect: {
		success: boolean;
		errorCode?: string;
		errorReason?: string;
		retryable?: boolean;
		recovery?: Record<string, unknown>;
		errorMeta?: string;
		suggestionContains?: string;
		resultsLength?: number;
		summary: Record<string, unknown>;
		executed: string[];
	};
}

interface SequenceCase {
	id: string;
	description: string;
	calls: SequenceCall[];
}

const VECTORS = loadVectors('atomic-batch') as {
	envelopeRejections: EnvelopeRejectionCase[];
	execution: ExecutionCase[];
	sequences: SequenceCase[];
};

function createFixtureHarness() {
	const executed: string[] = [];
	const idempotencyKeys: Array<{ call: string; key: string }> = [];
	let currentConcurrency = 0;
	let peakConcurrency = 0;
	let failedOnce = false;
	const hold: { during?: () => Promise<void> } = {};

	const track = (label: string, key?: string) => {
		executed.push(label);
		if (key !== undefined) {
			idempotencyKeys.push({ call: label, key });
		}
	};

	const withConcurrency = async <T>(fn: () => Promise<T>): Promise<T> => {
		currentConcurrency++;
		peakConcurrency = Math.max(peakConcurrency, currentConcurrency);
		try {
			await Promise.resolve();
			return await fn();
		} finally {
			currentConcurrency--;
		}
	};

	const commands = [
		defineCommand({
			name: 'item-create',
			description: 'Create an item with a reversible undoCommand',
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-create:${input.name}`, ctx?.idempotencyKey);
					return success(
						{ name: input.name },
						{ undoCommand: 'item-delete', undoArgs: { name: input.name } }
					);
				}),
		}),
		defineCommand({
			name: 'item-delete',
			description: 'Undo an item creation',
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-delete:${input.name}`, ctx?.idempotencyKey);
					return success({ deleted: input.name });
				}),
		}),
		defineCommand({
			name: 'item-create-bad-undo',
			description: 'Create an item whose undo fails',
			mutation: true,
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-create-bad-undo:${input.name}`, ctx?.idempotencyKey);
					return success(
						{ name: input.name },
						{ undoCommand: 'item-delete-fail', undoArgs: { name: input.name } }
					);
				}),
		}),
		defineCommand({
			name: 'item-delete-fail',
			description: 'Undo that always fails',
			mutation: true,
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-delete-fail:${input.name}`, ctx?.idempotencyKey);
					return failure({
						code: 'INTERNAL_ERROR',
						message: `Cannot undo ${input.name}`,
						suggestion: 'Clean up the item manually',
					});
				}),
		}),
		defineCommand({
			name: 'item-create-gated-undo',
			description: 'Create an item whose undo requires approval',
			mutation: true,
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-create-gated-undo:${input.name}`, ctx?.idempotencyKey);
					return success(
						{ name: input.name },
						{ undoCommand: 'item-delete-gated', undoArgs: { name: input.name } }
					);
				}),
		}),
		defineCommand({
			name: 'item-delete-gated',
			description: 'Undo gated behind approval',
			mutation: true,
			approval: 'required',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-delete-gated:${input.name}`, ctx?.idempotencyKey);
					return success({ deleted: input.name });
				}),
		}),
		defineCommand({
			name: 'item-read',
			description: 'Read-only command without undoCommand',
			mutation: false,
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-read:${input.name}`, ctx?.idempotencyKey);
					return success({ name: input.name });
				}),
		}),
		defineCommand({
			name: 'item-unset-no-undo',
			description: 'Command with unset mutation and no undoCommand',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-unset-no-undo:${input.name}`, ctx?.idempotencyKey);
					return success({ name: input.name });
				}),
		}),
		defineCommand({
			name: 'item-fail',
			description: 'Command that always fails',
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-fail:${input.name}`, ctx?.idempotencyKey);
					return failure({
						code: 'CONFLICT',
						message: `Failed on ${input.name}`,
						suggestion: 'Resolve the conflict and retry',
					});
				}),
		}),
		defineCommand({
			name: 'item-refuse',
			description: 'Command that relays a refusal nobody may retry',
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-refuse:${input.name}`, ctx?.idempotencyKey);
					return failure({
						code: 'IDEMPOTENCY_IN_PROGRESS',
						message: `Failed on ${input.name}`,
						suggestion: 'Check the other call',
						retryable: false,
					});
				}),
		}),
		defineCommand({
			name: 'item-fail-once',
			description: 'Command whose first call fails with a retryable error',
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) =>
				withConcurrency(async () => {
					track(`item-fail-once:${input.name}`, ctx?.idempotencyKey);
					if (failedOnce) return success({ name: input.name });
					failedOnce = true;
					return failure({
						code: 'SERVICE_UNAVAILABLE',
						message: `Unavailable for ${input.name}`,
						suggestion: 'Try again',
						retryable: true,
					});
				}),
		}),
		defineCommand({
			name: 'item-hold',
			description: "Command that is still running while a call's `during` calls are sent",
			mutation: true,
			idempotency: 'keyed',
			expose: { mcp: true, agent: true },
			input: z.object({ name: z.string().min(1) }),
			handler: async (input, ctx) => {
				track(`item-hold:${input.name}`, ctx?.idempotencyKey);
				const during = hold.during;
				hold.during = undefined;
				await during?.();
				return success({ name: input.name });
			},
		}),
	];

	const journal = new MemoryJournalSink();
	const server = createSharedHttpRuntime({
		name: 'atomic-fixture',
		version: '1.0.0',
		instances: 'single',
		commands,
		middleware: [
			createApprovalMiddleware({ secret: 'a'.repeat(32) }),
			createJournalMiddleware(journal, { recordFailures: true }),
		],
		idempotency: {},
	});

	return {
		executeBatch: (request: unknown, context?: Record<string, unknown>) =>
			server.engine.executeBatch(request as BatchRequest, context),
		dispose: () => server.dispose(),
		journal,
		hold,
		executed,
		idempotencyKeys,
		getPeakConcurrency: () => peakConcurrency,
	};
}

describe('atomic-batch envelope rejection vectors (#276)', () => {
	for (const tc of VECTORS.envelopeRejections) {
		it(tc.id, async () => {
			const harness = createFixtureHarness();
			try {
				const result = await harness.executeBatch(tc.request);
				expect(result.success).toBe(false);
				expect(result.error?.code).toBe(tc.expectCode);
				expect(result.results).toEqual([]);
				expect(harness.executed).toEqual([]);
			} finally {
				harness.dispose();
			}
		});
	}
});

describe('atomic-batch execution vectors (#276)', () => {
	for (const tc of VECTORS.execution) {
		it(tc.id, async () => {
			const harness = createFixtureHarness();
			try {
				const result = await harness.executeBatch(
					tc.request,
					tc.idempotencyKey ? { idempotencyKey: tc.idempotencyKey } : {}
				);

				expect(result.success).toBe(tc.expect.success);
				if (tc.expect.errorCode) {
					expect(result.error?.code).toBe(tc.expect.errorCode);
				}
				if (tc.expect.resultsLength !== undefined) {
					expect(result.results).toHaveLength(tc.expect.resultsLength);
				}
				if (tc.expect.skippedIndices) {
					for (const idx of tc.expect.skippedIndices) {
						expect(result.results[idx]?.result.error?.code).toBe('COMMAND_SKIPPED');
						expect(result.results[idx]?.durationMs).toBe(0);
					}
				}
				if (tc.expect.peakConcurrency !== undefined) {
					expect(harness.getPeakConcurrency()).toBeLessThanOrEqual(tc.expect.peakConcurrency);
				}
				expect(result.summary).toEqual(tc.expect.summary);
				for (const key of tc.expect.omitSummaryKeys ?? []) {
					expect(key in result.summary).toBe(false);
				}
				if (tc.expect.executed) {
					expect(harness.executed).toEqual(tc.expect.executed);
				}
				if (tc.expect.idempotencyKeys) {
					expect(harness.idempotencyKeys).toEqual(tc.expect.idempotencyKeys);
				}
			} finally {
				harness.dispose();
			}
		});
	}
});

describe('atomic-batch sequence vectors (#5692, #5938)', () => {
	const runCall = async (
		harness: ReturnType<typeof createFixtureHarness>,
		call: SequenceCall
	): Promise<void> => {
		// What the call around this one has run so far, kept out of this call's list.
		const outer = harness.executed.splice(0);
		const { during } = call;
		if (during) {
			harness.hold.during = async () => {
				for (const inner of during) await runCall(harness, inner);
			};
		}
		const result = await harness.executeBatch(call.request, {
			idempotencyKey: call.idempotencyKey,
		});
		expect(harness.hold.during).toBeUndefined();
		expect(result.success).toBe(call.expect.success);
		expect(result.error?.code).toBe(call.expect.errorCode);
		expect(result.error?.retryable).toBe(call.expect.retryable);
		expect(result.error?.details?.reason).toBe(call.expect.errorReason);
		if (call.expect.recovery) expect(result.error?.recovery).toEqual(call.expect.recovery);
		expect(result.error?.details?.meta).toBe(call.expect.errorMeta);
		expect(result.error?.suggestion ?? '').toContain(call.expect.suggestionContains ?? '');
		expect(result.results).toHaveLength(call.expect.resultsLength ?? call.request.commands.length);
		expect(result.summary).toEqual(call.expect.summary);
		expect(harness.executed.splice(0)).toEqual(call.expect.executed);
		harness.executed.push(...outer);
	};

	for (const tc of VECTORS.sequences) {
		it(tc.id, async () => {
			const harness = createFixtureHarness();
			try {
				for (const call of tc.calls) await runCall(harness, call);
			} finally {
				harness.dispose();
			}
		});
	}
});

describe('retry advice after a keyed rollback (A13, #5692)', () => {
	const entry = (id: string, command: string) => ({ id, command, input: { name: id } });
	const atomic = (...commands: Array<ReturnType<typeof entry>>) => ({
		commands,
		options: { atomic: true },
	});
	const key = { idempotencyKey: 'req-advice' };
	const run = async (request: unknown, context?: Record<string, unknown>) => {
		const harness = createFixtureHarness();
		try {
			return await harness.executeBatch(request, context);
		} finally {
			harness.dispose();
		}
	};

	it('leaves the same batch without a key as it was', async () => {
		const result = await run(atomic(entry('c0', 'item-create'), entry('c1', 'item-fail-once')));
		expect(result.summary).toMatchObject({ rolledBack: 1, notRolledBack: [] });
		expect(result.error).toMatchObject({
			message: 'Atomic batch failed at c1 (item-fail-once): rolled back 1 prior command',
			suggestion: 'Try again',
			retryable: true,
		});
	});

	it('keeps a keyed batch retryable when no undo was started', async () => {
		const result = await run(atomic(entry('c0', 'item-fail-once')), key);
		expect(result.error).toMatchObject({ suggestion: 'Try again', retryable: true });
	});

	it.each([
		['fails', 'item-create-bad-undo'],
		['is refused', 'item-create-gated-undo'],
	])('names the entries to reconcile first when an undo %s', async (_outcome, command) => {
		const request = atomic(
			entry('c0', 'item-create'),
			entry('c1', command),
			entry('c2', 'item-fail-once')
		);
		const keyed = await run(request, key);
		expect(keyed.summary.notRolledBack).toEqual(['c1', 'c0']);
		expect(keyed.error?.retryable).toBe(false);
		expect(keyed.error?.message).toContain('reconcile c1, c0 first');
		expect(keyed.error?.suggestion).toContain('new idempotency key');

		const unkeyed = await run(request);
		expect(unkeyed.error?.message).not.toContain('first');
		expect(unkeyed.error?.suggestion).toBe(
			'Reconcile entries not rolled back (c1, c0) before retrying'
		);
	});

	it('does not call the key spent when the rollback stopped before any undo', async () => {
		const result = await run(
			atomic(entry('c0', 'item-unset-no-undo'), entry('c1', 'item-fail-once')),
			key
		);
		expect(result.error?.suggestion).toBe(
			'Check which entries are in effect, and send only the missing ones with a new idempotency key'
		);
	});

	const attempt = (
		trigger: string,
		undoMs = 0,
		options: ExecutorOptions = {},
		context: Record<string, unknown> = key
	) =>
		executeBatch(
			{
				commands: [
					{ id: 'c0', command: 'create', input: {} },
					{ id: 'c1', command: 'fail', input: {} },
				],
				options: { atomic: true, ...(undoMs > 0 && { timeout: 200 }) },
			},
			async (name) => {
				if (name === 'create') return success({}, { undoCommand: 'undo' });
				if (name === 'undo') {
					await new Promise((resolve) => setTimeout(resolve, undoMs));
					return success({});
				}
				return failure({ code: trigger, message: 'Failed', retryable: true });
			},
			context,
			{ validateCommand: async () => undefined, ...options }
		);

	it('asks for a new key when an undo times out or is refused', async () => {
		const timedOut = await attempt('SERVICE_UNAVAILABLE', 1_000);
		expect(timedOut.summary.notRolledBack).toEqual(['c0']);
		expect(timedOut.error?.retryable).toBe(false);
		expect(timedOut.error?.message).toContain('reconcile c0 first');
		expect(timedOut.error?.suggestion).toContain('new idempotency key');

		// Refused by the host's own check, before the undo command runs.
		const refused = await attempt('SERVICE_UNAVAILABLE', 0, {
			checkUndo: async () => ({ code: 'CONFIRMATION_REQUIRED', message: 'Confirm first' }),
		});
		expect(refused.summary.notRolledBack).toEqual(['c0']);
		expect(refused.error?.suggestion).toContain('new idempotency key');
	});

	it.each([
		'COMMAND_CANCELLED',
		'TIMEOUT',
		'COMMAND_EXECUTION_ERROR',
		'OUTCOME_UNKNOWN',
		'IDEMPOTENCY_IN_PROGRESS',
	])('asks to check an entry that failed with %s before a new key', async (code) => {
		const uncertain = await attempt(code);
		expect(uncertain.summary).toMatchObject({ rolledBack: 1, notRolledBack: [] });
		expect(uncertain.error?.retryable).toBe(false);
		expect(uncertain.error?.suggestion).toBe(
			'Check whether c1 (fail) took effect, then send the batch again with a new idempotency key if nothing it did is still in effect'
		);
	});

	it('points at the failed entry when nothing is left to check', async () => {
		const certain = await attempt('SERVICE_UNAVAILABLE');
		expect(certain.error).toMatchObject({
			suggestion:
				'Resolve the failure in the result of c1 (fail), then send the batch again with a new idempotency key',
			retryable: false,
		});
	});

	it('keeps the unkeyed advice after an entry times out', async () => {
		const unkeyed = await attempt('TIMEOUT', 0, {}, {});
		expect(unkeyed.error).toMatchObject({
			suggestion: 'Fix the failing command and retry the atomic batch',
			retryable: true,
		});
	});
});

describe('atomic-batch deadlines, cancellation, bare executor & journal (#276)', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Stops the clock a deadline reads, so only the slow step moves it, never the machine's speed. */
	const stopClock = () =>
		vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });

	it('bare executeBatch without a validator fails closed with UNSUPPORTED_OPTION (A4)', async () => {
		const calls: string[] = [];
		const result = await executeBatch(
			{
				commands: [{ id: 'c0', command: 'item-create', input: { name: 'a' } }],
				options: { atomic: true },
			},
			async (name) => {
				calls.push(name);
				return success({});
			}
		);
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(result.results).toEqual([]);
		expect(calls).toEqual([]);
	});

	it('pre-cancelled atomic batch executes zero handlers (A11)', async () => {
		const harness = createFixtureHarness();
		try {
			const controller = new AbortController();
			controller.abort();
			const result = await harness.executeBatch(
				{
					commands: [{ id: 'c0', command: 'item-create', input: { name: 'a' } }],
					options: { atomic: true },
				},
				{ signal: controller.signal }
			);
			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('COMMAND_CANCELLED');
			expect(result.results).toEqual([]);
			expect(result.summary).toEqual({
				total: 0,
				successCount: 0,
				failureCount: 0,
				skippedCount: 0,
				atomic: true,
				rolledBack: 0,
				notRolledBack: [],
			});
			expect(harness.executed).toEqual([]);
		} finally {
			harness.dispose();
		}
	});

	it('cancellation mid-batch stops forward execution and does not start unstarted undos (A11)', async () => {
		const calls: string[] = [];
		const controller = new AbortController();
		const server = createSharedHttpRuntime({
			name: 'cancel-mid',
			version: '1.0.0',
			instances: 'single',
			commands: [
				defineCommand({
					name: 'step-first',
					description: 'First step',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('step-first');
						controller.abort();
						return success({ ok: true }, { undoCommand: 'step-undo', undoArgs: {} });
					},
				}),
				defineCommand({
					name: 'step-second',
					description: 'Second step',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('step-second');
						return success({ ok: true });
					},
				}),
				defineCommand({
					name: 'step-undo',
					description: 'Undo step',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('step-undo');
						return success({ undone: true });
					},
				}),
			],
		});

		try {
			const result = await server.engine.executeBatch(
				{
					commands: [
						{ id: 'c0', command: 'step-first', input: {} },
						{ id: 'c1', command: 'step-second', input: {} },
					],
					options: { atomic: true },
				},
				{ signal: controller.signal }
			);

			expect(result.success).toBe(false);
			expect(result.results[1]?.result.error?.code).toBe('COMMAND_CANCELLED');
			expect(result.summary).toMatchObject({
				atomic: true,
				rolledBack: 0,
				notRolledBack: ['c0'],
			});
			expect(calls).toEqual(['step-first']);
		} finally {
			server.dispose();
		}
	});

	it('timeout: 0 rejects immediately before running any handler (A10)', async () => {
		const harness = createFixtureHarness();
		try {
			const result = await harness.executeBatch({
				commands: [{ id: 'c0', command: 'item-create', input: { name: 'a' } }],
				options: { atomic: true, timeout: 0 },
			});
			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('BATCH_TIMEOUT');
			expect(result.results).toEqual([]);
			expect(harness.executed).toEqual([]);
		} finally {
			harness.dispose();
		}
	});

	it('deadline expiring during rollback stops unwinding and lists remaining entries in notRolledBack (A10)', async () => {
		const calls: string[] = [];
		const server = createSharedHttpRuntime({
			name: 'deadline-rollback',
			version: '1.0.0',
			instances: 'single',
			commands: [
				defineCommand({
					name: 'step-create',
					description: 'Create item',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ id: z.string(), slowUndo: z.boolean().optional() }),
					handler: async (input) => {
						calls.push(`create:${input.id}`);
						return success(
							{ id: input.id },
							{
								undoCommand: input.slowUndo ? 'step-undo-slow' : 'step-undo-fast',
								undoArgs: { id: input.id },
							}
						);
					},
				}),
				defineCommand({
					name: 'step-undo-fast',
					description: 'Fast undo',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ id: z.string() }),
					handler: async (input) => {
						calls.push(`undo-fast:${input.id}`);
						return success({ undone: input.id });
					},
				}),
				defineCommand({
					name: 'step-undo-slow',
					description: 'Slow undo that exceeds deadline',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ id: z.string() }),
					handler: async (input) => {
						calls.push(`undo-slow:${input.id}`);
						await vi.advanceTimersByTimeAsync(50);
						return success({ undone: input.id });
					},
				}),
				defineCommand({
					name: 'step-fail',
					description: 'Fails',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('fail');
						return failure({ code: 'CONFLICT', message: 'boom', suggestion: 'retry' });
					},
				}),
			],
		});

		stopClock();
		try {
			const result = await server.engine.executeBatch({
				commands: [
					{ id: 'c0', command: 'step-create', input: { id: '0' } },
					{ id: 'c1', command: 'step-create', input: { id: '1', slowUndo: true } },
					{ id: 'c2', command: 'step-create', input: { id: '2' } },
					{ id: 'c3', command: 'step-fail', input: {} },
				],
				options: { atomic: true, timeout: 50 },
			});

			expect(result.success).toBe(false);
			expect(result.summary).toMatchObject({
				atomic: true,
				rolledBack: 1,
				notRolledBack: ['c1', 'c0'],
			});
			expect(calls).toEqual([
				'create:0',
				'create:1',
				'create:2',
				'fail',
				'undo-fast:2',
				'undo-slow:1',
			]);
		} finally {
			server.dispose();
		}
	});

	it('journal records forward commands and undo commands in execution order (A9)', async () => {
		const harness = createFixtureHarness();
		try {
			await harness.executeBatch({
				commands: [
					{ id: 'c0', command: 'item-create', input: { name: 'a' } },
					{ id: 'c1', command: 'item-fail', input: { name: 'b' } },
				],
				options: { atomic: true },
			});
			const entries = await harness.journal.read();
			expect(entries.map((e) => e.command)).toEqual(['item-create', 'item-fail', 'item-delete']);
		} finally {
			harness.dispose();
		}
	});

	it('MCP server advertises atomic-batch profile + afd-batch inputSchema, and enforces confirmations and static scopes on undo (A3, A9)', async () => {
		const cleanups = useCleanups();
		const calls: string[] = [];
		const { url } = await serveMcp(cleanups, {
			name: 'atomic-test',
			version: '1.0.0',
			instances: 'single',
			confirmations: 'enforce',
			commands: [
				defineCommand({
					name: 'item-create',
					description: 'Create item',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						calls.push(`create:${input.name}`);
						return success(
							{ name: input.name },
							{ undoCommand: 'item-delete-confirm', undoArgs: { name: input.name } }
						);
					},
				}),
				defineCommand({
					name: 'item-delete-confirm',
					description: 'Confirm-gated undo',
					mutation: true,
					confirmPrompt: 'Delete created item?',
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						calls.push(`delete:${input.name}`);
						return success({ deleted: input.name });
					},
				}),
				defineCommand({
					name: 'item-fail',
					description: 'Fails',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('fail');
						return failure({ code: 'CONFLICT', message: 'fail', suggestion: 'retry' });
					},
				}),
			],
		});

		const discover = await postModern<{ _meta?: Record<string, unknown> }>(
			url,
			'server/discover',
			{}
		);
		const contract = discover.body.result?._meta?.[AFD_CONTRACT_META_KEY] as {
			profiles?: Record<string, { version: string }>;
		};
		expect(contract?.profiles?.['atomic-batch']).toEqual({ version: '1.0' });

		const listed = await postModern<{ tools: Array<{ name: string; inputSchema?: unknown }> }>(
			url,
			'tools/list',
			{}
		);
		const batchTool = listed.body.result?.tools.find((t) => t.name === 'afd-batch');
		const optionProps = (
			batchTool?.inputSchema as
				| { properties?: { options?: { properties?: Record<string, unknown> } } }
				| undefined
		)?.properties?.options?.properties;
		expect(optionProps?.atomic).toMatchObject({ type: 'boolean' });

		// Without confirming item-delete-confirm, undo is refused by the confirmation gate (A9).
		const res = await postModern(url, 'tools/call', {
			name: 'afd-batch',
			arguments: {
				commands: [
					{ id: 'c0', command: 'item-create', input: { name: 'a' } },
					{ id: 'c1', command: 'item-fail', input: {} },
				],
				options: { atomic: true },
			},
		});
		const batch = toolResult(res.body.result) as BatchResult;
		expect(batch.success).toBe(false);
		expect(batch.summary).toMatchObject({
			atomic: true,
			rolledBack: 0,
			notRolledBack: ['c0'],
		});
		expect(calls).toEqual(['create:a', 'fail']);

		// Static OAuth scope enforcement on undo (A9): token has todo:write but lacks todo:admin.
		const scopeCalls: string[] = [];
		const { url: authUrl } = await serveMcp(cleanups, {
			name: 'atomic-auth',
			version: '1.0.0',
			instances: 'single',
			auth: {
				resource: 'https://example.test/mcp',
				authorizationServers: ['https://auth.example.test'],
				verifier: {
					verify: async () => ({
						ok: true as const,
						credentials: {
							subject: 'u1',
							issuer: 'https://auth.example.test',
							clientId: 'c1',
							resource: 'https://example.test/mcp',
							scopes: ['todo:write'],
							issuedAt: Math.floor(Date.now() / 1000) - 10,
							expiresAt: Math.floor(Date.now() / 1000) + 3600,
						},
					}),
				},
			},
			commands: [
				defineCommand({
					name: 'item-create',
					description: 'Create item',
					mutation: true,
					scopes: ['todo:write'],
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						scopeCalls.push(`create:${input.name}`);
						return success(
							{ name: input.name },
							{ undoCommand: 'item-delete-admin', undoArgs: { name: input.name } }
						);
					},
				}),
				defineCommand({
					name: 'item-delete-admin',
					description: 'Admin-scoped undo',
					mutation: true,
					scopes: ['todo:admin'],
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						scopeCalls.push(`delete:${input.name}`);
						return success({ deleted: input.name });
					},
				}),
				defineCommand({
					name: 'item-fail',
					description: 'Fails',
					mutation: true,
					scopes: ['todo:write'],
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						scopeCalls.push('fail');
						return failure({ code: 'CONFLICT', message: 'fail', suggestion: 'retry' });
					},
				}),
			],
		});

		const authRes = await postModern(
			authUrl,
			'tools/call',
			{
				name: 'afd-batch',
				arguments: {
					commands: [
						{ id: 'c0', command: 'item-create', input: { name: 'x' } },
						{ id: 'c1', command: 'item-fail', input: {} },
					],
					options: { atomic: true },
				},
			},
			{ headers: { Authorization: 'Bearer valid-token' } }
		);
		const authBatch = toolResult(authRes.body.result) as BatchResult;
		expect(authBatch.success).toBe(false);
		expect(authBatch.summary).toMatchObject({
			atomic: true,
			rolledBack: 0,
			notRolledBack: ['c0'],
		});
		expect(scopeCalls).toEqual(['create:x', 'fail']);
	});

	it('keeps ordinary batches with unknown options working as on main (FM rule 5)', async () => {
		const harness = createFixtureHarness();
		try {
			const result = await harness.executeBatch({
				commands: [{ id: 'c0', command: 'item-create', input: { name: 'a' } }],
				options: { maxFailures: 2, futureOption: 'ignored' },
			});
			expect(result.success).toBe(true);
			expect(result.summary).toEqual({
				total: 1,
				successCount: 1,
				failureCount: 0,
				skippedCount: 0,
			});
			expect('atomic' in result.summary).toBe(false);
			expect('rolledBack' in result.summary).toBe(false);
			expect('notRolledBack' in result.summary).toBe(false);
			expect(harness.executed).toEqual(['item-create:a']);
		} finally {
			harness.dispose();
		}
	});

	it('timed-out forward entry keeps BATCH_TIMEOUT and notes uncertain outcome (FM Addition 1)', async () => {
		const calls: string[] = [];
		const server = createSharedHttpRuntime({
			name: 'timeout-forward',
			version: '1.0.0',
			instances: 'single',
			commands: [
				defineCommand({
					name: 'fast-create',
					description: 'Fast write',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('fast-create');
						return success({ ok: true }, { undoCommand: 'fast-undo', undoArgs: {} });
					},
				}),
				defineCommand({
					name: 'fast-undo',
					description: 'Undo',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('fast-undo');
						return success({ undone: true });
					},
				}),
				defineCommand({
					name: 'slow-write',
					description: 'Slow write that times out',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('slow-write');
						await vi.advanceTimersByTimeAsync(40);
						return success({ late: true });
					},
				}),
			],
		});

		stopClock();
		try {
			const result = await server.engine.executeBatch({
				commands: [
					{ id: 'c0', command: 'fast-create', input: {} },
					{ id: 'c1', command: 'slow-write', input: {} },
				],
				options: { atomic: true, timeout: 40 },
			});

			expect(result.success).toBe(false);
			expect(result.results[1]?.result.error?.code).toBe('BATCH_TIMEOUT');
			expect(result.error?.code).toBe('BATCH_TIMEOUT');
			expect(result.reasoning).toContain('may still have taken effect');
			expect(result.error?.message).toContain('may still have taken effect');
			expect(result.error?.retryable).toBe(false);
			expect(calls).toEqual(['fast-create', 'slow-write']);
		} finally {
			server.dispose();
		}
	});

	it('cancelled forward entry keeps COMMAND_CANCELLED and notes uncertain outcome (FM Addition 1)', async () => {
		const controller = new AbortController();
		const server = createSharedHttpRuntime({
			name: 'cancel-forward',
			version: '1.0.0',
			instances: 'single',
			commands: [
				defineCommand({
					name: 'cancel-write',
					description: 'Cancels in flight',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						controller.abort();
						return failure({
							code: 'COMMAND_CANCELLED',
							message: 'Cancelled while running',
							suggestion: 'Check state before retrying',
							retryable: false,
						});
					},
				}),
			],
		});

		try {
			const result = await server.engine.executeBatch(
				{
					commands: [{ id: 'c0', command: 'cancel-write', input: {} }],
					options: { atomic: true },
				},
				{ signal: controller.signal }
			);

			expect(result.success).toBe(false);
			expect(result.results[0]?.result.error?.code).toBe('COMMAND_CANCELLED');
			expect(result.error?.code).toBe('COMMAND_CANCELLED');
			expect(result.reasoning).toContain('may still have taken effect');
			expect(result.error?.retryable).toBe(false);
		} finally {
			server.dispose();
		}
	});

	it('Node server supports atomic: true over POST /batch HTTP route', async () => {
		const cleanups = useCleanups();
		const calls: string[] = [];
		const { url } = await serveMcp(cleanups, {
			name: 'atomic-http-batch',
			version: '1.0.0',
			instances: 'single',
			commands: [
				defineCommand({
					name: 'item-create',
					description: 'Create item',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						calls.push(`create:${input.name}`);
						return success(
							{ name: input.name },
							{ undoCommand: 'item-delete', undoArgs: { name: input.name } }
						);
					},
				}),
				defineCommand({
					name: 'item-delete',
					description: 'Delete item',
					mutation: true,
					expose: { mcp: true },
					input: z.object({ name: z.string() }),
					handler: async (input) => {
						calls.push(`delete:${input.name}`);
						return success({ deleted: input.name });
					},
				}),
				defineCommand({
					name: 'item-fail',
					description: 'Fail',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => {
						calls.push('fail');
						return failure({ code: 'CONFLICT', message: 'boom', suggestion: 'retry' });
					},
				}),
			],
		});

		const base = url.replace(/\/mcp$/, '');
		const response = await fetch(`${base}/batch`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commands: [
					{ id: 'c0', command: 'item-create', input: { name: 'a' } },
					{ id: 'c1', command: 'item-fail', input: {} },
				],
				options: { atomic: true },
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as BatchResult;
		expect(body.success).toBe(false);
		expect(body.summary).toMatchObject({
			atomic: true,
			rolledBack: 1,
			notRolledBack: [],
		});
		expect(calls).toEqual(['create:a', 'fail', 'delete:a']);
	});

	it('direct registry and its tool surface omit atomic from afd-batch schema and refuse atomic: true with INVALID_BATCH_REQUEST before running anything', async () => {
		const calls: string[] = [];
		const registry = createDirectRegistry(
			[
				defineCommand({
					name: 'item-write',
					description: 'Mutates state',
					mutation: true,
					input: z.object({}),
					handler: async () => {
						calls.push('item-write');
						return success({ ok: true });
					},
				}),
			],
			{ tools: createDirectToolSurface() }
		);

		const batchToolDef = registry.listTools().find((t) => t.name === 'afd-batch');
		const optionProps = (
			batchToolDef?.inputSchema?.properties as
				| { options?: { properties?: Record<string, unknown> } }
				| undefined
		)?.options?.properties;
		expect(optionProps).toBeDefined();
		expect(optionProps).not.toHaveProperty('atomic');

		const refused = (await registry.execute('afd-batch', {
			commands: [{ id: 'c0', command: 'item-write', input: {} }],
			options: { atomic: true },
		})) as unknown as BatchResult;
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('INVALID_BATCH_REQUEST');
		expect(calls).toEqual([]);

		// Ordinary batches with unknown options still run normally.
		const ordinary = (await registry.execute('afd-batch', {
			commands: [{ id: 'c0', command: 'item-write', input: {} }],
			options: { maxFailures: 2 } as Record<string, unknown>,
		})) as unknown as BatchResult;
		expect(ordinary.success).toBe(true);
		expect(calls).toEqual(['item-write']);

		// Non-boolean atomic is still rejected as INVALID_BATCH_REQUEST.
		const invalid = (await registry.execute('afd-batch', {
			commands: [{ id: 'c0', command: 'item-write', input: {} }],
			options: { atomic: 'yes' } as Record<string, unknown>,
		})) as unknown as BatchResult;
		expect(invalid.success).toBe(false);
		expect(invalid.error?.code).toBe('INVALID_BATCH_REQUEST');
	});

	it('pre-execution limit refusal stamps A2 atomic summary fields', async () => {
		const small = createSharedHttpRuntime({
			name: 'atomic-limits',
			version: '1.0.0',
			instances: 'single',
			maxBatchSize: 1,
			commands: [
				defineCommand({
					name: 'item-op',
					description: 'Op',
					mutation: true,
					expose: { mcp: true },
					input: z.object({}),
					handler: async () => success({ ok: true }),
				}),
			],
		});
		try {
			const limited = await small.engine.executeBatch({
				commands: [
					{ id: 'c0', command: 'item-op', input: {} },
					{ id: 'c1', command: 'item-op', input: {} },
				],
				options: { atomic: true },
			});
			expect(limited.success).toBe(false);
			expect(limited.error?.code).toBe('INVALID_BATCH_REQUEST');
			expect(limited.summary).toMatchObject({ atomic: true, rolledBack: 0, notRolledBack: [] });
		} finally {
			small.dispose();
		}
	});

	it('null undoArgs falls back to empty object per A7', async () => {
		const undoArgsSeen: unknown[] = [];
		const nullUndoRes = await executeBatch(
			{
				commands: [
					{ id: 'c0', command: 'write-null-undo', input: {} },
					{ id: 'c1', command: 'fail-step', input: {} },
				],
				options: { atomic: true },
			},
			async (name, input) => {
				if (name === 'write-null-undo') {
					return success(
						{ ok: true },
						{ undoCommand: 'undo-op', undoArgs: null as unknown as Record<string, unknown> }
					);
				}
				if (name === 'undo-op') {
					undoArgsSeen.push(input);
					return success({ undone: true });
				}
				return failure({ code: 'CONFLICT', message: 'fail', suggestion: 'retry' });
			},
			{},
			{ validateCommand: async () => undefined }
		);
		expect(nullUndoRes.summary).toMatchObject({ atomic: true, rolledBack: 1, notRolledBack: [] });
		expect(undoArgsSeen).toEqual([{}]);
	});

	it('blocking handler past deadline is rejected as BATCH_TIMEOUT', async () => {
		const blockedRes = await executeBatch(
			{
				commands: [{ id: 'c0', command: 'block-loop', input: {} }],
				options: { atomic: true, timeout: 15 },
			},
			async () => {
				const until = performance.now() + 45;
				while (performance.now() < until) {
					// busy-wait to block event loop past deadline
				}
				return success({ late: true });
			},
			{},
			{ validateCommand: async () => undefined }
		);
		expect(blockedRes.success).toBe(false);
		expect(blockedRes.results[0]?.result.error?.code).toBe('BATCH_TIMEOUT');
	});

	it('slow validator past deadline fails pre-execution with empty results per A10', async () => {
		const valTimeoutRes = await executeBatch(
			{
				commands: [{ id: 'c0', command: 'op', input: {} }],
				options: { atomic: true, timeout: 20 },
			},
			async () => success({}),
			{},
			{
				validateCommand: async () => {
					await new Promise((r) => setTimeout(r, 60));
					return undefined;
				},
			}
		);
		expect(valTimeoutRes.success).toBe(false);
		expect(valTimeoutRes.error?.code).toBe('BATCH_TIMEOUT');
		expect(valTimeoutRes.results).toEqual([]);
		expect(valTimeoutRes.summary).toMatchObject({ atomic: true, rolledBack: 0, notRolledBack: [] });
	});

	it('throwing checkUndo settles into rollback failure and cancellation prevents dispatch', async () => {
		const throwingCheckRes = await executeBatch(
			{
				commands: [
					{ id: 'c0', command: 'ok', input: {} },
					{ id: 'c1', command: 'fail', input: {} },
				],
				options: { atomic: true },
			},
			async (name) =>
				name === 'ok'
					? success({}, { undoCommand: 'undo', undoArgs: {} })
					: failure({ code: 'CONFLICT', message: 'fail', suggestion: 'retry' }),
			{},
			{
				validateCommand: async () => undefined,
				checkUndo: async () => {
					throw new Error('check boom');
				},
			}
		);
		expect(throwingCheckRes.success).toBe(false);
		expect(throwingCheckRes.summary).toMatchObject({
			atomic: true,
			rolledBack: 0,
			notRolledBack: ['c0'],
		});

		const cancelDuringCheck = new AbortController();
		const dispatchedUndos: string[] = [];
		const cancelCheckRes = await executeBatch(
			{
				commands: [
					{ id: 'c0', command: 'ok', input: {} },
					{ id: 'c1', command: 'fail', input: {} },
				],
				options: { atomic: true },
			},
			async (name) => {
				if (name === 'undo') dispatchedUndos.push(name);
				return name === 'ok'
					? success({}, { undoCommand: 'undo', undoArgs: {} })
					: failure({ code: 'CONFLICT', message: 'fail', suggestion: 'retry' });
			},
			{ signal: cancelDuringCheck.signal },
			{
				validateCommand: async () => undefined,
				checkUndo: async () => {
					cancelDuringCheck.abort();
					return undefined;
				},
			}
		);
		expect(cancelCheckRes.summary).toMatchObject({
			atomic: true,
			rolledBack: 0,
			notRolledBack: ['c0'],
		});
		expect(dispatchedUndos).toEqual([]);
	});

	it('up-front atomic preflight does not consume single-use validated input from upFrontApproval', async () => {
		let counter = 0;
		const seenNonces: number[] = [];
		const cleanups = useCleanups();
		const nonceCommands = [
			defineCommand({
				name: 'nonce-create',
				description: 'Uses non-deterministic default',
				mutation: true,
				approval: 'required',
				expose: { mcp: true },
				input: z.object({ nonce: z.number().default(() => ++counter) }),
				handler: async (input) => {
					seenNonces.push(input.nonce);
					return success({ nonce: input.nonce });
				},
			}),
		];
		const { url } = await serveMcp(cleanups, {
			name: 'atomic-upfront-defaults',
			version: '1.0.0',
			instances: 'single',
			middleware: [
				createApprovalMiddleware({
					secret: 'b'.repeat(32),
					commands: nonceCommands,
					relay: 'mcp-elicitation',
				}),
			],
			commands: nonceCommands,
		});
		const askRes = await postModern<{
			requestState?: string;
			inputRequests?: Record<string, unknown>;
		}>(url, 'tools/call', {
			name: 'afd-batch',
			arguments: {
				commands: [{ id: 'c0', command: 'nonce-create', input: {} }],
				options: { atomic: true },
			},
			_meta: {
				'io.modelcontextprotocol/protocolVersion': '2026-07-28',
				'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
			},
		});
		expect(askRes.body.result?.requestState).toBeTruthy();
		const approvedRes = await postModern(url, 'tools/call', {
			name: 'afd-batch',
			arguments: {
				commands: [{ id: 'c0', command: 'nonce-create', input: {} }],
				options: { atomic: true },
			},
			requestState: askRes.body.result?.requestState,
			inputResponses: { approval: { action: 'accept', content: { approve: true } } },
			_meta: {
				'io.modelcontextprotocol/protocolVersion': '2026-07-28',
				'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
			},
		});
		const askMessage = String(
			(askRes.body.result?.inputRequests?.approval as { params?: { message?: string } } | undefined)
				?.params?.message ?? ''
		);
		expect(askMessage).toContain('"nonce":');
		const approvedBatch = toolResult(approvedRes.body.result) as BatchResult;
		expect(approvedBatch.success).toBe(true);
		expect(seenNonces).toHaveLength(1);
		expect(askMessage).toContain(`{"nonce":${seenNonces[0]}}`);
	});
});
