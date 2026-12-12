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

import { API_KEY_SCOPES, ROOT_SCOPE, hasWriteScope } from '@lushly-dev/violet-core/keys';
import { z } from 'zod';
import type { CommandResult } from '../types/command-result.js';
import { canonicalCommandName } from './legacy-names.js';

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
 * The scope of a page's key (phase B3): the resolved values of the key's node and the nodes under it,
 * as the runtime reads them at `GET /api/v1/nodes/{id}/tokens`, and nothing else.
 */
export const THEME_READ_SCOPE = API_KEY_SCOPES.themeRead;

/**
 * Proposal approval and node protection scope (phase E2, #3633). Not covered by broad `write`, and
 * mutually exclusive with any write scope on non-root keys.
 */
export const CHANGES_APPROVE_SCOPE = API_KEY_SCOPES.changesApprove;

/** The scope that covers `violet-token-resolve` in full, lineage included. */
const TOKENS_READ_SCOPE = API_KEY_SCOPES.tokensRead;

/**
 * Narrow scopes a broader resource scope also covers. `theme:read` is the one read `tokens:read`
 * already grants, cut to the values, so a `tokens:read` key passes wherever `theme:read` is asked for.
 */
const COVERED_BY: Readonly<Record<string, readonly string[]>> = {
	[THEME_READ_SCOPE]: [TOKENS_READ_SCOPE],
};

/**
 * Whether a key's scopes cover `required`: `*` covers everything, the scope itself covers it, the
 * broad `read` and `write` cover every `<resource>:read` and `<resource>:write` scope, and
 * `tokens:read` covers `theme:read`.
 */
export function scopesAllow(scopes: readonly string[], required: string): boolean {
	if (!Array.isArray(scopes)) return false;
	if (scopes.includes(ROOT_SCOPE) || scopes.includes(required)) return true;
	if (COVERED_BY[required]?.some((broader) => scopes.includes(broader))) return true;
	const action = required.split(':').at(-1);
	return (action === 'read' || action === 'write') && scopes.includes(action);
}

/**
 * A caller that reaches `violet-token-resolve` through `theme:read` alone: a page's key. Such a caller is
 * given the resolved values and no word of where they came from (`violet-token-resolve` cuts its result),
 * so a key every visitor of a page can read names no ancestor, owner or reason.
 */
export function isThemeOnlyScope(scope: CallScope | undefined): boolean {
	if (scope === undefined) return false;
	const parsed = parseCallScope(scope);
	if (!parsed) return true;
	return (
		scopesAllow(parsed.scopes, THEME_READ_SCOPE) && !scopesAllow(parsed.scopes, TOKENS_READ_SCOPE)
	);
}

/** Who may call a command. Absent means any caller the host lets in. */
export type CommandAccess = 'root';

/**
 * Resource scopes each non-root command needs when called with an authenticated `CallScope`.
 * Kept in step with the hosted service's `COMMAND_ROUTE_POLICY`: `read` covers every `*:read`
 * scope, `write` covers every `*:write` scope, and `*` covers everything. Commands absent from
 * this map fail closed to `['read']` when explicitly `mutation: false`, and `['write']` otherwise.
 * One entry is narrower here than on the command route: `violet-token-resolve` needs `theme:read`, which
 * a page's key holds, while the route asks `tokens:read` for it, so a page's key runs nothing there.
 */
