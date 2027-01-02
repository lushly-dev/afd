/**
 * @fileoverview Controls binder (`bindControl` and `bindControls`): connects native HTML form
 * controls (`input`, `textarea`, `select`) and custom elements with a stated contract to a
 * {@link ControlRegistry}, using the same element-binding core as `bindViewState`.
 */

import {
	assertBindableElement,
	assertPropertyExists,
	assertSupportedEvent,
	assertWritableProperty,
	type BindableContainer,
	type BindableElement,
	createDomEvent,
	createElementBinding,
	type ElementBinding,
	readElementProperty,
	writeElementProperty,
} from '../element-binding.js';
import { parseControlContracts, type StateContractsDocument } from './contracts.js';
import {
	createConnectionTracker,
	type DomElementLike,
	type DomOptionLike,
	elementIdOrName,
	inputTypeOf,
	isElementDisabled,
	isElementHidden,
	isElementReadOnly,
	isElementRequired,
	isOptionDisabled,
	isSecretElement,
	mutationObserverOf,
	NON_BINDABLE_INPUT_TYPES,
	parseFiniteLimit,
	readDescription,
	readGroupLabel,
	readMaxLength,
	readNativeError,
	readNativeLabel,
	readSelectChoices,
	tagOf,
} from './dom.js';
import { type ControlRegistry, controlStore } from './registry.js';
import type {
	ControlChoice,
	ControlFormat,
	ControlHandler,
	ControlKind,
	ControlState,
	ControlValue,
} from './types.js';

// ─── Public types ────────────────────────────────────────────────────────────

/** Where a custom element's label is read from. */
export type ControlLabelSource = 'slot' | { property: string } | { attribute: string };

/** Where a custom element's choices are read from. */
export type ControlChoicesSource =
	| { property: string; valueKey?: string; labelKey?: string }
	| {
			selector: string;
			/**
			 * Property on each matched option element holding its choice value.
			 * When set alone, only this property is read (no fallback to a `value` attribute);
			 * when paired with `valueAttribute`, falls back to `valueAttribute` if `null`/`undefined`.
			 * When neither is set, defaults to the `value` property, then the `value` attribute.
			 */
			valueProperty?: string;
			/**
			 * Attribute on each matched option element holding its choice value.
			 * When set without `valueProperty`, reads only this attribute (ignoring any `value` property).
			 */
			valueAttribute?: string;
			labelProperty?: string;
			labelAttribute?: string;
	  };

/** Data contract describing how to bind a custom element with no per-component code. */
export interface ControlContract {
	kind: ControlKind;
	/** Settable property on the element that holds its state (e.g. `'value'`, `'checked'`). */
	property: string;
	/** Event name the element emits when a person changes its state (e.g. `'change'`). */
	event: string;
	/** Optional companion events the element also announces (e.g. `['change']` beside `'input'`). */
	also?: readonly string[];
	/** Where the control's label is read from. Falls back to ARIA / `labels` / `label` if omitted. */
	label?: ControlLabelSource;
	/** Where a `choice` or `choices` custom element's choices are read from. */
	choices?: ControlChoicesSource;
	/** Optional property names for metadata, validation, flags and limits. */
	descriptionProperty?: string;
	errorProperty?: string;
	disabledProperty?: string;
	readOnlyProperty?: string;
	requiredProperty?: string;
	minProperty?: string;
	maxProperty?: string;
	maxLengthProperty?: string;
	/**
	 * Property holding the selected values array when a `choice` element has `multiple === true`
	 * (defaults to `'selectedValues'` when present on the element, else `property`).
	 */
	multipleProperty?: string;
	/** Optional format for `text` controls. */
	format?: ControlFormat;
	/** Mark elements matching this contract as secrets (cannot be unmarked). */
	secret?: boolean;
}

/** Options for {@link bindControl}. */
export interface BindControlOptions {
	/** Control id in the registry. Defaults to the element's `name`, else its `id`. */
	id?: string;
	/** Group name reported by `control-list`. */
	group?: string;
	/** Explicit label override. */
	label?: string;
	/** Explicit description override. */
	description?: string;
	/** Bind for reading only: lists as `readOnly` and refuses writes. */
	readOnly?: boolean;
	/** Mark as required. */
	required?: boolean;
	/** Mark as a secret. Setting `false` never unmarks a password or secret autocomplete field. */
	secret?: boolean;
	/** Required for custom elements; omit for native `input`, `textarea` and `select`. */
	contract?: ControlContract;
}

/** Information reported when {@link bindControls} skips an element. */
export interface SkippedControl {
	element: BindableElement;
	id?: string;
	reason: 'no-id' | 'no-label' | 'duplicate-id';
}

/** Options for {@link bindControls}. */
export interface BindControlsOptions {
	/** Screen name passed to `registry.setScreen`. */
	screen?: string;
	/** Saving command name passed to `registry.setScreen`. */
	command?: string;
	/** Group name assigned to every control bound by this call (or computed per element). */
	group?: string | ((element: BindableElement) => string | undefined);
	/** Optional custom-element contracts keyed by lowercase tag name (e.g. `'my-picker'`). */
	contracts?: Readonly<Record<string, ControlContract>>;
	/**
	 * Optional library `state-contracts.json` document(s) (version 1, e.g.
	 * `@lushly-dev/violet-elements/state-contracts.json`). Merged before `contracts`, so
	 * explicit entries in `contracts` override entries from `stateContracts` for the same tag.
	 */
	stateContracts?: StateContractsDocument | readonly StateContractsDocument[];
	/** Called when a control inside the container cannot be bound (missing id, missing label, duplicate id). */
	onSkip?: (skipped: SkippedControl) => void;
}

// ─── Validation & helpers ────────────────────────────────────────────────────

const VALID_KINDS = new Set<string>(['text', 'number', 'boolean', 'choice', 'choices']);
const VALID_FORMATS = new Set<string>(['email', 'date', 'time', 'color']);
const latchedSecrets = new WeakSet<object>();

