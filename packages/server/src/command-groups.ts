/**
 * @fileoverview The grouping that the tool list and the tool router share. It is apart from
 * `command-routing.ts` because a host without the tool surface loads that module, not this one.
 */

import type { AnyZodCommandDefinition } from './schema.js';

/** `cmds` in groups, by first appearance, each in list order. */
export function groupCommands(
	cmds: readonly AnyZodCommandDefinition[],
	groupOf: (cmd: AnyZodCommandDefinition) => string
): Map<string, AnyZodCommandDefinition[]> {
	const groups = new Map<string, AnyZodCommandDefinition[]>();
	for (const cmd of cmds) {
		const group = groupOf(cmd);
		const members = groups.get(group);
		if (members) members.push(cmd);
		else groups.set(group, [cmd]);
	}
	return groups;
}
