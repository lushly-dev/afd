/**
 * @fileoverview What Loam may run by itself in a connected app (D263): a command that only reads. The manifest's check
 * asks it of what the manifest says of a tool, and the kernel of what the app itself said once it connected.
 */

/** What is known of a command: a fact nobody gave is left out. */
export interface CommandFactsV1 {
	mutation?: boolean | undefined;
	destructive?: boolean | undefined;
	approval?: string | undefined;
	sends?: boolean | undefined;
}

/** Why a command is no plain read, to follow "it"; undefined for one that is. */
export function notPlainRead(facts: CommandFactsV1): string | undefined {
	if (facts.destructive) return 'deletes something';
	if (facts.approval === 'required') return "needs a person's approval";
	if (facts.sends) return 'sends something out';
	return facts.mutation ? 'changes something' : undefined;
}
