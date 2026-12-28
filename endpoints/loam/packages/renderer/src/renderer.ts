/**
 * @fileoverview The renderer (phase 7 specification, section 4, D191, D202, D203): applies a worker view's tree
 * operations to the frame's own DOM, only within the allow-list, and answers on the tree port with events, method
 * results and refusals as plain data. Nothing from the worker is ever a tag, attribute, event or method name until it
 * is found in a `Map` built from the allow-list, so `constructor` or `toString` is never one (3.5). It journals
 * nothing; each refusal goes to the worker (4.5).
 */

import { type AllowedValueType, RENDERER_ALLOW_LIST } from './allow.js';
import {
	type EventPayload,
	RENDERER_LIMITS,
	type RefusalReason,
	type RendererHostContext,
	type RendererMessage,
} from './protocol.js';

interface TagRule {
	attributes: ReadonlyMap<string, string>;
	events: ReadonlySet<string>;
	properties: ReadonlySet<string>;
}

const TYPES = new Map<string, AllowedValueType>(Object.entries(RENDERER_ALLOW_LIST.types));
const GLOBAL = new Map<string, string>(Object.entries(RENDERER_ALLOW_LIST.global));
const TAGS = new Map<string, TagRule>(
	Object.entries(RENDERER_ALLOW_LIST.tags).map(([tag, rule]) => [
		tag,
		{
			attributes: new Map(Object.entries(rule.attributes)),
			events: new Set(rule.events),
			properties: new Set(rule.properties),
		},
	])
);
const METHODS = new Set<string>(RENDERER_ALLOW_LIST.methods);
/**
 * What moves focus (4.4, T13): `focus` itself; `reportValidity`, which focuses an invalid control; `show` and
 * setting `open` on `violet-select` and `violet-dialog`, which focus the listbox or the dialog; and `hide` and
 * removing `open` from an open one, which move focus back to the control that opened it (#4858). Each runs only
 * while the frame's document has focus, and is otherwise refused with `focus`.
 */
const FOCUS_METHODS = new Set(['focus', 'reportValidity', 'show', 'hide']);
const FOCUS_ATTRIBUTES = new Set(['open']);
/**
 * The open elements in `node`'s subtree: attached, each focuses itself on the next frame, as `show` does (4.4). An
 * element the kit has not upgraded yet holds only the attribute, and opens when it upgrades.
 */
const openIn = (node: Node): Array<Element & { open?: boolean }> =>
	node instanceof Element
		? [node, ...node.querySelectorAll('*')].filter(
				(each) => (each as { open?: unknown }).open === true || each.hasAttribute('open')
			)
		: [];
/** Fields the renderer sets `autocomplete="off"` on itself (4.2): a worker may not name `autocomplete`. */
const NO_AUTOFILL = new Set(['violet-text-field', 'violet-text-area']);
const PATTERNS = new Map<string, RegExp>();
for (const [name, type] of TYPES)
	if (type.type === 'string' && type.pattern) PATTERNS.set(name, new RegExp(type.pattern));
const SCOPED_ID = new RegExp(`^${RENDERER_ALLOW_LIST.scopedId}$`);
const INTEGER = /^-?(0|[1-9][0-9]*)$/;
const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
/** The longest string a refusal echoes, so a refusal is never larger than what it refuses. */
const ECHO_LENGTH = 256;

export interface RendererOptions {
	/** The tree's id prefix (4.2), such as `t1-`. */
	prefix: string;
	/** Whether the frame's document has focus (4.4); the bootstrap passes `document.hasFocus`. */
	hasFocus(): boolean;
	/** The clock, in milliseconds; a test passes its own. */
	now?(): number;
}

export interface Renderer {
	/** Forwards the host context to the worker as `['h', context]` (3.3). */
	hostContext(context: RendererHostContext): void;
	/** Operations' refusals counted but not reported, past 100 a second (4.5); a batch's own refusal is always sent. */
	readonly unreported: number;
	/** Live nodes, the root not counted. */
	readonly size: number;
}

