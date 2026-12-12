/**
 * Which commands the command route (`POST /api/v1/command`) runs, and the scopes each needs.
 *
 * Every command is listed by name, and a name that is not listed is refused: a command added to
 * violet-afd is unreachable over the route until someone decides its scopes here
 * (`test/command-policy.test.ts` walks the whole registry and fails until they do). The route checks
 * these scopes before it runs the command; the registry then checks the call scope itself
 * (call-scope.ts), so a command's own rule, such as `access: 'root'`, applies whatever is listed here.
 */

import { canonicalCommandName } from '@lushly-dev/violet-afd/worker';
import { API_SCOPES } from './api-keys.js';

export type CommandRoutePolicy =
	/** The key must hold every scope listed (`read` and `write` cover a resource scope of their kind). */
	| { readonly scopes: readonly string[] }
	/** The key must satisfy at least one scope set (the registry enforces input/ownership rules). */
	| { readonly anyOf: readonly (readonly string[])[] }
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
const changesApprove = { scopes: [API_SCOPES.changesApprove] } as const;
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
 * (`routes/*.ts`): `violet-node-graph`, `specimen.*` and the token reads and writes use the token scopes,
 * and `violet-constraint-list` and `violet-change-impact` the analyze scope.
 */
export const COMMAND_ROUTE_POLICY: Readonly<Record<string, CommandRoutePolicy>> = {
	'violet-node-create': nodesWrite,
	'violet-node-get': nodesRead,
	'violet-node-list': nodesRead,
	// Setting/clearing `protected` alone needs `changes:approve`; other fields need `nodes:write` (checked by registry)
	'violet-node-update': { anyOf: [[API_SCOPES.nodesWrite], [API_SCOPES.changesApprove]] },
	'violet-node-delete': nodesWrite,
	'violet-node-graph': tokensRead,

	'violet-token-add': tokensWrite,
	'violet-token-override': tokensWrite,
	'violet-token-subtract': tokensWrite,
	'violet-token-reset': tokensWrite,
	'violet-token-copy': tokensWrite,
	'violet-token-remove': tokensWrite,
	'violet-token-resolve': tokensRead,
	'violet-token-lineage': tokensRead,
	'violet-token-matrix': tokensRead,
	'violet-token-compare': tokensRead,
	'violet-token-catalog': tokensRead,

	'violet-node-export': exportRead,
	'violet-export-tree': exportRead,
	'violet-export-record': exportRead,

	// Writes tokens into a node that exists
	'violet-import-json': tokensWrite,
	'violet-import-tree': importWrite,
	'violet-import-validate': tokensRead,

	// Constraints are rules on a node's token values
	'violet-constraint-set': tokensWrite,
	'violet-constraint-list': analyzeRead,
	'violet-constraint-validate': analyzeRead,

	'violet-analyze-deviations': analyzeRead,
	'violet-analyze-compliance': analyzeRead,
	'violet-node-compare': analyzeRead,
	'violet-analyze-violations': analyzeRead,
	'violet-analyze-health': analyzeRead,
	'violet-analyze-trends': analyzeRead,
	// As POST /analyze/snapshots: it records a snapshot and returns the analysis it recorded
	'violet-analyze-snapshot': { scopes: [API_SCOPES.analyzeRead, API_SCOPES.analyzeWrite] },
	'violet-interface-check': analyzeRead,
	'violet-change-impact': analyzeRead,

	'violet-audit-list': { scopes: [API_SCOPES.auditRead] },

	'violet-specimen-get': tokensRead,
	'violet-specimen-set': tokensWrite,

	'violet-proposal-create': tokensWrite,
	'violet-proposal-list': nodesRead,
	'violet-proposal-get': nodesRead,
	'violet-proposal-apply': changesApprove,
	// Open to an approving key or the proposing key withdrawing its own (ownership checked by registry)
	'violet-proposal-decline': { anyOf: [[API_SCOPES.changesApprove], [API_SCOPES.tokensWrite]] },
	'violet-proposal-revert': tokensWrite,

	'violet-key-create': root,
	'violet-key-list': root,
	'violet-key-revoke': root,

	// Registered only by the Node entry (`initializeCore`), never by the service; listed so that
	// registering one in the service's registry cannot expose it without a decision here.
	'violet-system-doctor': { refused: HOST_ONLY },
	'violet-system-validate': { refused: HOST_ONLY },
	'violet-docs-generate': { refused: HOST_ONLY },
	'violet-key-seed': { refused: OFFLINE_KEY },
	'violet-key-check': { refused: OFFLINE_KEY },
	'violet-webhook-register': { refused: WEBHOOKS },
	'violet-webhook-list': { refused: WEBHOOKS },
	'violet-webhook-get': { refused: WEBHOOKS },
	'violet-webhook-update': { refused: WEBHOOKS },
	'violet-webhook-delete': { refused: WEBHOOKS },
	'violet-webhook-test': { refused: WEBHOOKS },
	'violet-webhook-logs': { refused: WEBHOOKS },
};

/** The command's policy, or undefined for a command nobody has decided (which the route refuses). */
export function commandRoutePolicy(command: string): CommandRoutePolicy | undefined {
	// An old name (#1781) has the rule of the command it now runs
	const name = canonicalCommandName(command);
	return Object.hasOwn(COMMAND_ROUTE_POLICY, name) ? COMMAND_ROUTE_POLICY[name] : undefined;
}
