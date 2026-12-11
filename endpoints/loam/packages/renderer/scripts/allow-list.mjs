/**
 * The renderer's allow-list (phase 7 specification, 4.2 to 4.4, D202), generated from Violet's custom-elements
 * manifest with 4.2's exceptions applied. Pure: `generate-allow.mjs` writes its result to `src/allow.generated.json`,
 * and `test/allow.test.ts` fails when the manifest and that file differ.
 *
 * Every attribute has a closed value type (D202), named once in `types` and referred to by name: an enum, a boolean
 * (present as `""`, or removed), a ranged number, a length-bounded string, or a scoped id (`idref`, `idrefs`). None is
 * a URL. A manifest attribute this file does not type is an error, so a new attribute in the kit joins worker views
 * only after someone gives it a type here.
 */

/** The 18 Violet elements of `KIT_ELEMENT_NAMES_V1` (the SDK's `WORKER_KIT_ELEMENT_NAMES_V1`, 4.2). */
export const WORKER_KIT_TAGS = [
	'violet-alert',
	'violet-badge',
	'violet-button',
	'violet-checkbox',
	'violet-dialog',
	'violet-divider',
	'violet-empty-state',
	'violet-icon',
	'violet-icon-button',
	'violet-option',
	'violet-segment',
	'violet-segmented-control',
	'violet-select',
	'violet-slider',
	'violet-spinner',
	'violet-switch',
	'violet-text-area',
	'violet-text-field',
];

/** 4.2's plain tags: text and structure, nothing that loads. */
export const PLAIN_TAGS = [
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
];

/** 4.4's methods, each called with no arguments. */
export const METHODS = ['focus', 'checkValidity', 'reportValidity', 'show', 'hide'];

/** 4.5: the longest text or attribute value. */
const MAX_VALUE = 4096;

/** A scoped id as an author writes it (4.2); the renderer prefixes it with the tree's own prefix. */
export const SCOPED_ID = '[a-z][a-z0-9-]{0,63}';

const TRUE_FALSE = ['true', 'false'];

/** WAI-ARIA 1.2's concrete roles; an abstract role is never valid on an element. */
const ROLES = [
	'alert',
	'alertdialog',
	'application',
	'article',
	'banner',
	'blockquote',
	'button',
	'caption',
	'cell',
	'checkbox',
	'code',
	'columnheader',
	'combobox',
	'complementary',
	'contentinfo',
	'definition',
	'deletion',
	'dialog',
	'document',
	'emphasis',
	'feed',
	'figure',
	'form',
	'generic',
	'grid',
	'gridcell',
	'group',
	'heading',
	'img',
	'insertion',
	'link',
	'list',
	'listbox',
	'listitem',
	'log',
	'main',
	'marquee',
	'math',
	'menu',
	'menubar',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'meter',
	'navigation',
	'none',
	'note',
	'option',
	'paragraph',
	'presentation',
	'progressbar',
	'radio',
	'radiogroup',
	'region',
	'row',
	'rowgroup',
	'rowheader',
	'scrollbar',
	'search',
	'searchbox',
	'separator',
	'slider',
	'spinbutton',
	'status',
	'strong',
	'subscript',
	'superscript',
	'switch',
	'tab',
	'table',
	'tablist',
	'tabpanel',
	'term',
	'textbox',
	'time',
	'timer',
	'toolbar',
	'tooltip',
	'tree',
	'treegrid',
	'treeitem',
];

