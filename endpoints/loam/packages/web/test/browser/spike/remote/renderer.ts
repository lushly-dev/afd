/**
 * Phase 7 spike 0a: the frame side of the remote-DOM prototype (D189). It renders a worker's operations into real
 * elements, and only from its allow-list: a tag it does not list is refused, as is any attribute or event it does not
 * list for that tag. It never parses markup (text is `createTextNode`), never sets a URL, a `style`, an `on*` handler or
 * an `id`, and copies back from an event only `value`, `checked` and `key`.
 *
 * The kit's attributes are read from `foundations/fast-af/packages/violet-elements/src/<name>/violet-<name>.ts` (their
 * `attr(...)` lines). A label of a checkbox or switch is its slotted text.
 */
import type { EventMessage, NodeId, Op, RefusedMessage } from './protocol';

interface Rule {
	/** Attributes, set as strings. */
	attributes?: readonly string[];
	/** Boolean properties, reflected as boolean attributes. */
	booleans?: readonly string[];
	events?: readonly string[];
	methods?: readonly string[];
}

/** Attributes any allowed element takes: a slot, `hidden`, a title and the ARIA that names or describes in text. */
const GLOBAL_ATTRIBUTES = [
	'slot',
	'title',
	'aria-label',
	'aria-description',
	'aria-live',
	'role',
] as const;
const ROLES = new Set([
	'group',
	'list',
	'listitem',
	'region',
	'status',
	'note',
	'heading',
	'presentation',
	'none',
]);
const FIELD = ['label', 'placeholder', 'value', 'supporting-text', 'error-text', 'name'] as const;
const FIELD_FLAGS = ['disabled', 'readonly', 'invalid', 'required'] as const;
const PLAIN: Rule = {};

/** The allow-list: SDK 1's kit elements (`KIT_ELEMENT_NAMES_V1`) that load no URL, and plain text containers. */
export const ALLOW: Readonly<Record<string, Rule>> = {
	'violet-button': {
		attributes: ['appearance', 'type'],
		booleans: ['disabled'],
		events: ['click'],
		methods: ['focus'],
	},
	'violet-badge': {
		attributes: ['appearance', 'color', 'size', 'icon', 'label'],
		booleans: ['decorative'],
	},
	'violet-checkbox': {
		attributes: ['name', 'value', 'error-text'],
		booleans: ['checked', 'indeterminate', 'disabled', 'inline', 'invalid', 'required'],
		events: ['change', 'input'],
		methods: ['focus'],
	},
	'violet-switch': {
		attributes: ['name', 'value', 'error-text'],
		booleans: ['checked', 'disabled', 'inline', 'invalid', 'required'],
		events: ['change', 'input'],
		methods: ['focus'],
	},
	'violet-text-field': {
		attributes: [...FIELD, 'type', 'min', 'max', 'step', 'autocomplete', 'inputmode'],
		booleans: [...FIELD_FLAGS],
		events: ['input', 'change', 'keydown'],
		methods: ['focus'],
	},
	'violet-text-area': {
		attributes: [...FIELD, 'rows'],
		booleans: [...FIELD_FLAGS],
		events: ['input', 'change', 'keydown'],
		methods: ['focus'],
	},
	'violet-select': {
		attributes: ['label', 'placeholder', 'supporting-text', 'error-text', 'name', 'value'],
		booleans: ['disabled', 'required', 'invalid'],
		events: ['change'],
		methods: ['focus'],
	},
	'violet-option': { attributes: ['label', 'value'], booleans: ['selected', 'disabled'] },
	'violet-divider': { attributes: ['appearance', 'orientation'], booleans: ['decorative'] },
	'violet-empty-state': { attributes: ['heading', 'message', 'appearance', 'orientation'] },
	'violet-icon': { attributes: ['icon', 'label'], booleans: ['decorative'] },
	div: PLAIN,
	span: PLAIN,
	p: PLAIN,
	h1: PLAIN,
	h2: PLAIN,
	h3: PLAIN,
	ul: PLAIN,
	ol: PLAIN,
	li: PLAIN,
	section: PLAIN,
	strong: PLAIN,
	em: PLAIN,
	small: PLAIN,
	table: PLAIN,
	thead: PLAIN,
	tbody: PLAIN,
	tr: PLAIN,
	th: PLAIN,
	td: PLAIN,
};

const MAX_TEXT = 10_000;
const MAX_NODES = 5_000;

export interface Renderer {
	/** Applies one batch; answers what it refused. */
	apply(ops: unknown): RefusedMessage['refused'];
	readonly size: number;
	/** The element a node id names, for a test's click. */
	element(id: NodeId): Element | undefined;
}

/**
 * Renders into `mount`, sending events with `send`. `ops` comes from an untrusted worker, so every field is checked
 * here, not only typed.
 */
