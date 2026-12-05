/**
 * Phase 7 spike 0a: the worker side of the remote-DOM prototype (D189). An outside author's code builds its interface
 * with `loamRemote.h(tag, props, ...children)` and `loamRemote.root.append(...)`, and gets events back as callbacks.
 * Mutations batch per microtask into one message. There is no `document`: the author has no DOM of its own.
 */
import type { EventMessage, NodeId, Op, RefusedMessage } from './protocol';

type Handler = (event: { type: string; value?: string; checked?: boolean; key?: string }) => void;
type Child = RemoteNode | string | number | false | null | undefined;

let nextId = 1;
let queue: Op[] = [];
let scheduled = false;
const handlers = new Map<NodeId, Map<string, Handler>>();
const refusals: RefusedMessage['refused'] = [];

function emit(op: Op) {
	queue.push(op);
	if (scheduled) return;
	scheduled = true;
	queueMicrotask(() => {
		scheduled = false;
		const ops = queue;
		queue = [];
		postMessage({ ops });
	});
}

export class RemoteNode {
	readonly id: NodeId;
	parent: RemoteNode | undefined;
	readonly children: RemoteNode[] = [];
	constructor(id: NodeId) {
		this.id = id;
	}
	append(...children: Child[]): this {
		for (const child of children) this.insertBefore(child, undefined);
		return this;
	}
	insertBefore(child: Child, before: RemoteNode | undefined): this {
		const node = toNode(child);
		if (!node) return this;
		node.parent?.removeChild(node);
		const at = before ? this.children.indexOf(before) : -1;
		if (at < 0) this.children.push(node);
		else this.children.splice(at, 0, node);
		node.parent = this;
		emit(['insert', this.id, node.id, before?.id ?? 0]);
		return this;
	}
	removeChild(node: RemoteNode): void {
		const at = this.children.indexOf(node);
		if (at >= 0) this.children.splice(at, 1);
		node.parent = undefined;
		emit(['remove', node.id]);
	}
	remove(): void {
		this.parent?.removeChild(this);
	}
	replaceChildren(...children: Child[]): this {
		for (const child of [...this.children]) this.removeChild(child);
		return this.append(...children);
	}
}

export class RemoteText extends RemoteNode {
	#data: string;
	constructor(data: string) {
		super(nextId++);
		this.#data = data;
		emit(['text', this.id, data]);
	}
	get data() {
		return this.#data;
	}
	set data(value: string) {
		this.#data = String(value);
		emit(['data', this.id, this.#data]);
	}
}

export class RemoteElement extends RemoteNode {
	readonly tag: string;
	constructor(tag: string) {
		super(nextId++);
		this.tag = tag;
		emit(['element', this.id, tag]);
	}
	set(name: string, value: string | number | boolean | null | undefined): this {
		if (value === null || value === undefined || value === false) emit(['unset', this.id, name]);
		else emit(['set', this.id, name, typeof value === 'object' ? String(value) : value]);
		return this;
	}
	on(type: string, handler: Handler | undefined): this {
		let mine = handlers.get(this.id);
		if (!mine) {
			mine = new Map();
			handlers.set(this.id, mine);
		}
		if (handler) {
			if (!mine.has(type)) emit(['listen', this.id, type]);
			mine.set(type, handler);
		} else if (mine.delete(type)) emit(['unlisten', this.id, type]);
		return this;
	}
	focus(): void {
		emit(['call', this.id, 'focus']);
	}
}

function toNode(child: Child): RemoteNode | undefined {
	if (child === false || child === null || child === undefined) return undefined;
	if (child instanceof RemoteNode) return child;
	return new RemoteText(String(child));
}

type Props = Record<string, string | number | boolean | Handler | null | undefined>;

/** An element with attributes, properties and `on<event>` handlers, and its children. */
export function h(tag: string, props: Props | null = null, ...children: Child[]): RemoteElement {
	const element = new RemoteElement(tag);
	for (const [key, value] of Object.entries(props ?? {})) {
		if (typeof value === 'function') element.on(key.slice(2).toLowerCase(), value);
		else element.set(key, value);
	}
	element.append(...children);
	return element;
}

/** The mount point the frame owns. */
export const root = new RemoteNode(0);

self.addEventListener('message', (message: MessageEvent) => {
	const data = message.data as Partial<EventMessage & RefusedMessage> | null;
	if (data?.event) {
		const { id, type, ...rest } = data.event;
		handlers.get(id)?.get(type)?.({ type, ...rest });
	} else if (data?.refused) refusals.push(...data.refused);
});

/** What the frame refused so far. */
export const refused = () => [...refusals];
