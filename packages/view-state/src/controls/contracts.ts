/**
 * @fileoverview Tag-based contract loader for library `state-contracts.json` files (Controls
 * Phase D, #2490). Extracts `ControlContract` records keyed by lowercase custom-element tag name
 * from one or more `state-contracts.json` documents (version 1) and/or manual contract maps,
 * keeping `@lushly-dev/afd-view-state` free of any component-library dependency.
 */

import type { ControlChoicesSource, ControlContract, ControlLabelSource } from './bind.js';
import type { ControlFormat, ControlKind } from './types.js';

// ─── Public types ────────────────────────────────────────────────────────────

/** A `binds: "control"` entry inside a library `state-contracts.json` file. */
export interface StateContractControlEntry extends Omit<ControlContract, 'secret'> {
	readonly binds: 'control';
	readonly personMethods?: readonly string[];
}

/** A `binds: "view"` entry inside a library `state-contracts.json` file (ignored by control binding). */
export interface StateContractViewEntry {
	readonly binds: 'view';
	readonly property: string;
	readonly event: string;
	readonly also?: readonly string[];
	readonly lifecycle?: boolean;
	readonly reasons?: readonly string[];
	readonly personMethods?: readonly string[];
}

/** Strictly typed state-contract entry. */
export type StateContractEntry = StateContractControlEntry | StateContractViewEntry;

/**
 * Widened entry shape accepted from JSON module imports (`import contracts from '.../state-contracts.json'`),
 * where TypeScript widens string literals to `string`. Every field is validated strictly at runtime.
 */
export interface StateContractEntryLike {
	readonly binds: string;
	readonly property: string;
	readonly event: string;
	readonly also?: readonly string[];
	readonly lifecycle?: boolean;
	readonly reasons?: readonly string[];
	readonly personMethods?: readonly string[];
	readonly kind?: string;
	readonly label?: string | { readonly property: string } | { readonly attribute: string };
	readonly choices?:
		| {
				readonly property: string;
				readonly valueKey?: string;
				readonly labelKey?: string;
		  }
		| {
				readonly selector: string;
				readonly valueProperty?: string;
				readonly valueAttribute?: string;
				readonly labelProperty?: string;
				readonly labelAttribute?: string;
		  };
	readonly descriptionProperty?: string;
	readonly errorProperty?: string;
	readonly disabledProperty?: string;
	readonly readOnlyProperty?: string;
	readonly requiredProperty?: string;
	readonly minProperty?: string;
	readonly maxProperty?: string;
	readonly maxLengthProperty?: string;
	readonly multipleProperty?: string;
	readonly format?: string;
}

/**
 * Shape of a library's shipped `state-contracts.json` file (schema version 1).
 * Matches both strict TypeScript objects and static JSON imports without casts.
 */
export interface StateContractsDocument {
	readonly version: number;
	readonly library: string;
	readonly components: Readonly<Record<string, readonly StateContractEntryLike[]>>;
}

/** Accepted `contracts` input for {@link bindControls} and {@link parseControlContracts}. */
export type ControlContractsInput =
	| Readonly<Record<string, ControlContract>>
	| StateContractsDocument
	| readonly (Readonly<Record<string, ControlContract>> | StateContractsDocument)[];

// ─── Validation & parsing ────────────────────────────────────────────────────

const VALID_KINDS = new Set<string>(['text', 'number', 'boolean', 'choice', 'choices']);
const VALID_FORMATS = new Set<string>(['email', 'date', 'time', 'color']);
const CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;
const OPTIONAL_PROP_KEYS = [
	'descriptionProperty',
	'errorProperty',
	'disabledProperty',
	'readOnlyProperty',
	'requiredProperty',
	'minProperty',
	'maxProperty',
	'maxLengthProperty',
	'multipleProperty',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string, context: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(`${context}: "${field}" must be a non-empty string`);
	}
	return value;
}

function parseAlso(value: unknown, context: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new Error(`${context}: "also" must be an array of event names`);
	}
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string' || item.trim() === '' || /\s/.test(item)) {
			throw new Error(`${context}: invalid event name "${String(item)}" in "also"`);
		}
		result.push(item);
	}
	return result;
}

