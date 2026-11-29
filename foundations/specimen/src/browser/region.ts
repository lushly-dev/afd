/**
 * Extract a region of the mounted page for `specimen-pattern-save` (`spec.md` §5.1): its light
 * DOM with scripts, page-bound handlers and unadmitted custom elements removed, and the CSS rules
 * from the page's stylesheets that match an element in it. Runs in the page at capture.
 */
import type { RegionExtract, RegionExtractRequest } from '../pattern-save-types.js';

/**
 * Listeners page code added, counted per event type so a page's `click` is not hidden by a
 * component's own: `specimen-pattern-save` compares the counts with the same region remounted
 * alone. Installed by the first render that extracts a region, before its specimen module loads.
 */
export interface ListenerLedger {
	listeners: WeakMap<Element, Map<string, number>>;
	/** Listeners on the document and the window, as `document:click` and `window:keydown`. */
	globals: Map<string, number>;
	/** Specimen's own stylesheets, which a copy never takes. */
	managed(sheet: CSSStyleSheet): boolean;
	/** Run Specimen's own listener registrations without recording them as the page's. */
	quiet<T>(operation: () => T): T;
}

let installed: ListenerLedger | undefined;

export function installLedger(managed: (sheet: CSSStyleSheet) => boolean): ListenerLedger {
	if (installed) return installed;
	const listeners = new WeakMap<Element, Map<string, number>>();
	const globals = new Map<string, number>();
	let quiet = 0;
	const wrap = (owner: { addEventListener?: unknown } | undefined, prefix: string) => {
		const add = owner?.addEventListener;
		if (!owner || typeof add !== 'function') return;
		owner.addEventListener = function (
			this: EventTarget,
			type: string,
			listener: EventListenerOrEventListenerObject | null,
			options?: boolean | AddEventListenerOptions
		): void {
			if (quiet === 0 && listener) {
				const key = `${prefix}${type}`;
				const counts =
					this instanceof Element ? (listeners.get(this) ?? new Map<string, number>()) : globals;
				counts.set(key, (counts.get(key) ?? 0) + 1);
				if (this instanceof Element) listeners.set(this, counts);
			}
			add.call(this ?? window, type, listener, options);
		};
	};
	wrap(Element.prototype, '');
	wrap(Document.prototype, 'document:');
	// The page-error watcher gives the window its own `addEventListener`, which hides the
	// prototype's: wrap whichever the window answers with.
	wrap(Object.hasOwn(window, 'addEventListener') ? window : Window.prototype, 'window:');
	installed = {
		listeners,
		globals,
		managed,
		quiet(operation) {
			quiet++;
			try {
				return operation();
			} finally {
				quiet--;
			}
		},
	};
	return installed;
}

/** Find an element by the positional ref `captureDocument` gives it (`root/section:1/h2:2`). */
export function elementAtRef(root: Element, ref: string): Element | null {
	if (ref === 'root') return root;
	if (!ref.startsWith('root/')) return null;
	let current: Element | ShadowRoot = root;
	for (const segment of ref.slice('root/'.length).split('/')) {
		if (segment === 'shadow') {
			const shadow: ShadowRoot | null = current instanceof Element ? current.shadowRoot : null;
			if (!shadow) return null;
			current = shadow;
			continue;
		}
		const colon = segment.lastIndexOf(':');
		const tag = segment.slice(0, colon);
		const index = Number(segment.slice(colon + 1));
		let count = 0;
		let found: Element | null = null;
		for (const child of current.children) {
			if (child.localName !== tag) continue;
			count++;
			if (count === index) {
				found = child;
				break;
			}
		}
		if (!found) return null;
		current = found;
	}
	return current instanceof Element ? current : null;
}

/** The light DOM elements of a region in document order: the root, then its descendants. */
function lightElements(root: Element): Element[] {
	return [root, ...root.querySelectorAll('*')];
}

/** Elements in document order as markup spells them: `<template>` content included. */
function markupElements(root: Element): Element[] {
	const elements: Element[] = [];
	const visit = (element: Element) => {
		elements.push(element);
		const children =
			element instanceof HTMLTemplateElement ? element.content.children : element.children;
		for (const child of children) visit(child);
	};
	visit(root);
	return elements;
}

const markupTags = (root: Element) => markupElements(root).map((element) => element.localName);

/**
 * Refs relative to the region root, as `captureDocument` counts them: light DOM elements, and
 * with `shadow` open shadow content too (`/x-list:1/shadow/ul:1`).
 */
