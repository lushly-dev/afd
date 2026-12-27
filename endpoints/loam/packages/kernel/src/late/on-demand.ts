/**
 * @fileoverview One part of the shell's commands, loaded when it is first needed: the one place a call waits for it.
 * Anything can happen while a call waits, so each is checked again once the wait is over, and the wait has an end.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import type { KernelFieldContext } from '../context-fields.js';
import { sameScope } from '../documents/document-types.js';
import { kernelFailure, type LoamKernelErrorCode } from '../errors.js';
import { CALL_MARK } from '../scope/runtime.js';
import type { OnDemand } from '../settings/confirmation-deps.js';
import type { LateCommandDeps } from './index.js';

/**
 * How long a call waits for a part; one that comes later serves the calls after it. A hidden tab's timers are late, and
 * a part that comes before one is used: the person gets what they asked for, and each check is made then all the same.
 */
export const PART_WAIT_MS = 10_000;

export function onDemand<T>(
	{ overlays, scope, disposed }: Pick<LateCommandDeps, 'overlays' | 'scope' | 'disposed'>,
	load: () => Promise<T>
): OnDemand<T> {
	let made: T | undefined;
	let loading: Promise<void> | undefined;
	/** Lets go of everybody who waits now, in the order they came. */
	let release: (() => void) | undefined;
	const begin = (): Promise<void> => {
		if (made !== undefined) return Promise.resolve();
		loading ??= new Promise<void>((resolve) => {
			// Its own wait alone: one that ended is not this load's to end again.
			const end = () => {
				if (release !== end) return;
				clearTimeout(timer);
				release = undefined;
				loading = undefined;
				resolve();
			};
			release = end;
			const timer = setTimeout(end, PART_WAIT_MS);
			load().then((part) => {
				made ??= part;
				// Whoever waits, for this load or for a later one that has not come.
				release?.();
			}, end);
		});
		return loading;
	};
	return {
		get made() {
			return made;
		},
		get loading() {
			return loading !== undefined;
		},
		begin: () => void begin(),
		async wait(context, opens) {
			const people = overlays.people();
			const active = scope.active();
			await begin();
			const refused = (code: LoamKernelErrorCode, message: string, suggestion: string) => {
				// The page decided it, so a replay answers it from its record.
				(context as CommandContext & KernelFieldContext).replay = 'recorded';
				return kernelFailure(code, message, suggestion);
			};
			if (disposed?.())
				return refused(
					'KERNEL_DISPOSED',
					'This workspace is closed',
					'Open it again, then try again'
				);
			if (context.signal?.aborted)
				return refused(
					'CALL_ABORTED',
					'The call was stopped while it waited, so nothing ran',
					'Run it again'
				);
			if (overlays.people() !== people)
				return refused(
					'SESSION_CHANGED',
					'The person changed while this waited, so nothing ran',
					'Ask again if the new person should run it'
				);
			const follows = (context as { [CALL_MARK]?: string })[CALL_MARK] === 'active';
			if (opens && follows && !sameScope(scope.active(), active))
				return refused(
					'SCOPE_MISMATCH',
					'You went to another project while this waited, so nothing opened',
					'Run it again where you want it'
				);
			return undefined;
		},
	};
}
