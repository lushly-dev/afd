/**
 * A client wrapper that holds the next call of a command until the test answers it, so a test of V9 and a set made
 * anew under an id it has seen (#4453) decides the order in which a read and a command finish.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { MailClient } from '../src/reply.js';
import { settle } from './scripted.js';

export function holdingNext() {
	const armed = new Set<string>();
	const held = new Map<string, Array<(result: CommandResult<unknown>) => void>>();
	const wrap = (client: MailClient): MailClient => ({
		call<T>(name: string, input?: unknown) {
			if (!armed.delete(name)) return client.call<T>(name, input);
			return new Promise<CommandResult<T>>((resolve) => {
				const answer = (result: CommandResult<unknown>) => resolve(result as CommandResult<T>);
				held.set(name, [...(held.get(name) ?? []), answer]);
			});
		},
	});
	/** The next call of `name` is held. */
	const hold = (name: string) => armed.add(name);
	/** Answers the oldest held call of `name` with `result`, then lets V9 take it. */
	const answer = async (name: string, result: CommandResult<unknown>) => {
		const next = held.get(name)?.shift();
		if (!next) throw new Error(`no call of ${name} is held`);
		next(result);
		await settle();
	};
	return { wrap, hold, answer };
}
