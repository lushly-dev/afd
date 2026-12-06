/**
 * @fileoverview Worker-view kit allow-list contract for `app-kit-list` (phase 7 specification,
 * sections 4.2, 4.3, 4.4 and 6).
 *
 * Step 2 (`@lushly-dev/loam-renderer`) builds in parallel and generates `allow.generated.json` from
 * Violet's custom-elements manifest. `app-kit-list` reads from an injected {@link KitAllowListSource}
 * when provided and falls back to {@link DEFAULT_KIT_ELEMENTS}, which matches 4.2's 11 Violet
 * elements (without `autocomplete`) and 16 plain HTML tags with 4.3's events and 4.4's methods.
 */

/** One element entry returned by `app-kit-list` (section 6). */
export interface KitElementV1 {
	tag: string;
	attributes: string[];
	events: string[];
	methods: string[];
}

/** Injected source for `app-kit-list`, wired to the renderer's generated allow-list once step 2 lands. */
export type KitAllowListSource = () => readonly KitElementV1[];

/** Global attributes allowed on every worker-view tag (4.2): never `class`, `style`, `on*`, `href`, `src`. */
const GLOBAL_ATTRIBUTES: readonly string[] = Object.freeze([
	'aria-activedescendant',
	'aria-atomic',
	'aria-busy',
	'aria-controls',
	'aria-current',
	'aria-describedby',
	'aria-description',
	'aria-details',
	'aria-disabled',
	'aria-errormessage',
	'aria-expanded',
	'aria-flowto',
	'aria-haspopup',
	'aria-hidden',
	'aria-invalid',
	'aria-keyshortcuts',
	'aria-label',
	'aria-labelledby',
	'aria-live',
	'aria-owns',
	'aria-pressed',
	'aria-readonly',
	'aria-required',
	'aria-roledescription',
	'aria-selected',
	'data-part',
	'dir',
	'hidden',
	'id',
	'lang',
	'role',
	'slot',
	'tabindex',
	'title',
]);

const mergedAttributes = (own: readonly string[]): string[] =>
	[...new Set([...GLOBAL_ATTRIBUTES, ...own])].sort();

const entry = (
	tag: string,
	ownAttributes: readonly string[],
	events: readonly string[],
	methods: readonly string[]
): KitElementV1 =>
	Object.freeze({
		tag,
		attributes: Object.freeze(mergedAttributes(ownAttributes)) as unknown as string[],
		events: Object.freeze([...events].sort()) as unknown as string[],
		methods: Object.freeze([...methods].sort()) as unknown as string[],
	});

/**
 * Default worker-view allow-list (4.2, 4.3, 4.4): the 11 Violet kit elements first (matching
 * `draft-checked-before-run`'s `elements[0].tag` match `^violet-`), followed by the 16 plain text
 * and container tags. `autocomplete` is excluded from `violet-text-field` (4.2, T13).
 */
export const DEFAULT_KIT_ELEMENTS: readonly KitElementV1[] = Object.freeze([
	entry(
		'violet-badge',
		['appearance', 'color', 'decorative', 'icon', 'label', 'size'],
		['click'],
		['focus']
	),
	entry('violet-button', ['appearance', 'disabled', 'type'], ['click'], ['focus']),
	entry(
		'violet-checkbox',
		[
			'checked',
			'disabled',
			'error-text',
			'indeterminate',
			'inline',
			'invalid',
			'name',
			'required',
			'value',
		],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'reportValidity']
	),
	entry('violet-divider', ['appearance', 'decorative', 'orientation'], ['click'], ['focus']),
	entry(
		'violet-empty-state',
		['appearance', 'heading', 'message', 'orientation'],
		['click'],
		['focus']
	),
	entry('violet-icon', ['decorative', 'icon', 'label'], ['click'], ['focus']),
	entry(
		'violet-option',
		['active', 'disabled', 'label', 'selected', 'value'],
		['click', 'request-select'],
		['focus']
	),
	entry(
		'violet-select',
		[
			'disabled',
			'error-text',
			'invalid',
			'label',
			'name',
			'open',
			'placeholder',
			'required',
			'supporting-text',
			'value',
		],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'hide', 'reportValidity', 'show']
	),
	entry(
		'violet-switch',
		['checked', 'disabled', 'error-text', 'inline', 'invalid', 'name', 'required', 'value'],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'reportValidity']
	),
	entry(
		'violet-text-area',
		[
			'disabled',
			'error-text',
			'invalid',
			'label',
			'maxlength',
			'name',
			'placeholder',
			'readonly',
			'required',
			'rows',
			'supporting-text',
			'value',
		],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'reportValidity']
	),
	entry(
		'violet-text-field',
		[
			'disabled',
			'error-text',
			'inputmode',
			'invalid',
			'label',
			'max',
			'maxlength',
			'min',
			'minlength',
			'name',
			'pattern',
			'placeholder',
			'readonly',
			'required',
			'step',
			'supporting-text',
			'type',
			'value',
		],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'reportValidity']
	),
	// Plain text and layout tags (4.2).
	entry('div', [], ['click'], ['focus']),
	entry('span', [], ['click'], ['focus']),
	entry('p', [], ['click'], ['focus']),
	entry('h1', [], ['click'], ['focus']),
	entry('h2', [], ['click'], ['focus']),
	entry('h3', [], ['click'], ['focus']),
	entry('ul', [], ['click'], ['focus']),
	entry('ol', [], ['click'], ['focus']),
	entry('li', [], ['click'], ['focus']),
	entry('section', [], ['click'], ['focus']),
	entry('header', [], ['click'], ['focus']),
	entry('footer', [], ['click'], ['focus']),
	entry('strong', [], ['click'], ['focus']),
	entry('em', [], ['click'], ['focus']),
	entry('label', ['for'], ['click'], ['focus']),
	entry('form', [], ['click'], ['focus']),
]);

/** Clone an allow-list into fresh mutable arrays for command output. */
export function cloneKitElements(elements: readonly KitElementV1[]): KitElementV1[] {
	return elements.map((el) => ({
		tag: el.tag,
		attributes: [...el.attributes],
		events: [...el.events],
		methods: [...el.methods],
	}));
}