export const COMMAND_REQUIRED_SCOPES: Readonly<Record<string, readonly string[]>> = {
	'violet-node-create': ['nodes:write'],
	'violet-node-get': ['nodes:read'],
	'violet-node-list': ['nodes:read'],
	'violet-node-update': ['nodes:write'],
	'violet-node-delete': ['nodes:write'],
	'violet-node-graph': ['tokens:read'],

	'violet-token-add': ['tokens:write'],
	'violet-token-override': ['tokens:write'],
	'violet-token-subtract': ['tokens:write'],
	'violet-token-reset': ['tokens:write'],
	'violet-token-copy': ['tokens:write'],
	'violet-token-remove': ['tokens:write'],
	// The resolved values alone; asking for lineage needs tokens:read (COMMAND_INPUT_SCOPES)
	'violet-token-resolve': [THEME_READ_SCOPE],
	'violet-token-lineage': ['tokens:read'],
	'violet-token-matrix': ['tokens:read'],
	'violet-token-compare': ['tokens:read'],
	'violet-token-catalog': ['tokens:read'],

	'violet-node-export': ['export:read'],
	'violet-export-tree': ['export:read'],
	'violet-export-record': ['export:read'],

	'violet-import-json': ['tokens:write'],
	'violet-import-tree': ['nodes:write', 'tokens:write'],
	'violet-import-validate': ['tokens:read'],

	'violet-constraint-set': ['tokens:write'],
	'violet-constraint-list': ['analyze:read'],
	'violet-constraint-validate': ['analyze:read'],

	'violet-analyze-deviations': ['analyze:read'],
	'violet-analyze-compliance': ['analyze:read'],
	'violet-node-compare': ['analyze:read'],
	'violet-analyze-violations': ['analyze:read'],
	'violet-analyze-health': ['analyze:read'],
	'violet-analyze-trends': ['analyze:read'],
	'violet-analyze-snapshot': ['analyze:read', 'analyze:write'],
	'violet-interface-check': ['analyze:read'],
	'violet-change-impact': ['analyze:read'],

	'violet-audit-list': ['audit:read'],

	'violet-specimen-get': ['tokens:read'],
	'violet-specimen-set': ['tokens:write'],

	'violet-system-doctor': ['read'],
	'violet-system-validate': ['read'],
	'violet-docs-generate': ['read'],

	'violet-webhook-register': ['write'],
	'violet-webhook-list': ['read'],
	'violet-webhook-get': ['read'],
	'violet-webhook-update': ['write'],
	'violet-webhook-delete': ['write'],
	'violet-webhook-test': ['write'],
	'violet-webhook-logs': ['read'],

	'violet-proposal-create': ['tokens:write'],
	'violet-proposal-list': ['nodes:read'],
	'violet-proposal-get': ['nodes:read'],
	'violet-proposal-apply': [CHANGES_APPROVE_SCOPE],
	'violet-proposal-revert': ['tokens:write'],
};

/**
 * Commands satisfied when the caller holds AT LEAST ONE of the listed scopes (checked before
 * input validation or lookup). `violet-proposal-decline` admits either `changes:approve` or the
 * proposing key (`tokens:write`), then verifies proposer ownership after bound-scope lookup.
 */
export const COMMAND_ANY_OF_SCOPES: Readonly<Record<string, readonly string[]>> = {
	'violet-proposal-decline': [CHANGES_APPROVE_SCOPE, 'tokens:write'],
};

/**
 * Determine which scopes `violet-node-update` needs from its raw input before lookup:
 * setting or clearing `protected` alone requires `changes:approve` (and no write scope);
 * updating any other field requires `nodes:write`; updating both requires both.
 */
export function nodeUpdateRequiredScopes(input: unknown): readonly string[] {
	if (!isRecord(input) || !isRecord(input.updates)) return ['nodes:write'];
	const entries = Object.entries(input.updates).filter(([, value]) => value !== undefined);
	const touchesProtected = entries.some(([key]) => key === 'protected');
	const touchesOther = entries.some(([key]) => key !== 'protected');
	if (touchesProtected && !touchesOther) return [CHANGES_APPROVE_SCOPE];
	if (touchesProtected && touchesOther) return ['nodes:write', CHANGES_APPROVE_SCOPE];
	return ['nodes:write'];
}

/**
 * Commands whose required scopes depend on the raw input (replacing `COMMAND_REQUIRED_SCOPES`).
 * Read before input validation and before any record is looked up.
 */
const COMMAND_DYNAMIC_SCOPES: Readonly<Record<string, (input: unknown) => readonly string[]>> = {
	'violet-node-update': nodeUpdateRequiredScopes,
};

/**
 * Scopes a command needs for some forms of its input, on top of `COMMAND_REQUIRED_SCOPES`. Read from
 * the raw input before it is validated and before any record is looked up, so a refusal still says
 * nothing about the store. A form the schema will refuse anyway may pass here.
 */
