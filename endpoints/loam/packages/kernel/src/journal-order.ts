/**
 * @fileoverview The journal's order for reads and writes (#1936, #2117; phase 4's R5). The journal appends calls in
 * the order they finish, which a replay runs them in.
 *
 * The order follows what each read saw, across both app stores (`apps/store.ts`) and the kernel's own records
 * (confirmations, documents, projects):
 *
 * - **Read-after-write (RAW):** a top-level journaled read that reads a resource after a pending write to it was
 *   issued waits, after its handler, for that write's journal entry (or its end, with none) before its own journal
 *   turn. A nested write counts as its top-level call's, and so does a nested read (#2727).
 * - **Write-after-read (WAR, #2117, #1045):** a top-level journaled write issued while a read that already read the
 *   same resource has not yet been journaled waits for that read's entry before its own journal turn, so a read that
 *   saw the pre-write state never lands after the write in the journal.
 * - **Write-after-write (WAW, #1045):** a top-level journaled write issued while an earlier write to the same resource
 *   is still pending waits for that earlier write's entry, so concurrent writes journal in store order.
 * - **Cycle freedom (#2117, #1045):** every dependency edge (`waitsOn`) and every execution wait (`origin` / `parent`
 *   children, such as `palette-run` or `notification-act` awaiting its run) forms a single wait-for graph; an edge is
 *   added only when it creates no cycle (`reaches`). Internal kernel calls (boot, instance refresh, provider hook)
 *   never wait, while `palette-run`'s run, confirmed runs and the copilot's calls do (except on their own awaiting
 *   ancestor).
 * - **Hosted MCP calls (#2117):** `track`, placed right before the journal middleware, begins and ends calls that
 *   enter the chain outside `execute` (such as `createMcpHandler` on the hosted server).
 * - **Abort:** an aborted call that wrote nothing stops waiting when its signal aborts, and cleans up its listener. One
 *   that wrote, or was refused for what it read, keeps its place whoever still listens: a replay that ran it early would
 *   write in another order, or not refuse it (#5769).
 * Private to the kernel.
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import type { JournalFilterContext } from './journal-redact.js';

/**
 * Set by `replayKernel` alone, on an entry it answers from its record whose call the enforcement gate decided (its
 * `autonomy` field; #1936): the call runs the kernel's chain, its gates among them, and the handler alone is answered
 * from the record, so what the gates did live (a confirmation raised, a count, a suggestion) is done again. A symbol, so
 * no input or `_meta` carries it.
 */
export const RECORDED_ANSWER = Symbol('dev.loam/recorded-answer');

/**
 * In a replay, a nested call run again rather than answered from its record, a notice's action (#2119): under its
 * recorded trace ID, so its own nested calls find their entries, on its context (its entry's tape), and told its result.
 */
export interface NestedRerunV1 {
	rerun: { traceId: string; context: CommandContext; done(result: CommandResult): void };
}

/** What {@link RECORDED_ANSWER} holds: the entry's result, and whether the handler was reached and answered with it. */
export interface RecordedAnswerV1 {
	result: CommandResult;
	answered: boolean;
}

/**
 * In a replay, the enforcement gate's decision as the entry journaled it (`autonomy`), which the gate takes in place of
 * resolving it again: a policy changed while the call ran, journaled before it, does not change it (#1936). By
 * `Symbol.for`, as `copilot/enforce.ts` imports nothing of this module; set only here, and only in a replay.
 */
export const RECORDED_AUTONOMY = Symbol.for('dev.loam/recorded-autonomy');

/** In a replay, the taint sources the gate read for the call as its entry journaled them (`taint`; #2118). */
export const RECORDED_TAINT = Symbol.for('dev.loam/recorded-taint');