/** A value checked against its closed type (D202): what to write, or `undefined` when it does not fit. */
function admitValue(typeName: string, value: string, prefix: string): string | undefined {
	const type = TYPES.get(typeName);
	if (!type || value.length > RENDERER_LIMITS.valueLength) return undefined;
	switch (type.type) {
		case 'boolean':
			return value === '' ? '' : undefined;
		case 'enum':
			return type.values.includes(value) ? value : undefined;
		case 'number': {
			if (!(type.integer ? INTEGER : DECIMAL).test(value)) return undefined;
			const number = Number(value);
			return number >= type.min && number <= type.max ? value : undefined;
		}
		case 'string': {
			if (value.length > type.maxLength) return undefined;
			const pattern = PATTERNS.get(typeName);
			return pattern && !pattern.test(value) ? undefined : value;
		}
		case 'idref':
			return SCOPED_ID.test(value) ? prefix + value : undefined;
		case 'idrefs': {
			const ids = value.split(' ');
			return ids.every((id) => SCOPED_ID.test(id))
				? ids.map((id) => prefix + id).join(' ')
				: undefined;
		}
		default:
			return undefined;
	}
}

/**
 * An operation as a refusal echoes it: plain data, every string cut short. Read by index only: a structured clone keeps
 * an array's own properties, so a worker's array may carry its own `slice` or `map`.
 */
function echo(value: unknown, depth = 0): unknown {
	if (typeof value === 'string') return value.slice(0, ECHO_LENGTH);
	if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
	if (Array.isArray(value) && depth === 0) {
		const out: unknown[] = [];
		for (let index = 0; index < Math.min(value.length, 5); index += 1)
			out.push(echo(value[index], depth + 1));
		return out;
	}
	return null;
}

const isId = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A batch's own fields, or `undefined` when it is not a batch (D203). */
function readBatch(
	data: unknown
): { seq: number; ops: unknown[]; part?: number; parts?: number } | undefined {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
	const record = data as Record<string, unknown>;
	const { seq, ops, part, parts } = record;
	if (!Number.isSafeInteger(seq) || (seq as number) < 0 || !Array.isArray(ops)) return undefined;
	if ((part === undefined) !== (parts === undefined)) return undefined;
	if (part !== undefined) {
		if (!Number.isSafeInteger(part) || !Number.isSafeInteger(parts)) return undefined;
		if ((part as number) < 1 || (part as number) > (parts as number)) return undefined;
	}
	return {
		seq: seq as number,
		ops,
		...(part === undefined ? {} : { part: part as number, parts: parts as number }),
	};
}

/** A tree's ids and listeners: the live tree in the frame, or a resync's, built detached until its last part. */
interface Tree {
	root: Element;
	nodes: Map<number, Node>;
	idOf: WeakMap<Node, number>;
	/** Each element's forwarded event types, so a second `l` adds no second listener. */
	listening: WeakMap<Element, Set<string>>;
}

const makeTree = (root: Element): Tree => ({
	root,
	nodes: new Map<number, Node>([[0, root]]),
	idOf: new WeakMap<Node, number>([[root, 0]]),
	listening: new WeakMap(),
});

/**
 * Starts rendering the worker's tree into `root` (node `0`), answering on `port`. One renderer per tree; the frame
 * holds one tree (3.3).
 */
