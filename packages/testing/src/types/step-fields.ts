/**
 * @fileoverview The rules for a step's `actor` and `scope` (`spec/scenarios.md`), shared by the
 * YAML parser and `validateScenario` so both refuse the same values with the same message.
 */

import { isActorKind } from '@lushly-dev/afd-core';

const ACTOR_KEYS = ['kind', 'id', 'label', 'onBehalfOf'] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Names the keys of `obj` that are not `allowed`, or returns `undefined` when there are none. */
export function findUnknownKeys(
	obj: Record<string, unknown>,
	allowed: readonly string[],
	where: string
): string | undefined {
	const unknown = Object.keys(obj).filter((key) => !allowed.includes(key));
	if (unknown.length === 0) return undefined;
	const list = unknown.map((key) => `'${key}'`).join(', ');
	return `Unknown ${unknown.length === 1 ? 'field' : 'fields'} ${list} in ${where} (allowed: ${allowed.join(', ')})`;
}

/** What is wrong with a step's `actor`: an `ActorKind` or `{ kind, id?, label?, onBehalfOf? }`. */
export function findStepActorProblem(actor: unknown, stepNum: number): string | undefined {
	if (typeof actor === 'string') {
		return isActorKind(actor)
			? undefined
			: `Step ${stepNum} 'actor' must be a valid ActorKind ('human', 'agent', 'service', 'script', 'test') or an actor object`;
	}
	if (!isRecord(actor)) {
		return `Step ${stepNum} 'actor' must be an ActorKind string or an actor object`;
	}
	const unknownKeys = findUnknownKeys(actor, ACTOR_KEYS, `step ${stepNum} 'actor'`);
	if (unknownKeys) return unknownKeys;
	if (!isActorKind(actor.kind)) {
		return `Step ${stepNum} 'actor.kind' must be one of 'human', 'agent', 'service', 'script', 'test'`;
	}
	for (const field of ['id', 'label', 'onBehalfOf'] as const) {
		if (actor[field] !== undefined && typeof actor[field] !== 'string') {
			return `Step ${stepNum} 'actor.${field}' must be a string`;
		}
	}
	return undefined;
}

/** What is wrong with a step's `scope`: a non-empty string or a plain JSON object. */
export function findStepScopeProblem(scope: unknown, stepNum: number): string | undefined {
	const valid = typeof scope === 'string' ? scope.trim() !== '' : isRecord(scope);
	return valid ? undefined : `Step ${stepNum} 'scope' must be a non-empty string or an object`;
}
