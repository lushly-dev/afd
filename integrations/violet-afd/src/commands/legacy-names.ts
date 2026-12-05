/**
 * The names Violet's commands had before they took `violet-<domain>-<action>` names (#1781).
 *
 * The registry still runs a command under its old name, for one minor release, and adds a
 * `COMMAND_RENAMED` warning naming the new one; listings show only the new names.
 */

/** When the old names stop working, as a sentence fragment. */
export const LEGACY_NAMES_REMOVAL = '@lushly-dev/violet-afd 0.5.0';

/** Old name → current name. */
export const LEGACY_COMMAND_NAMES: Readonly<Record<string, string>> = Object.freeze({
	'analyze.compliance': 'violet-analyze-compliance',
	'analyze.deviations': 'violet-analyze-deviations',
	'analyze.health': 'violet-analyze-health',
	'analyze.snapshot': 'violet-analyze-snapshot',
	'analyze.trends': 'violet-analyze-trends',
	'analyze.violations': 'violet-analyze-violations',
	'apikeys.check': 'violet-key-check',
	'apikeys.create': 'violet-key-seed',
	'audit.list': 'violet-audit-list',
	'changes.impact': 'violet-change-impact',
	'compare.nodes': 'violet-node-compare',
	'constraints.list': 'violet-constraint-list',
	'constraints.set': 'violet-constraint-set',
	'constraints.validate': 'violet-constraint-validate',
	'docs.generate': 'violet-docs-generate',
	doctor: 'violet-system-doctor',
	export: 'violet-node-export',
	'export.record': 'violet-export-record',
	'export.tree': 'violet-export-tree',
	'import.json': 'violet-import-json',
	'import.tree': 'violet-import-tree',
	'import.validate': 'violet-import-validate',
	'interface.check': 'violet-interface-check',
	'node.create': 'violet-node-create',
	'node.delete': 'violet-node-delete',
	'node.get': 'violet-node-get',
	'node.list': 'violet-node-list',
	'node.update': 'violet-node-update',
	'nodes.graph': 'violet-node-graph',
	'specimen.get': 'violet-specimen-get',
	'specimen.set': 'violet-specimen-set',
	'token.add': 'violet-token-add',
	'token.copy': 'violet-token-copy',
	'token.lineage': 'violet-token-lineage',
	'token.override': 'violet-token-override',
	'token.remove': 'violet-token-remove',
	'token.reset': 'violet-token-reset',
	'token.subtract': 'violet-token-subtract',
	'tokens.catalog': 'violet-token-catalog',
	'tokens.compare': 'violet-token-compare',
	'tokens.matrix': 'violet-token-matrix',
	'tokens.resolve': 'violet-token-resolve',
	validate: 'violet-system-validate',
	'webhooks.delete': 'violet-webhook-delete',
	'webhooks.get': 'violet-webhook-get',
	'webhooks.list': 'violet-webhook-list',
	'webhooks.logs': 'violet-webhook-logs',
	'webhooks.register': 'violet-webhook-register',
	'webhooks.test': 'violet-webhook-test',
	'webhooks.update': 'violet-webhook-update',
});

/** The current name for `name`: itself, or the command an old name now runs. */
export function canonicalCommandName(name: string): string {
	return Object.hasOwn(LEGACY_COMMAND_NAMES, name) ? (LEGACY_COMMAND_NAMES[name] as string) : name;
}

/** The old name a command had, or undefined for one that kept its name. */
export function legacyCommandName(name: string): string | undefined {
	return Object.entries(LEGACY_COMMAND_NAMES).find(([, current]) => current === name)?.[0];
}

/**
 * The path a deprecated command's successor `Link` header names under `/api/v1/`: the successor's
 * old dotted name as a path (`violet-token-compare`, once `tokens.compare`, is `tokens/compare`),
 * as the header named it before the rename. It does not say which REST routes a service mounts.
 */
export function commandRestPath(name: string): string {
	return (legacyCommandName(name) ?? name).replaceAll('.', '/');
}