function parseLabel(value: unknown, context: string): ControlLabelSource | undefined {
	if (value === undefined) return undefined;
	if (value === 'slot') return 'slot';
	if (isPlainObject(value)) {
		const hasProp = 'property' in value;
		const hasAttr = 'attribute' in value;
		if (hasProp && !hasAttr) {
			return { property: assertNonEmptyString(value.property, 'label.property', context) };
		}
		if (hasAttr && !hasProp) {
			return { attribute: assertNonEmptyString(value.attribute, 'label.attribute', context) };
		}
	}
	throw new Error(
		`${context}: "label" must be "slot", { property: string }, or { attribute: string }`
	);
}

function parseChoices(value: unknown, context: string): ControlChoicesSource | undefined {
	if (value === undefined) return undefined;
	if (!isPlainObject(value)) {
		throw new Error(`${context}: "choices" must be an object`);
	}
	const hasProperty = 'property' in value;
	const hasSelector = 'selector' in value;
	if (hasProperty && !hasSelector) {
		const out: { property: string; valueKey?: string; labelKey?: string } = {
			property: assertNonEmptyString(value.property, 'choices.property', context),
		};
		if (value.valueKey !== undefined) {
			out.valueKey = assertNonEmptyString(value.valueKey, 'choices.valueKey', context);
		}
		if (value.labelKey !== undefined) {
			out.labelKey = assertNonEmptyString(value.labelKey, 'choices.labelKey', context);
		}
		return out;
	}
	if (hasSelector && !hasProperty) {
		const out: {
			selector: string;
			valueProperty?: string;
			valueAttribute?: string;
			labelProperty?: string;
			labelAttribute?: string;
		} = {
			selector: assertNonEmptyString(value.selector, 'choices.selector', context),
		};
		if (value.valueProperty !== undefined) {
			out.valueProperty = assertNonEmptyString(
				value.valueProperty,
				'choices.valueProperty',
				context
			);
		}
		if (value.valueAttribute !== undefined) {
			out.valueAttribute = assertNonEmptyString(
				value.valueAttribute,
				'choices.valueAttribute',
				context
			);
		}
		if (value.labelProperty !== undefined) {
			out.labelProperty = assertNonEmptyString(
				value.labelProperty,
				'choices.labelProperty',
				context
			);
		}
		if (value.labelAttribute !== undefined) {
			out.labelAttribute = assertNonEmptyString(
				value.labelAttribute,
				'choices.labelAttribute',
				context
			);
		}
		return out;
	}
	throw new Error(`${context}: "choices" must specify either "property" or "selector"`);
}

function entryToControlContract(entry: Record<string, unknown>, tag: string): ControlContract {
	const context = `state-contracts entry for <${tag}>`;
	if ('secret' in entry && entry.secret !== undefined) {
		throw new Error(
			`${context}: "secret" is not allowed in a state-contracts document; mark secrets in the application`
		);
	}
	const kind = assertNonEmptyString(entry.kind, 'kind', context);
	if (!VALID_KINDS.has(kind)) {
		throw new Error(`${context}: invalid control kind "${kind}"`);
	}
	const property = assertNonEmptyString(entry.property, 'property', context);
	const event = assertNonEmptyString(entry.event, 'event', context);
	if (/\s/.test(event)) {
		throw new Error(`${context}: invalid event name "${event}"`);
	}
	const also = parseAlso(entry.also, context);
	const label = parseLabel(entry.label, context);
	const choices = parseChoices(entry.choices, context);
	let format: ControlFormat | undefined;
	if (entry.format !== undefined) {
		const rawFormat = assertNonEmptyString(entry.format, 'format', context);
		if (!VALID_FORMATS.has(rawFormat)) {
			throw new Error(`${context}: invalid control format "${rawFormat}"`);
		}
		format = rawFormat as ControlFormat;
	}

	const contract: ControlContract = {
		kind: kind as ControlKind,
		property,
		event,
		...(also !== undefined ? { also } : {}),
		...(label !== undefined ? { label } : {}),
		...(choices !== undefined ? { choices } : {}),
		...(format !== undefined ? { format } : {}),
	};

	for (const key of OPTIONAL_PROP_KEYS) {
		const raw = entry[key];
		if (raw !== undefined) {
			contract[key] = assertNonEmptyString(raw, key, context);
		}
	}

	return contract;
}