function rememberSecret(element: DomElementLike, explicitSecret: boolean): boolean {
	if (explicitSecret || isSecretElement(element) || latchedSecrets.has(element)) {
		latchedSecrets.add(element);
		return true;
	}
	return false;
}
const TEXT_INPUT_FORMATS: Partial<Record<string, ControlFormat>> = {
	email: 'email',
	date: 'date',
	time: 'time',
	color: 'color',
};

function warnDev(message: string): void {
	if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') return;
	console.warn(`[afd-view-state] ${message}`);
}

function resolveMultiValueProperty(element: DomElementLike, contract: ControlContract): string {
	if (contract.multipleProperty !== undefined) return contract.multipleProperty;
	if ('selectedValues' in element) return 'selectedValues';
	return contract.property;
}

function orderedContractEvents(contract: ControlContract): string[] {
	const raw = [contract.event, ...(contract.also ?? [])];
	const unique = [...new Set(raw)];
	const inputIdx = unique.indexOf('input');
	const changeIdx = unique.indexOf('change');
	if (inputIdx !== -1 && changeIdx !== -1 && inputIdx > changeIdx) {
		unique[changeIdx] = 'input';
		unique[inputIdx] = 'change';
	}
	return unique;
}

function validateContract(element: DomElementLike, contract: ControlContract): void {
	if (!VALID_KINDS.has(contract.kind)) {
		throw new Error(`Invalid control kind "${String(contract.kind)}"`);
	}
	if (contract.format !== undefined && !VALID_FORMATS.has(contract.format)) {
		throw new Error(`Invalid control format "${String(contract.format)}"`);
	}
	assertWritableProperty(element, contract.property);
	assertSupportedEvent(element, contract.event);
	if (contract.also !== undefined) {
		if (!Array.isArray(contract.also)) {
			throw new Error('Contract "also" must be an array of event names');
		}
		for (const extraEvent of contract.also) {
			assertSupportedEvent(element, extraEvent);
		}
	}
	if (contract.multipleProperty !== undefined) {
		assertWritableProperty(element, contract.multipleProperty);
	} else if (contract.kind === 'choice' && element.multiple === true) {
		assertWritableProperty(element, resolveMultiValueProperty(element, contract));
	}
	if (
		typeof contract.label === 'object' &&
		contract.label !== null &&
		'property' in contract.label
	) {
		assertPropertyExists(element, contract.label.property);
	}
	if (contract.choices && 'property' in contract.choices) {
		assertPropertyExists(element, contract.choices.property);
	}
	const optionalProps = [
		contract.descriptionProperty,
		contract.errorProperty,
		contract.disabledProperty,
		contract.readOnlyProperty,
		contract.requiredProperty,
		contract.minProperty,
		contract.maxProperty,
		contract.maxLengthProperty,
	];
	for (const prop of optionalProps) {
		if (prop !== undefined) assertPropertyExists(element, prop);
	}
}

/** Dispatch `input` and `change` (plus plain `click` for React-tracked checkboxes/radios). */
function dispatchNativeChange(element: DomElementLike, checkable = false): void {
	if (checkable && Object.hasOwn(element, 'checked')) {
		// React installs an own `checked` value-tracker wrapper and routes checkbox/radio onChange
		// through `click`. A plain `Event('click')` triggers React without re-toggling `checked`.
		element.dispatchEvent(createDomEvent('click'));
	}
	element.dispatchEvent(createDomEvent('input'));
	element.dispatchEvent(createDomEvent('change'));
}

function resolveGroupOption(
	group: BindControlsOptions['group'],
	element: BindableElement
): string | undefined {
	if (typeof group === 'function') return group(element);
	return group;
}

// ─── Native control adapters ─────────────────────────────────────────────────