export function startRenderer(
	port: MessagePort,
	root: Element,
	options: RendererOptions
): Renderer {
	const now = options.now ?? (() => Date.now());
	const prefix = options.prefix;
	let live = makeTree(root);
	/** The tree operations apply to: the live one, or a resync's while its parts arrive. */
	let tree = live;
	/** The last batch read in order: the first batch is `seq` 1, and each next is one more (D203). */
	let lastSeq = 0;
	let batchWindow = 0;
	let batchCount = 0;
	let refusalWindow = 0;
	let refusalCount = 0;
	let unreported = 0;
	/**
	 * A resync in progress (D203): each part is applied as it arrives to a detached tree, so nothing a worker sent is
	 * held unchecked and the tree stays within 4.5's limits; the last part puts it in place of the live tree.
	 */
	let resync: { parts: number; next: number; seq: number; tree: Tree } | undefined;

	const post = (message: RendererMessage) => port.postMessage(message);
	/**
	 * A batch's own refusal is always reported, whatever the count this second: the worker must learn that a batch was
	 * not applied, and one batch earns at most one (D203).
	 */
	const refuseBatch = (reason: RefusalReason, seq: number | null): void => {
		post(['x', reason, { seq }]);
	};
	const refuse = (reason: RefusalReason, operation: unknown): void => {
		const second = Math.floor(now() / 1000);
		if (second !== refusalWindow) {
			refusalWindow = second;
			refusalCount = 0;
		}
		if (refusalCount >= RENDERER_LIMITS.refusalsPerSecond) {
			unreported += 1;
			return;
		}
		refusalCount += 1;
		post(['x', reason, operation]);
	};
	const refuseOp = (reason: RefusalReason, op: unknown) => refuse(reason, echo(op));

	const element = (id: unknown): Element | undefined => {
		if (!isId(id) || id === 0) return undefined;
		const node = tree.nodes.get(id);
		return node instanceof Element ? node : undefined;
	};
	const ruleOf = (target: Element): TagRule | undefined => TAGS.get(target.localName);

	/** Forgets `node` and every id in its subtree. */
	const forget = (node: Node): void => {
		const stack: Node[] = [node];
		while (stack.length > 0) {
			const next = stack.pop() as Node;
			const id = tree.idOf.get(next);
			if (id !== undefined && tree.nodes.get(id) === next) tree.nodes.delete(id);
			for (const child of Array.from(next.childNodes)) stack.push(child);
		}
	};

	const create = (id: number, node: Node): void => {
		tree.nodes.set(id, node);
		tree.idOf.set(node, id);
	};
	const full = () => tree.nodes.size - 1 >= RENDERER_LIMITS.nodes;

	const forward = (target: Element, id: number, type: string) => (event: Event) => {
		const source = target as Element & { value?: unknown; checked?: unknown; open?: unknown };
		const detail = (event as CustomEvent).detail as unknown;
		const payload: EventPayload = {};
		if (typeof source.value === 'string') payload.value = source.value;
		if (typeof source.checked === 'boolean') payload.checked = source.checked;
		if (type === 'open-change' && typeof source.open === 'boolean') payload.open = source.open;
		if (
			detail === null ||
			typeof detail === 'string' ||
			typeof detail === 'boolean' ||
			(typeof detail === 'number' && Number.isFinite(detail))
		)
			payload.detail = detail;
		post(['e', id, type, payload]);
	};

	/** Applies one operation, or refuses it with 4.5's reason. */
	const apply = (op: unknown) => {
		if (!Array.isArray(op) || typeof op[0] !== 'string') return refuseOp('batch', op);
		switch (op[0]) {
			case 'c': {
				const [, id, tag] = op as unknown[];
				if (op.length !== 3 || typeof tag !== 'string') return refuseOp('batch', op);
				if (!isId(id) || id === 0 || tree.nodes.has(id)) return refuseOp('node', op);
				if (!TAGS.has(tag)) return refuseOp('tag', op);
				if (full()) return refuseOp('limit', op);
				const made = document.createElement(tag);
				if (NO_AUTOFILL.has(tag)) made.setAttribute('autocomplete', 'off');
				return create(id, made);
			}
			case 't': {
				const [, id, text] = op as unknown[];
				if (op.length !== 3) return refuseOp('batch', op);
				if (typeof text !== 'string' || text.length > RENDERER_LIMITS.valueLength)
					return refuseOp('value', op);
				if (!isId(id) || id === 0) return refuseOp('node', op);
				const existing = tree.nodes.get(id);
				if (existing) {
					// An element's text replaces its children, so their ids go with them.
					for (const child of Array.from(existing.childNodes)) forget(child);
					existing.textContent = text;
					return;
				}
				if (full()) return refuseOp('limit', op);
				return create(id, document.createTextNode(text));
			}
			case 'a': {
				const [, id, name, value] = op as unknown[];
				if (op.length !== 4 || typeof name !== 'string') return refuseOp('batch', op);
				const target = element(id);
				const rule = target && ruleOf(target);
				if (!target || !rule) return refuseOp('node', op);
				const typeName = rule.attributes.get(name) ?? GLOBAL.get(name);
				if (typeName === undefined) return refuseOp('attr', op);
				if (value === null) {
					// Closing an open select or dialog moves focus back to what opened it, as opening moves it in.
					const closes =
						FOCUS_ATTRIBUTES.has(name) &&
						target.isConnected &&
						(target as { open?: unknown }).open === true;
					if (closes && !options.hasFocus()) return refuseOp('focus', op);
					return target.removeAttribute(name);
				}
				if (typeof value !== 'string') return refuseOp('value', op);
				if (FOCUS_ATTRIBUTES.has(name) && !options.hasFocus()) return refuseOp('focus', op);
				const admitted = admitValue(typeName, value, prefix);
				if (admitted === undefined) return refuseOp('value', op);
				return target.setAttribute(name, admitted);
			}
			case 'p': {
				const [, id, name, value] = op as unknown[];
				if (op.length !== 4 || typeof name !== 'string') return refuseOp('batch', op);
				const target = element(id);
				const rule = target && ruleOf(target);
				if (!target || !rule) return refuseOp('node', op);
				if (!rule.properties.has(name)) return refuseOp('attr', op);
				if (name === 'value') {
					if (typeof value !== 'string' || value.length > RENDERER_LIMITS.valueLength)
						return refuseOp('value', op);
					(target as Element & { value: string }).value = value;
					return;
				}
				if (typeof value !== 'boolean') return refuseOp('value', op);
				(target as Element & { checked: boolean }).checked = value;
				return;
			}
			case 'i': {
				const [, parentId, id, beforeId] = op as unknown[];
				if (op.length !== 4) return refuseOp('batch', op);
				const parent = isId(parentId) ? tree.nodes.get(parentId) : undefined;
				const child = isId(id) && id !== 0 ? tree.nodes.get(id) : undefined;
				const before =
					beforeId === null ? null : isId(beforeId) ? tree.nodes.get(beforeId) : undefined;
				if (
					!(parent instanceof Element) ||
					!child ||
					before === undefined ||
					(before !== null && before.parentNode !== parent) ||
					child.contains(parent)
				)
					return refuseOp('insert', op);
				// Attaching an open select focuses it, so it waits for the frame's focus like `show` (T13).
				if (parent.isConnected && !options.hasFocus() && openIn(child).length > 0)
					return refuseOp('focus', op);
				parent.insertBefore(child, before);
				return;
			}
			case 'r': {
				const [, id] = op as unknown[];
				if (op.length !== 2) return refuseOp('batch', op);
				const node = isId(id) && id !== 0 ? tree.nodes.get(id) : undefined;
				if (!node) return refuseOp('node', op);
				node.parentNode?.removeChild(node);
				return forget(node);
			}
			case 'l': {
				const [, id, type] = op as unknown[];
				if (op.length !== 3 || typeof type !== 'string') return refuseOp('batch', op);
				const target = element(id);
				const rule = target && ruleOf(target);
				if (!target || !rule) return refuseOp('node', op);
				if (!rule.events.has(type)) return refuseOp('event', op);
				let types = tree.listening.get(target);
				if (!types) {
					types = new Set();
					tree.listening.set(target, types);
				}
				if (types.has(type)) return;
				types.add(type);
				target.addEventListener(type, forward(target, id as number, type));
				return;
			}
			case 'm': {
				const [, callId, id, method] = op as unknown[];
				if (op.length !== 4 || !isId(callId) || typeof method !== 'string')
					return refuseOp('batch', op);
				const target = element(id);
				const callable = target as unknown as Record<string, unknown> | undefined;
				if (!target || !ruleOf(target)) {
					refuseOp('node', op);
				} else if (!METHODS.has(method) || typeof callable?.[method] !== 'function') {
					refuseOp('method', op);
				} else if (FOCUS_METHODS.has(method) && !options.hasFocus()) {
					refuseOp('focus', op);
				} else {
					let result: unknown = null;
					try {
						result = (callable[method] as () => unknown).call(target);
					} catch {
						result = null;
					}
					return post(['mr', callId, typeof result === 'boolean' ? result : null]);
				}
				return post(['mr', callId, null]);
			}
			default:
				return refuseOp('batch', op);
		}
	};

	/** Applies a batch's operations to `into`; an operation that throws is refused, and the rest still apply. */
	const applyAll = (ops: readonly unknown[], into: Tree) => {
		tree = into;
		try {
			for (let index = 0; index < ops.length; index += 1) {
				const op = ops[index];
				try {
					apply(op);
				} catch {
					refuseOp('batch', op);
				}
			}
		} finally {
			tree = live;
		}
	};

	/**
	 * Puts a finished resync's tree in place of the live one: its nodes move under `root`, keeping their listeners, and
	 * every id of the old tree is forgotten with it.
	 */
	const commit = (built: Tree): void => {
		// A resync that ends while the frame does not have focus attaches no open element: each closes, and is refused.
		if (!options.hasFocus())
			for (const open of openIn(built.root)) {
				open.removeAttribute('open');
				open.open = false;
				refuse('focus', ['a', built.idOf.get(open) ?? null, 'open', '']);
			}
		root.replaceChildren(...Array.from(built.root.childNodes));
		built.nodes.set(0, root);
		built.idOf.set(root, 0);
		built.root = root;
		live = built;
		tree = live;
	};

	const receive = (data: unknown) => {
		const batch = readBatch(data);
		if (!batch) {
			const seq = (data as { seq?: unknown } | null)?.seq;
			return refuseBatch('batch', Number.isSafeInteger(seq) ? (seq as number) : null);
		}
		// A repeat, a fall and a gap are each out of order: refused whole, and the `seq` expected next is unchanged, so a
		// stray post cannot move the SDK's stream (D203; a gap refused by the owner's decision of 2026-12-06).
		if (batch.seq !== lastSeq + 1) return refuseBatch('batch', batch.seq);
		lastSeq = batch.seq;
		const second = Math.floor(now() / 1000);
		if (second !== batchWindow) {
			batchWindow = second;
			batchCount = 0;
		}
		batchCount += 1;
		if (batchCount > RENDERER_LIMITS.batchesPerSecond) {
			resync = undefined;
			return refuseBatch('rate', batch.seq);
		}
		if (batch.ops.length > RENDERER_LIMITS.batchOperations) {
			resync = undefined;
			return refuseBatch('limit', batch.seq);
		}
		if (batch.part === undefined) {
			if (resync) {
				refuseBatch('batch', resync.seq);
				resync = undefined;
			}
			return applyAll(batch.ops, live);
		}
		if (batch.part === 1) {
			if (resync) refuseBatch('batch', resync.seq);
			resync = {
				parts: batch.parts as number,
				next: 1,
				seq: batch.seq - 1,
				tree: makeTree(document.createElement(root.localName)),
			};
		}
		if (
			!resync ||
			batch.parts !== resync.parts ||
			batch.part !== resync.next ||
			batch.seq !== resync.seq + 1
		) {
			resync = undefined;
			return refuseBatch('batch', batch.seq);
		}
		applyAll(batch.ops, resync.tree);
		resync.next += 1;
		resync.seq = batch.seq;
		if (batch.part < resync.parts) return;
		const built = resync.tree;
		resync = undefined;
		commit(built);
	};

	port.onmessage = (event: MessageEvent) => receive(event.data);

	return {
		hostContext(context) {
			post(['h', context]);
		},
		get unreported() {
			return unreported;
		},
		get size() {
			return live.nodes.size - 1;
		},
	};
}
