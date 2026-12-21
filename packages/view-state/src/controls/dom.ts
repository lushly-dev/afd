/**
 * @fileoverview Structural DOM helpers for reading labels, descriptions, errors, visibility,
 * secrets, and limits from native HTML form controls and custom elements.
 *
 * Uses structural interfaces only (no DOM `lib` required) so emitted `.d.ts` files stay
 * compatible with Node-only TypeScript consumers while accepting every browser element directly.
 */

import type { BindableContainer, BindableElement } from '../element-binding.js';
import type { ControlChoice } from './types.js';

/** Structural view of a DOM node for label and tree traversal. */
export interface DomNodeLike {
	readonly nodeType?: number;
	readonly textContent?: string | null;
	readonly tagName?: string;
	readonly childNodes?: ArrayLike<DomNodeLike>;
	readonly parentElement?: DomElementLike | null;
}

/** Structural view of a DOM element with form-control and ARIA properties. */
export interface DomElementLike extends BindableElement, DomNodeLike {
	readonly id?: string;
	readonly name?: string;
	readonly type?: string;
	value?: unknown;
	readonly valueAsNumber?: number;
	checked?: boolean;
	readonly multiple?: boolean;
	readonly options?: ArrayLike<DomOptionLike>;
	readonly labels?: ArrayLike<DomElementLike> | null;
	readonly form?: object | null;
	readonly disabled?: boolean;
	readonly readOnly?: boolean;
	readonly required?: boolean;
	readonly hidden?: boolean;
	readonly inert?: boolean;
	readonly open?: boolean;
	readonly min?: string | number;
	readonly max?: string | number;
	readonly maxLength?: number;
	readonly autocomplete?: string;
	readonly validity?: {
		readonly valid: boolean;
		readonly customError?: boolean;
		readonly valueMissing?: boolean;
	};
	readonly validationMessage?: string;
	readonly isConnected?: boolean;
	readonly ownerDocument?: DomRootLike | null;
	readonly style?: { readonly display?: string; readonly visibility?: string };
	getAttribute?(qualifiedName: string): string | null;
	hasAttribute?(qualifiedName: string): boolean;
	matches?(selectors: string): boolean;
	checkVisibility?(options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }): boolean;
	getRootNode?(): unknown;
	querySelector?(selectors: string): DomElementLike | null;
	querySelectorAll?(selectors: string): ArrayLike<DomElementLike>;
}

/** Structural view of an HTML `<option>` element. */
export interface DomOptionLike {
	readonly value: string;
	readonly label?: string;
	readonly textContent?: string | null;
	readonly disabled?: boolean;
	readonly parentElement?: DomElementLike | null;
	matches?(selectors: string): boolean;
	selected?: boolean;
}

interface DomRootLike {
	getElementById?(id: string): DomElementLike | null;
}

const SKIPPED_LABEL_CHILD_TAGS = new Set([
	'INPUT',
	'SELECT',
	'TEXTAREA',
	'BUTTON',
	'METER',
	'OUTPUT',
	'PROGRESS',
]);

/**
 * HTML `autocomplete` tokens that name a password, one-time code, or payment card secret.
 * An application can mark more controls as secrets and cannot unmark one of these.
 */
const SECRET_AUTOCOMPLETE_TOKENS = new Set([
	'current-password',
	'new-password',
	'one-time-code',
	'cc-number',
	'cc-csc',
]);

/** Input types that are not user-editable value controls (buttons, files, hidden payloads). */
export const NON_BINDABLE_INPUT_TYPES = new Set([
	'hidden',
	'submit',
	'reset',
	'button',
	'image',
	'file',
]);

export function tagOf(element: DomElementLike): string {
	return typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
}

export function inputTypeOf(element: DomElementLike): string {
	const attr = element.getAttribute?.('type');
	const raw = typeof attr === 'string' && attr !== '' ? attr : element.type;
	return typeof raw === 'string' && raw !== '' ? raw.toLowerCase() : 'text';
}

export function elementIdOrName(element: DomElementLike): string {
	const name =
		(typeof element.name === 'string' && element.name) || element.getAttribute?.('name') || '';
	if (name !== '') return name;
	const id = (typeof element.id === 'string' && element.id) || element.getAttribute?.('id') || '';
	return id;
}

/** Whether `element` is a password field or carries a secret `autocomplete` token. */
export function isSecretElement(element: DomElementLike): boolean {
	const typeAttr = element.getAttribute?.('type')?.trim().toLowerCase();
	const typeProp = typeof element.type === 'string' ? element.type.trim().toLowerCase() : '';
	if (typeAttr === 'password' || typeProp === 'password') return true;
	const sources = [element.getAttribute?.('autocomplete'), element.autocomplete];
	for (const raw of sources) {
		if (typeof raw !== 'string' || raw.trim() === '') continue;
		for (const token of raw.trim().toLowerCase().split(/\s+/)) {
			if (SECRET_AUTOCOMPLETE_TOKENS.has(token)) return true;
		}
	}
	return false;
}

