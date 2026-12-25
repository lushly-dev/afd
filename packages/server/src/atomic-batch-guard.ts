/**
 * @fileoverview The guard of an atomic batch's idempotency key (`spec/atomic-batch.md`, A13): one
 * record per caller and key, in the idempotency step's store, that refuses a repeat of a batch
 * whose rollback began.
 *
 * Imported only by `atomic-batch-node.ts`, so `/direct` never bundles it.
 */

import type { CommandContext, CommandError } from '@lushly-dev/afd-core';
import { AFD_IDEMPOTENCY_KEY_META_KEY } from '@lushly-dev/afd-core';
import type { AtomicBatchReservation } from '@lushly-dev/afd-core/internal/bare-batch';
import { resolveIdempotencyKey } from '@lushly-dev/afd-core/internal/idempotency';
import { type AtomicGuard, hostState, withHostState } from './host-state.js';
import {
	cancelledBeforeStartError,
	type IdempotencyStep,
	type ScopedIdempotencyCall,
} from './idempotency-step.js';

/** The command name the guard is kept under, which no command can take. */
const GUARD_COMMAND = 'afd-batch';

/**
 * The digest of every guard. It covers no entry on purpose: a spent key refuses every atomic
 * batch the caller sends under it, because its entries' records stay under the same key.
 */
const GUARD_DIGEST = 'atomic';

/** What a repeat of a batch whose rollback began gets (A13). */
export function rolledBackKeyError(): CommandError {
	return {
		code: 'IDEMPOTENCY_KEY_REUSED',
		message: 'An earlier atomic batch with this idempotency key started to roll back',
		suggestion:
			'Nothing ran. Resolve what the earlier batch reported, then send the batch with a new idempotency key.',
		retryable: false,
		recovery: { kind: 'stop' },
		details: { meta: AFD_IDEMPOTENCY_KEY_META_KEY, reason: 'rolled-back' },
	};
}

/**
 * Reserve the key of an atomic batch for its caller (A13). Answers `undefined`, for a batch that
 * runs without a guard, when it carries no valid key, runs as an MCP task (S11), or comes from a
 * caller the host cannot identify (S3).
 *
 * The caller is the one `context` names before any middleware runs, and middleware may still name
 * another. So the first call to get past middleware decides whether this was the caller's batch: if
 * it was, a repeat is refused there, before that call's handler. If it was not, the record says
 * nothing about this batch, so nobody is refused and a key it reserved is released.
 *
 * @param context - the context the batch's calls run with
 * @param caller - `context` with the host's defaults applied, as each call sees it
 */
export async function reserveAtomicBatch(
	step: IdempotencyStep,
	context: CommandContext,
	caller: CommandContext,
	timeoutMs: number | undefined,
	reportError: (error: unknown) => void
): Promise<AtomicBatchReservation | undefined> {
	const key = resolveIdempotencyKey(context);
	if (key.kind !== 'key' || hostState(context).taskRun === true) return undefined;
	const decided = step.principal(caller);
	if (decided.kind !== 'ok') return undefined;

	const startedAt = step.clock.now();
	const call: ScopedIdempotencyCall = {
		scope: step.scope(decided.principal, GUARD_COMMAND, `${key.key}:atomic`),
		digest: GUARD_DIGEST,
		startedAt,
		deadline: timeoutMs === undefined ? undefined : startedAt + timeoutMs,
		// The batch's own records are made after this one and live for `ttlMs`, so twice that
		// outlives them all for as long as the batch runs for less than `ttlMs` (S8).
		ttlMs: 2 * step.options.ttlMs,
	};
	const begun = await step.begin(call);
	if (begun.kind === 'answer' && begun.storeFailure) reportError(begun.storeFailure.error);

	const reserved = begun.kind !== 'answer';
	let reservation = begun.kind === 'answer' ? undefined : begun.reservation;
	const answer = begun.kind === 'answer' ? (begun.result.error ?? rolledBackKeyError()) : undefined;
	/** Whether the batch is the caller's the key was reserved for: `undefined` until a call shows it. */
	let own: boolean | undefined;
	const settle = async (spent: boolean): Promise<void> => {
		if (reservation === undefined) return;
		try {
			// Where no call got past middleware, no handler ran and nothing says whose batch this was.
			if (spent && own) {
				await step.options.store.complete(call.scope, reservation, {
					kind: 'result',
					result: { success: false, error: rolledBackKeyError() },
				});
			} else {
				await step.release(call, reservation);
			}
			reservation = undefined;
		} catch (storeError) {
			// The guard stays unsettled, which refuses a repeat too (S7).
			reportError(storeError);
		}
	};
	const refusal = () => (own ? answer : undefined);
	const atomicGuard: AtomicGuard = async (callContext, commandName) => {
		if (own === undefined) {
			const actual = step.principal(callContext);
			own = actual.kind === 'ok' && actual.principal === decided.principal;
			if (!own) await settle(false);
		}
		return (
			refusal() ??
			(callContext.signal?.aborted ? cancelledBeforeStartError(commandName) : undefined)
		);
	};
	const held = () => reserved && own === true;
	return { context: withHostState(context, { atomicGuard }), refusal, settle, held };
}