/** The named value types every attribute refers to. */
const TYPES = {
	boolean: { type: 'boolean' },
	text: { type: 'string', maxLength: MAX_VALUE },
	short: { type: 'string', maxLength: 256 },
	token: { type: 'string', maxLength: 64, pattern: `^${SCOPED_ID}$` },
	language: { type: 'string', maxLength: 35, pattern: '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$' },
	icon: { type: 'string', maxLength: 128, pattern: '^[a-z0-9-]+(/[a-z0-9-]+)*$' },
	relevant: {
		type: 'string',
		maxLength: 64,
		pattern: '^(additions|removals|text|all)( (additions|removals|text|all))*$',
	},
	idref: { type: 'idref' },
	idrefs: { type: 'idrefs' },
	role: { type: 'enum', values: ROLES },
	dir: { type: 'enum', values: ['ltr', 'rtl', 'auto'] },
	'true-false': { type: 'enum', values: TRUE_FALSE },
	'true-false-undefined': { type: 'enum', values: [...TRUE_FALSE, 'undefined'] },
	'true-false-mixed': { type: 'enum', values: [...TRUE_FALSE, 'mixed', 'undefined'] },
	autocomplete: { type: 'enum', values: ['inline', 'list', 'both', 'none'] },
	current: { type: 'enum', values: ['page', 'step', 'location', 'date', 'time', ...TRUE_FALSE] },
	haspopup: {
		type: 'enum',
		values: ['false', 'true', 'menu', 'listbox', 'tree', 'grid', 'dialog'],
	},
	invalid: { type: 'enum', values: ['grammar', 'false', 'spelling', 'true'] },
	live: { type: 'enum', values: ['assertive', 'off', 'polite'] },
	orientation: { type: 'enum', values: ['horizontal', 'vertical', 'undefined'] },
	sort: { type: 'enum', values: ['ascending', 'descending', 'none', 'other'] },
	tabindex: { type: 'number', min: -1, max: 32767, integer: true },
	level: { type: 'number', min: 1, max: 100, integer: true },
	index: { type: 'number', min: 1, max: 1_000_000, integer: true },
	count: { type: 'number', min: -1, max: 1_000_000, integer: true },
	span: { type: 'number', min: 0, max: 1000, integer: true },
	quantity: { type: 'number', min: -1e15, max: 1e15, integer: false },
	step: { type: 'number', min: 0, max: 1e15, integer: false },
	length: { type: 'number', min: 0, max: 65_536, integer: true },
	rows: { type: 'number', min: 1, max: 100, integer: true },
	'input-type': { type: 'enum', values: ['text', 'search', 'email', 'number', 'tel', 'url'] },
	inputmode: {
		type: 'enum',
		values: ['none', 'text', 'decimal', 'numeric', 'tel', 'search', 'email', 'url'],
	},
	pattern: { type: 'string', maxLength: 256 },
	'alert-tone': { type: 'enum', values: ['default', 'info', 'success', 'warning', 'danger'] },
	'alert-announcement': { type: 'enum', values: ['off', 'polite', 'assertive'] },
	'dialog-type': { type: 'enum', values: ['modal', 'non-modal', 'alert'] },
	'dialog-padding': { type: 'enum', values: ['none', 'small', 'medium', 'large'] },
};

/** Every ARIA 1.2 state and property, with ARIA 1.3's braille labels, by its value type. */
const ARIA = {
	'aria-activedescendant': 'idref',
	'aria-atomic': 'true-false',
	'aria-autocomplete': 'autocomplete',
	'aria-braillelabel': 'short',
	'aria-brailleroledescription': 'short',
	'aria-busy': 'true-false',
	'aria-checked': 'true-false-mixed',
	'aria-colcount': 'count',
	'aria-colindex': 'index',
	'aria-colspan': 'span',
	'aria-controls': 'idrefs',
	'aria-current': 'current',
	'aria-describedby': 'idrefs',
	'aria-description': 'text',
	'aria-details': 'idrefs',
	'aria-disabled': 'true-false',
	'aria-errormessage': 'idrefs',
	'aria-expanded': 'true-false-undefined',
	'aria-flowto': 'idrefs',
	'aria-haspopup': 'haspopup',
	'aria-hidden': 'true-false-undefined',
	'aria-invalid': 'invalid',
	'aria-keyshortcuts': 'short',
	'aria-label': 'text',
	'aria-labelledby': 'idrefs',
	'aria-level': 'level',
	'aria-live': 'live',
	'aria-modal': 'true-false',
	'aria-multiline': 'true-false',
	'aria-multiselectable': 'true-false',
	'aria-orientation': 'orientation',
	'aria-owns': 'idrefs',
	'aria-placeholder': 'text',
	'aria-posinset': 'index',
	'aria-pressed': 'true-false-mixed',
	'aria-readonly': 'true-false',
	'aria-relevant': 'relevant',
	'aria-required': 'true-false',
	'aria-roledescription': 'short',
	'aria-rowcount': 'count',
	'aria-rowindex': 'index',
	'aria-rowspan': 'span',
	'aria-selected': 'true-false-undefined',
	'aria-setsize': 'count',
	'aria-sort': 'sort',
	'aria-valuemax': 'quantity',
	'aria-valuemin': 'quantity',
	'aria-valuenow': 'quantity',
	'aria-valuetext': 'text',
};

/** 4.2: what every allowed tag takes. */
const GLOBAL = {
	id: 'idref',
	slot: 'token',
	role: 'role',
	hidden: 'boolean',
	title: 'text',
	lang: 'language',
	dir: 'dir',
	tabindex: 'tabindex',
	'data-part': 'token',
	...ARIA,
};

/** A plain tag's own attributes beyond the global ones. */
const PLAIN_ATTRIBUTES = { label: { for: 'idref' } };

/** 4.2's exceptions: attributes left out of worker views, whatever the manifest says. */
const LEFT_OUT = new Set(['violet-text-field autocomplete']);

