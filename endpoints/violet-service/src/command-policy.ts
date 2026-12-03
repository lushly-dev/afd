/**
 * Which commands the command route (`POST /api/v1/command`) runs, and the scopes each needs.
 *
 * Every command is listed by name, and a name that is not listed is refused: a command added to
 * violet-afd is unreachable over the route until someone decides its scopes here
 * (`test/command-policy.test.ts` walks the whole registry and fails until they do). The route checks
 * these scopes before it runs the command; the registry then checks the call scope itself
 * (call-scope.ts), so a command's own rule, such as `access: 'root'`, applies whatever is listed here.
 */

import { API_SCOPES } from './api-keys.js';

export type CommandRoutePolicy =
	/** The key must hold every scope listed (`read` and `write` cover a resource scope of their kind). */
	| { readonly scopes: readonly string[] }
	/** Only the root key: the registry refuses everyone else (`access: 'root'`). */
	| { readonly root: true }
	/** Never run over HTTP, for the reason given. */
	| { readonly refused: string };

const nodesRead = { scopes: [API_SCOPES.nodesRead] } as const;
const nodesWrite = { scopes: [API_SCOPES.nodesWrite] } as const;
const tokensRead = { scopes: [API_SCOPES.tokensRead] } as const;
const tokensWrite = { scopes: [API_SCOPES.tokensWrite] } as const;
const exportRead = { scopes: [API_SCOPES.exportRead] } as const;
const analyzeRead = { scopes: [API_SCOPES.analyzeRead] } as const;
/** A tree import creates nodes and writes their tokens. */
const importWrite = { scopes: [API_SCOPES.nodesWrite, API_SCOPES.tokensWrite] } as const;
const root = { root: true } as const;

const HOST_ONLY =
	'It runs on or inspects the machine that serves it, so it is never run over HTTP; run it with the Violet CLI on your own machine';
const OFFLINE_KEY =
	'It makes or checks key seeds offline and stores nothing; on a hosted service make keys with violet-key-create, with the root key';
const WEBHOOKS =
	'Webhooks make the service send requests to an address the caller chooses, which the command route does not allow';

/**
 * The scope rules follow the REST route that runs the same command, where there is one
 * (`routes/*.ts`): `nodes.graph`, `specimen.*` and the token reads and writes use the token scopes,
 * and `constraints.list` and `changes.impact` the analyze scope.
 */
export const COMMAND_ROUTE_POLICY: Readonly<Record<string, CommandRoutePolicy>> = {
	'node.create': nodesWrite,
	'node.get': nodesRead,
	'node.list': nodesRead,
	'node.update': nodesWrite,
	'node.delete': nodesWrite,
	'nodes.graph': tokensRead,

	'token.add': tokensWrite,
	'token.override': tokensWrite,
	'token.subtract': tokensWrite,
	'token.reset': tokensWrite,
	'token.copy': tokensWrite,
	'token.remove': tokensWrite,
	'tokens.resolve': tokensRead,
	'token.lineage': tokensRead,
	'tokens.matrix': tokensRead,
	'tokens.compare': tokensRead,
	'tokens.catalog': tokensRead,

	export: exportRead,
	'export.tree': exportRead,
	'export.record': exportRead,

	// Writes tokens into a node that exists
	'import.json': tokensWrite,
	'import.tree': importWrite,
	'import.validate': tokensRead,

	// Constraints are rules on a node's token values
	'constraints.set': tokensWrite,
	'constraints.list': analyzeRead,
	'constraints.validate': analyzeRead,

	'analyze.deviations': analyzeRead,
	'analyze.compliance': analyzeRead,
	'compare.nodes': analyzeRead,
	'analyze.violations': analyzeRead,
	'analyze.health': analyzeRead,
	'analyze.trends': analyzeRead,
	// As POST /analyze/snapshots: it records a snapshot and returns the analysis it recorded
	'analyze.snapshot': { scopes: [API_SCOPES.analyzeRead, API_SCOPES.analyzeWrite] },
	'interface.check': analyzeRead,
	'changes.impact': analyzeRead,

	'audit.list': { scopes: [API_SCOPES.auditRead] },

	'specimen.get': tokensRead,
	'specimen.set': tokensWrite,

	'violet-key-create': root,
	'violet-key-list': root,
	'violet-key-revoke': root,

	// Registered only by the Node entry (`initializeCore`), never by the service; listed so that
	// registering one in the service's registry cannot expose it without a decision here.
	doctor: { refused: HOST_ONLY },
	validate: { refused: HOST_ONLY },
	'docs.generate': { refused: HOST_ONLY },
	'apikeys.create': { refused: OFFLINE_KEY },
	'apikeys.check': { refused: OFFLINE_KEY },
	'webhooks.register': { refused: WEBHOOKS },
	'webhooks.list': { refused: WEBHOOKS },
	'webhooks.get': { refused: WEBHOOKS },
	'webhooks.update': { refused: WEBHOOKS },
	'webhooks.delete': { refused: WEBHOOKS },
	'webhooks.test': { refused: WEBHOOKS },
	'webhooks.logs': { refused: WEBHOOKS },
};

/** The command's policy, or undefined for a command nobody has decided (which the route refuses). */
export function commandRoutePolicy(command: string): CommandRoutePolicy | undefined {
	return Object.hasOwn(COMMAND_ROUTE_POLICY, command) ? COMMAND_ROUTE_POLICY[command] : undefined;
}
