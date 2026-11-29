import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeStream } from './command-execution.js';
import type { CommandContext, CommandResult } from './index.js';
import {
	collectStreamData,
	consumeStream,
	createCompleteChunk,
	createDataChunk,
	createErrorChunk,
	createProgressChunk,
	type StreamChunk,
} from './streaming.js';

interface StreamingVectors {
	executor: Array<{
		id: string;
		description: string;
		preCancelled?: boolean;
		cancelDuringExecution?: boolean;
		timeoutMs?: number;
		delayMs?: number;
		behavior:
			| { kind: 'success'; data: unknown }
			| {
					kind: 'failure';
					error: { code: string; message: string; suggestion?: string; retryable?: boolean };
			  }
			| { kind: 'failure-no-error' };
		expect: {
			commandCalled: boolean;
			chunks: Array<Record<string, unknown>>;
		};
	}>;
	consumer: Array<{
		id: string;
		description: string;
		chunks: Array<Record<string, unknown>>;
		expectConsume: Record<string, unknown>;
		expectCollect?: unknown[];
	}>;
}

const VECTORS: StreamingVectors = JSON.parse(
	readFileSync(new URL('../../../spec/vectors/streaming.json', import.meta.url), 'utf8')
);

function toChunk(raw: Record<string, unknown>): StreamChunk<unknown> {
	switch (raw.type) {
		case 'progress':
			return createProgressChunk(raw.progress as number, {
				message: raw.message as string | undefined,
			});
		case 'data':
			return createDataChunk(raw.data, raw.index as number, raw.isLast as boolean);
		case 'complete':
			return createCompleteChunk(raw.totalChunks as number, raw.totalDurationMs as number);
		case 'error':
			return createErrorChunk(
				raw.error as { code: string; message: string; suggestion?: string; retryable?: boolean },
				raw.chunksBeforeError as number,
				raw.recoverable as boolean
			);
		default:
			throw new Error(`Unknown chunk type: ${String(raw.type)}`);
	}
}

async function* yieldAll(chunks: StreamChunk<unknown>[]): AsyncGenerator<StreamChunk<unknown>> {
	for (const chunk of chunks) {
		yield chunk;
	}
}

describe('spec/vectors/streaming.json', () => {
	describe('executor', () => {
		for (const testCase of VECTORS.executor) {
			it(`${testCase.id}: ${testCase.description}`, async () => {
				const controller = new AbortController();
				if (testCase.preCancelled) controller.abort();

				let called = false;
				const executor = async (
					_name: string,
					_input: unknown,
					_ctx: CommandContext
				): Promise<CommandResult> => {
					called = true;
					if (testCase.delayMs) {
						await new Promise((resolve) => setTimeout(resolve, testCase.delayMs));
					}
					if (testCase.cancelDuringExecution) {
						controller.abort();
					}
					if (testCase.behavior.kind === 'success') {
						return { success: true, data: testCase.behavior.data };
					}
					if (testCase.behavior.kind === 'failure') {
						return { success: false, error: testCase.behavior.error };
					}
					return { success: false };
				};

				const chunks: StreamChunk<unknown>[] = [];
				for await (const chunk of executeStream(
					'item-stream',
					{},
					executor,
					{ signal: controller.signal },
					testCase.timeoutMs !== undefined ? { timeout: testCase.timeoutMs } : undefined
				)) {
					chunks.push(chunk);
				}

				expect(called).toBe(testCase.expect.commandCalled);
				expect(chunks).toHaveLength(testCase.expect.chunks.length);
				for (let i = 0; i < testCase.expect.chunks.length; i++) {
					const actual = chunks[i];
					const exp = testCase.expect.chunks[i];
					if (!actual || !exp) {
						throw new Error(`Missing chunk at index ${i}`);
					}
					expect(actual.type).toBe(exp.type);
					if (actual.type === 'data') {
						const serialized = JSON.parse(JSON.stringify(actual)) as Record<string, unknown>;
						expect(Object.hasOwn(serialized, 'data')).toBe(true);
						expect(serialized.data).toEqual(exp.data);
						expect(actual.data).toEqual(exp.data);
						expect(actual.index).toBe(exp.index);
						expect(actual.isLast).toBe(exp.isLast);
					} else if (actual.type === 'complete') {
						expect(actual.totalChunks).toBe(exp.totalChunks);
						expect(actual.totalDurationMs).toBeGreaterThanOrEqual(0);
					} else if (actual.type === 'error') {
						expect(actual.error.code).toBe(exp.errorCode);
						expect(actual.chunksBeforeError).toBe(exp.chunksBeforeError);
						expect(actual.recoverable).toBe(exp.recoverable);
						if ('retryable' in exp) expect(actual.error.retryable).toBe(exp.retryable);
						if ('recovery' in exp) {
							expect(actual.error.recovery ?? null).toEqual(exp.recovery);
						}
						if ('hasResumeFrom' in exp) {
							expect(actual.resumeFrom !== undefined).toBe(exp.hasResumeFrom);
						}
					}
				}
			});
		}

		it('serializes "data": null when a successful command omits data (S1)', async () => {
			const chunks: StreamChunk[] = [];
			for await (const chunk of executeStream('item-void', {}, async () => ({ success: true }))) {
				chunks.push(chunk);
			}
			expect(chunks).toHaveLength(2);
			const serialized = JSON.parse(JSON.stringify(chunks[0])) as Record<string, unknown>;
			expect(Object.hasOwn(serialized, 'data')).toBe(true);
			expect(serialized).toEqual({ type: 'data', data: null, index: 0, isLast: true });
		});
	});

	describe('consumer', () => {
		for (const testCase of VECTORS.consumer) {
			it(`${testCase.id}: ${testCase.description}`, async () => {
				const chunks = testCase.chunks.map(toChunk);
				let dataCount = 0;
				let progressCount = 0;
				const terminal = await consumeStream(yieldAll(chunks), {
					onData: () => {
						dataCount++;
					},
					onProgress: () => {
						progressCount++;
					},
				});

				const exp = testCase.expectConsume;
				expect(terminal.type).toBe(exp.type);
				expect(dataCount).toBe(exp.dataCount);
				expect(progressCount).toBe(exp.progressCount);
				if (terminal.type === 'complete') {
					expect(terminal.totalChunks).toBe(exp.totalChunks);
				} else {
					expect(terminal.error.code).toBe(exp.errorCode);
					expect(terminal.chunksBeforeError).toBe(exp.chunksBeforeError);
					expect(terminal.recoverable).toBe(exp.recoverable);
					if ('retryable' in exp) expect(terminal.error.retryable).toBe(exp.retryable);
					if ('recovery' in exp) {
						expect(terminal.error.recovery ?? null).toEqual(exp.recovery);
					}
				}

				if (testCase.expectCollect !== undefined) {
					expect(await collectStreamData(yieldAll(chunks))).toEqual(testCase.expectCollect);
				}
			});
		}
	});
});
