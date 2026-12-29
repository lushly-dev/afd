/**
 * @fileoverview The two pure rules of the core a loader needs: `mutation` from `effects`, and a
 * mounted tool's command name (spec/plugin-manifest.md, K3 and Instances).
 */

import { COMMAND_NAME_PATTERN } from './_generated/facts.js';

const COMMAND_NAME = new RegExp(COMMAND_NAME_PATTERN, 'u');

/** `true` unless `effects` is exactly `["inspect"]`. */
export function deriveMutation(effects: readonly string[]): boolean {
	return !(effects.length === 1 && effects[0] === 'inspect');
}

function normalizeTool(tool: string): string {
	return (
		tool
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			// One hyphen at most at either end, since the line above collapsed each run: linear, with no repetition to backtrack.
			.replace(/^-|-$/g, '')
			.split('-')
			.map((segment) => (/^[0-9]/.test(segment) ? `n${segment}` : segment))
			.join('-')
	);
}

/**
 * The command name of a mounted tool, or `{ unnameable: tool }` when the renaming rule gives none,
 * which the loader reports and does not register.
 */
export function mountCommandName(
	manifestPrefix: string,
	prefix: string,
	tool: string,
	override?: string
): string | { unnameable: string } {
	let command: string;
	if (override !== undefined) command = `${prefix}-${override}`;
	else {
		const normalized = normalizeTool(tool);
		if (normalized === '') return { unnameable: tool };
		command = normalized.startsWith(`${manifestPrefix}-`)
			? `${prefix}-${normalized.slice(manifestPrefix.length + 1)}`
			: `${prefix}-${normalized}`;
	}
	return COMMAND_NAME.test(command) ? command : { unnameable: tool };
}

/**
 * The same text for two spellings of one tool of a mounted server, `clip-list` and `Clip_List`: what a manifest says of
 * either, discovery applies to the command both come to. One that has no command name is its own.
 */
export function mountToolKey(
	{ plugin, mount }: { plugin: { id: string }; mount?: { prefix?: string } | undefined },
	tool: string
): string {
	const prefix = mount?.prefix ?? plugin.id;
	const name = mountCommandName(prefix, prefix, tool);
	return typeof name === 'string' ? name : tool;
}

/**
 * Whether an entry of `mount.tools` means the server's `tool`: by the command its own tool comes to, or by the name it
 * gives that command, since discovery closes a `people_only` one under both (#6402).
 */
export function mountEntryMeans(
	manifest: Parameters<typeof mountToolKey>[0],
	entry: { tool: string; name?: string },
	tool: string
): boolean {
	const prefix = manifest.mount?.prefix ?? manifest.plugin.id;
	const key = mountToolKey(manifest, tool);
	return (
		mountToolKey(manifest, entry.tool) === key ||
		(entry.name !== undefined && mountCommandName(prefix, prefix, tool, entry.name) === key)
	);
}

/** What an entry's `caller_identity` may name (#5639), in the one order Loam writes them. */
const CALLER_IDENTITY = ['account', 'calling-app'] as const;
type Named = (typeof CALLER_IDENTITY)[number];
/** One or both, as the schemas' types have the list. */
export type CallerIdentityV1 = [Named] | [Named, Named];

/**
 * An entry's `caller_identity` in its one order, so a reordered list is the same list; undefined for anything but a
 * list of one or both known values, each once.
 */
export function callerIdentityOf(value: unknown): CallerIdentityV1 | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const named = CALLER_IDENTITY.filter((each) => value.includes(each));
	return named.length === value.length ? (named as CallerIdentityV1) : undefined;
}

/** A portable relative directory below the mounted server's root, never a path supplied by a call. */
export function isWorkspaceFolder(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length <= 255 &&
		/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(value)
	);
}
