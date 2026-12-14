/**
 * @fileoverview Worker-view kit allow-list contract for `app-kit-list` (phase 7 specification,
 * sections 4.2, 4.3, 4.4 and 6).
 *
 * {@link DEFAULT_KIT_ELEMENTS} is what the renderer frame applies (`@lushly-dev/loam-renderer`'s
 * `RENDERER_ALLOW_LIST`, generated from Violet's custom-elements manifest) in section 6's shape: 4.2's
 * 18 Violet elements (without `autocomplete`) and 16 plain HTML tags, with 4.3's events and the methods
 * of 4.4 each element has. P7-A2 holds the two equal (`kit-list.test.ts`); the list is written out here
 * because the kernel's bundle has no room for the generated file. An injected {@link KitAllowListSource}
 * replaces it.
 */

/** One element entry returned by `app-kit-list` (section 6). */
export interface KitElementV1 {
	tag: string;
	attributes: string[];
	events: string[];
	methods: string[];
}

/** An injected source for `app-kit-list`, in place of {@link DEFAULT_KIT_ELEMENTS}. */
export type KitAllowListSource = () => readonly KitElementV1[];

/**
 * Global attributes allowed on every worker-view tag (4.2), as the renderer's generated allow-list has them
 * (`@lushly-dev/loam-renderer`'s `global`, which P7-A2 holds this equal to in `kit-list.test.ts`): never `class`,
 * `style`, `on*`, `href` or `src`.
 */
const GLOBAL_ATTRIBUTES: readonly string[] = Object.freeze([
	...'activedescendant atomic autocomplete braillelabel brailleroledescription busy checked colcount colindex colspan controls current describedby description details disabled errormessage expanded flowto haspopup hidden invalid keyshortcuts label labelledby level live modal multiline multiselectable orientation owns placeholder posinset pressed readonly relevant required roledescription rowcount rowindex rowspan selected setsize sort valuemax valuemin valuenow valuetext'
		.split(' ')
		.map((name) => `aria-${name}`),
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
 * Default worker-view allow-list (4.2, 4.3, 4.4): the 18 Violet kit elements first (matching
 * `draft-checked-before-run`'s `elements[0].tag` match `^violet-`), followed by the 16 plain text
 * and container tags. `autocomplete` is excluded from `violet-text-field` (4.2, T13).
 */
export const DEFAULT_KIT_ELEMENTS: readonly KitElementV1[] = Object.freeze([
	entry('violet-alert', ['announcement', 'dismissible', 'tone'], ['click', 'dismiss'], ['focus']),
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
	entry(
		'violet-dialog',
		['no-backdrop', 'no-close-button', 'open', 'padding', 'type'],
		['click', 'open-change', 'request-close'],
		['focus', 'hide', 'show']
	),
	entry('violet-divider', ['appearance', 'decorative', 'orientation'], ['click'], ['focus']),
	entry(
		'violet-empty-state',
		['appearance', 'heading', 'message', 'orientation'],
		['click'],
		['focus']
	),
	entry('violet-icon', ['decorative', 'icon', 'label'], ['click'], ['focus']),
	entry('violet-icon-button', ['appearance', 'disabled', 'label', 'type'], ['click'], ['focus']),
	entry(
		'violet-option',
		['active', 'disabled', 'label', 'selected', 'value'],
		['click', 'request-select'],
		['focus']
	),
	entry(
		'violet-segment',
		['checked', 'disabled', 'value'],
		['click', 'disabled-change', 'select-request'],
		['focus']
	),
	entry(
		'violet-segmented-control',
		['disabled', 'error-text', 'invalid', 'label', 'name', 'required', 'supporting-text', 'value'],
		['change', 'click'],
		['checkValidity', 'focus', 'reportValidity']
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
		['change', 'click', 'input', 'open-change'],
		['checkValidity', 'focus', 'hide', 'reportValidity', 'show']
	),
	entry(
		'violet-slider',
		[
			'disabled',
			'error-text',
			'invalid',
			'label',
			'max',
			'min',
			'name',
			'orientation',
			'required',
			'show-fill',
			'show-ticks',
			'step',
			'supporting-text',
			'value',
			'value-text',
		],
		['change', 'click', 'input'],
		['checkValidity', 'focus', 'reportValidity']
	),
	entry('violet-spinner', ['decorative', 'label', 'size'], ['click'], ['focus']),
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
	entry('form', [], ['click'], ['checkValidity', 'focus', 'reportValidity']),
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