interface Call {
	traceId: string;
	/** The outer call's trace ID, for a nested call. */
	parent?: string | undefined;
	/** The outer call that started and awaits this top-level run (`palette-run`, `notification-act`). */
	origin?: string | undefined;
	mutation: boolean;
	/** A top-level call: no `parent`. */
	top: boolean;
	/** Whether the journal records this command; an unjournaled call neither waits nor is waited on. */
	journaled: boolean;
	/** True for kernel-internal boot/instance/hook calls that a write's chain may await; never waits. */
	internal: boolean;
	/** A call a replay answers from its record: its nested calls' reads order nothing (#2727). */
	recorded: boolean;
	/** Settles once its entry is appended, or it ended with none. Created lazily when needed. */
	appended?: Promise<void>;
	release?: () => void;
	done: boolean;
	/** Resources this call wrote to while its entry is pending. */
	readonly wrote: Set<string>;
	/** Resources this read read from while its entry is pending. */
	readonly readFrom: Set<string>;
	/** Calls whose entries this call waits for before journaling its own. */
	readonly waitsOn: Set<Call>;
	/** Active nested or `origin` calls that this call awaits in execution (implicit wait edges). */
	readonly children: Set<Call>;
	/** Refused for what it read: it keeps its place as a write does. */
	refused?: boolean;
}

/** What a store or kernel record tells the order of one call's operations. */
export interface StoreOrderV1 {
	/**
	 * A read is issued. `refused`: the call, a write too, is refused for what it read. Its entry goes after the writes
	 * it saw and before later ones, whoever still listens, and holds up no reader, since it wrote nothing (#5769).
	 */
	read(refused?: boolean): void;
	/**
	 * A top-level call passed an access or gate check on `resource` (mutation or query, never a nested call): a later
	 * write to `resource` waits for this call's journal entry (WAR), and a pending write already issued makes this call
	 * wait (RAW), so the journal preserves the check outcome (#6164).
	 */
	checked?(): void;
	/** A write (a put or a delete) is issued. */
	wrote(): void;
}

export interface JournalOrder {
	/**
	 * A call starts, before its registry runs it: a mutation or not, by its fields (`parent` makes it nested; `origin`
	 * links a top-level run to the outer call awaiting it), whether it is kernel-internal (boot, instance refresh,
	 * provider hook), and optionally its command name (so `journaled` is known before `turn`).
	 */
	begin(
		traceId: string,
		mutation: boolean,
		fields: { parent?: unknown; origin?: unknown },
		internal: unknown,
		command?: string,
		context?: JournalFilterContext
	): void;
	/** The sink accepted its entry. */
	appended(traceId: string | undefined): void;
	/** It returned, whether or not it was journaled: nothing waits for it after this. */
	end(traceId: string): void;
	/**
	 * A call suspended waiting for human input (such as a slot confirmation): drop its pre-wait reads so concurrent
	 * writes made while it waits never deadlock on WAR (#2117). `decided`: a call the enforcement gate let through
	 * instead, which waits for no write read so far either: a replay takes from its entry that it was let through (#5769).
	 */
	suspend(traceId: string, decided?: boolean): void;
	/** What a call's operations on `resource` (an app store or kernel record table) tell the order. */
	store(traceId: string, resource: string): StoreOrderV1;
	/**
	 * Right outside the journal: begins and ends calls that enter the chain without `execute` (hosted MCP calls, #2117).
	 */
	readonly track: CommandMiddleware;
	/**
	 * The chain's last middleware, around the handler alone: in a replay, the record's answer in place of the handler for
	 * a call marked {@link RECORDED_ANSWER}.
	 */
	readonly handler: CommandMiddleware;
	/**
	 * Right inside the journal: waits here for every write it saw and every earlier read of a resource it wrote. It also
	 * clears `autonomy` and `taint`, fields only the enforcement gate sets, before anything else in the chain reads the
	 * context; in a replay they are handed to the gate as {@link RECORDED_AUTONOMY} and {@link RECORDED_TAINT}.
	 */
	readonly turn: CommandMiddleware;
}

