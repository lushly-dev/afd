/**
 * Phase 7 spike 0a: the remote-DOM prototype's wire format (D189). The worker builds a tree of numbered nodes and sends
 * batches of operations; the frame renders only what its allow-list admits and sends events back. Everything is plain
 * structured-clone data: strings, numbers, booleans and arrays, never a function, a URL the frame loads, or markup.
 */

/** A node the worker made: `0` is the root, the frame's mount point. */
export type NodeId = number;

export type Op =
	/** A new element of `tag`, not yet in the tree. */
	| ['element', NodeId, string]
	/** A new text node, rendered with `createTextNode`, never parsed. */
	| ['text', NodeId, string]
	/** Replace a text node's data. */
	| ['data', NodeId, string]
	/** Set an attribute (a string) or a property (boolean or number) the allow-list names for that tag. */
	| ['set', NodeId, string, string | number | boolean]
	| ['unset', NodeId, string]
	/** Insert `child` into `parent` before `before`, or at the end when it is `0`. */
	| ['insert', NodeId, NodeId, NodeId]
	| ['remove', NodeId]
	/** Listen for an event the allow-list names for that tag. */
	| ['listen', NodeId, string]
	| ['unlisten', NodeId, string]
	/** A method the allow-list names, with no arguments: `focus` alone in this prototype. */
	| ['call', NodeId, string];

/** Worker to frame. */
export interface OpsMessage {
	ops: Op[];
}

/** Frame to worker: an event on a node, with only the fields the allow-list copies. */
export interface EventMessage {
	event: { id: NodeId; type: string; value?: string; checked?: boolean; key?: string };
}

/** Frame to worker: operations the frame refused, so an author's tooling can say why. */
export interface RefusedMessage {
	refused: Array<{ op: string; reason: string }>;
}