function createNativeSingleHandler(
	element: DomElementLike,
	options: BindControlOptions,
	binding: ElementBinding
): ControlHandler {
	const tag = tagOf(element);
	const type = tag === 'INPUT' ? inputTypeOf(element) : '';

	if (tag === 'INPUT' && NON_BINDABLE_INPUT_TYPES.has(type)) {
		throw new Error(`Input of type "${type}" cannot be bound as a control`);
	}
	if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
		throw new Error(
			`Element <${tag.toLowerCase() || 'unknown'}> is not a native control; pass a contract option`
		);
	}

	const isCheckbox = tag === 'INPUT' && type === 'checkbox';
	const isNumber = tag === 'INPUT' && (type === 'number' || type === 'range');
	const isMultiSelect = tag === 'SELECT' && element.multiple === true;
	const isSingleSelect = tag === 'SELECT' && !isMultiSelect;
	const format = tag === 'INPUT' ? TEXT_INPUT_FORMATS[type] : undefined;

	const kind: ControlKind = isCheckbox
		? 'boolean'
		: isNumber
			? 'number'
			: isMultiSelect
				? 'choices'
				: isSingleSelect
					? 'choice'
					: 'text';

	const readValue = (): ControlValue => {
		if (isCheckbox) return Boolean(element.checked);
		if (isNumber) {
			const raw = String(element.value ?? '');
			if (raw === '') return '';
			const num = typeof element.valueAsNumber === 'number' ? element.valueAsNumber : Number(raw);
			return Number.isFinite(num) ? num : '';
		}
		if (isMultiSelect) {
			const optionsList = element.options ?? element.querySelectorAll?.('option');
			const selected: string[] = [];
			if (optionsList) {
				for (let i = 0; i < optionsList.length; i++) {
					const opt = optionsList[i] as DomOptionLike | undefined;
					if (opt?.selected) selected.push(String(opt.value ?? ''));
				}
			}
			return selected;
		}
		return String(element.value ?? '');
	};

	// Latch secret status so toggling `type="password"` to `type="text"` ("Show password") never
	// unmarks a secret control, even if the element is detached and re-bound later.
	let everSecret = rememberSecret(element, options.secret === true);

	return {
		read(): ControlState {
			const label = options.label ?? readNativeLabel(element);
			const description = options.description ?? readDescription(element);
			const error = readNativeError(element);
			if (!everSecret) everSecret = rememberSecret(element, false);
			const secret = everSecret;
			const state: ControlState = {
				kind,
				label,
				value: readValue(),
				...(options.group !== undefined ? { group: options.group } : {}),
				...(description !== undefined ? { description } : {}),
				...(format !== undefined ? { format } : {}),
				...(options.required === true || isElementRequired(element) ? { required: true } : {}),
				...(isElementDisabled(element) ? { disabled: true } : {}),
				...(options.readOnly === true || isElementReadOnly(element) ? { readOnly: true } : {}),
				...(isElementHidden(element) ? { hidden: true } : {}),
				...(secret ? { secret: true } : {}),
				...(error !== undefined ? { error } : {}),
			};
			if (isNumber) {
				const min = parseFiniteLimit(element.getAttribute?.('min') ?? element.min);
				const max = parseFiniteLimit(element.getAttribute?.('max') ?? element.max);
				if (min !== undefined) state.min = min;
				if (max !== undefined) state.max = max;
			}
			if (kind === 'text') {
				const maxLength = readMaxLength(element);
				if (maxLength !== undefined) state.maxLength = maxLength;
			}
			if (isSingleSelect || isMultiSelect) {
				state.choices = readSelectChoices(element);
			}
			return state;
		},

		write(value: ControlValue): void {
			if (isCheckbox) {
				const next = Boolean(value);
				binding.write(
					() => writeElementProperty(element, 'checked', next),
					() => dispatchNativeChange(element, true)
				);
				return;
			}
			if (isMultiSelect) {
				const chosen = new Set(Array.isArray(value) ? value : []);
				binding.write(
					() => {
						const optionsList = element.options ?? element.querySelectorAll?.('option');
						if (optionsList) {
							for (let i = 0; i < optionsList.length; i++) {
								const opt = optionsList[i] as DomOptionLike | undefined;
								if (!opt || isOptionDisabled(opt)) continue;
								opt.selected = chosen.has(String(opt.value ?? ''));
							}
						}
					},
					() => dispatchNativeChange(element)
				);
				return;
			}
			const next = value === '' ? '' : String(value);
			binding.write(
				() => writeElementProperty(element, 'value', next),
				() => dispatchNativeChange(element)
			);
		},
	};
}

// ─── Native radio / checkbox group adapter ───────────────────────────────────

/** A bound radio or checkbox group whose members can change while it stays one control. */
interface NativeGroupBinding {
	/**
	 * Replace the group's members and label, keeping the control's place, `rev` history and what
	 * was remembered for a restore. Returns `false`, changing nothing, once this group is no
	 * longer the control registered under its id.
	 */
	refresh(members: readonly DomElementLike[], label: string): boolean;
	/** Whether the bound group is still connected (shared with the registry's liveness tracker). */
	isConnected(): boolean;
	/** Remove listeners and unregister the control. Idempotent. */
	unbind(): void;
}