function relativeRefs(root: Element, shadow = false): Map<Element, string> {
	const refs = new Map<Element, string>([[root, '']]);
	const visit = (parent: Element | ShadowRoot, prefix: string) => {
		const counts = new Map<string, number>();
		for (const child of parent.children) {
			const count = (counts.get(child.localName) ?? 0) + 1;
			counts.set(child.localName, count);
			const ref = `${prefix}/${child.localName}:${count}`;
			refs.set(child, ref);
			if (shadow && child.shadowRoot) visit(child.shadowRoot, `${ref}/shadow`);
			visit(child, ref);
		}
	};
	if (shadow && root.shadowRoot) visit(root.shadowRoot, '/shadow');
	visit(root, '');
	return refs;
}

/** An element's own text: its direct text nodes, whitespace collapsed. */
function ownText(element: Element): string {
	let text = '';
	for (const node of element.childNodes) if (node.nodeType === 3) text += node.textContent ?? '';
	return text.replace(/\s+/g, ' ').trim();
}

const HANDLER_PROPERTY = /^on[a-z]+$/;

/**
 * The handlers bound to an element: `on*` attributes, `on*` properties and listeners. Whose they
 * are is not knowable here; the save compares them with the same element remounted alone, where
 * only what a module or the markup brings back is bound again.
 */
function boundHandlers(element: Element, ledger: ListenerLedger | undefined): string[] {
	const kinds: string[] = [];
	for (const attribute of element.attributes)
		if (HANDLER_PROPERTY.test(attribute.name)) kinds.push(`attr:${attribute.name.slice(2)}`);
	for (const key in element) {
		if (!HANDLER_PROPERTY.test(key)) continue;
		const value = (element as unknown as Record<string, unknown>)[key];
		if (typeof value === 'function' && !element.hasAttribute(key))
			kinds.push(`prop:${key.slice(2)}`);
	}
	// One entry per listener, so the comparison counts them.
	for (const [type, count] of ledger?.listeners.get(element) ?? [])
		for (let index = 0; index < count; index++) kinds.push(type);
	return kinds.sort();
}

// Dynamic pseudo-classes and pseudo-elements say nothing of whether a rule's subject is in the
// region: when a selector does not match as written, it is tried again without them, so
// `button:hover` and `p::before` match their elements. Inside `:not()`, `:is()` and the like the
// result is not knowable that way, so a selector that cannot be tried is kept, erring to a copy
// with a rule too many rather than one too few.
const PSEUDO_ELEMENT =
	/::?(?:before|after|placeholder|marker|selection|first-line|first-letter|backdrop|file-selector-button|cue|part\([^)]*\)|slotted\([^)]*\))/g;
const DYNAMIC_PSEUDO =
	/:(?:hover|focus-visible|focus-within|focus|active|visited|link|any-link|target|user-invalid|user-valid)\b/g;
const FUNCTIONAL_PSEUDO = /:(?:not|is|where|has)\(/;

function matchable(selector: string): string {
	const stripped = selector.replace(PSEUDO_ELEMENT, '').replace(DYNAMIC_PSEUDO, '').trim();
	if (!stripped || /[>+~]$/.test(stripped)) return `${stripped}*`;
	return stripped;
}

/** Split a selector list at its top-level commas. */
function selectorParts(selectorText: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const character of selectorText) {
		if (character === '(' || character === '[') depth++;
		else if (character === ')' || character === ']') depth--;
		if (character === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
		} else current += character;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function matchesAny(selector: string, elements: readonly Element[]): boolean {
	const dynamic = PSEUDO_ELEMENT.test(selector) || DYNAMIC_PSEUDO.test(selector);
	PSEUDO_ELEMENT.lastIndex = 0;
	DYNAMIC_PSEUDO.lastIndex = 0;
	const tries = (query: string): boolean | null => {
		try {
			return elements.some((element) => element.matches(query));
		} catch {
			return null;
		}
	};
	const asWritten = tries(selector);
	if (asWritten === true || !dynamic) return asWritten !== false;
	if (FUNCTIONAL_PSEUDO.test(selector)) {
		// Inside `:not()` and the like a dynamic pseudo cannot just be dropped: try it as always
		// true and as never true, and keep the rule if either matches (or cannot be tried).
		const base = selector.replace(PSEUDO_ELEMENT, '');
		const always = tries(base.replace(DYNAMIC_PSEUDO, ':where(*)'));
		const never = tries(base.replace(DYNAMIC_PSEUDO, ':not(*)'));
		return always !== false || never !== false;
	}
	return tries(matchable(selector)) !== false;
}

const ANIMATION_NAME = /animation(?:-name)?\s*:\s*([^;}]+)/g;
const FONT_FAMILY = /font(?:-family)?\s*:\s*([^;}]+)/g;
const CUSTOM_PROPERTY = /--[A-Za-z0-9_-]+/g;

/**
 * Which stylesheets a match reads: all but Specimen's (`all`), the page's without the copy's
 * own (`page`), or the copy's own alone (`copy`).
 */
type SheetScope = 'all' | 'page' | 'copy';

