/**
 * @fileoverview The renderer protocol (phase 7 specification, section 4, D191, D203): the messages between a worker
 * view and the renderer frame, and the frame's two messages from its parent (3.3). Types and constants only, with no
 * DOM, so the SDK's author side (`@lushly-dev/loam-sdk/remote`) and the kernel can import them.
 */

/** 4.5's limits. */
export const RENDERER_LIMITS = Object.freeze({
	/** Live nodes per tree, the root not counted. */
	nodes: 5000,
	/** Characters per text or attribute value. */
	valueLength: 4096,
	/** Operations per batch, or per part of a resync. */
	batchOperations: 1000,
	/** Batches a second; the excess is refused with `rate` until the next second. */
	batchesPerSecond: 64,
	/** Refusals reported a second; the rest are counted. */
	refusalsPerSecond: 100,
});

/** Why the renderer refused an operation or a batch (4.5). */
export type RefusalReason =
	| 'tag'
	| 'attr'
	| 'value'
	| 'node'
	| 'insert'
	| 'event'
	| 'method'
	| 'focus'
	| 'batch'
	| 'limit'
	| 'rate';

/** A node's id: `0` is the view's root; the worker chooses every other, a positive integer unique in its tree. */
export type NodeId = number;

/** One tree operation (4.1). */
export type TreeOperation =
	| readonly ['c', id: NodeId, tag: string]
	| readonly ['t', id: NodeId, text: string]
	| readonly ['a', id: NodeId, name: string, value: string | null]
	| readonly ['p', id: NodeId, name: 'value' | 'checked', value: string | boolean]
	| readonly ['i', parent: NodeId, id: NodeId, before: NodeId | null]
	| readonly ['r', id: NodeId]
	| readonly ['l', id: NodeId, type: string]
	| readonly ['m', callId: number, id: NodeId, method: string];

/**
 * A batch on the tree port (4.1, D203): the operations made in one task, with a `seq` that is 1 for the worker's first
 * batch and one more for each next. A repeat, a fall or a gap is refused with `batch` and changes nothing. A resync
 * names its `part` of `parts`, which arrive with consecutive `seq`s: the renderer applies each to a detached tree as it
 * arrives, and when the last arrives that tree replaces the live one.
 */
export interface TreeBatch {
	seq: number;
	ops: readonly TreeOperation[];
	part?: number;
	parts?: number;
}

/** What a batch-level refusal names: the batch's `seq`, or `null` when it had none. */
export interface RefusedBatch {
	seq: number | null;
}

/** An event's payload (4.3): no event object, node or function crosses. */
export interface EventPayload {
	value?: string;
	checked?: boolean;
	/** Whether a dialog is open after its `open-change`, which a person's Escape or close button can cause. */
	open?: boolean;
	detail?: string | number | boolean | null;
}

/** What the renderer posts to the worker on the tree port. */
export type RendererMessage =
	| readonly ['e', id: NodeId, type: string, payload: EventPayload]
	| readonly ['mr', callId: number, result: boolean | null]
	| readonly ['h', context: RendererHostContext]
	| readonly ['x', reason: RefusalReason, operation: unknown];

/** The host context (4.6): phase 1's 6.2 payload, of which the frame applies the theme, the tokens and the faces. */
export interface RendererHostContext {
	theme?: 'light' | 'dark';
	'dev.loam/tokens'?: Record<string, string>;
	styles?: { css?: { fonts?: string } };
	[key: string]: unknown;
}

/** The parent's message that starts a worker view (3.3), with one transferred port: the app port. */
export const WORKER_VIEW_MESSAGE = 'loam.worker-view';
/** The parent's later host context (3.3). */
export const HOST_CONTEXT_MESSAGE = 'loam.host-context';

export interface WorkerViewStart {
	kind: typeof WORKER_VIEW_MESSAGE;
	/** The version's view bundle, as text: it runs as the worker's own script. */
	code: string;
	context: RendererHostContext;
}

export interface HostContextUpdate {
	kind: typeof HOST_CONTEXT_MESSAGE;
	context: RendererHostContext;
}

/**
 * What the bootstrap posts to the worker it starts, once: this message, transferring the tree port then the app port
 * (`event.ports[0]` and `[1]`). The worker never receives another message on its own global scope.
 */
export interface WorkerViewHandoff {
	kind: typeof WORKER_VIEW_MESSAGE;
	context: RendererHostContext;
}

/**
 * The parent's message that starts a handler worker (3.4), to the hidden handler frame `handlers.html`, with one
 * transferred port: the app port. The frame has no tree and no host context.
 */
export const WORKER_HANDLERS_MESSAGE = 'loam.worker-handlers';

export interface WorkerHandlersStart {
	kind: typeof WORKER_HANDLERS_MESSAGE;
	/** The version's handlers bundle, as text: it runs as the worker's own script. */
	code: string;
}

/**
 * What the handler frame posts to the worker it starts, once: this message, transferring the app port alone
 * (`event.ports[0]`). Over that port the worker speaks phase 1's handler protocol (6.3), each call on its own port (D201).
 */
export interface WorkerHandlersHandoff {
	kind: typeof WORKER_HANDLERS_MESSAGE;
}
