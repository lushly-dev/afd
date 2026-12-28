/**
 * @fileoverview What only `replayKernel` (`testing.ts`) asks of a kernel it builds with `createKernelParts`: answers from
 * the journal in place of running a call, and the replay's own state. Split from `kernel.ts`, which re-exports it.
 */

import {
	type Actor,
	type CommandContext,
	type CommandResult,
	failure,
	type JournalEntry,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NestedRerunV1, RecordedGateV1 } from './journal-order.js';
import type { LateParts } from './late/index.js';
import type { AccessActorV1 } from './scope/access.js';
import type { ScopeV1, WorkspaceAppV1 } from './scope/records.js';
import type { ScopeRuntime } from './scope/runtime.js';

/** Finish a re-run nested call on an early return, forwarding `result` to `rerun.done` (#2325). */
export function finishRerun<T>(
	rerun: NestedRerunV1['rerun'] | undefined,
	result: CommandResult<T>
): CommandResult<T> {
	rerun?.done(result);
	return result;
}

/** Synthesize a failure result for `rerun.done` when `registry.execute` throws during replay (#2325). */
export function rerunFailure(thrown: unknown): CommandResult<never> {
	return failure({
		code: 'COMMAND_EXECUTION_ERROR',
		message: thrown instanceof Error ? thrown.message : String(thrown),
		suggestion: 'Inspect the error thrown during replay',
	});
}

/** What only `replayKernel` asks of a kernel. */
export interface KernelPartsInternals {
	/**
	 * A nested call's answer from the journal, in place of running it (7.6), given the palette's and the agent's
	 * commands, whose schema for `name` validates `input` as the registry will: the record is matched on the whole
	 * validated input (#859). Undefined runs it: a refusal before the middleware, as a name neither registry holds or
	 * an input the schema refuses, leaves no entry, and answers the same again. A recorded call (`replay: 'recorded'`) that passes
	 * validation then stops in the scope middleware as `REPLAY_NOT_RECORDED`, before its handler could reach a
	 * server, and the outer call is reported diverged (phase 2 specification, 10 and 12). A `rerun` runs it again (#2119).
	 */
	answerNested?(
		parent: string,
		name: string,
		input: unknown,
		commands: readonly AnyZodCommandDefinition[]
	): CommandResult | NestedRerunV1 | undefined;
	/** A nested call ran and reached the journal, so the record has no answer for what it did. */
	nestedUnrecorded?(parent: string, name: string): void;
	/** A replay: stage B's own journaled work is skipped, since the entries are what ran (10). */
	replaying?: boolean;
	/** What the enforcement gate decided and read for a call, as its entry holds them, for the gate to take (#1936). */
	recordedGate?: RecordedGateV1;
	/** A replay of a journal whose `workspace-deployment-apply` records a hosted host (phase 6's A5). */
	hostedReplay?: boolean;
	/**
	 * A `shell-open` entry's result for its trace ID, undefined for any other: what answers a replayed `mounted-ui` open's
	 * `mountedView` (its opt-in, origin, projects and fetch) in place of contacting the mounted server (phase 5's 9.3).
	 */
	recordedResult?(traceId: string | undefined): CommandResult | undefined;
	/**
	 * What the journal holds of the calls nested in one, in the order they were made (D263): each counts as made, and
	 * none is looked for among the commands, which may have gone since.
	 */
	recordedAnswers?(parent: string | undefined): CommandResult[];
	/** The journal's actor for a trace ID, undefined for one it does not hold (10). */
	actorOf?(traceId: string | undefined): { actor?: Actor } | undefined;
	/** The replay's Mock set to the person a `session-settle` entry records (phase 3 specification, 4.4). */
	drive?(person: string | null): void;
	/** At a reload, the replay's Mock set to the person the page's first settle names (4.4). */
	startPage?(): void;
	/**
	 * Set by `late/`'s bus when it is built for a replay (phase 5's 9.2), since the replay's own journal stays empty:
	 * decide the original entries' readers through `through` as the replay reaches them, then write them all.
	 */
	events?: {
		replayed(entries: readonly JournalEntry[], through: number): void;
		flush(): Promise<void>;
	};
	/** The late parts are installed: `testing-running.ts`'s `holdParts` takes from them what a replay sets below. */
	installed?(
		parts: LateParts,
		scope: Pick<ScopeRuntime, 'workspaceApps' | 'allows'>,
		/** The apps there are now: another set takes their place as apps come and go. */
		apps: () => { readonly owners: ReadonlyMap<string, unknown> }
	): void;
	/** Set by the kernel for replay: a confirmed run answered from record, with command and result (#1656). */
	recordedRun?(
		confirmation: string,
		command: string,
		result: CommandResult,
		origin?: string,
		preDispatchRefusal?: true
	): void;
	/** Set by the kernel for replay: a changed-preview confirmed run answered from record (#3581). */
	recordedReshow?(
		confirmation: string,
		fresh: string,
		command: string,
		previewCommand: string
	): void;
	/** Set by the kernel for replay: a suggestion's palette-run fill answered from record (#6163). */
	recordedSuggestion?(
		prompt: string,
		now: number,
		actor: Actor | undefined,
		command: string
	): Promise<void>;
	/** Set by the kernel for replay: rebuild taint and `copilot-outcome-labels` for a recorded confirmed run, or what a recorded call gave an app, (#3581). */
	recordTaint?(
		name: string,
		input: unknown,
		context: CommandContext,
		result: CommandResult
	): Promise<void>;
	/** Set by the kernel for replay: live scope reads and temporary `enabled` / experiment-gate restore (#6038, #6164). */
	replayScope?: {
		workspaceApps: {
			get(id: string): WorkspaceAppV1 | undefined;
			put(record: WorkspaceAppV1): void;
		};
		allows(actor: AccessActorV1, scope: ScopeV1): boolean;
		isAppCommand?(command: string): boolean;
		experimentGate?: {
			experimentOf(instance: string): string | undefined;
			hold(instance: string, keepReadOnly?: boolean): (() => void) | undefined;
		};
	};
}