function skipped(
	sheet: CSSStyleSheet,
	ledger: ListenerLedger | undefined,
	scope: SheetScope
): boolean {
	if (ledger?.managed(sheet)) return true;
	const owner = sheet.ownerNode;
	const element = owner instanceof HTMLElement ? owner : null;
	if (element?.dataset.specimenMotion !== undefined) return true;
	const copy = element?.dataset.specimenCopy !== undefined;
	if (scope === 'copy') return !copy;
	return scope === 'page' && (copy || element?.dataset.specimenCopyTheme !== undefined);
}

/**
 * The rules of the page's stylesheets that match an element in the region, in sheet order, with
 * the `@keyframes`, `@font-face` and `@property` rules they name and every `@layer` order
 * statement. In the `page` scope the copy's own styles are left out, so what remains is what the page
 * lends a remounted copy.
 */
// Properties a child inherits: a page rule setting one on an ancestor reaches a copy mounted in
// the page, though a consumer's page would not give it. Custom properties are the copy's tokens.
const INHERITED =
	/(?:^|;\s*)(?:color|cursor|direction|font[a-z-]*|letter-spacing|line-height|list-style[a-z-]*|quotes|tab-size|text-(?:align|indent|shadow|transform|rendering|wrap|decoration-skip-ink)|visibility|white-space|word-(?:break|spacing)|writing-mode|hyphens|overflow-wrap|caret-color|accent-color|color-scheme)\s*:/;