function createNativeGroupBinding(
	registry: ControlRegistry,
	id: string,
	initialElements: readonly DomElementLike[],
	kind: 'choice' | 'choices',
	options: Omit<BindControlOptions, 'id' | 'contract'>,
	onDisconnect?: () => void,
	onMemberDisconnect?: (detached: readonly DomElementLike[]) => void
): NativeGroupBinding {
	const store = controlStore(registry);
	let elements: readonly DomElementLike[] = [...new Set(initialElements)];
	let labelOverride = options.label;
	let bindings = new Map<DomElementLike, ElementBinding>();
	const connectedMembers = new WeakSet<DomElementLike>();
	const noteConnected = (list: readonly DomElementLike[]) => {
		for (const el of list) {
			if (el.isConnected === true) connectedMembers.add(el);
		}
	};
	noteConnected(elements);
	const liveMembers = () => elements.filter((el) => el.isConnected !== false);
	const activeMembers = () => {
		const live = liveMembers();
		return live.length > 0 ? live : elements;
	};

	let bound: ReturnType<typeof store.register> | undefined;
	const notifyChange = () => {
		if (bound === undefined) return;
		try {
			store.notifyControl(bound, { kind: 'human' });
		} catch {
			// Ignore broken reads during DOM events; commands still report them.
		}
	};

	const listen = (el: DomElementLike) =>
		createElementBinding(el, ['input', 'change'], notifyChange);
	for (const el of elements) bindings.set(el, listen(el));

	const writeAll = (apply: () => void): void => {
		const active = [...bindings.values()];
		const run = (index: number): void => {
			const binding = active[index];
			if (!binding) {
				apply();
				return;
			}
			binding.write(() => run(index + 1));
		};
		run(0);
	};

	let everSecret = false;
	for (const el of elements) {
		if (rememberSecret(el, options.secret === true)) everSecret = true;
	}

	const handler: ControlHandler = {
		read(): ControlState {
			const members = activeMembers();
			const first = members[0] as DomElementLike;
			const label =
				labelOverride ??
				(readGroupLabel(members) || (members.length === 1 ? readNativeLabel(first) : ''));
			const description = options.description ?? readDescription(first);
			for (const el of members) {
				if (rememberSecret(el, everSecret)) everSecret = true;
			}
			const secret = everSecret;
			const choices: ControlChoice[] = members
				.filter((el) => !isElementDisabled(el))
				.map((el) => ({
					value: String(el.value ?? ''),
					label: readNativeLabel(el) || String(el.value ?? ''),
				}));
			const value: ControlValue =
				kind === 'choice'
					? String(members.find((el) => Boolean(el.checked))?.value ?? '')
					: members.filter((el) => Boolean(el.checked)).map((el) => String(el.value ?? ''));
			const error = members.map((el) => readNativeError(el)).find((msg) => msg !== undefined);
			return {
				kind,
				label,
				value,
				choices,
				...(options.group !== undefined ? { group: options.group } : {}),
				...(description !== undefined ? { description } : {}),
				...(options.required === true || members.some((el) => isElementRequired(el))
					? { required: true }
					: {}),
				...(members.every((el) => isElementDisabled(el)) ? { disabled: true } : {}),
				...(options.readOnly === true || members.every((el) => isElementReadOnly(el))
					? { readOnly: true }
					: {}),
				...(members.every((el) => isElementHidden(el)) ? { hidden: true } : {}),
				...(secret ? { secret: true } : {}),
				...(error !== undefined ? { error } : {}),
			};
		},

		write(value: ControlValue): void {
			const members = activeMembers();
			writeAll(() => {
				if (kind === 'choice') {
					const target = String(value);
					const matched = members.find((el) => String(el.value ?? '') === target);
					if (matched) {
						for (const el of members) {
							if (el !== matched && el.checked) {
								writeElementProperty(el, 'checked', false);
							}
						}
						writeElementProperty(matched, 'checked', true);
						dispatchNativeChange(matched, true);
					} else {
						// Restoring to empty: clear whichever radio was checked.
						for (const el of members) {
							if (el.checked) {
								writeElementProperty(el, 'checked', false);
								dispatchNativeChange(el, true);
							}
						}
					}
				} else {
					const wanted = new Set(Array.isArray(value) ? value : []);
					for (const el of members) {
						if (isElementDisabled(el)) continue;
						const shouldCheck = wanted.has(String(el.value ?? ''));
						if (Boolean(el.checked) !== shouldCheck) {
							writeElementProperty(el, 'checked', shouldCheck);
							dispatchNativeChange(el, true);
						}
					}
				}
			});
		},
	};

	const trackConnected = createConnectionTracker(() => elements);
	let disposed = false;
	const disposeListeners = () => {
		if (disposed) return;
		disposed = true;
		for (const binding of bindings.values()) binding.dispose();
	};
	const pruneDetachedMembers = () => {
		if (disposed) return;
		noteConnected(elements);
		const detached: DomElementLike[] = [];
		const remaining: DomElementLike[] = [];
		for (const el of elements) {
			if (el.isConnected === false && connectedMembers.has(el)) {
				detached.push(el);
			} else {
				remaining.push(el);
			}
		}
		if (detached.length === 0 || remaining.length === 0) return;
		for (const el of detached) {
			bindings.get(el)?.dispose();
			bindings.delete(el);
		}
		elements = remaining;
		onMemberDisconnect?.(detached);
	};
	const isConnected = (): boolean => {
		if (!trackConnected()) return false;
		pruneDetachedMembers();
		return true;
	};

	try {
		bound = store.register(id, handler, {
			isConnected,
			onDisconnect: () => {
				disposeListeners();
				onDisconnect?.();
			},
		});
		store.observe(bound);
	} catch (error) {
		disposeListeners();
		if (bound !== undefined) store.unregister(id, bound);
		throw error;
	}

	const registered = bound;
	return {
		refresh(members, label) {
			if (disposed || store.get(id) !== registered) return false;
			const unique = [...new Set(members)];
			const next = new Map<DomElementLike, ElementBinding>();
			for (const el of unique) next.set(el, bindings.get(el) ?? listen(el));
			for (const [el, binding] of bindings) {
				if (!next.has(el)) binding.dispose();
			}
			bindings = next;
			elements = unique;
			noteConnected(unique);
			labelOverride = label;
			return true;
		},
		isConnected,
		unbind() {
			disposeListeners();
			store.unregister(id, registered);
		},
	};
}

// ─── Custom element adapter ──────────────────────────────────────────────────

function readContractLabel(element: DomElementLike, contract: ControlContract): string {
	const { label } = contract;
	if (label === 'slot') return (element.textContent ?? '').trim();
	if (label && 'property' in label) {
		const value = readElementProperty(element, label.property);
		return typeof value === 'string' ? value.trim() : '';
	}
	if (label && 'attribute' in label) {
		return (element.getAttribute?.(label.attribute) ?? '').trim();
	}
	const native = readNativeLabel(element);
	if (native !== '') return native;
	const propLabel = readElementProperty(element, 'label');
	if (typeof propLabel === 'string' && propLabel.trim() !== '') return propLabel.trim();
	return (element.getAttribute?.('label') ?? '').trim();
}

function readContractChoices(element: DomElementLike, contract: ControlContract): ControlChoice[] {
	const source = contract.choices;
	if (!source) return [];
	if ('property' in source) {
		const raw = readElementProperty(element, source.property);
		if (!Array.isArray(raw)) return [];
		const valueKey = source.valueKey ?? 'value';
		const labelKey = source.labelKey ?? 'label';
		const choices: ControlChoice[] = [];
		for (const item of raw) {
			if (typeof item !== 'object' || item === null) continue;
			const record = item as Record<string, unknown>;
			if (record.disabled === true) continue;
			const val = record[valueKey];
			const lab = record[labelKey];
			if (typeof val === 'string') {
				choices.push({ value: val, label: typeof lab === 'string' ? lab : val });
			}
		}
		return choices;
	}
	const nodes = element.querySelectorAll?.(source.selector);
	if (!nodes) return [];
	const choices: ControlChoice[] = [];
	for (let i = 0; i < nodes.length; i++) {
		const item = nodes[i];
		if (!item || isElementDisabled(item)) continue;
		let rawVal: unknown;
		if (source.valueProperty) {
			rawVal = readElementProperty(item, source.valueProperty);
			if ((rawVal === undefined || rawVal === null) && source.valueAttribute) {
				rawVal = item.getAttribute?.(source.valueAttribute);
			}
		} else if (source.valueAttribute) {
			rawVal = item.getAttribute?.(source.valueAttribute);
		} else {
			rawVal = readElementProperty(item, 'value') ?? item.getAttribute?.('value');
		}
		if (rawVal === undefined || rawVal === null) continue;
		let label = '';
		if (source.labelProperty) {
			const v = readElementProperty(item, source.labelProperty);
			if (typeof v === 'string') label = v.trim();
		} else if (source.labelAttribute) {
			label = (item.getAttribute?.(source.labelAttribute) ?? '').trim();
		} else {
			label = (item.textContent ?? '').trim();
		}
		choices.push({ value: String(rawVal), label: label || String(rawVal) });
	}
	return choices;
}

