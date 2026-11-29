/**
 * @fileoverview Keeping a call off its recording parents' tapes, for the journal and the engine.
 *
 * Its own module, so the execution engine runs a call to a command declaring `secret` off tape
 * (`spec/journal.md`, #3093) without bundling the journal middleware.
 */

import type {
	Clock,
	CommandContext,
	CommandResult,
	JournalTape,
	RandomSource,
} from '@lushly-dev/afd-core';
import { dispatchSource, hasDispatchViews, runWithSources } from './journal-view.js';

/** On a recording clock: the clock it wraps, for timing that must stay off the tape. */
// Registered, so the recording layers of separately installed copies of afd-server recognise
// each other's and a tape walk crosses them.
export const UNTAPED = Symbol.for('dev.afd/journal-untaped');

/** On a recording clock and random source: the tape they write to. */
export const TAPE = Symbol.for('dev.afd/journal-tape');

/** On a recording clock and random source: the engine's opaque token for the call it records. */
export const DISPATCH = Symbol.for('dev.afd/journal-dispatch');

/**
 * On a tape (not enumerable): how many off-tape calls below its recorder are running. While any
 * is, a read through the recorder may be one made for that call by work its recorded call started
 * before it (a worker, a queue), which a nested call's own context cannot reach: it is not kept.
 */
const OFF_TAPE_RUNNING = Symbol.for('dev.afd/journal-off-tape-running');

interface ScopeStore {
	getStore(): Scope | undefined;
	run<T>(scope: Scope, callback: () => T): T;
}

/**
 * The secret scope each off-tape call opens, where the runtime has `AsyncLocalStorage`: one per
 * process, under a registered symbol, so separately installed copies of this package share it.
 */
const scopes = ((): ScopeStore | undefined => {
	try {
		const host = globalThis as {
			[key: symbol]: ScopeStore | undefined;
			process?: { getBuiltinModule?: (id: string) => unknown };
		};
		const key = Symbol.for('dev.afd/journal-secret-scope');
		const hooks = host.process?.getBuiltinModule?.('node:async_hooks') as
			| { AsyncLocalStorage?: new () => ScopeStore }
			| undefined;
		if (!host[key] && hooks?.AsyncLocalStorage) host[key] = new hooks.AsyncLocalStorage();
		return host[key];
	} catch {
		return undefined;
	}
})();

/**
 * The secret scope the current code runs in: the innermost off-tape call's, else `undefined`.
 * A recorder keeps a read only in the scope its call started in or one enclosing it, so a read
 * taken inside a secret call nested below it reaches its tape through no source (a host's own
 * wrapping a recording one included), and neither does one its handler takes after a deadline
 * ended the call (#3093). A callback that loses the async-local store (a native pool) reads as
 * outside every secret call, as a thread without context variables does in Python.
 */
export function secretScope(): Scope | undefined {
	return scopes?.getStore();
}

/** A secret scope: the scope it opened in. */
interface Scope {
	parent?: Scope;
}

/**
 * Whether a recorder that started in `scope` may keep a read on `tape` now: no off-tape call runs
 * below it, and the read is taken in its scope or one enclosing it (work started outside every
 * secret call), never in a secret scope opened inside it.
 */
export function keeps(tape: JournalTape, scope: Scope | undefined): boolean {
	if ((tape as { [OFF_TAPE_RUNNING]?: number })[OFF_TAPE_RUNNING]) return false;
	const current = secretScope();
	for (let at = scope; ; at = at.parent) {
		if (at === current) return true;
		if (!at) return false;
	}
}

interface Layer {
	[TAPE]?: JournalTape;
	[UNTAPED]?: unknown;
	[DISPATCH]?: object;
}

/** The clock under any recording wrappers, so a journal's own timing lands on no tape. */
export function untaped(clock: Clock): Clock {
	let current: Clock & { [UNTAPED]?: Clock } = clock;
	while (current[UNTAPED]) current = current[UNTAPED];
	return current;
}

/** The random source under any recording wrappers. */
export function untapedRandom(random: RandomSource): RandomSource {
	let current: RandomSource & { [UNTAPED]?: RandomSource } = random;
	while (current[UNTAPED]) current = current[UNTAPED];
	return current;
}

/** Whether `source` has a recording layer, and every one records `dispatch`. */
function recordsOnly(source: unknown, dispatch: object): boolean {
	let found = false;
	for (let layer = source as Layer | undefined; layer?.[TAPE]; layer = layer[UNTAPED] as Layer) {
		if (layer[DISPATCH] !== dispatch) return false;
		found = true;
	}
	return found;
}

/**
 * Run `next` off every tape: a call the journal leaves unrecorded because it may carry a secret
 * reads the clock and random source a recording parent wrapped, which would put the values that
 * built the secret on the parent's tape. Each recording layer's tape is marked `truncated`
 * instead, so its replay says it cannot restore every value. It runs in a new secret scope
 * ({@link secretScope}), so a read that still reaches a parent's recorder, through a source a host
 * wraps around a recording one, is refused there; without `AsyncLocalStorage` (a browser) such a
 * wrapper hides the recorder, so keep the journal's own sources on the context there.
 *
 * `dispatch` is the engine's token for the call: when every recorder around it records that very
 * call (another journal in its chain, after the call went off its parents' tapes), those reads
 * are the call's own, for `redact` to drop, and its tape is left whole (#3093).
 */
export async function offTape(
	context: CommandContext,
	next: () => Promise<CommandResult>,
	dispatch?: object
): Promise<CommandResult> {
	// The sources this dispatch reads, never another call's on the same context (#2890).
	const clock = dispatchSource(context, 'clock');
	const random = dispatchSource(context, 'random');
	if (dispatch && recordsOnly(clock, dispatch) && recordsOnly(random, dispatch)) return next();
	// Every recording layer's tape, not only the nearest: an outer journal around the parent loses
	// these reads too, so its replay must also say it cannot restore every value.
	const tapes: JournalTape[] = [];
	for (const source of [clock, random]) {
		for (let layer = source as Layer | undefined; layer; layer = layer[UNTAPED] as Layer) {
			const tape = layer[TAPE];
			if (tape && !tapes.includes(tape)) tapes.push(tape);
		}
	}
	const running = (step: number) => {
		for (const tape of tapes) {
			const counted = tape as { [OFF_TAPE_RUNNING]?: number };
			Object.defineProperty(tape, OFF_TAPE_RUNNING, {
				configurable: true,
				value: (counted[OFF_TAPE_RUNNING] ?? 0) + step,
			});
		}
	};
	const run = async () => {
		// Even with no tape around it: the call then keeps its own scope for its whole length, so a
		// read it makes is never taken for its parent's once a sibling off-tape call ends (#2890).
		if (tapes.length === 0 && !hasDispatchViews) return next();
		running(1);
		try {
			return await runWithSources(
				context,
				{
					...(clock ? { clock: untaped(clock) } : {}),
					...(random ? { random: untapedRandom(random) } : {}),
				},
				next,
				// With no tape around it, the scope only guards siblings: never swap a source for it.
				{ offTape: true, optional: tapes.length === 0 }
			);
		} finally {
			running(-1);
		}
	};
	for (const tape of tapes) tape.truncated = true;
	return scopes ? scopes.run({ parent: secretScope() }, run) : run();
}
