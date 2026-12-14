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

/** A portable relative directory below the mounted server's root, never a path supplied by a call. */
export function isWorkspaceFolder(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length <= 255 &&
		/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(value)
	);
}