function createContractHandler(
	element: DomElementLike,
	contract: ControlContract,
	options: BindControlOptions,
	binding: ElementBinding
): ControlHandler {
	const readBoolProp = (prop: string | undefined, fallback: () => boolean): boolean => {
		if (prop !== undefined) return Boolean(readElementProperty(element, prop));
		return fallback();
	};

	const readTextProp = (prop: string | undefined): string | undefined => {
		if (prop === undefined) return undefined;
		const raw = readElementProperty(element, prop);
		return typeof raw === 'string' && raw !== '' ? raw : undefined;
	};

	let everSecret = rememberSecret(element, contract.secret === true || options.secret === true);
	const dispatchEvents = orderedContractEvents(contract);

	const effectiveKindOf = (): ControlKind =>
		contract.kind === 'choice' && element.multiple === true ? 'choices' : contract.kind;

	const valuePropertyOf = (effectiveKind: ControlKind): string =>
		effectiveKind === 'choices' && contract.kind === 'choice'
			? resolveMultiValueProperty(element, contract)
			: contract.property;

	return {
		read(): ControlState {
			const effectiveKind = effectiveKindOf();
			const valueProperty = valuePropertyOf(effectiveKind);
			const raw = readElementProperty(element, valueProperty);
			let value: ControlValue;
			if (effectiveKind === 'boolean') {
				value = Boolean(raw);
			} else if (effectiveKind === 'number') {
				if (typeof raw === 'number') value = Number.isFinite(raw) ? raw : '';
				else if (
					raw === null ||
					raw === undefined ||
					(typeof raw === 'string' && raw.trim() === '')
				) {
					value = '';
				} else {
					const parsed = Number(raw);
					value = Number.isFinite(parsed) ? parsed : '';
				}
			} else if (effectiveKind === 'choices') {
				value = Array.isArray(raw) ? raw.map((item) => String(item)) : [];
			} else {
				value = raw === null || raw === undefined ? '' : String(raw);
			}

			const label = options.label ?? readContractLabel(element, contract);
			const description =
				options.description ??
				readTextProp(contract.descriptionProperty) ??
				readDescription(element);
			const error = readTextProp(contract.errorProperty) ?? readNativeError(element);
			if (!everSecret) everSecret = rememberSecret(element, false);
			const secret = everSecret;
			const format =
				contract.format ??
				(effectiveKind === 'text' ? TEXT_INPUT_FORMATS[inputTypeOf(element)] : undefined);

			const state: ControlState = {
				kind: effectiveKind,
				label,
				value,
				...(options.group !== undefined ? { group: options.group } : {}),
				...(description !== undefined ? { description } : {}),
				...(format !== undefined ? { format } : {}),
				...(options.required === true ||
				readBoolProp(contract.requiredProperty, () => isElementRequired(element))
					? { required: true }
					: {}),
				...(readBoolProp(contract.disabledProperty, () => isElementDisabled(element))
					? { disabled: true }
					: {}),
				...(options.readOnly === true ||
				readBoolProp(contract.readOnlyProperty, () => isElementReadOnly(element))
					? { readOnly: true }
					: {}),
				...(isElementHidden(element) ? { hidden: true } : {}),
				...(secret ? { secret: true } : {}),
				...(error !== undefined ? { error } : {}),
			};
			if (effectiveKind === 'number') {
				const min = parseFiniteLimit(
					contract.minProperty !== undefined
						? readElementProperty(element, contract.minProperty)
						: (element.getAttribute?.('min') ?? element.min)
				);
				const max = parseFiniteLimit(
					contract.maxProperty !== undefined
						? readElementProperty(element, contract.maxProperty)
						: (element.getAttribute?.('max') ?? element.max)
				);
				if (min !== undefined) state.min = min;
				if (max !== undefined) state.max = max;
			}
			if (effectiveKind === 'text') {
				const maxLength =
					contract.maxLengthProperty !== undefined
						? parseFiniteLimit(readElementProperty(element, contract.maxLengthProperty))
						: readMaxLength(element);
				if (maxLength !== undefined && maxLength >= 0) state.maxLength = maxLength;
			}
			if (effectiveKind === 'choice' || effectiveKind === 'choices') {
				state.choices = readContractChoices(element, contract);
			}
			return state;
		},

		write(value: ControlValue): void {
			const effectiveKind = effectiveKindOf();
			const valueProperty = valuePropertyOf(effectiveKind);
			const written = Array.isArray(value) ? [...value] : value;
			const detail: Record<string, unknown> =
				valueProperty !== contract.property && Array.isArray(written)
					? { [contract.property]: written[0] ?? '', [valueProperty]: [...written] }
					: { [contract.property]: written };
			binding.write(
				() => writeElementProperty(element, valueProperty, written),
				() => {
					for (const eventName of dispatchEvents) {
						element.dispatchEvent(createDomEvent(eventName, detail));
					}
				}
			);
		},
	};
}

// ─── bindControl ─────────────────────────────────────────────────────────────

