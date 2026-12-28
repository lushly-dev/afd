/**
 * @fileoverview What Loam may run in a connected app. By itself, a command that only reads (D263). When somebody makes,
 * renames, removes or restores a document, a command that changes something and does no more (D271). The manifest's check
 * asks either of what the manifest says of a tool, and the kernel of what the app itself said once it connected.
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

/**
 * Why Loam does not run a command to change a document for somebody (D271), to follow "it"; undefined for one it does.
 * Only one that removes documents may delete.
 */
export function notPlainWrite(facts: CommandFactsV1, deletes: boolean): string | undefined {
	if (facts.mutation === false) return 'only reads';
	if (facts.approval === 'required') return "needs a person's approval in the app itself";
	if (facts.sends) return 'sends something out';
	return facts.destructive && !deletes ? 'deletes something' : undefined;
}