export function createJournalOrder(
	journaled: (command: string, context?: JournalFilterContext) => boolean,
	replaying: () => boolean,
	isMutation: (command: string) => boolean = () => false,
	recorded: (command: string) => boolean = () => false
): JournalOrder {
	/** The calls that have not ended, few enough at any time to look through for who read or wrote a resource. */
	const calls = new Map<string, Call>();

	const ensureLatch = (call: Call): Promise<void> | undefined => {
		if (call.done) return undefined;
		if (!call.appended) {
			call.appended = new Promise<void>((resolve) => {
				call.release = resolve;
			});
		}
		return call.appended;
	};

	const rootOf = (traceId: string): Call | undefined => {
		let call = calls.get(traceId);
		for (let depth = 0; call?.parent !== undefined && depth < 16; depth++)
			call = calls.get(call.parent);
		return call;
	};

	/** True when `from` can reach `target` via explicit `waitsOn` or implicit execution `children` edges. */
	const reaches = (from: Call, target: Call): boolean => {
		const seen = new Set<Call>();
		const stack: Call[] = [from];
		while (stack.length > 0) {
			const cur = stack.pop() as Call;
			if (cur === target) return true;
			if (seen.has(cur)) continue;
			seen.add(cur);
			for (const next of cur.waitsOn) if (!next.done) stack.push(next);
			for (const child of cur.children) if (!child.done) stack.push(child);
		}
		return false;
	};

	const addWait = (waiter: Call, dep: Call): void => {
		if (waiter === dep || waiter.done || dep.done) return;
		if (!waiter.journaled || !dep.journaled || waiter.internal) return;
		if (reaches(dep, waiter)) return;
		if (!ensureLatch(dep)) return;
		waiter.waitsOn.add(dep);
	};

	const release = (call: Call | undefined) => {
		if (!call || call.done) return;
		call.done = true;
		// Whoever still holds this one, a call that read what it wrote, holds none of those before it.
		call.waitsOn.clear();
		call.release?.();
	};

	const waitFor = async (call: Call | undefined, context: CommandContext): Promise<void> => {
		const pending = [...(call?.waitsOn ?? [])].flatMap((dep) => ensureLatch(dep) ?? []);
		const signal = call?.refused || call?.wrote.size ? undefined : context.signal;
		if (pending.length === 0 || signal?.aborted) return;
		let stop = (): void => {};
		const aborted = new Promise<void>((resolve) => {
			stop = resolve;
		});
		signal?.addEventListener('abort', stop, { once: true });
		await Promise.race([Promise.all(pending), aborted]);
		signal?.removeEventListener('abort', stop);
	};
	/** A call waits for a person: its pre-wait reads are dropped, and every edge on its entry (#2117). */
	const suspended = (call: Call): void => {
		call.readFrom.clear();
		// Without a stale WAR edge on this suspended read, a post-resume re-read can still wait on that writer (#2117).
		for (const other of calls.values()) other.waitsOn.delete(call);
		call.release?.();
		delete call.appended;
	};

	const begin: JournalOrder['begin'] = (traceId, mutation, fields, internal, command, context) => {
		const parent = typeof fields.parent === 'string' ? fields.parent : undefined;
		const origin =
			typeof fields.origin === 'string' && fields.origin !== '' ? fields.origin : undefined;
		const top = parent === undefined;
		const call: Call = {
			traceId,
			mutation,
			top,
			journaled: command === undefined ? true : journaled(command, context),
			internal: Boolean(internal),
			recorded: command !== undefined && recorded(command),
			done: false,
			wrote: new Set(),
			readFrom: new Set(),
			waitsOn: new Set(),
			children: new Set(),
			parent,
			origin,
		};
		calls.set(traceId, call);
		const ownerId = parent ?? origin;
		if (ownerId !== undefined) {
			const owner = calls.get(ownerId);
			if (owner && !owner.done) owner.children.add(call);
		}
	};

	const end: JournalOrder['end'] = (traceId) => {
		const call = calls.get(traceId);
		if (!call) return;
		release(call);
		const ownerId = call.parent ?? call.origin;
		if (ownerId !== undefined) calls.get(ownerId)?.children.delete(call);
		calls.delete(traceId);
	};

	return {
		begin,
		appended(traceId) {
			if (traceId !== undefined) release(calls.get(traceId));
		},
		end,
		suspend(traceId, decided) {
			const call = calls.get(traceId);
			if (!call || call.done) return;
			suspended(call);
			if (decided) call.waitsOn.clear();
			// A nested call's reads are its top-level call's (#2727), which awaits it: they are dropped with it, so a
			// write made while the person answers is not held on the root's entry.
			const root = rootOf(traceId);
			// A root with a write of its own keeps its entry's edges: what waits on that write still waits.
			// Nor is it on that of one refused for what it read, a mutation too (#5769).
			if (
				root &&
				root !== call &&
				!root.done &&
				(!root.mutation || root.refused) &&
				!root.wrote.size
			)
				suspended(root);
		},
		store(traceId, resource) {
			return {
				wrote() {
					// A nested write is its top-level call's, whose entry follows it: a notice's action under its act (#1936).
					const call = rootOf(traceId);
					if (!call || call.done || !call.journaled) return;
					// WAR (#2117, #1045): any active read that already read `resource` must journal before this write.
					// WAW (#1045): so must any earlier pending write to it.
					for (const before of calls.values())
						if (before.readFrom.has(resource) || before.wrote.has(resource)) addWait(call, before);
					ensureLatch(call);
					call.wrote.add(resource);
				},
				read(refused) {
					// A nested read is its top-level call's, as a nested write is: `document-export`'s type export (#2727).
					// Under a mutation it adds nothing, so a mutation's own nested read never waits on its own write. Nor under
					// a call a replay answers from its record, as `project-summary-get`, whose place in the journal changes no
					// replay: a write after it never waits on its summaries' deadline.
					const call = rootOf(traceId);
					if (
						!call ||
						call.done ||
						(call.mutation && !refused) ||
						(call.recorded && call.traceId !== traceId) ||
						!call.top ||
						!call.journaled ||
						call.internal
					)
						return;
					if (refused) call.refused = true;
					for (const write of calls.values()) if (write.wrote.has(resource)) addWait(call, write);
					call.readFrom.add(resource);
				},
				checked() {
					const call = calls.get(traceId);
					if (!call || call.done || !call.top || !call.journaled || call.internal || call.recorded)
						return;
					for (const write of calls.values()) if (write.wrote.has(resource)) addWait(call, write);
					call.readFrom.add(resource);
				},
			};
		},
		track: async (name, _input, context, next) => {
			const traceId = typeof context.traceId === 'string' ? context.traceId : undefined;
			if (traceId === undefined || calls.has(traceId)) return next();
			begin(
				traceId,
				isMutation(name),
				context as { parent?: unknown; origin?: unknown },
				false,
				name,
				context
			);
			try {
				return await next();
			} finally {
				end(traceId);
			}
		},
		handler: async (_name, _input, context, next) => {
			const recorded = (context as Record<symbol, unknown>)[RECORDED_ANSWER] as
				| RecordedAnswerV1
				| undefined;
			if (!recorded) return next();
			recorded.answered = true;
			return structuredClone(recorded.result);
		},
		turn: async (name, _input, context, next) => {
			const fields = context as Record<string | symbol, unknown>;
			const { autonomy, taint } = fields;
			for (const field of ['autonomy', 'taint', RECORDED_AUTONOMY, RECORDED_TAINT])
				delete fields[field];
			if (replaying()) {
				// Only top-level `agent` or hosted `mcp` calls (without caller or confirmation) can hold an
				// enforcement decision (`copilot/enforce.ts`); ignore forged `autonomy` on any other interface (#6164).
				if (
					autonomy !== undefined &&
					context.parent === undefined &&
					(context.interface === 'agent' || context.interface === 'mcp') &&
					fields.caller === undefined &&
					fields.confirmation === undefined
				) {
					fields[RECORDED_AUTONOMY] = autonomy;
				}
				fields[RECORDED_TAINT] = Array.isArray(taint) ? taint : [];
			}
			const call = typeof context.traceId === 'string' ? calls.get(context.traceId) : undefined;
			const waits = journaled(name, context);
			if (call) call.journaled = waits;
			try {
				return await next();
			} finally {
				if (waits) await waitFor(call, context);
			}
		},
	};
}