/** Validate and bind an array of radio or checkbox inputs as one control. */
function bindNativeGroup(
	registry: ControlRegistry,
	elements: readonly BindableElement[],
	options: BindControlOptions,
	onDisconnect?: () => void,
	onMemberDisconnect?: (detached: readonly DomElementLike[]) => void
): NativeGroupBinding {
	const members = [...new Set(elements as readonly DomElementLike[])];
	if (members.length === 0) throw new Error('bindControl requires at least one element');
	for (const member of members) assertBindableElement(member);
	const first = members[0] as DomElementLike;
	const type = inputTypeOf(first);
	if (tagOf(first) !== 'INPUT' || (type !== 'radio' && type !== 'checkbox')) {
		throw new Error('bindControl only accepts an array of radio or checkbox inputs');
	}
	for (const member of members) {
		if (tagOf(member) !== 'INPUT' || inputTypeOf(member) !== type) {
			throw new Error('Every element in a bound group must be the same input type');
		}
	}
	const id = options.id ?? elementIdOrName(first);
	if (id === '') throw new Error('A bound control needs an id, or a name/id attribute');
	const label = options.label ?? readGroupLabel(members);
	if (label === '') {
		throw new Error(
			`Control "${id}" has no label; add a <fieldset><legend>, aria-label or options.label`
		);
	}
	return createNativeGroupBinding(
		registry,
		id,
		members,
		type === 'radio' ? 'choice' : 'choices',
		options,
		onDisconnect,
		onMemberDisconnect
	);
}

interface SingleControlBinding {
	isConnected(): boolean;
	unbind(): void;
}

function bindSingleControl(
	registry: ControlRegistry,
	el: DomElementLike,
	options: BindControlOptions,
	onDisconnect?: () => void
): SingleControlBinding {
	const store = controlStore(registry);
	assertBindableElement(el);

	const id = options.id ?? elementIdOrName(el);
	if (id === '') throw new Error('A bound control needs an id, or a name/id attribute');

	const { contract } = options;
	if (contract !== undefined) {
		validateContract(el, contract);
	} else if (tagOf(el) === 'INPUT' && inputTypeOf(el) === 'radio') {
		const label = options.label ?? (readGroupLabel([el]) || readNativeLabel(el));
		if (label === '') {
			throw new Error(
				`Control "${id}" has no label; add a <label>, <legend>, aria-label or options.label`
			);
		}
		const group = createNativeGroupBinding(
			registry,
			id,
			[el],
			'choice',
			{ ...options, label },
			onDisconnect
		);
		return { isConnected: group.isConnected, unbind: group.unbind };
	}

	let bound: ReturnType<typeof store.register> | undefined;
	const events = contract !== undefined ? orderedContractEvents(contract) : ['input', 'change'];
	const binding = createElementBinding(el, events, () => {
		if (bound === undefined) return;
		try {
			store.notifyControl(bound, { kind: 'human' });
		} catch {
			// Ignore broken reads during DOM events; commands still report them.
		}
	});

	let handler: ControlHandler;
	try {
		handler =
			contract !== undefined
				? createContractHandler(el, contract, options, binding)
				: createNativeSingleHandler(el, options, binding);
	} catch (error) {
		binding.dispose();
		throw error;
	}

	const initialLabel =
		options.label ??
		(contract !== undefined ? readContractLabel(el, contract) : readNativeLabel(el));
	if (initialLabel === '') {
		binding.dispose();
		throw new Error(`Control "${id}" has no label; add a <label>, aria-label or options.label`);
	}

	const isConnected = createConnectionTracker(() => [el]);
	let disposed = false;
	const disposeListeners = () => {
		if (disposed) return;
		disposed = true;
		binding.dispose();
	};

	try {
		bound = store.register(id, handler, {
			isConnected,
			onDisconnect: () => {
				disposeListeners();
				onDisconnect?.();
			},
		});
		store.observe(bound);
	} catch (error) {
		disposeListeners();
		if (bound !== undefined) store.unregister(id, bound);
		throw error;
	}

	const registered = bound;
	return {
		isConnected,
		unbind() {
			disposeListeners();
			store.unregister(id, registered);
		},
	};
}

/**
 * Bind a single native form control (`input`, `textarea`, `select`), a group of native radio or
 * checkbox inputs, or a custom element with a stated {@link ControlContract} to `registry`.
 *
 * - Validates custom element contracts at bind time (missing or read-only properties, invalid or
 *   undeclared events fail immediately, not on first write).
 * - Dispatches the control's change event after programmatic writes while ignoring its own events
 *   so application listeners see one flow for both a person and an agent.
 * - Automatically unbinds if a connected element leaves the document.
 *
 * @returns An idempotent cleanup function that removes listeners and unregisters the control.
 */
export function bindControl(
	registry: ControlRegistry,
	element: BindableElement | readonly BindableElement[],
	options: BindControlOptions = {}
): () => void {
	controlStore(registry);

	// Radio or checkbox group passed as an array.
	if (Array.isArray(element)) return bindNativeGroup(registry, element, options).unbind;

	return bindSingleControl(registry, element as DomElementLike, options).unbind;
}

// ─── bindControls ────────────────────────────────────────────────────────────

/**
 * Bind every bindable native control (`input`, `textarea`, `select`) — and any custom element
 * matching `options.contracts` — inside `container` to `registry`.
 *
 * - Sets `registry.setScreen(...)` when `screen` or `command` is provided.
 * - Names each control by its `name`, else its `id`.
 * - Groups radios and checkboxes by type, form owner and `name`. A single checkbox stays a
 *   `boolean`. The first bound group owns the id, so another form cannot share its writes.
 * - Skips controls with no id, no label, or a duplicate id (warning in development and calling
 *   `options.onSkip`).
 * - Watches DOM mutations on `container` when `MutationObserver` is available so controls removed
 *   from the document are unbound immediately and newly mounted controls inside `container` are
 *   bound automatically. A radio or checkbox mounted later under the name of a group this call
 *   bound, in the same form, joins that group.
 *
 * @returns An idempotent cleanup function that unbinds every control bound by this call.
 */
