// The author's side, bundled into a draft: a small element API that records tree operations and batches them.
type Listener = (data: { value?: string; checked?: boolean; detail?: unknown }) => void;
let port: MessagePort;
let next = 1;
let queue: unknown[] = [];
const listeners = new Map<string, Listener>();
const pending = new Map<number, (r: unknown) => void>();
const flush = () => {
	if (queue.length) port.postMessage(queue);
	queue = [];
};
const send = (op: unknown[]) => {
	if (queue.length === 0) queueMicrotask(flush);
	queue.push(op);
};
export class RemoteElement {
	readonly id = next++;
	constructor(readonly tag: string) {
		send(['c', this.id, tag]);
	}
	setAttribute(name: string, value: string) {
		send(['a', this.id, name, String(value)]);
		return this;
	}
	removeAttribute(name: string) {
		send(['a', this.id, name, null]);
	}
	append(...children: Array<RemoteElement | string>) {
		for (const child of children) {
			const node = typeof child === 'string' ? text(child) : child;
			send(['i', this.id, node.id, null]);
		}
		return this;
	}
	remove() {
		send(['r', this.id]);
	}
	on(type: string, listener: Listener) {
		listeners.set(`${this.id}:${type}`, listener);
		send(['l', this.id, type]);
		return this;
	}
	call(method: string): Promise<unknown> {
		const id = next++;
		send(['m', id, this.id, method]);
		return new Promise((resolve) => pending.set(id, resolve));
	}
}
const text = (value: string) => {
	const id = next++;
	send(['t', id, value]);
	return { id };
};
export const root = { id: 0, append: RemoteElement.prototype.append } as unknown as RemoteElement;
export const h = (
	tag: string,
	attrs: Record<string, string> = {},
	...children: Array<RemoteElement | string>
) => {
	const el = new RemoteElement(tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
	return el.append(...children);
};
export const refusals: unknown[] = [];
export function connect(onReady: () => void) {
	self.addEventListener('message', (event: MessageEvent) => {
		if (!event.ports[0]) return;
		port = event.ports[0];
		port.onmessage = ({ data }) => {
			if (data[0] === 'e') listeners.get(`${data[1]}:${data[2]}`)?.(data[3]);
			else if (data[0] === 'mr') pending.get(data[1])?.(data[2]);
			else if (data[0] === 'x') refusals.push(data);
		};
		onReady();
	});
}