function rootOf(element: DomElementLike): DomRootLike | undefined {
	const root = element.getRootNode?.();
	if (
		typeof root === 'object' &&
		root !== null &&
		typeof (root as DomRootLike).getElementById === 'function'
	) {
		return root as DomRootLike;
	}
	if (element.ownerDocument && typeof element.ownerDocument.getElementById === 'function') {
		return element.ownerDocument;
	}
	return undefined;
}

function textFromIdRefs(
	element: DomElementLike,
	idList: string | null | undefined,
	excludeIds?: Set<string>
): string {
	if (!idList) return '';
	const root = rootOf(element);
	if (!root?.getElementById) return '';
	const parts: string[] = [];
	for (const id of idList.trim().split(/\s+/)) {
		if (!id || excludeIds?.has(id)) continue;
		const target = root.getElementById(id);
		const text = target?.textContent?.trim();
		if (text) parts.push(text);
	}
	return parts.join(' ');
}

/** Read a `<label>`'s own text without pulling in text from nested `<select>`/`<input>` controls. */
function labelElementText(label: DomElementLike): string {
	if (!label.childNodes || label.childNodes.length === 0) {
		return (label.textContent ?? '').trim();
	}
	const parts: string[] = [];
	const collect = (node: DomNodeLike): void => {
		if (node.nodeType === 3) {
			const text = node.textContent?.trim();
			if (text) parts.push(text);
			return;
		}
		const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
		if (tag !== '' && SKIPPED_LABEL_CHILD_TAGS.has(tag)) return;
		if (node.childNodes) {
			for (let i = 0; i < node.childNodes.length; i++) {
				const child = node.childNodes[i];
				if (child) collect(child);
			}
		} else {
			const text = node.textContent?.trim();
			if (text) parts.push(text);
		}
	};
	collect(label);
	return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Read a native control's accessible label from ARIA or associated `<label>` elements. */
export function readNativeLabel(element: DomElementLike): string {
	const labelledBy = textFromIdRefs(element, element.getAttribute?.('aria-labelledby'));
	if (labelledBy !== '') return labelledBy;
	const ariaLabel = element.getAttribute?.('aria-label')?.trim();
	if (ariaLabel) return ariaLabel;
	if (element.labels && element.labels.length > 0) {
		const parts: string[] = [];
		for (let i = 0; i < element.labels.length; i++) {
			const label = element.labels[i];
			if (!label) continue;
			const text = labelElementText(label);
			if (text !== '') parts.push(text);
		}
		if (parts.length > 0) return parts.join(' ');
	}
	return '';
}

/** Read the group label for a radio or checkbox group from an enclosing `<fieldset>` or ARIA group. */
export function readGroupLabel(elements: readonly DomElementLike[]): string {
	const first = elements[0];
	if (!first) return '';
	let ancestor = first.parentElement ?? null;
	while (ancestor !== null) {
		if (tagOf(ancestor) === 'FIELDSET') {
			const legend = ancestor.querySelector?.('legend');
			const text = legend?.textContent?.trim();
			if (text) return text;
		}
		const role = ancestor.getAttribute?.('role');
		if (role === 'radiogroup' || role === 'group') {
			const labelledBy = textFromIdRefs(ancestor, ancestor.getAttribute?.('aria-labelledby'));
			if (labelledBy !== '') return labelledBy;
			const ariaLabel = ancestor.getAttribute?.('aria-label')?.trim();
			if (ariaLabel) return ariaLabel;
		}
		ancestor = ancestor.parentElement ?? null;
	}
	return '';
}

/** Read help text from `aria-describedby`, excluding IDs already referenced by `aria-errormessage`. */
export function readDescription(element: DomElementLike): string | undefined {
	const errIds = new Set(
		(element.getAttribute?.('aria-errormessage') ?? '').trim().split(/\s+/).filter(Boolean)
	);
	const text = textFromIdRefs(element, element.getAttribute?.('aria-describedby'), errIds);
	return text !== '' ? text : undefined;
}

/**
 * Read the validation error a control is currently showing: `aria-invalid="true"` +
 * `aria-errormessage`, a custom validity message, or a non-empty constraint violation.
 * An untouched empty required control reports no error (`missing` reports it instead).
 */
export function readNativeError(element: DomElementLike): string | undefined {
	if (element.getAttribute?.('aria-invalid') === 'true') {
		const msg = textFromIdRefs(element, element.getAttribute?.('aria-errormessage'));
		if (msg !== '') return msg;
	}
	const { validity, validationMessage } = element;
	if (validity && !validity.valid && validationMessage) {
		if (validity.customError || !validity.valueMissing) {
			return validationMessage;
		}
	}
	return undefined;
}

export function isElementDisabled(element: DomElementLike): boolean {
	if (element.disabled === true) return true;
	try {
		if (element.matches?.(':disabled') === true) return true;
	} catch {
		// Ignore environments whose `matches` does not support `:disabled`.
	}
	return element.getAttribute?.('aria-disabled') === 'true';
}

export function isElementReadOnly(element: DomElementLike): boolean {
	return element.readOnly === true || element.getAttribute?.('aria-readonly') === 'true';
}

export function isElementRequired(element: DomElementLike): boolean {
	return element.required === true || element.getAttribute?.('aria-required') === 'true';
}

/**
 * Whether a control is hidden from the person: `hidden`, `inert`, `aria-hidden="true"`, inside a
 * closed `<details>`, or not rendered (`display: none` / `visibility: hidden` via
 * `checkVisibility`). A control scrolled below the fold is NOT hidden.
 */
export function isElementHidden(element: DomElementLike): boolean {
	let current: DomElementLike | null | undefined = element;
	while (current !== null && current !== undefined) {
		if (current.hidden === true || current.hasAttribute?.('hidden') === true) return true;
		if (current.inert === true || current.hasAttribute?.('inert') === true) return true;
		if (current.getAttribute?.('aria-hidden') === 'true') return true;
		const display = current.style?.display;
		const visibility = current.style?.visibility;
		if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
		const parent: DomElementLike | null | undefined = current.parentElement;
		if (
			parent &&
			tagOf(parent) === 'DETAILS' &&
			parent.open === false &&
			tagOf(current) !== 'SUMMARY'
		) {
			return true;
		}
		current = parent;
	}
	if (element.isConnected === true && typeof element.checkVisibility === 'function') {
		return !element.checkVisibility({ checkVisibilityCSS: true });
	}
	return false;
}

export function parseFiniteLimit(raw: unknown): number | undefined {
	if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
	if (typeof raw === 'string' && raw.trim() !== '') {
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

export function readMaxLength(element: DomElementLike): number | undefined {
	const raw = element.maxLength;
	if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
	const attr = element.getAttribute?.('maxlength');
	if (attr !== null && attr !== undefined && attr.trim() !== '') {
		const parsed = Number(attr);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return undefined;
}

export function isOptionDisabled(option: DomOptionLike): boolean {
	if (option.disabled === true) return true;
	const parent = option.parentElement;
	if (parent && tagOf(parent) === 'OPTGROUP' && parent.disabled === true) return true;
	try {
		if (option.matches?.(':disabled') === true) return true;
	} catch {
		// Ignore environments whose `matches` does not support `:disabled`.
	}
	return false;
}

export function readSelectChoices(select: DomElementLike): ControlChoice[] {
	const options = select.options ?? select.querySelectorAll?.('option');
	if (!options) return [];
	const choices: ControlChoice[] = [];
	for (let i = 0; i < options.length; i++) {
		const option = options[i] as DomOptionLike | undefined;
		if (!option || isOptionDisabled(option)) continue;
		const label = (option.label || option.textContent || '').trim();
		choices.push({ value: String(option.value ?? ''), label });
	}
	return choices;
}

/**
 * Track whether a bound element (or group) has left the document.
 *
 * Elements bound while connected (`isConnected === true`) become disconnected once every member's
 * `isConnected` becomes `false`. Elements bound before attachment (or Node doubles without
 * `isConnected`) stay live until they attach and later detach.
 */
export function createConnectionTracker(
	getElements: () => readonly DomElementLike[]
): () => boolean {
	let wasConnected = getElements().some((el) => el.isConnected === true);
	let disconnected = false;
	return () => {
		if (disconnected) return false;
		const elements = getElements();
		if (elements.length === 0) {
			disconnected = true;
			return false;
		}
		const connected = elements.some((el) => el.isConnected === true);
		if (connected) {
			wasConnected = true;
			return true;
		}
		if (wasConnected) {
			disconnected = true;
			return false;
		}
		// Detached before ever connecting, or plain double where `isConnected` is undefined.
		return true;
	};
}

/** Construct a `MutationObserver` constructor from `globalThis` when running in a DOM environment. */
export type MutationObserverConstructor = new (
	callback: () => void
) => {
	observe(target: unknown, opts: { childList: boolean; subtree: boolean }): void;
	disconnect(): void;
};

export function mutationObserverOf(
	container: BindableContainer
): MutationObserverConstructor | undefined {
	const ctor = (globalThis as { MutationObserver?: unknown }).MutationObserver;
	if (typeof ctor !== 'function') return undefined;
	if (typeof (container as { nodeType?: unknown }).nodeType !== 'number') return undefined;
	return ctor as MutationObserverConstructor;
}