export function bindControls(
	registry: ControlRegistry,
	container: BindableContainer,
	options: BindControlsOptions = {}
): () => void {
	if (
		typeof container !== 'object' ||
		container === null ||
		typeof container.querySelectorAll !== 'function'
	) {
		throw new TypeError('bindControls requires a container with querySelectorAll');
	}
	if (options.screen !== undefined || options.command !== undefined) {
		registry.setScreen({
			...(options.screen !== undefined ? { name: options.screen } : {}),
			...(options.command !== undefined ? { command: options.command } : {}),
		});
	}

	const contractsByTag = new Map<string, ControlContract>();
	if (options.stateContracts) {
		for (const [tag, contract] of Object.entries(parseControlContracts(options.stateContracts))) {
			contractsByTag.set(tag, contract);
		}
	}
	if (options.contracts) {
		for (const [tag, contract] of Object.entries(parseControlContracts(options.contracts))) {
			contractsByTag.set(tag, contract);
		}
	}

	const selectorParts = ['input', 'textarea', 'select', ...contractsByTag.keys()];
	const selector = selectorParts.join(', ');

	const boundElements = new WeakSet<object>();
	const detachedElements = new WeakSet<object>();
	const reportedSkips = new WeakMap<object, SkippedControl['reason']>();
	interface BoundEntry {
		elements: readonly DomElementLike[];
		isConnected: () => boolean;
		unbind: () => void;
		/** Set for a radio or checkbox group: its input type, and how its members change. */
		group?: { type: string; refresh: NativeGroupBinding['refresh'] };
	}
	const activeUnbinds = new Map<string, BoundEntry>();

	const releaseEntry = (id: string, markDetached = false): void => {
		const entry = activeUnbinds.get(id);
		if (!entry) return;
		activeUnbinds.delete(id);
		entry.unbind();
		for (const el of entry.elements) {
			boundElements.delete(el);
			if (markDetached) detachedElements.add(el);
		}
	};

	const markBound = (elements: readonly DomElementLike[]): void => {
		for (const el of elements) {
			boundElements.add(el);
			detachedElements.delete(el);
			reportedSkips.delete(el);
		}
	};

	const recordBound = (
		id: string,
		elements: readonly DomElementLike[],
		unbind: () => void,
		isConnected: () => boolean,
		group?: BoundEntry['group']
	): BoundEntry => {
		releaseEntry(id);
		markBound(elements);
		const entry: BoundEntry = {
			elements,
			isConnected,
			unbind,
			...(group !== undefined ? { group } : {}),
		};
		activeUnbinds.set(id, entry);
		return entry;
	};

	const bindTracked = (
		id: string,
		elements: readonly DomElementLike[],
		bindFn: (
			onDisconnect: () => void,
			onMemberDisconnect: (detached: readonly DomElementLike[]) => void
		) => {
			unbind: () => void;
			isConnected: () => boolean;
			group?: BoundEntry['group'];
		}
	): void => {
		let entry: BoundEntry | undefined;
		const { unbind, isConnected, group } = bindFn(
			() => {
				if (entry !== undefined && activeUnbinds.get(id) === entry) {
					releaseEntry(id, true);
				}
			},
			(detached) => {
				if (entry !== undefined && activeUnbinds.get(id) === entry) {
					const detachedSet = new Set(detached);
					entry.elements = entry.elements.filter((el) => !detachedSet.has(el));
					for (const el of detached) {
						boundElements.delete(el);
						detachedElements.add(el);
					}
				}
			}
		);
		entry = recordBound(id, elements, unbind, isConnected, group);
	};

	const reportSkip = (skipped: SkippedControl): void => {
		if (reportedSkips.get(skipped.element) === skipped.reason) return;
		reportedSkips.set(skipped.element, skipped.reason);
		options.onSkip?.(skipped);
		const detail =
			skipped.reason === 'no-id'
				? 'has neither a name nor an id'
				: skipped.reason === 'no-label'
					? `"${skipped.id}" has no label`
					: `"${skipped.id}" is already bound`;
		warnDev(`Skipped control in bindControls: ${detail}`);
	};

	/**
	 * Add inputs mounted later to the radio or checkbox group this call already bound under
	 * `id`, dropping members that left the document. Inputs of another type or form belong to a
	 * different group, and stay refused as duplicates of the id.
	 */
	const joinBoundGroup = (
		id: string,
		type: string,
		added: readonly DomElementLike[],
		nodes: ArrayLike<BindableElement>
	): void => {
		const entry = activeUnbinds.get(id);
		const group = entry?.group;
		const first = added[0];
		if (!first) return;
		// A detached group may have acquired a form since it was first bound.
		const elements = entry?.elements ?? [];
		const attached = elements.filter((el) => el.isConnected !== false);
		const kept = attached.length > 0 ? attached : elements;
		const form = first.form ?? null;
		if (!entry || !group || group.type !== type || kept.some((el) => (el.form ?? null) !== form)) {
			for (const element of added) reportSkip({ element, id, reason: 'duplicate-id' });
			return;
		}

		// Document order, as a first scan would list them; members moved out of the container last.
		const unplaced = new Set([...kept, ...added]);
		const members: DomElementLike[] = [];
		for (let i = 0; i < nodes.length; i++) {
			const el = nodes[i] as DomElementLike;
			if (unplaced.delete(el)) members.push(el);
		}
		members.push(...unplaced);

		const label = readGroupLabel(members) || readGroupLabel(kept);
		if (label === '') {
			reportSkip({ element: first, id, reason: 'no-label' });
			return;
		}
		if (!group.refresh(members, label)) {
			reportSkip({ element: first, id, reason: 'duplicate-id' });
			return;
		}
		for (const el of entry.elements) {
			if (members.includes(el)) continue;
			boundElements.delete(el);
			detachedElements.add(el);
		}
		entry.elements = members;
		markBound(members);
	};

	const scan = (tolerateErrors: boolean): void => {
		const nodes = container.querySelectorAll(selector);
		const pending: DomElementLike[] = [];
		const seen = new Set<DomElementLike>();
		for (let i = 0; i < nodes.length; i++) {
			const el = nodes[i] as DomElementLike | undefined;
			if (!el || seen.has(el) || boundElements.has(el)) continue;
			seen.add(el);
			if (detachedElements.has(el) && el.isConnected === false) continue;
			const tag = tagOf(el);
			if (tag === 'INPUT' && NON_BINDABLE_INPUT_TYPES.has(inputTypeOf(el))) continue;
			pending.push(el);
		}

		// Partition before deciding whether a checkbox is a boolean or part of a group.
		// The native form owner also covers inputs associated through the form attribute.
		const groupsByForm = new Map<object | null, Map<string, DomElementLike[]>>();
		for (const el of pending) {
			if (tagOf(el) !== 'INPUT') continue;
			const type = inputTypeOf(el);
			if (type !== 'radio' && type !== 'checkbox') continue;
			const name = (typeof el.name === 'string' && el.name) || el.getAttribute?.('name') || '';
			if (name === '') continue;
			const form = el.form ?? null;
			const groups = groupsByForm.get(form) ?? new Map<string, DomElementLike[]>();
			groupsByForm.set(form, groups);
			const key = `${type}:${name}`;
			const list = groups.get(key) ?? [];
			list.push(el);
			groups.set(key, list);
		}

		const runBind = (bindFn: () => void): void => {
			if (!tolerateErrors) {
				bindFn();
				return;
			}
			try {
				bindFn();
			} catch (error) {
				warnDev(
					`Skipped control added to bindControls: ${error instanceof Error ? error.message : String(error)}`
				);
			}
		};

		const bindGroup = (
			name: string,
			type: string,
			groupMembers: readonly DomElementLike[],
			groupLabel: string,
			group: string | undefined
		): void => {
			runBind(() => {
				bindTracked(name, groupMembers, (onDisconnect, onMemberDisconnect) => {
					const { unbind, refresh, isConnected } = bindNativeGroup(
						registry,
						groupMembers,
						{
							id: name,
							label: groupLabel,
							...(group !== undefined ? { group } : {}),
						},
						onDisconnect,
						onMemberDisconnect
					);
					return { unbind, isConnected, group: { type, refresh } };
				});
			});
		};

		const handled = new Set<DomElementLike>();
		for (const el of pending) {
			if (handled.has(el)) continue;
			const tag = tagOf(el);
			const lowerTag = tag.toLowerCase();
			const contract = contractsByTag.get(lowerTag);

			if (!contract && tag === 'INPUT') {
				const type = inputTypeOf(el);
				const name = (typeof el.name === 'string' && el.name) || el.getAttribute?.('name') || '';
				const form = el.form ?? null;
				const groupMembers = groupsByForm.get(form)?.get(`${type}:${name}`);
				if (type === 'radio' && groupMembers) {
					for (const member of groupMembers) handled.add(member);
					if (registry.has(name)) {
						runBind(() => joinBoundGroup(name, type, groupMembers, nodes));
						continue;
					}
					const groupLabel =
						readGroupLabel(groupMembers) || (groupMembers.length === 1 ? readNativeLabel(el) : '');
					if (groupLabel === '') {
						reportSkip({ element: el, id: name, reason: 'no-label' });
						continue;
					}
					bindGroup(name, type, groupMembers, groupLabel, resolveGroupOption(options.group, el));
					continue;
				}
				if (type === 'checkbox' && name !== '') {
					const joins = activeUnbinds.get(name)?.group?.type === type && registry.has(name);
					if (groupMembers && (groupMembers.length > 1 || joins)) {
						for (const member of groupMembers) handled.add(member);
						if (registry.has(name)) {
							runBind(() => joinBoundGroup(name, type, groupMembers, nodes));
							continue;
						}
						const groupLabel = readGroupLabel(groupMembers);
						if (groupLabel === '') {
							reportSkip({ element: el, id: name, reason: 'no-label' });
							continue;
						}
						bindGroup(name, type, groupMembers, groupLabel, resolveGroupOption(options.group, el));
						continue;
					}
				}
			}

			handled.add(el);
			const id = elementIdOrName(el);
			if (id === '') {
				reportSkip({ element: el, reason: 'no-id' });
				continue;
			}
			if (registry.has(id)) {
				reportSkip({ element: el, id, reason: 'duplicate-id' });
				continue;
			}
			const label = contract
				? readContractLabel(el, contract)
				: tag === 'INPUT' && inputTypeOf(el) === 'radio'
					? readGroupLabel([el]) || readNativeLabel(el)
					: readNativeLabel(el);
			if (label === '') {
				reportSkip({ element: el, id, reason: 'no-label' });
				continue;
			}
			const group = resolveGroupOption(options.group, el);
			runBind(() => {
				bindTracked(id, [el], (onDisconnect) =>
					bindSingleControl(
						registry,
						el,
						{
							id,
							...(group !== undefined ? { group } : {}),
							...(contract !== undefined ? { contract } : {}),
						},
						onDisconnect
					)
				);
			});
		}
	};

	const pruneDisconnected = (): void => {
		for (const [id, entry] of [...activeUnbinds.entries()]) {
			if (!entry.isConnected()) {
				releaseEntry(id, true);
			}
		}
	};

	try {
		scan(false);
	} catch (error) {
		for (const id of [...activeUnbinds.keys()]) {
			releaseEntry(id);
		}
		throw error;
	}

	let observer: { disconnect(): void } | undefined;
	const ObserverCtor = mutationObserverOf(container);
	if (ObserverCtor !== undefined) {
		const instance = new ObserverCtor(() => {
			pruneDisconnected();
			scan(true);
		});
		instance.observe(container, { childList: true, subtree: true });
		observer = instance;
	}

	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		observer?.disconnect();
		for (const id of [...activeUnbinds.keys()]) {
			releaseEntry(id);
		}
	};
}
