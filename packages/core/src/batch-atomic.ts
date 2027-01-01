/**
 * @fileoverview Opt-in atomic batch execution (`spec/atomic-batch.md`).
 *
 * Up-front validation of every entry, sequential execution, and reverse-order
 * rollback via `undoCommand` stopping on the first failure or non-read-only
 * entry without an undo command.
 */

import type { BatchCommandResult, BatchRequest, BatchResult } from './batch.js';
import { createBatchResult, createFailedBatchResult } from './batch.js';
import {
	type AtomicBatchReservation,
	checkBatchLimits,
	DEFAULT_MAX_BATCH_PARALLELISM,
	DEFAULT_MAX_BATCH_SIZE,
	type ExecutorOptions,
	executeOrdinaryBatch,
	executionFailure,
	failedBatchRequest,
	roundBatchMs,
} from './command-execution.js';
import type { CommandContext } from './commands.js';
import { traceIdEntropyError, tryCreateTraceId } from './dispatch-id.js';
import type { CommandError } from './errors.js';
import { AFD_IDEMPOTENCY_KEY_META_KEY } from './idempotency.js';
import {
	resolveIdempotencyKey,
	withDerivedIdempotencyKey,
	withUndoIdempotencyKey,
} from './idempotency-keys.js';
import type { CommandExecutor } from './pipeline-executor.js';
import { isBatchRequest } from './request-validation.js';
import type { CommandResult } from './result.js';
import { clampTimerDelay } from './timer.js';

/** Failures of a forward entry that may still have taken effect, whether or not a key was sent. */
const UNCERTAIN_CODES = ['BATCH_TIMEOUT', 'COMMAND_CANCELLED'];

/** Failures that may also have taken effect, which matters where the advice is to use a new key. */
const UNCERTAIN_UNDER_A_NEW_KEY = [
	...UNCERTAIN_CODES,
	'TIMEOUT',
	'COMMAND_EXECUTION_ERROR',
	'OUTCOME_UNKNOWN',
	'IDEMPOTENCY_IN_PROGRESS',
];

function isAtomicBatchRequest(value: unknown): value is BatchRequest {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const req = value as Record<string, unknown>;
	const opts = req.options;
	if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) return false;
	if ((opts as Record<string, unknown>).atomic !== true) return false;
	return isBatchRequest({
		...req,
		options: { ...(opts as Record<string, unknown>), atomic: false },
	});
}

/** A host loading the runner on demand can pass its call's ISO time and performance.now() reading. */
export async function executeBatch(
	request: BatchRequest,
	execute: CommandExecutor,
	context: CommandContext = {},
	options: ExecutorOptions = {},
	start?: { startedAt: string; startTime: number }
): Promise<BatchResult> {
	return request?.options?.atomic === true
		? executeAtomicBatch(request, execute, context, options, start)
		: executeOrdinaryBatch(request, execute, context, options, start);
}