/**
 * Types the manifest's own text cannot give: an attribute named here takes this type, by `<tag> <attribute>`. A
 * `string` attribute not named here and not an ARIA one is `text`; any other is an error.
 */
const TYPED = {
	'violet-text-field type': 'input-type',
	'violet-text-field inputmode': 'inputmode',
	'violet-text-field pattern': 'pattern',
	'violet-text-field min': 'quantity',
	'violet-text-field max': 'quantity',
	'violet-text-field step': 'step',
	'violet-text-field minlength': 'length',
	'violet-text-field maxlength': 'length',
	'violet-text-area maxlength': 'length',
	'violet-text-area rows': 'rows',
	'violet-badge icon': 'icon',
	'violet-icon icon': 'icon',
	'violet-alert tone': 'alert-tone',
	'violet-alert announcement': 'alert-announcement',
	'violet-dialog type': 'dialog-type',
	'violet-dialog padding': 'dialog-padding',
	'violet-slider value': 'quantity',
	'violet-slider min': 'quantity',
	'violet-slider max': 'quantity',
	'violet-slider step': 'step',
};

/** `"a" | "b"` as a list of string literals, or `undefined` when the text is anything else. */
function literals(text) {
	const parts = text.split('|').map((part) => part.trim());
	if (!parts.every((part) => /^"[^"]*"$/.test(part))) return undefined;
	return parts.map((part) => part.slice(1, -1));
}

/** The named type of one manifest attribute. Throws on one this file cannot type. */
function typeOf(tag, attribute, types) {
	const key = `${tag} ${attribute.name}`;
	if (Object.hasOwn(TYPED, key)) return TYPED[key];
	if (Object.hasOwn(ARIA, attribute.name)) return ARIA[attribute.name];
	const text = (attribute.type?.text ?? '').replaceAll(/\s*\|\s*(null|undefined)\b/g, '').trim();
	if (text === 'boolean') return 'boolean';
	if (text === 'string') return 'text';
	const values = literals(text);
	if (values) {
		const name = `${tag}.${attribute.name}`;
		types[name] = { type: 'enum', values };
		return name;
	}
	throw new Error(
		`${key}: no closed type for "${attribute.type?.text ?? ''}"; name one in TYPED (D202)`
	);
}

/** The declaration of each custom element in a custom-elements manifest, by tag. */
function declarations(manifest) {
	const found = new Map();
	for (const module of manifest.modules ?? [])
		for (const declaration of module.declarations ?? [])
			if (declaration.customElement && declaration.tagName)
				found.set(declaration.tagName, declaration);
	return found;
}

/** The whole allow-list from Violet's manifest: `{ version, scopedId, methods, types, global, tags }`. */
export function generateAllowList(manifest) {
	const byTag = declarations(manifest);
	const types = structuredClone(TYPES);
	const tags = {};
	for (const tag of PLAIN_TAGS)
		tags[tag] = {
			attributes: { ...(PLAIN_ATTRIBUTES[tag] ?? {}) },
			events: ['click'],
			properties: [],
		};
	for (const tag of WORKER_KIT_TAGS) {
		const declaration = byTag.get(tag);
		if (!declaration) throw new Error(`${tag} is not in Violet's custom-elements manifest`);
		const attributes = {};
		for (const attribute of declaration.attributes ?? []) {
			if (LEFT_OUT.has(`${tag} ${attribute.name}`)) continue;
			if (/^on/i.test(attribute.name)) throw new Error(`${tag} declares ${attribute.name}`);
			// A global name keeps its global type on every tag, so a kit element can never widen `id` or an IDREF.
			if (Object.hasOwn(GLOBAL, attribute.name)) continue;
			attributes[attribute.name] = typeOf(tag, attribute, types);
		}
		const events = [
			...new Set(['click', ...(declaration.events ?? []).map((event) => event.name)]),
		].filter((name) => typeof name === 'string' && /^[a-z][a-z-]*$/.test(name));
		tags[tag] = {
			attributes: Object.fromEntries(
				Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : 1))
			),
			events: events.sort(),
			properties: ['checked', 'value'].filter((name) => Object.hasOwn(attributes, name)),
		};
	}
	const used = new Set([
		...Object.values(GLOBAL),
		...Object.values(tags).flatMap((tag) => Object.values(tag.attributes)),
	]);
	return {
		version: 1,
		scopedId: SCOPED_ID,
		methods: METHODS,
		types: Object.fromEntries(
			Object.keys(types)
				.filter((name) => used.has(name))
				.sort()
				.map((name) => [name, types[name]])
		),
		global: GLOBAL,
		tags,
	};
}
