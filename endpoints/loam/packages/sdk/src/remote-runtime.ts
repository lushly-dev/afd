/**
 * @fileoverview The runtime behind `@lushly-dev/loam-sdk/remote` (phase 7 specification, 3.3, 3.4, 4.1, 4.5, 4.7, D201,
 * D203, D205): what a worker app's code runs on inside a dedicated worker, made over a worker's global scope so a test
 * can give it its own. It acts on one message on that scope, the frame's start: `loam.worker-view`, with the tree port
 * and the app port, or `loam.worker-handlers`, with the app port alone. It touches no other global but `console`,
 * which it replaces so the author's lines go to the app port as `{ log }` messages.
 *
 * - **A view** builds its tree through elements whose operations are posted on the tree port as batches (4.1):
 *   `{ seq, ops }`, `seq` 1 for the first and one more for each next, so the renderer, which refuses a repeat, a fall
 *   and a gap, reads every one in order (D203). Operations made before the next microtask go in one batch, posted then.
 *   Over 4.5's 64 batches a second, batches are held and concatenated in order; a concatenation over 1,000 operations,
 *   and any batch the renderer refuses, is followed by a resync: the whole tree, as kept here, in parts of at most
 *   1,000 operations with consecutive `seq`s, which the renderer applies together when the last arrives.
 * - **Handlers** speak phase 1's handler protocol (6.3) over the app port, each call on the port it came with (D201):
 *   a handler returns a `CommandResult`; a throw answers `HANDLER_THREW`, its text on the console and not in the result
 *   (phase 1's 9.7), and any other value, or one that does not clone, `HANDLER_RESULT_INVALID` (D205). `ctx.now()` and
 *   `ctx.random()` read the call's message; the store, documents, events and `ctx.client` are calls on the call's port.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { failure } from '@lushly-dev/afd-core/result';
import {
	clientFor,
	type HandlerCallParams,
	mulberry32,
	publishFor,
	refusal,
	shellRefusalOf,
	storeFor,
	uncloneable,
} from './handler-call.js';
import type { AppStoreV1, LoamClientV1, ScopeV1 } from './index.js';
import { createPortPeer, type RpcPeer } from './rpc.js';

/** The frame's start messages (`@lushly-dev/loam-renderer`'s `WORKER_VIEW_MESSAGE` and `WORKER_HANDLERS_MESSAGE`). */
export const WORKER_VIEW_START = 'loam.worker-view';
export const WORKER_HANDLERS_START = 'loam.worker-handlers';

/** 4.5's limits the SDK keeps to (`RENDERER_LIMITS`), and 3.3's for the console, which the broker enforces too. */
export const REMOTE_LIMITS = Object.freeze({
	batchOperations: 1000,
	batchesPerSecond: 64,
	logLength: 2000,
	/** Log lines held until the app port arrives; the oldest go first. */
	logHeld: 200,
});

/** A value an attribute takes: `true` is present and empty, `false`, `null` and `undefined` remove it. */
export type WorkerAttributeValueV1 = string | number | boolean | null | undefined;

/** What `h` and `append` take as a child: an element, text, or nothing (`false`, `null`, `undefined`), or a list. */
export type WorkerChildV1 =
	| WorkerElementV1
	| string
	| number
	| false
	| null
	| undefined
	| readonly WorkerChildV1[];

/** An event's payload from the renderer (4.3): no event object, node or function crosses. */
export interface WorkerEventPayloadV1 {
	value?: string;
	checked?: boolean;
	/** Whether a dialog is open after its `open-change`, which a person's Escape or close button can cause. */
	open?: boolean;
	detail?: string | number | boolean | null;
}

/** An element of a worker view (4.7), drawn by the renderer from the allow-list (4.2). */
export interface WorkerElementV1 {
	readonly tag: string;
	setAttribute(name: string, value: WorkerAttributeValueV1): this;
	removeAttribute(name: string): this;
	/** The live `value` a person types into, which the `value` attribute does not reset (4.1's property operation). */
	setValue(value: string): this;
	setChecked(checked: boolean): this;
	/** Replaces the element's children with text. */
	setText(text: string): this;
	append(...children: WorkerChildV1[]): this;
	/** Detaches the element and forgets it and everything in it: a removed element is never used again. */
	remove(): void;
	/** Forwards events of an allowed type (4.3); the returned function stops calling `listener`. */
	on(type: string, listener: (payload: WorkerEventPayloadV1) => void): () => void;
	/** An allowed method with no arguments (4.4): what it returned, or `null` when it was refused or returned nothing. */
	call(method: string): Promise<boolean | null>;
}

/** The host context (4.6): the theme, the tokens and the faces, and whatever else the shell sends. */
export interface WorkerHostContextV1 {
	theme?: 'light' | 'dark';
	'dev.loam/tokens'?: Record<string, string>;
	[key: string]: unknown;
}

