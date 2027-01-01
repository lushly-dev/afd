/** Errors shared by single commands and host preflight, independent of the runners. */
import { type BatchRequest, type BatchResult, createFailedBatchResult } from './batch.js';
import type { ExecutorOptions } from './command-execution.js';
import type { CommandError } from './errors.js';
import { type CommandResult, failure } from './result.js';

/**
 * Convert an exception thrown while executing a command into a failure result.
 *
 * Outside `devMode` the result carries no exception text or stack.
 *
 * @param error - The thrown value
 * @param devMode - Whether to include the raw message and stack
 */
export function executionFailure(error: unknown, devMode = false): CommandResult<never> {
	if (!devMode) {
		return failure({
			code: 'COMMAND_EXECUTION_ERROR',
			message: 'An internal error occurred',
			suggestion: 'Contact support if this persists',
		});
	}
	const isError = error instanceof Error;
	return failure({
		code: 'COMMAND_EXECUTION_ERROR',
		message: isError ? error.message : String(error),
		suggestion: 'Check the command implementation',
		...(isError && error.stack ? { details: { stack: error.stack } } : {}),
	});
}

/** Normative default maximum number of commands in a single batch (`spec/execution-controls.md`). */
export const DEFAULT_MAX_BATCH_SIZE = 500;

/** Normative default maximum concurrent commands in a single batch (`spec/execution-controls.md`). */
export const DEFAULT_MAX_BATCH_PARALLELISM = 16;

export function resolveBatchLimit(
	value: number | undefined,
	fallback: number,
	name: string
): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${name} must be a positive integer`);
	}
	return value;
}

/**
 * Validate a batch request against configured size and parallelism limits (`spec/execution-controls.md`).
 * Returns an `INVALID_BATCH_REQUEST` error when a limit is exceeded, or `undefined` when within limits.
 */
export function checkBatchLimits(
	request: BatchRequest,
	limits?: Pick<ExecutorOptions, 'maxBatchSize' | 'maxBatchParallelism'>
): CommandError | undefined {
	const maxSize = resolveBatchLimit(limits?.maxBatchSize, DEFAULT_MAX_BATCH_SIZE, 'maxBatchSize');
	const maxParallelism = resolveBatchLimit(
		limits?.maxBatchParallelism,
		DEFAULT_MAX_BATCH_PARALLELISM,
		'maxBatchParallelism'
	);
	const limitsHint = `Send between 1 and ${maxSize} commands with parallelism at most ${maxParallelism}`;
	if (request.commands.length > maxSize) {
		return {
			code: 'INVALID_BATCH_REQUEST',
			message: `Batch size ${request.commands.length} exceeds maximum of ${maxSize} commands`,
			suggestion: limitsHint,
			retryable: false,
			details: { count: request.commands.length, maxBatchSize: maxSize },
		};
	}
	const requestedParallelism = request.options?.parallelism ?? 1;
	if (requestedParallelism > maxParallelism) {
		return {
			code: 'INVALID_BATCH_REQUEST',
			message: `Batch parallelism ${requestedParallelism} exceeds maximum of ${maxParallelism}`,
			suggestion: limitsHint,
			retryable: false,
			details: { parallelism: requestedParallelism, maxBatchParallelism: maxParallelism },
		};
	}
	return undefined;
}

/** Canonical malformed batch result, shared by executor and transport preflight. */
export function failedBatchRequest(
	timing: Parameters<typeof createFailedBatchResult>[1] = {},
	details?: CommandError['details'],
	suggestion = 'Provide at least one command with a nonempty command name and optional string ID, and valid boolean stopOnError, nonnegative timeout, and positive integer parallelism options'
): BatchResult {
	return createFailedBatchResult(
		{
			code: 'INVALID_BATCH_REQUEST',
			message: 'Invalid batch request envelope',
			suggestion,
			...(details && { details }),
		},
		timing
	);
}