const COMMAND_INPUT_SCOPES: Readonly<Record<string, (input: unknown) => readonly string[]>> = {
	// Lineage names the nodes a value comes from, which theme:read does not grant
	'violet-token-resolve': (input) =>
		isRecord(input) && input.includeLineage === true ? [TOKENS_READ_SCOPE] : [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The refusal for a caller the command's `access` or resource scopes do not admit, or null to run
 * the command. Checked before the input is validated or any record is looked up, so the answer
 * says nothing about the store. A root-only command with no scope is refused: the host did not say
 * who called. When a host supplies `scope`, a malformed scope or missing resource scope is refused.
 */
export function checkCommandAccess(
	command: { name: string; access?: CommandAccess; mutation?: boolean },
	scope: CallScope | undefined,
	input?: unknown,
): CommandResult<never> | null {
	if (command.access === 'root') {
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

	if (scope === undefined) return null;

	const parsed = parseCallScope(scope);
	if (!parsed) {
		return {
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				message: 'Caller scope is not a valid call scope',
				suggestion:
					'Authenticate with a valid API key or run the command locally with the Violet CLI',
				retryable: false,
			},
		};
	}

	// Separation of duties fails closed across every authenticated command (phase E2)
	const separationRefusal = checkApproveWriteSeparation(parsed);
	if (separationRefusal) return separationRefusal;

	// An old name (#1781) needs what the command it now names needs
	const name = canonicalCommandName(command.name);

	// Alternative-scope commands (e.g. violet-proposal-decline: changes:approve OR proposing key)
	if (Object.hasOwn(COMMAND_ANY_OF_SCOPES, name)) {
		const options = COMMAND_ANY_OF_SCOPES[name];
		if (options.some((req) => scopesAllow(parsed.scopes, req))) return null;
		const list = options.map((req) => `'${req}'`).join(' or ');
		return {
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				message: `${command.name} requires ${list}; this key is ${describeScope(parsed)}`,
				suggestion: `Use a key with ${list}; ask whoever holds the deployment root key to make one`,
				retryable: false,
				details: { scopes: [...options], bound: parsed.node ?? null },
			},
		};
	}

	const baseRequired = Object.hasOwn(COMMAND_DYNAMIC_SCOPES, name)
		? COMMAND_DYNAMIC_SCOPES[name](input)
		: Object.hasOwn(COMMAND_REQUIRED_SCOPES, name)
			? COMMAND_REQUIRED_SCOPES[name]
			: command.mutation === false
				? ['read']
				: ['write'];
	const required = [
		...baseRequired,
		...(Object.hasOwn(COMMAND_INPUT_SCOPES, name) ? COMMAND_INPUT_SCOPES[name](input) : []),
	];
	const missing = [...new Set(required)].filter((req) => !scopesAllow(parsed.scopes, req));
	if (missing.length === 0) return null;

	const list = missing.map((req) => `'${req}'`).join(', ');
	const needsApprove = missing.includes(CHANGES_APPROVE_SCOPE);
	const suggestion = needsApprove
		? `Use a key with ${list} ('${CHANGES_APPROVE_SCOPE}' is not covered by 'write', and a key cannot hold both); ask whoever holds the deployment root key to make one`
		: `Use a key with ${list} (the broad 'read' or 'write' scope covers every resource scope of that kind); ask whoever holds the deployment root key to make one`;
	return {
		success: false,
		error: {
			code: 'INSUFFICIENT_SCOPE',
			message: `${command.name} requires scope${missing.length > 1 ? 's' : ''} ${list}; this key is ${describeScope(parsed)}`,
			suggestion,
			retryable: false,
			details: { scopes: [...missing], bound: parsed.node ?? null },
		},
	};
}

/**
 * Defense-in-depth check: a non-root key cannot hold `changes:approve` together with any write
 * scope (separation of duties, phase E2). Returns a `FORBIDDEN` refusal when violated, or null.
 */
export function checkApproveWriteSeparation(
	scope: CallScope | undefined,
): CommandResult<never> | null {
	if (!scope) return null;
	const parsed = parseCallScope(scope);
	if (!parsed || isRootScope(parsed)) return null;
	if (parsed.scopes.includes(CHANGES_APPROVE_SCOPE) && hasWriteScope(parsed.scopes)) {
		return {
			success: false,
			error: {
				code: 'FORBIDDEN',
				message: `Key '${parsed.key}' holds '${CHANGES_APPROVE_SCOPE}' together with a write scope, which violates separation of duties`,
				suggestion: `Revoke this key and use separate keys for writing and for '${CHANGES_APPROVE_SCOPE}'`,
				retryable: false,
			},
		};
	}
	return null;
}

function describeScope(scope: CallScope | null): string {
	if (!scope) return 'not a valid call scope';
	const scopes = scope.scopes.length > 0 ? scope.scopes.join(', ') : 'no scopes';
	return scope.node ? `bound to node '${scope.node}' with ${scopes}` : `unbound with ${scopes}`;
}