export interface WorkerContextV1 {
	/** The latest host context: the start's, then each change's. */
	readonly current: WorkerHostContextV1;
	/** Called with each new host context; the returned function stops it. */
	on(listener: (context: WorkerHostContextV1) => void): () => void;
}

/** A worker app's store (3.7): its own namespace, through the call's port. Its write is `put` alone (4.7). */
export type WorkerStoreV1 = AppStoreV1;

/** What the `documents` grant gives a handler: the shell's reads, each answering a `CommandResult`. */
export interface WorkerDocumentsV1 {
	get(document: string): Promise<CommandResult>;
	list(options?: {
		type?: string;
		tag?: string;
		query?: string;
		limit?: number;
	}): Promise<CommandResult>;
	links(document: string): Promise<CommandResult>;
	/** A kit document's content (phase 7 specification, 13.1), of a type this app declares: `document-content-get`. */
	content(document: string): Promise<CommandResult>;
}

/**
 * What the `events` grant gives a handler: `event-list`, answering a `CommandResult`, and `publish` (phase 7
 * specification, 13.2; D230), an event the manifest declares, named within the app, from a mutation's handler. The shell
 * writes the call's events only when it succeeds. Answers `{ id }`, random; rejects with the refusal's `code` and
 * `suggestion`.
 */
export interface WorkerEventsV1 {
	list(options?: {
		since?: string;
		kinds?: string[];
		instance?: string;
		limit?: number;
		consumer?: string;
	}): Promise<CommandResult>;
	publish(event: string, payload?: Record<string, unknown>): Promise<{ id: string }>;
}

/** A handler's context (D205): each part present only with its grant. */
export interface WorkerCallContextV1 {
	readonly traceId: string;
	readonly scope: ScopeV1;
	readonly config: Readonly<Record<string, unknown>>;
	/** Bound to this call: its scope, grants and `readOnly` (D201). */
	readonly client: LoamClientV1;
	now?(): number;
	random?(): number;
	readonly store?: WorkerStoreV1;
	readonly documents?: WorkerDocumentsV1;
	readonly events?: WorkerEventsV1;
}

export type WorkerHandlerV1<I = unknown> = (
	input: I,
	ctx: WorkerCallContextV1
) => CommandResult | Promise<CommandResult>;

/** A worker app's handlers, by each command's name without the app's domain (4.7). */
export type WorkerHandlersV1 = Record<string, WorkerHandlerV1<never>>;

/** The global scope of a dedicated worker, as much of it as the runtime reads. */
export interface WorkerScopeV1 {
	addEventListener(
		type: 'message',
		listener: (event: { data: unknown; ports: readonly MessagePort[] }) => void
	): void;
	removeEventListener(
		type: 'message',
		listener: (event: { data: unknown; ports: readonly MessagePort[] }) => void
	): void;
	console?: Record<string, unknown>;
}

export interface RemoteOptionsV1 {
	/** The clock, in milliseconds; a test passes its own. */
	now?(): number;
	setTimeout?(run: () => void, ms: number): unknown;
}

export interface RemoteV1 {
	connectWorkerView(onReady: (root: WorkerElementV1) => void | Promise<void>): void;
	h(
		tag: string,
		attributes?: Record<string, WorkerAttributeValueV1> | null,
		...children: WorkerChildV1[]
	): WorkerElementV1;
	readonly client: LoamClientV1;
	readonly context: WorkerContextV1;
	serveWorkerHandlers(handlers: WorkerHandlersV1): void;
}

type Level = 'debug' | 'info' | 'warn' | 'error';
type Op = readonly unknown[];

/** One run of connected appends into `to`, with where the node stood before entering it. */
interface PendingAttach {
	to: number;
	count: number;
	from?: number;
	slot?: number;
	fromCleared?: number;
}

interface Mirror {
	/** An element's tag, or none for a text node. */
	tag?: string;
	/** A text node's text, or an element's own text from `setText`. */
	text?: string;
	attributes: Map<string, string>;
	value?: string;
	checked?: boolean;
	/**
	 * Whether the frame said the element is open: its `open-change`, or a close it refused. An element attached open
	 * may say nothing (a select does not), so `opens` counts the writes of `open` since the last close that the frame
	 * has not refused. A refusal does not say which write it answers.
	 */
	shown?: boolean;
	opens?: number;
	/** Whether the view's last word was to close it, so an `open-change` from before that does not open it again. */
	closed?: boolean;
	/** Monotonic placement order in its parent's `children`, so a refused move restores the exact sibling order. */
	slot?: number;
	/** Incremented when `setText` replaces children, so a refused move out of a cleared parent forgets the node. */
	cleared?: number;
	/**
	 * Connected appends not yet refused, in order, with where the node stood before each run into a parent.
	 * A refused `i` does not say which append it answers, so the node reverts only when none into that parent is left.
	 */
	attaches?: PendingAttach[];
	events: Map<string, Set<(payload: WorkerEventPayloadV1) => void>>;
	parent?: number;
	children: number[];
}

