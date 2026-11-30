/** Operations as the engine gives them, and a held call's answer, for the tests of F7c's changes when calls overlap. */

import type { OperationData } from '../src/changes.js';
import { type deferred, ok } from './scripted.js';

/** An operation's result, as a change or `mail-operation-show` gives it. */
export const op = (
	operation: number,
	state: string,
	extra: Partial<OperationData> = {}
): OperationData => ({
	operation,
	command: 'mail-archive',
	state,
	asked: {},
	messages: 2,
	changed: state === 'done' ? 2 : 0,
	unchanged: 0,
	missing: 0,
	waiting: state === 'done' ? 0 : 2,
	undoOf: null,
	undoneBy: null,
	...extra,
});

/** A proposal's `mail-operation-show`, with its preview's digest. */
export const proposal = (operation: number, digest: string) =>
	ok({ ...op(operation, 'proposed'), preview: { digest, approvable: true } });

/** Answers the one call of `name` that waits. */
export function answer(held: ReturnType<typeof deferred>, name: string, result: unknown) {
	const [call] = held.waiting(name);
	if (!call) throw new Error(`no ${name} waits`);
	call.answer(result as never);
}
