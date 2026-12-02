/**
 * The call scope: who is calling a command, as the command layer sees it.
 *
 * A host that authenticates callers (the hosted service, from the caller's API key) turns the
 * caller into a call scope and puts it on `CommandContext.scope`. The registry reads it here,
 * before input validation and before the handler, so every surface that runs commands through the
 * registry (the HTTP routes, a command route, MCP, the CLI) gets the same rule. This is the one
 * place a caller's identity is read; node-bound enforcement (phase B2 of the hosted plan) builds on
 * the same scope.
 *
 * A command that declares `access: 'root'` fails closed: a context without a scope is refused it,
 * so a host that forgets to identify its callers cannot run it. An in-process host that holds the
 * database itself (the Violet CLI on its own SQLite file) passes `LOCAL_ROOT_SCOPE` explicitly;
 * such a caller is already past every key. Commands without `access` run as they always have.
 */

import { z } from 'zod';
import type { CommandResult } from '../types/command-result.js';

/** The scope that grants everything; only the root key holds it. */
export const ROOT_SCOPE = '*';

export const CallScopeSchema = z.object({
	/** The id of the caller's key. */
	key: z.string().min(1),
	/** The node the key is bound to; null or absent for an unbound key. */
	node: z.string().min(1).nullable().optional(),
	/** The key's scopes, as stored. */
	scopes: z.array(z.string()),
});

/** Who is calling: the caller's key id, the node it is bound to (if any) and its scopes. */
export type CallScope = z.infer<typeof CallScopeSchema>;

/**
 * The scope of an in-process host that holds the database itself, such as the Violet CLI on its
 * own file. It is the root key. Never derive it from a network request.
 */
export const LOCAL_ROOT_SCOPE: CallScope = Object.freeze({
	key: 'local',
	node: null,
	scopes: [ROOT_SCOPE],
});

/**
 * Read a call scope from an untrusted value (a scenario step's `scope`, a request body). Returns
 * null when the value is not a call scope; callers must then refuse the call, not run it unscoped.
 */
export function parseCallScope(value: unknown): CallScope | null {
	const parsed = CallScopeSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/** The root key: unbound and holding the `*` scope. */
export function isRootScope(scope: CallScope): boolean {
	return (
		(scope.node === null || scope.node === undefined) &&
		Array.isArray(scope.scopes) &&
		scope.scopes.includes(ROOT_SCOPE)
	);
}

/**
 * Whether a key's scopes cover `required`: `*` covers everything, the scope itself covers it, and
 * the broad `read` and `write` cover every `<resource>:read` and `<resource>:write` scope.
 */
export function scopesAllow(scopes: readonly string[], required: string): boolean {
	if (!Array.isArray(scopes)) return false;
	if (scopes.includes(ROOT_SCOPE) || scopes.includes(required)) return true;
	const action = required.split(':').at(-1);
	return (action === 'read' || action === 'write') && scopes.includes(action);
}

/** Who may call a command. Absent means any caller the host lets in. */
export type CommandAccess = 'root';

/**
 * The refusal for a caller the command's `access` does not admit, or null to run the command.
 * Checked before the input is validated or any record is looked up, so the answer says nothing
 * about the store. A root-only command with no scope is refused: the host did not say who called.
 */
export function checkCommandAccess(
	command: { name: string; access?: CommandAccess },
	scope: CallScope | undefined,
): CommandResult<never> | null {
	if (command.access !== 'root') return null;
	// A missing or malformed scope is refused, never read as the root key
	const parsed = scope === undefined ? null : parseCallScope(scope);
	if (parsed && isRootScope(parsed)) return null;
	return {
		success: false,
		error: {
			// The shared catalog's code (spec/authorization.md, M6), written out so an older
			// @lushly-dev/afd-core without the constant still sends it
			code: 'INSUFFICIENT_SCOPE',
			message: `${command.name} needs the root key, the unbound key with the '${ROOT_SCOPE}' scope; ${scope === undefined ? 'this host did not say who is calling' : `this key is ${describeScope(parsed)}`}`,
			suggestion:
				scope === undefined
					? 'Run it with the Violet CLI on its own database, or on the hosted service with the deployment root key'
					: 'Ask whoever holds the deployment root key to make, list or revoke keys; no other key can',
			retryable: false,
			details: { scopes: [ROOT_SCOPE], bound: parsed?.node ?? null },
		},
	};
}

function describeScope(scope: CallScope | null): string {
	if (!scope) return 'not a valid call scope';
	const scopes = scope.scopes.length > 0 ? scope.scopes.join(', ') : 'no scopes';
	return scope.node ? `bound to node '${scope.node}' with ${scopes}` : `unbound with ${scopes}`;
}