/** One batch in waiting: its operations, its part of a resync, and the method calls it carries. */
interface Pending {
	ops: Op[];
	part?: number;
	parts?: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A `CommandResult` as the kernel reads one: a failure carries a code and a message. */
function isResult(value: unknown): value is CommandResult {
	if (!isObject(value) || typeof value.success !== 'boolean') return false;
	if (value.success) return true;
	const error = value.error as { code?: unknown; message?: unknown } | undefined;
	return typeof error?.code === 'string' && typeof error.message === 'string';
}

/** A console argument as text: an error by its name and message, never its stack. */
function textOf(value: unknown): string {
	if (typeof value === 'string') return value;
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	if (typeof value !== 'object' || value === null) return String(value);
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** What a thrown value says, for the console: an error's name and message, a record's `message`, never a stack. */
function thrownText(value: unknown): string {
	try {
		if (value instanceof Error) return `${value.name}: ${value.message}`;
		if (typeof value === 'string') return value;
		if (isObject(value) && typeof value.message === 'string') return value.message;
		return `a thrown ${value === null ? 'null' : typeof value}`;
	} catch {
		// A getter that throws: the thrown value says nothing more.
		return 'a thrown object';
	}
}

/** Whether a value crosses a port: structured cloning refuses a function, a symbol and some host objects. */
function clones(value: unknown): boolean {
	try {
		structuredClone(value);
		return true;
	} catch {
		return false;
	}
}

const CONSOLE: ReadonlyArray<readonly [string, Level]> = [
	['log', 'info'],
	['debug', 'debug'],
	['info', 'info'],
	['warn', 'warn'],
	['error', 'error'],
];

/** Makes the runtime over `scope`, and listens there for the frame's start. */
export function createRemote(scope: WorkerScopeV1, options: RemoteOptionsV1 = {}): RemoteV1 {
	const now = options.now ?? (() => Date.now());
	const later = options.setTimeout ?? ((run: () => void, ms: number) => setTimeout(run, ms));
	let mode: 'view' | 'handlers' | undefined;
	let appPort: MessagePort | undefined;
	let treePort: MessagePort | undefined;

	// The console (3.3): each line to the app port, held until it arrives.
	const heldLogs: Array<{ level: Level; text: string }> = [];
	const log = (level: Level, text: string): void => {
		const line = { level, text: text.slice(0, REMOTE_LIMITS.logLength) };
		if (appPort) {
			appPort.postMessage({ log: line });
			return;
		}
		heldLogs.push(line);
		if (heldLogs.length > REMOTE_LIMITS.logHeld) heldLogs.shift();
	};
	if (scope.console)
		for (const [method, level] of CONSOLE)
			scope.console[method] = (...args: unknown[]) => log(level, args.map(textOf).join(' '));

	// The view's client (3.3): `{ id, call }` on the app port, `{ id, result }` back.
	let nextRequest = 1;
	const answers = new Map<number, (result: CommandResult) => void>();
	const heldRequests: Array<{ id: number; call: Record<string, unknown> }> = [];
	/** Posts one request; one that does not clone answers `VALIDATION_ERROR` and stops nothing else. */
	const send = (port: MessagePort, request: { id: number; call: Record<string, unknown> }) => {
		try {
			port.postMessage(request);
		} catch {
			const answer = answers.get(request.id);
			answers.delete(request.id);
			answer?.(uncloneable(String(request.call.name)));
		}
	};
	const noCall = (): CommandResult<never> =>
		failure({
			code: 'HANDLER_NO_CALL',
			message: 'A handler worker has no client outside a call.',
			suggestion: "Call through the handler's `ctx.client`, which is bound to its call (D201).",
		});
	const client: LoamClientV1 = {
		call<T = unknown>(
			name: string,
			input?: unknown,
			options?: { signal?: AbortSignal; level?: 'workspace' }
		): Promise<CommandResult<T>> {
			const aborted = (): CommandResult<T> =>
				failure({
					code: 'CALL_ABORTED',
					message: 'The call was aborted.',
					suggestion: 'Call again if the result is still wanted.',
				});
			if (mode === 'handlers') return Promise.resolve(noCall());
			if (options?.signal?.aborted) return Promise.resolve(aborted());
			const id = nextRequest++;
			return new Promise((resolve) => {
				const onAbort = () => {
					answers.delete(id);
					// A call aborted before the start is never sent.
					const held = heldRequests.findIndex((request) => request.id === id);
					if (held >= 0) heldRequests.splice(held, 1);
					resolve(aborted());
				};
				options?.signal?.addEventListener('abort', onAbort, { once: true });
				answers.set(id, (result) => {
					options?.signal?.removeEventListener('abort', onAbort);
					resolve(result as CommandResult<T>);
				});
				const call = {
					name,
					input: input ?? {},
					...(options?.level === 'workspace' ? { level: 'workspace' } : {}),
				};
				if (appPort) send(appPort, { id, call });
				else heldRequests.push({ id, call });
			});
		},
	};

	// The host context (4.6).
	let hostContext: WorkerHostContextV1 = {};
	const contextListeners = new Set<(context: WorkerHostContextV1) => void>();
	const context: WorkerContextV1 = {
		get current() {
			return hostContext;
		},
		on(listener) {
			contextListeners.add(listener);
			return () => {
				contextListeners.delete(listener);
			};
		},
	};
	const setContext = (next: unknown) => {
		hostContext = isObject(next) ? (next as WorkerHostContextV1) : {};
		for (const listener of contextListeners) {
			try {
				listener(hostContext);
			} catch (cause) {
				log('error', `A host context listener threw: ${textOf(cause)}`);
			}
		}
	};

	// ---- The view: a mirror of the tree, and the batches that carry it (4.1, D203).
	const nodes = new Map<number, Mirror>([
		[0, { attributes: new Map(), events: new Map(), children: [] }],
	]);
	let nextId = 1;
	let nextSlot = 1;
	let nextMethodCall = 1;
	let ops: Op[] = [];
	let outbox: Pending[] = [];
	let seq = 0;
	/** The first `seq` of the latest resync: a refusal of anything before it is already answered. */
	let resyncFloor = 1;
	let resyncWanted = false;
	let scheduled = false;
	let timer = false;
	const sentAt: number[] = [];
	const methodCalls = new Map<number, { resolve(result: boolean | null): void; seq?: number }>();

	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			pump();
		});
	};
	const queue = (op: Op) => {
		ops.push(op);
		schedule();
	};

	/** The whole tree as operations that build it again from nothing, in creation order, then its structure. */
	const snapshot = (): Op[] => {
		const out: Op[] = [];
		const ids = [...nodes.keys()].filter((id) => id !== 0).sort((a, b) => a - b);
		for (const id of ids) {
			const node = nodes.get(id) as Mirror;
			out.push(node.tag === undefined ? ['t', id, node.text ?? ''] : ['c', id, node.tag]);
		}
		for (const id of ids) {
			const node = nodes.get(id) as Mirror;
			if (node.tag === undefined) continue;
			if (node.text !== undefined) out.push(['t', id, node.text]);
			for (const [name, value] of node.attributes) out.push(['a', id, name, value]);
			// After the attributes: a `value` or `checked` attribute written later cleared its property here.
			if (node.value !== undefined) out.push(['p', id, 'value', node.value]);
			if (node.checked !== undefined) out.push(['p', id, 'checked', node.checked]);
			for (const type of node.events.keys()) out.push(['l', id, type]);
		}
		const insert = (parent: number) => {
			for (const child of (nodes.get(parent) as Mirror).children) {
				out.push(['i', parent, child, null]);
				insert(child);
			}
		};
		insert(0);
		// Detached elements the author still holds keep their own subtrees.
		for (const id of ids) if ((nodes.get(id) as Mirror).parent === undefined) insert(id);
		return out;
	};

	/**
	 * Replaces what waits with a resync of the whole tree. Method calls still waiting answer `null`, not sent: a call
	 * keeps no place among the operations through a resync (4.4: the owner's decision of 2026-12-06 for a backlog's
	 * resync, applied after a refused batch too).
	 */
	const startResync = () => {
		for (const op of [...outbox.flatMap((pending) => pending.ops), ...ops])
			if (op[0] === 'm') {
				const waiting = methodCalls.get(op[1] as number);
				methodCalls.delete(op[1] as number);
				waiting?.resolve(null);
			}
		ops = [];
		const tree = snapshot();
		// The rebuilt element starts closed and is sent `open` once, so earlier writes no longer count.
		for (const node of nodes.values()) {
			node.shown = false;
			node.closed = !node.attributes.has('open');
			node.opens = node.closed ? 0 : 1;
			node.attaches = undefined;
		}
		const size = REMOTE_LIMITS.batchOperations;
		const parts = Math.max(1, Math.ceil(tree.length / size));
		outbox = Array.from({ length: parts }, (_, index) => ({
			ops: tree.slice(index * size, (index + 1) * size),
			part: index + 1,
			parts,
		}));
	};

	/** Posts what waits, in order, at most 64 batches in any second. */
	const pump = () => {
		if (!treePort) return;
		for (;;) {
			if (resyncWanted) {
				resyncWanted = false;
				startResync();
			}
			if (outbox.length === 0 && ops.length === 0) return;
			const at = now();
			while (sentAt.length > 0 && at - (sentAt[0] as number) >= 1000) sentAt.shift();
			if (sentAt.length >= REMOTE_LIMITS.batchesPerSecond) {
				// Held: later operations join `ops`, concatenated in order.
				if (!timer) {
					timer = true;
					later(
						() => {
							timer = false;
							pump();
						},
						(sentAt[0] as number) + 1000 - at
					);
				}
				return;
			}
			if (outbox.length === 0) {
				if (ops.length > REMOTE_LIMITS.batchOperations) {
					startResync();
					continue;
				}
				outbox.push({ ops });
				ops = [];
			}
			const next = outbox.shift() as Pending;
			seq += 1;
			sentAt.push(at);
			if (next.part === 1) resyncFloor = seq;
			for (const op of next.ops) {
				const waiting = op[0] === 'm' ? methodCalls.get(op[1] as number) : undefined;
				if (waiting) waiting.seq = seq;
			}
			treePort.postMessage(
				next.part === undefined
					? { seq, ops: next.ops }
					: { seq, ops: next.ops, part: next.part, parts: next.parts }
			);
		}
	};

	const onTree = (data: unknown) => {
		if (!Array.isArray(data)) return;
		const [kind, a, b, c] = data as unknown[];
		if (kind === 'e') {
			const node = nodes.get(a as number);
			const listeners = node?.events.get(b as string);
			const payload = (isObject(c) ? c : {}) as WorkerEventPayloadV1;
			// What a person typed or toggled is the element's live state, which a resync builds again (4.3).
			if (node && (b === 'input' || b === 'change')) {
				if (typeof payload.value === 'string') node.value = payload.value;
				if (typeof payload.checked === 'boolean') node.checked = payload.checked;
			}
			if (node && b === 'open-change' && typeof payload.open === 'boolean') {
				node.shown = payload.open;
				// A dialog the person closed stays closed when a resync builds the tree again, and one `show` opened stays open.
				if (!payload.open) {
					node.attributes.delete('open');
					node.opens = 0;
					node.closed = false;
				} else if (!node.closed) node.attributes.set('open', '');
			}
			for (const listener of listeners ?? []) {
				try {
					listener(payload);
				} catch (cause) {
					log('error', `An event listener threw: ${textOf(cause)}`);
				}
			}
		} else if (kind === 'mr') {
			const waiting = methodCalls.get(a as number);
			methodCalls.delete(a as number);
			waiting?.resolve(typeof b === 'boolean' ? b : null);
		} else if (kind === 'h') {
			setContext(a);
		} else if (kind === 'x') {
			if (isObject(b) && 'seq' in b) {
				// A whole batch was refused: its calls answer null, and the tree is sent again whole (D203).
				const refused = b.seq;
				for (const [callId, waiting] of methodCalls)
					if (waiting.seq !== undefined && waiting.seq === refused) {
						methodCalls.delete(callId);
						waiting.resolve(null);
					}
				log('warn', `The renderer refused batch ${String(refused)} (${String(a)}).`);
				if (typeof refused === 'number' && refused >= resyncFloor && refused <= seq) {
					resyncWanted = true;
					schedule();
				}
			} else {
				log('warn', `The renderer refused an operation (${String(a)}): ${textOf(b)}`);
				// Refused for focus (4.4), a close leaves the element open in the frame, an open leaves it as it was, and an
				// attach leaves it where it stood, so the copy a resync builds from says the same.
				if (a === 'focus' && Array.isArray(b)) {
					if (b[0] === 'a' && b[2] === 'open') {
						const node = nodes.get(b[1] as number);
						if (node?.tag === undefined) return;
						if (b[3] === null) {
							node.shown = true;
							node.attributes.set('open', '');
						} else {
							node.opens = Math.max(0, (node.opens ?? 0) - 1);
							if (!node.shown && node.opens === 0) node.attributes.delete('open');
						}
					} else if (b[0] === 'i' && typeof b[1] === 'number' && typeof b[2] === 'number') {
						const id = b[2];
						const node = nodes.get(id);
						const attaches = node?.attaches;
						if (node?.tag === undefined || !attaches) return;
						const index = attaches.findLastIndex((entry) => entry.to === b[1]);
						if (index < 0) return;
						const entry = attaches[index] as PendingAttach;
						entry.count -= 1;
						if (entry.count > 0) return;
						attaches.splice(index, 1);
						if (index === attaches.length) {
							restore(id, entry.from, entry.slot, entry.fromCleared);
							return;
						}
						const next = attaches[index] as PendingAttach;
						next.from = entry.from;
						next.slot = entry.slot;
						next.fromCleared = entry.fromCleared;
					}
				}
			}
		}
	};

	/**
	 * A kit field's `value` and `checked` attributes reflect to their properties, so the later write wins: an attribute
	 * written after the property clears the property here, and the resync, which writes attributes first, keeps it.
	 */
	const reflected = (node: Mirror, name: string) => {
		if (name === 'value') node.value = undefined;
		else if (name === 'checked') node.checked = undefined;
	};
	const live = (id: number): Mirror => {
		const node = nodes.get(id);
		if (!node) throw new Error('This element was removed from the view, and cannot be used again.');
		return node;
	};
	/** Forgets `id` and everything under it, here as the renderer does on `r`. */
	const forget = (id: number) => {
		const node = nodes.get(id);
		if (!node) return;
		nodes.delete(id);
		for (const child of node.children) forget(child);
	};
	const detach = (id: number) => {
		const node = nodes.get(id) as Mirror;
		if (node.parent === undefined) return;
		const siblings = nodes.get(node.parent)?.children;
		if (siblings) siblings.splice(siblings.indexOf(id), 1);
		node.parent = undefined;
	};
	/** Whether `id` or any descendant is an element the renderer can refuse to attach open (`4.4`). */
	const hasOpenable = (id: number): boolean => {
		const stack = [id];
		while (stack.length > 0) {
			const node = nodes.get(stack.pop() as number);
			if (!node) continue;
			if (node.tag === 'violet-dialog' || node.tag === 'violet-select') return true;
			for (const child of node.children) stack.push(child);
		}
		return false;
	};
	/** Puts `id` back where it stood before a refused attach: detached, back in `from`, or forgotten with a gone or cleared `from`. */
	const restore = (
		id: number,
		from: number | undefined,
		slot: number | undefined,
		fromCleared: number | undefined
	) => {
		const node = nodes.get(id);
		if (!node) return;
		detach(id);
		if (from === undefined) return;
		const target = nodes.get(from);
		if (!target || target.cleared !== fromCleared) {
			forget(id);
			return;
		}
		for (let at: number | undefined = from; at !== undefined; at = nodes.get(at)?.parent)
			if (at === id) return;
		node.parent = from;
		node.slot = slot;
		const at =
			slot === undefined
				? -1
				: target.children.findIndex((child) => (nodes.get(child)?.slot ?? 0) > slot);
		if (at >= 0) target.children.splice(at, 0, id);
		else target.children.push(id);
	};

	class Element implements WorkerElementV1 {
		readonly #id: number;
		readonly tag: string;
		constructor(id: number, tag: string) {
			this.#id = id;
			this.tag = tag;
		}
		/** The view's root takes children only: the renderer refuses anything else on node 0. */
		#own(): Mirror {
			if (this.#id === 0) throw new TypeError("The view's root takes children only, by append.");
			return live(this.#id);
		}
		setAttribute(name: string, value: WorkerAttributeValueV1): this {
			if (value === false || value === null || value === undefined)
				return this.removeAttribute(name);
			const text = value === true ? '' : String(value);
			const node = this.#own();
			node.attributes.set(name, text);
			reflected(node, name);
			if (name === 'open') {
				node.opens = (node.opens ?? 0) + 1;
				node.closed = false;
			}
			queue(['a', this.#id, name, text]);
			return this;
		}
		removeAttribute(name: string): this {
			const node = this.#own();
			node.attributes.delete(name);
			reflected(node, name);
			if (name === 'open') {
				node.opens = 0;
				node.closed = true;
			}
			queue(['a', this.#id, name, null]);
			return this;
		}
		setValue(value: string): this {
			this.#own().value = String(value);
			queue(['p', this.#id, 'value', String(value)]);
			return this;
		}
		setChecked(checked: boolean): this {
			this.#own().checked = checked === true;
			queue(['p', this.#id, 'checked', checked === true]);
			return this;
		}
		setText(text: string): this {
			const node = this.#own();
			for (const child of node.children.splice(0)) forget(child);
			node.cleared = (node.cleared ?? 0) + 1;
			node.text = String(text);
			queue(['t', this.#id, String(text)]);
			return this;
		}
		append(...children: WorkerChildV1[]): this {
			const parent = live(this.#id);
			for (const child of flatten(children)) {
				const id = typeof child === 'object' ? idOf(child) : text(String(child));
				const node = live(id);
				let attached = false;
				for (let at: number | undefined = this.#id; at !== undefined; at = nodes.get(at)?.parent) {
					if (at === id) throw new TypeError('An element cannot be appended into itself.');
					if (at === 0) attached = true;
				}
				const from = node.parent;
				const fromNode = from === undefined ? undefined : nodes.get(from);
				const atEnd = from === this.#id && parent.children.at(-1) === id;
				const slot = node.slot;
				const fromCleared = fromNode?.cleared;
				detach(id);
				node.parent = this.#id;
				node.slot = nextSlot++;
				parent.children.push(id);
				if (node.tag !== undefined) {
					if (!attached || !hasOpenable(id)) node.attaches = undefined;
					else {
						if (!node.attaches) node.attaches = [];
						const attaches = node.attaches;
						const last = attaches.at(-1);
						if (last && last.to === this.#id && atEnd) last.count += 1;
						else attaches.push({ to: this.#id, count: 1, from, slot, fromCleared });
					}
				}
				queue(['i', this.#id, id, null]);
			}
			return this;
		}
		remove(): void {
			this.#own();
			detach(this.#id);
			forget(this.#id);
			queue(['r', this.#id]);
		}
		on(type: string, listener: (payload: WorkerEventPayloadV1) => void): () => void {
			const node = this.#own();
			let listeners = node.events.get(type);
			if (!listeners) {
				listeners = new Set();
				node.events.set(type, listeners);
				queue(['l', this.#id, type]);
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}
		call(method: string): Promise<boolean | null> {
			const node = this.#own();
			if (method === 'show') node.closed = false;
			const callId = nextMethodCall++;
			return new Promise((resolve) => {
				methodCalls.set(callId, { resolve });
				queue(['m', callId, this.#id, method]);
			});
		}
		static idOf(element: Element): number {
			return element.#id;
		}
	}
	const idOf = (child: WorkerElementV1): number => {
		if (!(child instanceof Element))
			throw new TypeError('Only elements made by h can be appended.');
		const id = Element.idOf(child);
		if (id === 0) throw new TypeError("The view's root cannot be appended.");
		return id;
	};
	const flatten = (children: readonly WorkerChildV1[]): Array<WorkerElementV1 | string | number> =>
		children.flatMap((child) =>
			Array.isArray(child)
				? flatten(child)
				: child === false || child === null || child === undefined
					? []
					: [child as WorkerElementV1 | string | number]
		);
	const text = (value: string): number => {
		const id = nextId++;
		nodes.set(id, { text: value, attributes: new Map(), events: new Map(), children: [] });
		queue(['t', id, value]);
		return id;
	};
	const root = new Element(0, 'main');
	const h: RemoteV1['h'] = (tag, attributes, ...children) => {
		const id = nextId++;
		nodes.set(id, { tag, attributes: new Map(), events: new Map(), children: [] });
		queue(['c', id, tag]);
		const element = new Element(id, tag);
		for (const [name, value] of Object.entries(attributes ?? {})) element.setAttribute(name, value);
		// Every dialog and select is heard opening and closing, so the copy a resync builds from follows it whether the
		// view listens or not.
		if (tag === 'violet-dialog' || tag === 'violet-select') element.on('open-change', () => {});
		return element.append(...children);
	};

	const readies: Array<(root: WorkerElementV1) => void | Promise<void>> = [];
	const ready = (onReady: (root: WorkerElementV1) => void | Promise<void>) => {
		try {
			const ran = onReady(root);
			if (ran instanceof Promise)
				ran.catch((cause: unknown) => log('error', `The view's start threw: ${textOf(cause)}`));
		} catch (cause) {
			log('error', `The view's start threw: ${textOf(cause)}`);
		}
	};

	// ---- Handlers (3.4, D201, D205).
	let handlers: WorkerHandlersV1 | undefined;
	let peer: RpcPeer | undefined;
	const announce = () => {
		if (!peer || !handlers) return;
		peer.notify('dev.loam/handlers-ready', { sdk: 1, commands: Object.keys(handlers) });
	};
	const contextFor = (callPeer: RpcPeer, call: HandlerCallParams): WorkerCallContextV1 => {
		const { traceId, now: at, randomSeed, config, grants, scope: where } = call.context;
		const granted = new Set(grants);
		const callClient = clientFor(callPeer, { 'dev.loam/call': call.callId });
		const store = storeFor(callPeer, call.callId);
		return {
			traceId,
			config,
			client: callClient,
			scope: where ?? { workspace: '' },
			...(granted.has('clock') && at !== undefined ? { now: () => at } : {}),
			...(granted.has('random') && randomSeed !== undefined
				? { random: mulberry32(randomSeed) }
				: {}),
			...(granted.has('store') ? { store } : {}),
			...(granted.has('documents')
				? {
						documents: {
							get: (document: string) => callClient.call('document-get', { document }),
							list: (options?: object) => callClient.call('document-list', options ?? {}),
							links: (document: string) => callClient.call('document-link-list', { document }),
							content: (document: string) => callClient.call('document-content-get', { document }),
						},
					}
				: {}),
			...(granted.has('events')
				? {
						events: {
							list: (options?: object) => callClient.call('event-list', options ?? {}),
							publish: publishFor(callPeer),
						},
					}
				: {}),
		};
	};
	const runCall = async (
		params: unknown,
		ports: readonly MessagePort[]
	): Promise<CommandResult> => {
		const call = params as HandlerCallParams;
		const port = ports[0];
		if (!port)
			return failure({
				code: 'HANDLER_NO_CALL',
				message: 'A handler call came without its own port.',
				suggestion:
					'The shell transfers a port with each call (D201); this is not the handler’s fault.',
			});
		const callPeer = createPortPeer(port);
		try {
			const command = call.command;
			const handler =
				handlers && typeof command === 'string' && Object.hasOwn(handlers, command)
					? handlers[command]
					: undefined;
			if (typeof handler !== 'function')
				return failure({
					code: 'APP_HANDLER_MISSING',
					message: `The handlers have no \`${String(command)}\`.`,
					suggestion:
						'Add it to `serveWorkerHandlers`, named without the app’s domain, or remove the command from the manifest.',
				});
			let result: unknown;
			try {
				result = await handler(call.input as never, contextFor(callPeer, call));
			} catch (cause) {
				// The shell's own refusal of a request the handler made, as its store's `QUOTA_EXCEEDED` or a publish's.
				const refused = shellRefusalOf(cause);
				if (refused) return failure(refusal(refused));
				// To the console and not the result, which is journaled: what a thrown value says is not the app's
				// answer, and may hold what a log should not (phase 1's 9.7, as the handler frame does).
				log('error', `The handler of \`${command}\` threw: ${thrownText(cause)}`);
				return failure({
					code: 'HANDLER_THREW',
					message: `The handler of \`${command}\` threw.`,
					suggestion:
						"A handler returns `failure(...)`; read the app's console, and fix the code that threw.",
				});
			}
			if (isResult(result) && clones(result)) return result;
			return failure({
				code: 'HANDLER_RESULT_INVALID',
				message: `The handler of \`${command}\` did not return a CommandResult that can be sent.`,
				suggestion:
					'Return `{ success: true, data }` or `{ success: false, error: { code, message } }`.',
			});
		} finally {
			(callPeer as { close(): void }).close();
		}
	};

	// ---- The start: one message on the worker's own scope, then never another.
	const onStart = (event: { data: unknown; ports: readonly MessagePort[] }) => {
		if (mode !== undefined || !isObject(event.data)) return;
		const ports = event.ports ?? [];
		if (event.data.kind === WORKER_VIEW_START && ports.length === 2) {
			mode = 'view';
			[treePort, appPort] = ports as [MessagePort, MessagePort];
		} else if (event.data.kind === WORKER_HANDLERS_START && ports.length === 1) {
			mode = 'handlers';
			appPort = ports[0] as MessagePort;
		} else return;
		scope.removeEventListener('message', onStart);
		const port = appPort as MessagePort;
		for (const line of heldLogs.splice(0)) port.postMessage({ log: line });
		if (mode === 'handlers') {
			for (const answer of answers.values()) answer(noCall());
			answers.clear();
			heldRequests.length = 0;
			const handlerPeer = createPortPeer(port);
			handlerPeer.handle('ping', () => ({}));
			handlerPeer.handle('dev.loam/handler-call', runCall);
			peer = handlerPeer;
			announce();
			return;
		}
		port.onmessage = (message: MessageEvent) => {
			const data = message.data as { id?: unknown; result?: unknown } | null;
			if (!isObject(data) || typeof data.id !== 'number') return;
			const answer = answers.get(data.id);
			if (!answer) return;
			answers.delete(data.id);
			answer(
				isResult(data.result)
					? data.result
					: failure({
							code: 'VIEW_RESULT_INVALID',
							message: 'The shell answered a call with no CommandResult.',
							suggestion: "Read the call's result in the shell; this is not the view's fault.",
						})
			);
		};
		for (const request of heldRequests.splice(0)) send(port, request);
		(treePort as MessagePort).onmessage = (message: MessageEvent) => onTree(message.data);
		setContext((event.data as { context?: unknown }).context);
		for (const onReady of readies.splice(0)) ready(onReady);
		pump();
	};
	// Outside a worker (a test, or a bundler's server pass) there is no start to wait for.
	if (typeof scope.addEventListener === 'function') scope.addEventListener('message', onStart);

	return {
		connectWorkerView(onReady) {
			if (mode === 'view') ready(onReady);
			else if (mode === 'handlers')
				log('warn', 'connectWorkerView runs in a view; this is a handler worker.');
			else readies.push(onReady);
		},
		h,
		client,
		context,
		serveWorkerHandlers(definition) {
			if (handlers) throw new Error('serveWorkerHandlers runs once in a worker.');
			if (mode === 'view')
				log('warn', 'serveWorkerHandlers runs in a handler worker; this is a view.');
			handlers = { ...definition };
			announce();
		},
	};
}