function matchedRules(
	elements: readonly Element[],
	ledger: ListenerLedger | undefined,
	scope: SheetScope = 'all',
	ancestors: readonly Element[] = []
): string[] {
	const kept: string[] = [];
	const keyframes = new Map<string, string>();
	const fonts: { family: string; text: string }[] = [];
	const properties = new Map<string, string>();
	const walk = (rules: CSSRuleList): string[] => {
		const out: string[] = [];
		for (const rule of rules) {
			if (rule instanceof CSSStyleRule) {
				const parts = selectorParts(rule.selectorText).filter(
					(part) =>
						matchesAny(part, elements) ||
						(ancestors.length > 0 &&
							INHERITED.test(rule.style.cssText) &&
							matchesAny(part, ancestors))
				);
				if (parts.length === 0) continue;
				const body = rule.cssText.slice(rule.cssText.indexOf('{'));
				out.push(`${parts.join(', ')} ${body}`);
			} else if (rule instanceof CSSKeyframesRule) {
				keyframes.set(rule.name, rule.cssText);
			} else if (rule instanceof CSSFontFaceRule) {
				const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim();
				fonts.push({ family, text: rule.cssText });
			} else if (typeof CSSPropertyRule !== 'undefined' && rule instanceof CSSPropertyRule) {
				properties.set(rule.name, rule.cssText);
			} else if (
				typeof CSSLayerStatementRule !== 'undefined' &&
				rule instanceof CSSLayerStatementRule
			) {
				if (scope === 'all') out.push(rule.cssText);
			} else if (rule instanceof CSSImportRule) {
				const inner = rule.styleSheet ? walk(rule.styleSheet.cssRules) : [];
				if (inner.length === 0) continue;
				// An import's media and layer still apply to the rules it brings.
				let text = inner.join('\n');
				const media = rule.media.mediaText;
				const layer = (rule as CSSImportRule & { layerName?: string | null }).layerName;
				if (layer !== null && layer !== undefined)
					text = `@layer${layer ? ` ${layer}` : ''} {\n${text}\n}`;
				if (media) text = `@media ${media} {\n${text}\n}`;
				out.push(text);
			} else if (rule instanceof CSSGroupingRule) {
				const inner = walk(rule.cssRules);
				if (inner.length === 0) continue;
				const prelude = rule.cssText.slice(0, rule.cssText.indexOf('{')).trim();
				out.push(`${prelude} {\n${inner.map((line) => `\t${line}`).join('\n')}\n}`);
			}
		}
		return out;
	};
	const sheets: CSSStyleSheet[] = [...document.styleSheets, ...document.adoptedStyleSheets];
	for (const sheet of sheets) {
		if (skipped(sheet, ledger, scope)) continue;
		let rules: CSSRuleList;
		try {
			rules = sheet.cssRules;
		} catch {
			// A sheet the page cannot read may style the copy; an audit says it could not tell.
			if (scope === 'page') kept.push(`/* unreadable stylesheet ${sheet.href ?? '(inline)'} */ {}`);
			continue;
		}
		kept.push(...walk(rules));
	}
	const text = kept.join('\n');
	const animations = new Set<string>();
	for (const [, value] of text.matchAll(ANIMATION_NAME))
		for (const word of (value as string).split(/[\s,]+/)) animations.add(word);
	const families = new Set<string>();
	for (const [, value] of text.matchAll(FONT_FAMILY))
		for (const family of (value as string).split(','))
			families.add(family.replace(/["']/g, '').trim());
	const variables = new Set(text.match(CUSTOM_PROPERTY) ?? []);
	for (const [name, rule] of keyframes) if (animations.has(name)) kept.push(rule);
	for (const font of fonts) if (families.has(font.family)) kept.push(font.text);
	for (const [name, rule] of properties) if (variables.has(name)) kept.push(rule);
	return kept;
}

/**
 * Extract the region at `request.ref` under `mountRoot`. The live page is not changed: the
 * stripping happens on a copy.
 */
export function extractRegion(
	mountRoot: Element,
	request: RegionExtractRequest,
	ledger: ListenerLedger | undefined
): RegionExtract {
	const root = elementAtRef(mountRoot, request.ref);
	if (!root) throw new Error(`The region at ${request.ref} is not in the page.`);
	const allowed = new Set(request.allowedTags);
	const live = lightElements(root);
	const refs = relativeRefs(root);
	const css = matchedRules(live, ledger).join('\n');
	// The copy's own style elements and the mount root are the remount's, not the region's.
	const audited = live.filter(
		(element) =>
			element !== mountRoot &&
			!(
				element instanceof HTMLStyleElement &&
				(element.dataset.specimenCopy !== undefined ||
					element.dataset.specimenCopyTheme !== undefined)
			)
	);
	// What the page around the copy gives it by inheritance: the mount root and its ancestors.
	const above: Element[] = [];
	for (let at: Element | null = mountRoot; at; at = at.parentElement) above.push(at);
	const rules = request.audit ? matchedRules(audited, ledger, 'page', above) : [];
	// The copy's own rules that still apply when it stands alone: one that does not matched only
	// through something of the page's, and its absence may be what a box no longer shows.
	const own = request.audit ? matchedRules(audited, ledger, 'copy') : [];
	// The copy's stylesheet as the browser parsed it, so both sides of a comparison read alike.
	const sheet = request.audit
		? [...document.styleSheets].find(
				(item) =>
					item.ownerNode instanceof HTMLElement && item.ownerNode.dataset.specimenCopy !== undefined
			)
		: undefined;
	const ownSheet = sheet ? [...sheet.cssRules].map((rule) => rule.cssText).join('\n') : '';
	// Handlers on the region's ancestors may be delegated to it; a copy has no such ancestors.
	const ancestors: string[] = [];
	for (let at = root.parentElement; at; at = at.parentElement) {
		const bound = boundHandlers(at, ledger);
		if (bound.length > 0) ancestors.push(`<${at.localName}> ${bound.join('/')}`);
		if (at === mountRoot) break;
	}
	const clone = root.cloneNode(true) as Element;
	// `<template>` content is saved markup too, so it is stripped and admitted like the rest; it
	// is never rendered, so it has no ref, binding or box to compare.
	const written = markupElements(root);
	const copies = markupElements(clone);
	let scripts = 0;
	let handlers = 0;
	const bindings: Record<string, string[]> = {};
	const unmanifested: string[] = [];
	const removed: string[] = [];
	const doomed = new Set<Element>();
	written.forEach((element, index) => {
		const copy = copies[index] as Element;
		const ref = refs.get(element);
		if (element.localName === 'script') {
			scripts++;
			if (ref !== undefined) removed.push(ref);
			doomed.add(copy);
			return;
		}
		if (element.localName.includes('-') && !allowed.has(element.localName)) {
			unmanifested.push(element.localName);
			if (element !== root) {
				if (ref !== undefined) removed.push(ref);
				doomed.add(copy);
			}
		}
		const bound = ref === undefined ? [] : boundHandlers(element, ledger);
		if (ref !== undefined && bound.length > 0) bindings[ref] = bound;
		let inline = false;
		for (const attribute of [...copy.attributes])
			if (HANDLER_PROPERTY.test(attribute.name)) {
				copy.removeAttribute(attribute.name);
				inline = true;
			}
		if (inline) handlers++;
	});
	for (const element of doomed) {
		// An element inside one already removed goes with it.
		let ancestor = element.parentElement;
		while (ancestor && !doomed.has(ancestor)) ancestor = ancestor.parentElement;
		if (!ancestor) element.remove();
	}
	const texts: Record<string, string> = {};
	for (const [element, ref] of relativeRefs(root, true)) {
		const text = ownText(element);
		if (text) texts[ref] = text;
	}
	return {
		tag: root.localName,
		html: clone.outerHTML,
		css,
		scripts,
		handlers,
		bindings,
		texts,
		rules,
		own,
		ownSheet,
		ancestors,
		globals: [...(ledger?.globals ?? [])].flatMap(([key, count]) =>
			Array.from({ length: count }, () => key)
		),
		unmanifested: [...new Set(unmanifested)].sort(),
		removed,
		tags: markupTags(root),
		kept: markupTags(clone),
	};
}
