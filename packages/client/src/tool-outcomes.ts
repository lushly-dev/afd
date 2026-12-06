/**
 * @fileoverview What a `tools/call` answer, or its failure, means for `call()`, `batch()` and
 * `pipe()`: the rules `McpClient` and the browser client (`@lushly-dev/afd-client/browser`) share.
 *
 * A result is read from `structuredContent` when the server sends it, and otherwise from the JSON
 * of its text blocks, so a server that adds a human-readable text block beside the structured
 * result still gives a `CommandResult` (#1752). A failure that leaves the outcome unknown (a
 * timeout, a dropped connection, an HTTP 5xx or JSON-RPC `-32603`) is `OUTCOME_UNKNOWN`,
 * not retryable, unless the call's tool is positively read-only (#1750).
 */

import type {
	BatchCommand,
	BatchResult,
	CommandResult,
	McpTool,
	McpToolCallResult,
	PipelineRequest,
	PipelineResult,
} from '@lushly-dev/afd-core';
import { failure, success } from '@lushly-dev/afd-core';
import { isOutcomeUnknown, toCommandError } from './client-errors.js';
import {
	createBatchFailure,
	createPipelineFailure,
	createUnknownOutcomeBatch,
	createUnknownOutcomePipeline,
	getTextContent,
	isBatchResult,
	isCommandResult,
	isPipelineResult,
	outcomeUnknownError,
	parseTextContent,
	withReadableRecoveries,
} from './result-parsing.js';

/**
 * Extra time `batch()` and `pipe()` wait beyond the server-side deadline in their options, so
 * the server's own timeout result can arrive before the client gives up.
 */
export const SERVER_DEADLINE_MARGIN_MS = 5000;

/**
 * The value a `tools/call` result carries: its `structuredContent` when that is present, and
 * otherwise the JSON of its text blocks (`undefined` when they are not JSON).
 */
export function readToolValue(result: McpToolCallResult): unknown {
	if (result.structuredContent !== undefined && result.structuredContent !== null) {
		return result.structuredContent;
	}
	return parseTextContent(result);
}

/**
 * Whether a listed tool positively declares `_meta.mutation === false`, with no contradicting
 * `destructive`, `destructiveHint` or `readOnlyHint: false`. An unknown tool is not read-only, so
 * an ambiguous failure fails closed as `OUTCOME_UNKNOWN`.
 */
export function isReadOnlyTool(tool: McpTool | undefined): boolean {
	return (
		tool !== undefined &&
		tool._meta?.mutation === false &&
		tool._meta?.destructive !== true &&
		tool.annotations?.destructiveHint !== true &&
		tool.annotations?.readOnlyHint !== false
	);
}

/** The `CommandResult` of a `tools/call` answer. */
export function callResult<T>(result: McpToolCallResult): CommandResult<T> {
	const value = readToolValue(result);
	if (isCommandResult(value)) return withReadableRecoveries(value as CommandResult<T>);
	if (result.isError) {
		return failure({
			code: 'TOOL_ERROR',
			message: getTextContent(result) || 'Tool execution failed',
			suggestion: 'Check the tool arguments and try again',
		});
	}
	if (value !== undefined) return success(value as T);
	// SAFETY: Non-AFD tools may return plain text. Preserve that established fallback.
	return success(getTextContent(result) as unknown as T);
}

/**
 * The `CommandResult` of a call that got no answer. `pollFailed` says a started MCP task was lost
 * while polling, which leaves the outcome unknown whatever the error.
 */
export function callFailure<T>(
	error: unknown,
	readOnly: boolean,
	pollFailed = false
): CommandResult<T> {
	const cause = toCommandError(error);
	if ((pollFailed || isOutcomeUnknown(error)) && !readOnly) {
		return failure(outcomeUnknownError(cause, 'call'));
	}
	return failure(cause);
}

/** The `BatchResult` of an `afd-batch` answer. */
export function batchResult<T>(
	result: McpToolCallResult,
	commands: BatchCommand[],
	startedAt: string
): BatchResult<T> {
	const value = readToolValue(result);
	if (isBatchResult(value)) return withReadableRecoveries(value as BatchResult<T>);
	if (result.isError) {
		const errorText = getTextContent(result);
		return createBatchFailure(
			commands,
			startedAt,
			{
				code: 'BATCH_ERROR',
				message: errorText || 'Batch execution failed',
				suggestion: 'Check the batch commands and try again',
			},
			`Batch execution failed: ${errorText || 'Unknown error'}`
		);
	}
	return createBatchFailure(
		commands,
		startedAt,
		{
			code: 'PARSE_ERROR',
			message: 'Failed to parse batch result',
			suggestion: 'The server returned an invalid response',
		},
		'Failed to parse batch result'
	);
}

/** The `BatchResult` of an `afd-batch` request that got no answer. */
export function batchFailure<T>(
	error: unknown,
	commands: BatchCommand[],
	startedAt: string,
	pollFailed = false
): BatchResult<T> {
	const cause = toCommandError(error);
	if (pollFailed || isOutcomeUnknown(error)) {
		return createUnknownOutcomeBatch(commands, startedAt, outcomeUnknownError(cause, 'batch'));
	}
	return createBatchFailure(commands, startedAt, cause, `Batch was not executed: ${cause.message}`);
}

/** The `PipelineResult` of an `afd-pipe` answer. */
export function pipeResult<T>(
	result: McpToolCallResult,
	request: PipelineRequest
): PipelineResult<T> {
	const value = readToolValue(result);
	if (isPipelineResult(value)) return withReadableRecoveries(value as PipelineResult<T>);
	if (result.isError) {
		return createPipelineFailure<T>(request, {
			code: 'PIPELINE_ERROR',
			message: getTextContent(result) || 'Pipeline execution failed',
			suggestion: 'Check the pipeline steps and try again',
		});
	}
	return createPipelineFailure<T>(request);
}

/** The `PipelineResult` of an `afd-pipe` request that got no answer. */
export function pipeFailure<T>(
	error: unknown,
	request: PipelineRequest,
	pollFailed = false
): PipelineResult<T> {
	const cause = toCommandError(error);
	if (pollFailed || isOutcomeUnknown(error)) {
		return createUnknownOutcomePipeline<T>(request, outcomeUnknownError(cause, 'pipeline'));
	}
	return createPipelineFailure<T>(request, cause);
}
