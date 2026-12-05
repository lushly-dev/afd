// Prototype of D189's renderer (phase 7 design measurement M2): the first-party frame applies a worker's tree
// operations to its own DOM, only for allow-listed tags and attributes, and sends back events as plain data.
import allow from './allow.json';

type Spec = { attrs: string[]; events: string[] };
const PLAIN: Record<string, Spec> = Object.fromEntries(
	[
		'div',
		'span',
		'p',
		'h1',
		'h2',
		'h3',
		'ul',
		'ol',
		'li',
		'section',
		'header',
		'footer',
		'strong',
		'em',
		'label',
		'form',
	].map((tag) => [tag, { attrs: [], events: ['click'] }])
);
const SPECS: Record<string, Spec> = { ...PLAIN, ...(allow as Record<string, Spec>) };
const GLOBAL = new Set(['slot', 'role', 'hidden', 'title', 'lang', 'dir', 'tabindex', 'data-part']);
const METHODS = new Set(['focus', 'checkValidity', 'reportValidity', 'show', 'hide']);
const MAX_VALUE = 4096;
const MAX_NODES = 5000;

type Op =
	| ['c', number, string]
	| ['t', number, string]
	| ['a', number, string, string | null]
	| ['i', number, number, number | null]
	| ['r', number]
	| ['l', number, string]
	| ['m', number, number, string];

export function startRenderer(port: MessagePort, root: Element) {
	const nodes = new Map<number, Node>([[0, root]]);
	const refuse = (op: unknown, why: string) =>
		port.postMessage(['x', why, JSON.stringify(op).slice(0, 200)]);
	const allowedAttr = (tag: string, name: string) =>
		GLOBAL.has(name) || name.startsWith('aria-') || SPECS[tag]?.attrs.includes(name);
	const apply = (op: Op) => {
		switch (op[0]) {
			case 'c': {
				const spec = SPECS[op[2]];
				if (!spec || nodes.has(op[1]) || nodes.size >= MAX_NODES) return refuse(op, 'tag');
				nodes.set(op[1], document.createElement(op[2]));
				return;
			}
			case 't':
				if (typeof op[2] !== 'string' || op[2].length > MAX_VALUE) return refuse(op, 'text');
				if (nodes.has(op[1])) (nodes.get(op[1]) as Node).textContent = op[2];
				else if (nodes.size < MAX_NODES) nodes.set(op[1], document.createTextNode(op[2]));
				return;
			case 'a': {
				const el = nodes.get(op[1]);
				if (!(el instanceof Element) || el === root) return refuse(op, 'node');
				const tag = el.localName;
				if (!allowedAttr(tag, op[2])) return refuse(op, 'attr');
				if (op[3] === null) return el.removeAttribute(op[2]);
				if (typeof op[3] !== 'string' || op[3].length > MAX_VALUE) return refuse(op, 'value');
				return el.setAttribute(op[2], op[3]);
			}
			case 'i': {
				const parent = nodes.get(op[1]);
				const child = nodes.get(op[2]);
				const before = op[3] === null ? null : (nodes.get(op[3]) ?? undefined);
				if (!parent || !child || child === root || before === undefined || child.contains(parent))
					return refuse(op, 'insert');
				parent.insertBefore(child, before);
				return;
			}
			case 'r': {
				const node = nodes.get(op[1]);
				if (!node || node === root) return refuse(op, 'node');
				node.parentNode?.removeChild(node);
				const drop = (n: Node) => {
					for (const [id, m] of nodes) if (m === n) nodes.delete(id);
					n.childNodes.forEach(drop);
				};
				drop(node);
				return;
			}
			case 'l': {
				const el = nodes.get(op[1]);
				if (!(el instanceof Element) || !SPECS[el.localName]?.events.includes(op[2]))
					return refuse(op, 'event');
				el.addEventListener(op[2], (event) => {
					const target = event.currentTarget as HTMLInputElement;
					const detail = (event as CustomEvent).detail;
					port.postMessage([
						'e',
						op[1],
						op[2],
						{
							value: typeof target.value === 'string' ? target.value : undefined,
							checked: typeof target.checked === 'boolean' ? target.checked : undefined,
							detail:
								detail === null || ['string', 'number', 'boolean'].includes(typeof detail)
									? detail
									: undefined,
						},
					]);
				});
				return;
			}
			case 'm': {
				const el = nodes.get(op[2]) as unknown as Record<string, (() => unknown) | undefined>;
				if (!el || !METHODS.has(op[3]) || typeof el[op[3]] !== 'function')
					return refuse(op, 'method');
				const result = (el[op[3]] as () => unknown)();
				port.postMessage(['mr', op[1], typeof result === 'boolean' ? result : null]);
				return;
			}
			default:
				refuse(op, 'op');
		}
	};
	port.onmessage = (event: MessageEvent) => {
		if (!Array.isArray(event.data)) return refuse(null, 'batch');
		for (const op of event.data) if (Array.isArray(op)) apply(op as Op);
	};
}