export function createRenderer(mount: Element, send: (message: EventMessage) => void): Renderer {
	const nodes = new Map<NodeId, Node>([[0, mount]]);
	const rules = new Map<NodeId, Rule>();
	const listening = new Map<NodeId, Map<string, EventListener>>();
	const doc = mount.ownerDocument;

	const node = (id: unknown): Node | undefined =>
		typeof id === 'number' ? nodes.get(id) : undefined;
	const fresh = (id: unknown) => typeof id === 'number' && id > 0 && !nodes.has(id);

	function allowed(rule: Rule, name: unknown, value: unknown): boolean {
		if (typeof name !== 'string') return false;
		if (name === 'hidden' || (rule.booleans ?? []).includes(name))
			return typeof value === 'boolean';
		if (typeof value !== 'string' && typeof value !== 'number') return false;
		if (String(value).length > MAX_TEXT) return false;
		if (name === 'role') return ROLES.has(String(value));
		return (
			(rule.attributes ?? []).includes(name) ||
			(GLOBAL_ATTRIBUTES as readonly string[]).includes(name)
		);
	}

	function listen(id: NodeId, element: Element, type: string) {
		let mine = listening.get(id);
		if (!mine) {
			mine = new Map();
			listening.set(id, mine);
		}
		if (mine.has(type)) return;
		const listener: EventListener = (event) => {
			const target = event.currentTarget as Element & { value?: unknown; checked?: unknown };
			const out: EventMessage['event'] = { id, type };
			if (typeof target.value === 'string') out.value = target.value.slice(0, MAX_TEXT);
			if (typeof target.checked === 'boolean') out.checked = target.checked;
			if (event instanceof KeyboardEvent) out.key = event.key.slice(0, 32);
			send({ event: out });
		};
		mine.set(type, listener);
		element.addEventListener(type, listener);
	}

	function applyOne(op: Op): string | undefined {
		if (!Array.isArray(op)) return 'not an operation';
		const [kind, id] = op;
		switch (kind) {
			case 'element': {
				const tag = op[2];
				if (!fresh(id)) return 'id in use or invalid';
				if (typeof tag !== 'string' || !Object.hasOwn(ALLOW, tag))
					return `tag ${String(tag).slice(0, 40)} not allowed`;
				if (nodes.size >= MAX_NODES) return 'too many nodes';
				nodes.set(id, doc.createElement(tag));
				rules.set(id, ALLOW[tag] as Rule);
				return undefined;
			}
			case 'text': {
				if (!fresh(id)) return 'id in use or invalid';
				if (typeof op[2] !== 'string' || op[2].length > MAX_TEXT) return 'text not a string';
				nodes.set(id, doc.createTextNode(op[2]));
				return undefined;
			}
			case 'data': {
				const text = node(id);
				if (!(text instanceof Text) || typeof op[2] !== 'string' || op[2].length > MAX_TEXT)
					return 'not a text node';
				text.data = op[2];
				return undefined;
			}
			case 'set':
			case 'unset': {
				const element = node(id);
				const rule = rules.get(id as NodeId);
				const name = op[2];
				const value =
					kind === 'set'
						? op[3]
						: name === 'hidden' || (rule?.booleans ?? []).includes(String(name))
							? false
							: '';
				if (!(element instanceof Element) || !rule) return 'not an element';
				if (!allowed(rule, name, value))
					return `${String(name).slice(0, 40)} not allowed on ${element.localName}`;
				if (typeof value === 'boolean') element.toggleAttribute(name, value);
				else if (kind === 'unset') element.removeAttribute(name);
				else element.setAttribute(name, String(value));
				return undefined;
			}
			case 'insert': {
				const parent = node(id);
				const child = node(op[2]);
				const before = op[3] === 0 ? null : node(op[3]);
				if (!parent || !child || child === mount || before === undefined) return 'unknown node';
				if (parent instanceof Text) return 'a text node has no children';
				if (child.contains(parent)) return 'a cycle';
				if (before && before.parentNode !== parent) return 'before is not a child';
				parent.insertBefore(child, before);
				return undefined;
			}
			case 'remove': {
				const target = node(id);
				if (!target || target === mount) return 'unknown node';
				target.parentNode?.removeChild(target);
				return undefined;
			}
			case 'listen':
			case 'unlisten': {
				const element = node(id);
				const rule = rules.get(id as NodeId);
				const type = op[2];
				if (!(element instanceof Element) || !rule) return 'not an element';
				if (typeof type !== 'string' || !(rule.events ?? []).includes(type))
					return `event ${String(type).slice(0, 40)} not allowed on ${element.localName}`;
				if (kind === 'listen') listen(id as NodeId, element, type);
				else {
					const listener = listening.get(id as NodeId)?.get(type);
					if (listener) element.removeEventListener(type, listener);
					listening.get(id as NodeId)?.delete(type);
				}
				return undefined;
			}
			case 'call': {
				const element = node(id) as (Element & { focus?: () => void }) | undefined;
				const rule = rules.get(id as NodeId);
				if (!element || !rule || op[2] !== 'focus' || !(rule.methods ?? []).includes('focus'))
					return 'method not allowed';
				element.focus?.();
				return undefined;
			}
			default:
				return `unknown operation ${String(kind).slice(0, 40)}`;
		}
	}

	return {
		apply(ops) {
			const refused: RefusedMessage['refused'] = [];
			if (!Array.isArray(ops)) return [{ op: 'batch', reason: 'not an array' }];
			for (const op of ops) {
				const reason = applyOne(op as Op);
				if (reason) refused.push({ op: Array.isArray(op) ? String(op[0]) : typeof op, reason });
			}
			return refused;
		},
		get size() {
			return nodes.size;
		},
		element(id) {
			const found = nodes.get(id);
			return found instanceof Element ? found : undefined;
		},
	};
}
