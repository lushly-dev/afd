/**
 * The hosted API's key scopes and the shape of a key id. No Node built-ins, so the scopes and
 * the key store run in a worker.
 */

/** The scope that grants every route; a key holding it and bound to no node is the root key. */
export const ROOT_SCOPE = '*';

/** Resource scopes the hosted API checks on its routes. */
export const API_KEY_SCOPES = {
	nodesRead: 'nodes:read',
	nodesWrite: 'nodes:write',
	tokensRead: 'tokens:read',
	tokensWrite: 'tokens:write',
	exportRead: 'export:read',
	analyzeRead: 'analyze:read',
	/** Record rule check snapshots (#117) */
	analyzeWrite: 'analyze:write',
	auditRead: 'audit:read',
	/**
	 * A page's key (phase B3 of the hosted plan): the resolved values of the key's node and the nodes
	 * under it, as the runtime reads them, and nothing else. `tokens:read`, `read` and `*` cover it.
	 */
	themeRead: 'theme:read',
	/**
	 * Proposal approval and node protection (phase E2 of the hosted plan): apply or decline proposals
	 * and set or clear `protected` on nodes. Not covered by broad `write`, and mutually exclusive
	 * with any write scope on non-root keys.
	 */
	changesApprove: 'changes:approve',
} as const;

/** Broad scopes the API also accepts: every read route, every write route, or everything. */
export const BROAD_API_KEY_SCOPES = ['read', 'write', '*'] as const;

export const KNOWN_API_KEY_SCOPES: readonly string[] = [
	...Object.values(API_KEY_SCOPES),
	...BROAD_API_KEY_SCOPES,
];

/** The literal key the API accepts in development; never a seed. */
export const DEV_API_KEY_TOKEN = 'violet-dev-key';

/** Tokens shorter than this are easy to guess; `violet-key-seed` makes 64 hex characters. */
export const MIN_API_KEY_TOKEN_LENGTH = 32;

/** Key ids go into SQL and logs, so keep them to a safe, readable alphabet. */
export const API_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Whether a scope list grants any write capability (`write` or any `<resource>:write`).
 * Used to enforce separation of duties: a key cannot hold `changes:approve` alongside a write scope.
 */
export function hasWriteScope(scopes: readonly string[]): boolean {
	return scopes.some((scope) => scope === 'write' || scope.endsWith(':write'));
}
