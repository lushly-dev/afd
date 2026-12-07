import { nanoid } from 'nanoid';
import type { CommandContext } from './registry.js';

/**
 * The clock and the ids a write stamps on its records, taken from the command
 * context so a host can inject them and a recorded run replays exactly (#1324).
 * Without them a write falls back to the wall clock and `nanoid`.
 */

/** nanoid's alphabet and default length, so injected ids look like the fallback's */
const ID_ALPHABET = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict';
const ID_LENGTH = 21;

/** The context's clock as an ISO 8601 timestamp, or the wall clock's */
export function contextNow(context: Pick<CommandContext, 'now'>): string {
	const millis = context.now ? context.now() : Date.now();
	return new Date(millis).toISOString();
}

/** The context's clock in epoch milliseconds, or the wall clock's */
export function contextMillis(context: Pick<CommandContext, 'now'>): number {
	return context.now ? context.now() : Date.now();
}

/**
 * A new record id: drawn from the context's random source when it has one, so the
 * same source gives the same ids, otherwise from `nanoid`.
 */
export function contextId(context: Pick<CommandContext, 'random'>, length = ID_LENGTH): string {
	// Bound, so a host class's random method keeps its receiver and private fields (#4459)
	const random = context.random?.bind(context);
	if (!random) return nanoid(length);
	let id = '';
	for (let i = 0; i < length; i++) {
		// Clamp, so a source that returns exactly 1 still picks a real character
		const index = Math.min(Math.floor(random() * ID_ALPHABET.length), ID_ALPHABET.length - 1);
		id += ID_ALPHABET[Math.max(index, 0)];
	}
	return id;
}

/**
 * What a token change is stamped with: ids and the time drawn from the context, in the order the
 * change records them, and its actor.
 */
export function mutationStamp(context: Pick<CommandContext, 'now' | 'random' | 'actor'>): {
	id: () => string;
	now: () => string;
	actor: string | null;
} {
	return {
		id: () => contextId(context),
		now: () => contextNow(context),
		actor: context.actor ?? null,
	};
}

/** Every `CommandContext` field, so `deriveContext` reads each one even when a host defines it as a getter */
const CONTEXT_FIELDS: Record<keyof CommandContext, true> = {
	db: true,
	actor: true,
	traceId: true,
	scope: true,
	keys: true,
	now: true,
	random: true,
	resolutionCache: true,
	boundScope: true,
};

/**
 * A copy of `context` with `overrides` applied. A spread copies only own enumerable properties, so
 * a host whose context defines `db`, `now` or another field as a class getter or method would lose
 * it (#4459); this reads every `CommandContext` field from the context itself, binding methods to
 * it, and keeps any other own fields the host added.
 * Internal to violet-afd: this module is not part of the package's exports.
 */
export function deriveContext(
	context: CommandContext,
	overrides: Partial<CommandContext>,
): CommandContext {
	const derived: Record<string, unknown> = { ...context };
	for (const key of Object.keys(CONTEXT_FIELDS) as (keyof CommandContext)[]) {
		const value: unknown = context[key];
		if (value === undefined) continue;
		// Only the clock and random source are methods; bind them so a class's private fields hold
		derived[key] =
			(key === 'now' || key === 'random') && typeof value === 'function'
				? value.bind(context)
				: value;
	}
	return Object.assign(derived, overrides) as CommandContext;
}