export async function executeAtomicBatch(
	request: BatchRequest,
	execute: CommandExecutor,
	context: CommandContext = {},
	options: ExecutorOptions = {},
	start?: { startedAt: string; startTime: number }
): Promise<BatchResult> {
	const startedAt = start?.startedAt ?? new Date().toISOString();
	const startTime = start?.startTime ?? performance.now();
	const devMode = options.devMode === true;
	const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
	const maxBatchParallelism = options.maxBatchParallelism ?? DEFAULT_MAX_BATCH_PARALLELISM;
	if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize <= 0) {
		throw new RangeError('maxBatchSize must be a positive integer');
	}
	if (!Number.isSafeInteger(maxBatchParallelism) || maxBatchParallelism <= 0) {
		throw new RangeError('maxBatchParallelism must be a positive integer');
	}
	const stampAtomic = (res: BatchResult): BatchResult => {
		res.summary = { ...res.summary, atomic: true, rolledBack: 0, notRolledBack: [] };
		return res;
	};
	if (!isAtomicBatchRequest(request) || request.commands.length === 0) {
		return stampAtomic(failedBatchRequest({ startedAt }));
	}
	const limitError = checkBatchLimits(request, { maxBatchSize, maxBatchParallelism });
	if (limitError) {
		return stampAtomic(createFailedBatchResult(limitError, { startedAt }));
	}
	const { commands } = request;
	const batchOptions = request.options ?? {};
	const deadline =
		batchOptions.timeout === undefined
			? undefined
			: startTime + clampTimerDelay(batchOptions.timeout);
	const callerSignal = context.signal instanceof AbortSignal ? context.signal : undefined;
	const batchTraceId =
		typeof context.traceId === 'string' && context.traceId.length > 0
			? context.traceId
			: tryCreateTraceId();
	if (!batchTraceId) {
		return stampAtomic(createFailedBatchResult(traceIdEntropyError(), { startedAt }));
	}
	const timeoutError: CommandError = {
		code: 'BATCH_TIMEOUT',
		message: `Batch timeout exceeded (${batchOptions.timeout}ms)`,
		suggestion: 'Increase timeout or reduce the number of batch commands',
		retryable: true,
		recovery: { kind: 'external' },
	};
	const cancelledError: CommandError = {
		code: 'COMMAND_CANCELLED',
		message: 'Command cancelled before starting',
		suggestion: 'Start the command again if the result is still needed',
		retryable: false,
	};
	const skippedError: CommandError = {
		code: 'COMMAND_SKIPPED',
		message: 'Command skipped because batch execution stopped after a failure',
		suggestion: 'Disable stopOnError to execute every command',
	};

	const runSingle = async (
		commandName: string,
		input: unknown,
		itemContext: CommandContext,
		onTimeout: () => void
	): Promise<CommandResult> => {
		const remainingMs = deadline === undefined ? undefined : deadline - performance.now();
		if (remainingMs !== undefined && remainingMs <= 0) {
			onTimeout();
			return { success: false, error: timeoutError };
		}
		const controller = new AbortController();
		const signal = callerSignal
			? AbortSignal.any([callerSignal, controller.signal])
			: controller.signal;
		const itemTraceId = tryCreateTraceId();
		if (!itemTraceId) {
			return { success: false, error: traceIdEntropyError() };
		}
		const execution = (async () => {
			try {
				return await execute(commandName, input, { ...itemContext, signal, traceId: itemTraceId });
			} catch (error) {
				return executionFailure(error, devMode);
			}
		})();
		if (remainingMs === undefined) return execution;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let expired = false;
		const expiry = new Promise<CommandResult>((resolve) => {
			timer = setTimeout(() => {
				expired = true;
				onTimeout();
				controller.abort();
				resolve({ success: false, error: timeoutError });
			}, clampTimerDelay(remainingMs));
		});
		try {
			const settled = await Promise.race([execution, expiry]);
			if (!expired && deadline !== undefined && performance.now() >= deadline) {
				onTimeout();
				controller.abort();
				return { success: false, error: timeoutError };
			}
			return settled;
		} finally {
			clearTimeout(timer);
		}
	};

	const raceDeadline = async <T>(work: () => Promise<T>, onExpired: () => T): Promise<T> => {
		const remainingMs = deadline === undefined ? undefined : deadline - performance.now();
		if (remainingMs !== undefined && remainingMs <= 0) return onExpired();
		const task = work();
		if (remainingMs === undefined) return task;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let expired = false;
		const expiry = new Promise<T>((resolve) => {
			timer = setTimeout(() => {
				expired = true;
				resolve(onExpired());
			}, clampTimerDelay(remainingMs));
		});
		try {
			const settled = await Promise.race([task, expiry]);
			if (!expired && deadline !== undefined && performance.now() >= deadline) {
				return onExpired();
			}
			return settled;
		} finally {
			clearTimeout(timer);
		}
	};

	const failPre = (error: CommandError): BatchResult => {
		const res = createFailedBatchResult(error, {
			totalMs: roundBatchMs(performance.now() - startTime),
			startedAt,
		});
		res.summary = { ...res.summary, atomic: true, rolledBack: 0, notRolledBack: [] };
		res.metadata = { traceId: batchTraceId };
		return res;
	};

	const stopPre = () =>
		callerSignal?.aborted
			? cancelledError
			: deadline !== undefined && deadline - performance.now() <= 0
				? timeoutError
				: undefined;

	const earlyStop = stopPre();
	if (earlyStop) return failPre(earlyStop);

	const validateCommand = options.validateCommand;
	if (!validateCommand) {
		return failPre({
			code: 'UNSUPPORTED_OPTION',
			message: 'Atomic batches require a host with up-front command validation',
			suggestion: 'Use a server or direct registry with atomic-batch support, or omit atomic',
			retryable: false,
		});
	}

	for (let i = 0; i < commands.length; i++) {
		const stoppedNow = stopPre();
		if (stoppedNow) return failPre(stoppedNow);
		const cmd = commands[i];
		if (!cmd) continue;
		const valOutcome = await raceDeadline<
			{ kind: 'ok'; err: CommandError | undefined } | { kind: 'timeout' }
		>(
			async () => {
				try {
					return {
						kind: 'ok',
						err: await validateCommand(
							cmd.command,
							cmd.input,
							withDerivedIdempotencyKey({ ...context, traceId: batchTraceId }, 'batch', i)
						),
					};
				} catch (error) {
					return {
						kind: 'ok',
						err: executionFailure(error, devMode).error,
					};
				}
			},
			() => ({ kind: 'timeout' })
		);
		if (valOutcome.kind === 'timeout') {
			return failPre(timeoutError);
		}
		if (valOutcome.err) {
			return failPre({
				...valOutcome.err,
				details: {
					...valOutcome.err.details,
					commandId: cmd.id ?? `cmd-${i}`,
					commandIndex: i,
					command: cmd.command,
				},
			});
		}
	}
	const afterValidationStop = stopPre();
	if (afterValidationStop) return failPre(afterValidationStop);

	// A13: hold the request's key before any handler, or refuse a repeat of a rolled-back batch.
	const reserveBatch = options.reserveBatch;
	let reservation: AtomicBatchReservation | undefined;
	/** End the hold, for no longer than the batch has left (A10): the store finishes by itself. */
	const endHold = async (spent: boolean): Promise<void> => {
		const ended = reservation?.settle(spent);
		if (!ended || deadline === undefined) return ended;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expiry = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, clampTimerDelay(deadline - performance.now()));
		});
		await Promise.race([ended, expiry]);
		clearTimeout(timer);
	};
	if (reserveBatch) {
		let expired = false;
		let threw: CommandError | undefined;
		const reserving = (async () => {
			try {
				return await reserveBatch(context, batchOptions.timeout);
			} catch (error) {
				threw = executionFailure(error, devMode).error;
				return undefined;
			}
		})();
		const outcome = await raceDeadline(
			() => reserving,
			() => {
				expired = true;
				return undefined;
			}
		);
		if (expired) {
			// Nothing ran, so a reservation that arrives late is given back.
			void reserving.then((late) => late?.settle(false));
			return failPre(timeoutError);
		}
		if (threw) return failPre(threw);
		reservation = outcome;
		const afterReserveStop = stopPre();
		if (afterReserveStop) {
			await endHold(false);
			return failPre(afterReserveStop);
		}
	}
	const callContext = reservation?.context ?? context;

	const results: Array<BatchCommandResult | undefined> = new Array(commands.length);
	let failedIndex = -1;
	let timedOut = false;
	let cancelled = false;
	for (let i = 0; i < commands.length; i++) {
		const cmd = commands[i];
		if (!cmd) continue;
		const id = cmd.id ?? `cmd-${i}`;
		const pre = stopPre();
		if (pre) {
			if (pre === timeoutError) timedOut = true;
			else cancelled = true;
			failedIndex = i;
			results[i] = {
				id,
				index: i,
				command: cmd.command,
				result: { success: false, error: pre },
				durationMs: 0,
			};
			break;
		}
		const t0 = performance.now();
		const result = await runSingle(
			cmd.command,
			cmd.input,
			withDerivedIdempotencyKey(callContext, 'batch', i),
			() => {
				timedOut = true;
			}
		);
		const refusal = reservation?.refusal();
		if (refusal) return failPre(refusal);
		results[i] = {
			id,
			index: i,
			command: cmd.command,
			result,
			durationMs: roundBatchMs(performance.now() - t0),
		};
		if (!result.success) {
			failedIndex = i;
			break;
		}
	}

	const makeBatch = (
		entries: BatchCommandResult[],
		rolledBack: number,
		notRolledBack: string[]
	) => {
		const totalMs = performance.now() - startTime;
		const batch = createBatchResult(
			entries,
			{
				totalMs: roundBatchMs(totalMs),
				averageMs: roundBatchMs(totalMs / entries.length),
				startedAt,
				completedAt: new Date().toISOString(),
			},
			{ traceId: batchTraceId }
		);
		batch.summary = { ...batch.summary, atomic: true, rolledBack, notRolledBack };
		return batch;
	};

	if (failedIndex === -1) {
		await endHold(false);
		return makeBatch(results as BatchCommandResult[], 0, []);
	}

	const completed = commands.map(
		(cmd, i): BatchCommandResult =>
			results[i] ?? {
				id: cmd.id ?? `cmd-${i}`,
				index: i,
				command: cmd.command,
				result: {
					success: false,
					error: timedOut
						? timeoutError
						: cancelled || callerSignal?.aborted
							? cancelledError
							: skippedError,
				},
				durationMs: 0,
			}
	);
	const undoOf = (entry: BatchCommandResult) =>
		typeof entry.result.undoCommand === 'string' && entry.result.undoCommand.trim().length > 0
			? entry.result.undoCommand
			: undefined;
	const skipReadOnly = (idx: number) =>
		!undoOf(completed[idx] as BatchCommandResult) &&
		options.isReadOnly?.(commands[idx]?.command ?? '') === true;
	/** Whether the idempotency step replayed the entry, so this batch did not apply it (A8). */
	const isReplay = (entry: BatchCommandResult) =>
		reservation !== undefined && entry.result.metadata?.idempotentReplay === true;
	const unrolledFrom = (from: number) => {
		const ids: string[] = [];
		for (let m = from; m >= 0; m--) {
			if (!skipReadOnly(m)) ids.push((completed[m] as BatchCommandResult).id);
		}
		return ids;
	};

	let rolledBack = 0;
	let notRolledBack: string[] = [];
	let rollbackError: CommandError | undefined;
	let undoStarted = false;
	const keyed = resolveIdempotencyKey(context).kind === 'key';
	const idempotencyOf = (idx: number) => options.idempotencyOf?.(commands[idx]?.command ?? '');
	const failedEntry = completed[failedIndex] as BatchCommandResult;
	const trigger = failedEntry.result.error;
	// A14: another call is still running the entry, and may count on the earlier ones: undo nothing.
	const runsElsewhere =
		keyed && trigger?.code === 'IDEMPOTENCY_IN_PROGRESS' && idempotencyOf(failedIndex) === 'keyed';
	if (runsElsewhere) notRolledBack = unrolledFrom(failedIndex - 1);
	for (let j = runsElsewhere ? -1 : failedIndex - 1; j >= 0; j--) {
		const entry = completed[j] as BatchCommandResult;
		if (skipReadOnly(j)) continue;
		if (isReplay(entry)) {
			rollbackError = {
				code: 'COMMAND_EXECUTION_ERROR',
				message: `Entry '${entry.id}' (${entry.command}) replayed an earlier call, so this batch did not apply it`,
				suggestion: 'Leave the entry in place: the earlier call reported it as applied',
				retryable: false,
			};
			notRolledBack = unrolledFrom(j);
			break;
		}
		const undoCmd = undoOf(entry);
		if (!undoCmd) {
			rollbackError = {
				code: 'COMMAND_EXECUTION_ERROR',
				message: `Entry '${entry.id}' (${entry.command}) has no undoCommand and is not marked read-only`,
				suggestion: 'Return undoCommand/undoArgs or mark read-only commands with mutation: false',
				retryable: false,
			};
			notRolledBack = unrolledFrom(j);
			break;
		}
		const stoppedNow = timedOut ? timeoutError : cancelled ? cancelledError : stopPre();
		if (stoppedNow) {
			rollbackError = stoppedNow;
			notRolledBack = unrolledFrom(j);
			break;
		}
		undoStarted = true;
		const baseUndo = options.prepareUndoContext
			? options.prepareUndoContext(callContext)
			: (({ approval: _a, ...rest }) => rest)(callContext);
		const undoCtx = withUndoIdempotencyKey(baseUndo, j);
		const undoArgs = entry.result.undoArgs ?? {};
		if (options.checkUndo) {
			const checkOutcome = await raceDeadline<
				{ kind: 'ok'; err: CommandError | undefined } | { kind: 'timeout' }
			>(
				async () => {
					try {
						return { kind: 'ok', err: await options.checkUndo?.(undoCmd, undoArgs, undoCtx) };
					} catch (error) {
						return { kind: 'ok', err: executionFailure(error, devMode).error };
					}
				},
				() => ({ kind: 'timeout' })
			);
			if (checkOutcome.kind === 'timeout') {
				rollbackError = timeoutError;
				notRolledBack = unrolledFrom(j);
				break;
			}
			if (checkOutcome.err) {
				rollbackError = checkOutcome.err;
				notRolledBack = unrolledFrom(j);
				break;
			}
			const afterCheck = stopPre();
			if (afterCheck) {
				rollbackError = afterCheck;
				notRolledBack = unrolledFrom(j);
				break;
			}
		}
		let undoTimedOut = false;
		const undoRes = await runSingle(undoCmd, undoArgs, undoCtx, () => {
			undoTimedOut = true;
		});
		const refusal = reservation?.refusal();
		if (refusal) return failPre(refusal);
		if (undoRes.success) {
			rolledBack++;
			continue;
		}
		rollbackError = undoTimedOut
			? timeoutError
			: (undoRes.error ?? {
					code: 'COMMAND_EXECUTION_ERROR',
					message: `Undo command '${undoCmd}' failed`,
					suggestion: 'Inspect notRolledBack entries and reconcile manually',
					retryable: false,
				});
		notRolledBack = unrolledFrom(j);
		break;
	}

	await endHold(undoStarted);

	const batch = makeBatch(completed, rolledBack, notRolledBack);
	batch.success = false;
	batch.confidence = 0;
	const label = `${failedEntry.id} (${failedEntry.command})`;
	const details = {
		failedCommandId: failedEntry.id,
		failedCommandIndex: failedEntry.index,
		failedCommand: failedEntry.command,
		rolledBack,
		notRolledBack,
		...(rollbackError ? { rollbackError } : {}),
	};
	const unrolled = notRolledBack.join(', ');
	if (runsElsewhere) {
		// The other call may still apply the later entries, and a `natural` entry that runs again could
		// overwrite one that is only replayed. So every entry must be answered by its key or change nothing.
		const mayRepeat = (idx: number) => idempotencyOf(idx) === 'keyed' || skipReadOnly(idx);
		const resumable =
			reservation?.held?.() === true &&
			trigger?.retryable === true &&
			completed.every((_, idx) => mayRepeat(idx));
		batch.reasoning = `Atomic batch stopped at ${label}, which is still running in another call: nothing was rolled back${unrolled ? `, still in effect: ${unrolled}` : ''}`;
		batch.error = {
			code: 'IDEMPOTENCY_IN_PROGRESS',
			message: batch.reasoning,
			suggestion: resumable
				? `Send the same batch again shortly with the same idempotency key${unrolled ? `, and leave ${unrolled} in place until then` : ''}`
				: missingOnly(`the call that is running ${label}`, true),
			retryable: resumable,
			recovery: resumable ? { kind: 'retry', afterMs: 1000 } : { kind: 'external' },
			details: { ...details, meta: AFD_IDEMPOTENCY_KEY_META_KEY },
		};
		return batch;
	}
	// A repeat under a key whose rollback began would replay results that were undone (A13).
	const keySpent = undoStarted && keyed;
	// A rollback stops at the first one it reaches, so none of these was undone.
	const replayed = completed.filter(
		(entry, idx) => idx < failedIndex && isReplay(entry) && !skipReadOnly(idx)
	);
	// Undoing an entry left in place and repeating its key would replay it as a success (A13).
	const leftInPlace = keyed && notRolledBack.length > 0 && (!undoStarted || replayed.length > 0);
	// Under a new key nothing stops the failed entry from being applied twice.
	const uncertainCodes = keySpent || leftInPlace ? UNCERTAIN_UNDER_A_NEW_KEY : UNCERTAIN_CODES;
	const uncertainEntry = trigger !== undefined && uncertainCodes.includes(trigger.code);
	const outcomeNote = uncertainEntry ? ' (entry may still have taken effect)' : '';
	const unrolledNote = replayed.length
		? `; in effect from an earlier call: ${replayed.map((entry) => entry.id).join(', ')}`
		: keySpent
			? `; reconcile ${unrolled} first`
			: '';
	batch.reasoning =
		notRolledBack.length === 0
			? `Atomic batch failed at ${label}${outcomeNote}: rolled back ${rolledBack} prior command${rolledBack === 1 ? '' : 's'}`
			: `Atomic batch failed at ${label}${outcomeNote}: rolled back ${rolledBack} prior, ${notRolledBack.length} not rolled back (${unrolled})${unrolledNote}`;
	const checks = [
		...(uncertainEntry ? [`check whether ${label} took effect`] : []),
		...(notRolledBack.length > 0 ? [`reconcile entries not rolled back (${unrolled})`] : []),
	].join(' and ');
	const steps = checks.charAt(0).toUpperCase() + checks.slice(1);
	batch.error = {
		code: trigger?.code ?? 'COMMAND_EXECUTION_ERROR',
		message: batch.reasoning,
		suggestion: leftInPlace
			? missingOnly(label, uncertainEntry)
			: keySpent
				? steps
					? `${steps}, then send the batch again with a new idempotency key if nothing it did is still in effect`
					: `Resolve the failure in the result of ${label}, then send the batch again with a new idempotency key`
				: steps
					? `${steps} before retrying`
					: (trigger?.suggestion ?? 'Fix the failing command and retry the atomic batch'),
		retryable: !keySpent && !steps && (trigger?.retryable ?? false),
		details,
	};
	return batch;
}

/** What a caller does about a keyed batch whose entries stay in place (A13, A14). */
function missingOnly(label: string, wait: boolean): string {
	return `${wait ? `Wait for ${label} to end, then check` : 'Check'} which entries are in effect, and send only the missing ones with a new idempotency key`;
}
