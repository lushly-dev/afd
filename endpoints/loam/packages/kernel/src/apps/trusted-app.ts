/**
 * @fileoverview An app that agents may use as one the person approved (#5633; D65, D144 and D156 as D251 amends them).
 * One check decides it: the deployment marks an app it has reviewed (`trusted = true`), or an owner says so in Loam
 * (`workspace-app-set`, which every agent is refused). In a trusted app each command its manifest lists opens to agents,
 * unless the entry closes it, and the command's own label decides whether an agent is asked first: one that reads, makes
 * or edits runs, spending included, and one that deletes, sends something out or does not say what it does asks. A tool
 * the manifest does not list keeps the rules of an app nobody trusted.
 *
 * What a command says of itself is read once, at discovery, and kept in the catalog the journal records. Whether the app
 * is trusted is read each time, so a replay and a changed mind both give what was true then.
 */

import type { ManifestV6, ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import type { TrustedCallV1 } from '../scope/phase4-records.js';
import type { WorkspaceAppV1 } from '../scope/records.js';

type MountTool = NonNullable<NonNullable<ManifestV6['mount']>['tools']>[number];

/** The instance's deployment entry, as far as it says which server the instance is. */
type Server = Pick<ProjectionAppV1, 'app' | 'transport' | 'route'>;

const sameServer = (a: Server, b: Server): boolean =>
	a.app === b.app && (a.transport ?? 'http') === (b.transport ?? 'http') && a.route === b.route;

/**
 * Whether the app is trusted now: an owner's word, else the deployment's. An owner's yes is for the server it was given
 * for, so a stored one for another counts for nothing until the deployment's apply has dropped it.
 */
export function trustedApp(
	record: Pick<WorkspaceAppV1, 'app' | 'transport' | 'route' | 'trusted' | 'overrides'> | undefined,
	entry: Server
): boolean {
	if (record === undefined || !sameServer(record, entry)) return false;
	return (record.overrides.trusted ?? record.trusted) === true;
}

/**
 * Group `mount.tools` entries by normalized command name so exact matches take precedence in `overrideOf` while
 * `matchesOf` preserves every sibling entry for fail-closed `commandSends` checks (#6172).
 */
export function mountOverrides(
	tools: readonly MountTool[] | undefined,
	nameOf: (tool: string) => unknown
): {
	matchesOf: (tool: string) => readonly MountTool[];
	overrideOf: (tool: string) => MountTool | undefined;
} {
	const overrides = new Map<string, MountTool[]>();
	for (const item of tools ?? []) {
		const key = nameOf(item.tool);
		if (typeof key !== 'string') continue;
		const bucket = overrides.get(key);
		if (bucket) bucket.push(item);
		else overrides.set(key, [item]);
	}
	const matchesOf = (tool: string): readonly MountTool[] => {
		const base = nameOf(tool);
		return typeof base === 'string' ? (overrides.get(base) ?? []) : [];
	};
	return {
		matchesOf,
		overrideOf: (tool: string) => {
			const matches = matchesOf(tool);
			return matches.find((item) => item.tool === tool) ?? matches.at(-1);
		},
	};
}

/**
 * Whether a connected app's command sends something out, by its manifest or deployer (#5633, #6172). A deployer's
 * `external` effect always counts as sending; otherwise `external` in the manifest is taken to send unless an exact
 * manifest entry says `sends = false` and no sibling entry with the same normalized name says `sends = true` or
 * `external`. A normalized-only entry can only tighten, never loosen.
 */
export function commandSends(
	tool: { name: string; listed: MountTool | undefined; aliases?: readonly MountTool[] },
	entryEffects: readonly string[] | undefined
): boolean {
	if (entryEffects?.includes('external') === true) return true;
	const others = (tool.aliases ?? []).filter((entry) => entry !== tool.listed);
	if (others.some((entry) => entry.sends === true || entry.effects?.includes('external') === true))
		return true;
	const exact = tool.listed?.tool === tool.name;
	if (exact && typeof tool.listed?.sends === 'boolean') return tool.listed.sends;
	if (tool.listed?.sends === true) return true;
	return tool.listed?.effects?.includes('external') === true;
}

/**
 * What a command says of itself, or undefined for a tool the manifest lists neither under `mount.only` nor
 * `mount.tools`, by its exact name. An entry whose name only reads the same once normalized is not this tool's, and may
 * say it sends, so it leaves the tool closed even when `mount.only` names it. The deployer's effects count with the
 * manifest's, and a deployer's `external` effect always counts as sending over a manifest's `sends = false` (#6172).
 * `external` alone does not say whether something is sent or an outside service only does the command's own work, so it
 * is taken to send unless the tool says `sends = false`. `destructive` is undefined where nobody says whether a plain
 * MCP server's tool deletes.
 */
export function trustedCall(
	mount: ManifestV6['mount'],
	tool: { name: string; listed: MountTool | undefined; aliases?: readonly MountTool[] },
	flags: {
		mutation: boolean;
		destructive: boolean | undefined;
		approval?: 'required' | undefined;
	},
	entryEffects: readonly string[] | undefined
): TrustedCallV1 | undefined {
	if (tool.listed ? tool.listed.tool !== tool.name : mount?.only?.includes(tool.name) !== true)
		return undefined;
	if (flags.destructive || flags.approval === 'required') return 'held';
	if (commandSends(tool, entryEffects)) return 'sends';
	const effects: readonly string[] = [...(tool.listed?.effects ?? []), ...(entryEffects ?? [])];
	if (!flags.mutation) return 'runs';
	return flags.destructive !== undefined && effects.some((effect) => effect !== 'inspect')
		? 'runs'
		: 'unsaid';
}

/**
 * Whether agents may call `command`: in a trusted app each listed one, unless the entry says `agent = false`, and one
 * that only a person may run in none (#6402).
 */
export function openToAgents(
	entry: Pick<ProjectionAppV1, 'expose' | 'commands'>,
	command: { name: string; expose: { agent: boolean }; trust?: TrustedCallV1; peopleOnly?: true },
	trusted: boolean
): boolean {
	if (command.peopleOnly) return false;
	if (!trusted || command.trust === undefined) return command.expose.agent;
	const named =
		entry.commands && Object.hasOwn(entry.commands, command.name)
			? entry.commands[command.name]
			: undefined;
	return (named?.expose?.agent ?? entry.expose?.agent) !== false;
}