/**
 * Whether `value` has the top-level envelope of a library `state-contracts.json` document
 * (`{ version, library, components }`).
 */
export function isStateContractsDocument(value: unknown): value is StateContractsDocument {
	return (
		isPlainObject(value) &&
		typeof value.version === 'number' &&
		typeof value.library === 'string' &&
		value.library.trim() !== '' &&
		'components' in value &&
		isPlainObject(value.components)
	);
}

function parseSingleDocument(doc: StateContractsDocument): Record<string, ControlContract> {
	if (doc.version !== 1) {
		throw new Error(`Unsupported state-contracts version: ${String(doc.version)} (expected 1)`);
	}
	if (typeof doc.library !== 'string' || doc.library.trim() === '') {
		throw new Error('state-contracts document "library" must be a non-empty string');
	}
	if (!isPlainObject(doc.components)) {
		throw new Error('state-contracts document "components" must be an object');
	}

	const contracts: Record<string, ControlContract> = {};
	const seenTags = new Set<string>();
	for (const [rawTag, entries] of Object.entries(doc.components)) {
		const tag = rawTag.trim().toLowerCase();
		if (!CUSTOM_ELEMENT_TAG_PATTERN.test(tag)) {
			throw new Error(`Invalid custom-element tag "${rawTag}" in state-contracts document`);
		}
		if (seenTags.has(tag)) {
			throw new Error(`state-contracts document declares duplicate tag <${tag}>`);
		}
		seenTags.add(tag);
		if (!Array.isArray(entries)) {
			throw new Error(`state-contracts entry list for <${tag}> must be an array`);
		}
		let controlEntry: Record<string, unknown> | undefined;
		for (const item of entries) {
			if (!isPlainObject(item)) {
				throw new Error(`state-contracts entry for <${tag}> must be an object`);
			}
			const binds = item.binds;
			if (binds === 'view') continue;
			if (binds !== 'control') {
				throw new Error(
					`state-contracts entry for <${tag}> has invalid binds "${String(binds)}" (expected "control" or "view")`
				);
			}
			if (controlEntry !== undefined) {
				throw new Error(
					`state-contracts document declares more than one "control" entry for <${tag}>`
				);
			}
			controlEntry = item;
		}
		if (controlEntry !== undefined) {
			contracts[tag] = entryToControlContract(controlEntry, tag);
		}
	}
	return contracts;
}

/**
 * Extract a lowercase-tag map of {@link ControlContract}s from one or more library
 * `state-contracts.json` documents (version 1) and/or manual tag-to-contract maps.
 *
 * When an array is supplied, later sources override earlier ones for the same tag.
 */
export function parseControlContracts(
	source: ControlContractsInput
): Record<string, ControlContract> {
	const list = Array.isArray(source) ? source : [source];
	const merged: Record<string, ControlContract> = {};
	for (const item of list) {
		if (isPlainObject(item) && ('version' in item || 'components' in item)) {
			Object.assign(merged, parseSingleDocument(item as unknown as StateContractsDocument));
		} else if (isPlainObject(item)) {
			for (const [tag, contract] of Object.entries(item)) {
				const normalized = tag.trim().toLowerCase();
				if (normalized === '') {
					throw new Error('Contract tag name must not be empty');
				}
				if (!isPlainObject(contract)) {
					throw new TypeError(`Contract for <${normalized}> must be an object`);
				}
				merged[normalized] = contract as unknown as ControlContract;
			}
		} else {
			throw new TypeError(
				'contracts must be a state-contracts document, a tag-to-contract map, or an array of them'
			);
		}
	}
	return merged;
}
