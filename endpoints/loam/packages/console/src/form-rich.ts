/**
 * @fileoverview Rich schema-form layer for `loam-console` (phase 5 specification, 9.7): extends
 * `form.ts` with depth-3 nested objects, structured arrays (with defaults, `minItems`/`maxItems`,
 * and indexed errors), and `oneOf`/`anyOf` branch selection when `richControls: true` is passed.
 * Kept out of `form.ts` so `@lushly-dev/loam-chrome`'s `settings` chunk does not bundle rich-control code.
 */

import {
	barePrimitiveField,
	choicesOf,
	type FormBranch,
	type FormField,
	type FormModel,
	type FormObjectValue,
	type FormReading,
	type FormUnionValue,
	type FormValue,
	type FormValues,
	isSchemaObject,
	isStringList,
	type RenderFormOptions,
	readPrimitiveField,
	renderForm as renderBaseForm,
	type Schema,
	schemaNumber,
	schemaText,
	takesInputSomeOtherWay,
	withHints,
} from './form.js';

/** Maximum structured nesting depth for objects, arrays, and unions before falling back to JSON. */
export const MAX_FORM_DEPTH = 3;

const ADVANCED_KEYWORDS = ['allOf', '$ref', 'not', 'if', 'patternProperties'] as const;

const hasAdvancedKeywords = (schema: Schema): boolean =>
	ADVANCED_KEYWORDS.some((keyword) => Object.hasOwn(schema, keyword)) ||
	(isSchemaObject(schema.additionalProperties) &&
		Object.keys(schema.additionalProperties).length > 0);

const nonNegativeInt = (value: unknown): number | undefined => {
	const n = schemaNumber(value);
	return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
};

/** Whether an array schema is a plain string list (`lines`), preserving phase 1 parity. */
function isPlainStringArray(schema: Schema): boolean {
	if (!isSchemaObject(schema.items) || schema.items.type !== 'string') return false;
	const items = schema.items;
	return (
		items.enum === undefined &&
		items.minLength === undefined &&
		items.maxLength === undefined &&
		items.pattern === undefined &&
		items.anyOf === undefined &&
		items.oneOf === undefined &&
		schema.minItems === undefined &&
		schema.maxItems === undefined
	);
}

/** Label a `oneOf`/`anyOf` branch cleanly from its title, const discriminator, type, or position. */
function branchLabel(branch: Schema, index: number): string {
	if (schemaText(branch.title)) return schemaText(branch.title);
	if (typeof branch.const === 'string' && branch.const !== '') return branch.const;
	if (typeof branch.const === 'number' || typeof branch.const === 'boolean') {
		return String(branch.const);
	}
	if (isSchemaObject(branch.properties)) {
		const kind = branch.properties.kind ?? branch.properties.type;
		if (isSchemaObject(kind) && typeof kind.const === 'string' && kind.const !== '') {
			return kind.const;
		}
	}
	if (typeof branch.type === 'string') return branch.type;
	return `Option ${index + 1}`;
}

function unionBranchesOf(
	schema: Schema,
	name: string,
	depth: number
): { kind: 'oneOf' | 'anyOf'; branches: FormBranch[] } | null {
	if (depth >= MAX_FORM_DEPTH) return null;
	const kind = Array.isArray(schema.oneOf) ? 'oneOf' : Array.isArray(schema.anyOf) ? 'anyOf' : null;
	if (!kind) return null;
	const raw = schema[kind] as unknown[];
	if (raw.length < 2) return null;
	const branches: FormBranch[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i];
		if (!isSchemaObject(item)) return null;
		if (item.const === '') return null;
		const branchSchema: Schema =
			typeof item.const === 'string'
				? { ...item, type: 'string', enum: [item.const], default: item.const }
				: item;
		const field = richFieldOf(name, branchSchema, true, depth + 1);
		branches.push({ id: String(i), label: branchLabel(item, i), field });
	}
	return { kind, branches };
}

function initialFromDefault(field: FormField, data: unknown): FormValue | undefined {
	switch (field.control) {
		case 'checkbox':
			return typeof data === 'boolean' ? data : undefined;
		case 'select':
			return typeof data === 'string' && field.options?.some((o) => o.value === data)
				? data
				: undefined;
		case 'number':
			return schemaNumber(data)?.toString();
		case 'lines':
			return isStringList(data) ? data.join('\n') : undefined;
		case 'object': {
			if (!isSchemaObject(data)) return undefined;
			const entries: [string, FormValue][] = [];
			for (const child of field.fields ?? []) {
				if (Object.hasOwn(data, child.name)) {
					const converted = initialFromDefault(child, data[child.name]);
					if (converted === undefined) return undefined;
					entries.push([child.name, converted]);
				} else {
					entries.push([child.name, child.initial]);
				}
			}
			return Object.fromEntries(entries);
		}
		case 'array': {
			if (!Array.isArray(data) || !field.itemField) return undefined;
			const out: FormValue[] = [];
			for (const item of data) {
				const converted = initialFromDefault(field.itemField, item);
				if (converted === undefined) return undefined;
				out.push(converted);
			}
			return out;
		}
		case 'union': {
			for (let i = 0; i < (field.branches ?? []).length; i++) {
				const branch = field.branches?.[i];
				if (!branch) continue;
				const converted = initialFromDefault(branch.field, data);
				if (converted !== undefined) return { branch: i, value: converted };
			}
			return undefined;
		}
		case 'json':
			return data === undefined ? undefined : JSON.stringify(data, null, 2);
		default:
			return typeof data === 'string' ? data : undefined;
	}
}

function bareRichField(name: string, schema: unknown, required: boolean, depth: number): FormField {
	if (!isSchemaObject(schema)) return barePrimitiveField(name, schema, required);
	const choices = choicesOf(schema);
	if (choices) return barePrimitiveField(name, schema, required);

	const common = {
		name,
		label: schemaText(schema.title) || name,
		help: schemaText(schema.description),
		required,
	};
	if (!hasAdvancedKeywords(schema)) {
		const union = unionBranchesOf(schema, name, depth);
		if (union) {
			const initialBranch = required ? 0 : -1;
			const first = union.branches[0];
			return {
				...common,
				control: 'union',
				unionKind: union.kind,
				branches: union.branches,
				initial:
					initialBranch === 0 && first
						? { branch: 0, value: defaultValueFor(first.field) }
						: { branch: -1, value: undefined },
				rules: {},
			};
		}
	}
	if (schema.type === 'object') {
		const childProps = isSchemaObject(schema.properties) ? Object.entries(schema.properties) : [];
		if (childProps.length > 0 && depth < MAX_FORM_DEPTH && !hasAdvancedKeywords(schema)) {
			const childReq = Array.isArray(schema.required) ? schema.required : [];
			const fields = childProps.map(([key, sub]) =>
				richFieldOf(key, sub, childReq.includes(key), depth + 1)
			);
			return {
				...common,
				control: 'object',
				fields,
				initial: Object.fromEntries(fields.map((child) => [child.name, child.initial])),
				rules: {},
			};
		}
	}
	if (schema.type === 'array' && !isPlainStringArray(schema)) {
		if (isSchemaObject(schema.items) && depth < MAX_FORM_DEPTH) {
			const itemField = richFieldOf('item', schema.items, true, depth + 1);
			const minItems = nonNegativeInt(schema.minItems);
			const maxItems = nonNegativeInt(schema.maxItems);
			let initial: FormValue[] = [];
			if (Array.isArray(schema.default)) {
				const converted: FormValue[] = [];
				let allValid = true;
				for (const item of schema.default) {
					const entry = initialFromDefault(itemField, item);
					if (entry === undefined) {
						allValid = false;
						break;
					}
					converted.push(entry);
				}
				if (allValid) initial = converted;
			}
			return {
				...common,
				control: 'array',
				itemField,
				initial,
				rules: {
					...(minItems !== undefined ? { minItems } : {}),
					...(maxItems !== undefined ? { maxItems } : {}),
				},
			};
		}
	}
	return barePrimitiveField(name, schema, required);
}

function richFieldOf(name: string, schema: unknown, required: boolean, depth = 0): FormField {
	const field = withHints(bareRichField(name, schema, required, depth));
	if (isSchemaObject(schema) && schema.default !== undefined) field.schemaDefault = schema.default;
	return field;
}

/**
 * The form for one command's input schema. Pass `{ richControls: true }` for `loam-console`'s
 * structured nested objects, arrays, and `oneOf`/`anyOf` controls; omit or pass `false` for phase 1/4 controls.
 */
export function renderForm(schema: unknown, options?: RenderFormOptions): FormModel {
	if (options?.richControls !== true) return renderBaseForm(schema);
	if (!isSchemaObject(schema)) return { fields: [] };
	const required = Array.isArray(schema.required) ? schema.required : [];
	const properties = isSchemaObject(schema.properties) ? Object.entries(schema.properties) : [];
	if (properties.length > 0) {
		return {
			fields: properties.map(([name, sub]) => richFieldOf(name, sub, required.includes(name), 0)),
		};
	}
	if (!hasAdvancedKeywords(schema)) {
		const union = unionBranchesOf(schema, 'input', 0);
		if (union) {
			const first = union.branches[0];
			return {
				fields: [
					{
						name: 'input',
						whole: true,
						label: schemaText(schema.title) || 'Input',
						help: schemaText(schema.description),
						required: true,
						control: 'union',
						unionKind: union.kind,
						branches: union.branches,
						initial: { branch: 0, value: first ? defaultValueFor(first.field) : undefined },
						rules: {},
					},
				],
			};
		}
	}
	if (takesInputSomeOtherWay(schema)) {
		return {
			fields: [
				{
					name: 'input',
					whole: true,
					label: 'Input (JSON)',
					help: '',
					required: true,
					control: 'json',
					initial: undefined,
					rules: {},
				},
			],
		};
	}
	return { fields: [] };
}

function cloneFormValue(value: FormValue): FormValue {
	if (Array.isArray(value)) return value.map((item) => cloneFormValue(item));
	if (isSchemaObject(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, cloneFormValue(v as FormValue)])
		);
	}
	return value;
}

/** A sensible blank/initial value when adding a new array item or switching a union branch. */
export function defaultValueFor(field: FormField): FormValue {
	if (field.control === 'object') {
		return Object.fromEntries(
			(field.fields ?? []).map((child) => [child.name, defaultValueFor(child)])
		);
	}
	if (field.control === 'array') {
		return Array.isArray(field.initial) ? cloneFormValue(field.initial) : [];
	}
	if (field.control === 'union') {
		const first = field.branches?.[0];
		return field.required && first
			? { branch: 0, value: defaultValueFor(first.field) }
			: { branch: -1, value: undefined };
	}
	return field.initial;
}

/** The objects and lists a loaded input held, which `readForm` sends even when they equal the form's initial ones. */
const loadedObjects = new WeakSet<object>();

/** Record that a loaded input held this object or list. */
export function markLoaded<T extends FormObjectValue | readonly FormValue[]>(value: T): T {
	loadedObjects.add(value);
	return value;
}

function formValuesEqual(a: FormValue, b: FormValue): boolean {
	if (Object.is(a, b)) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, i) => formValuesEqual(item, b[i]));
	}
	if (isSchemaObject(a) && isSchemaObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		return keysA.every(
			(key) => Object.hasOwn(b, key) && formValuesEqual(a[key] as FormValue, b[key] as FormValue)
		);
	}
	return false;
}

function hasEnteredValue(field: FormField, raw: FormValue): boolean {
	if (raw === undefined) return false;
	if (field.control === 'checkbox') {
		if (typeof raw !== 'boolean') return false;
		return field.required ? raw !== field.initial : true;
	}
	if (field.control === 'object') {
		if (!isSchemaObject(raw)) return false;
		const record = raw as FormObjectValue;
		return (field.fields ?? []).some((child) =>
			Object.hasOwn(record, child.name) ? hasEnteredValue(child, record[child.name]) : false
		);
	}
	if (field.control === 'array') {
		if (!Array.isArray(raw) || raw.length === 0) return false;
		return !(Array.isArray(field.initial) && formValuesEqual(raw, field.initial));
	}
	if (field.control === 'union') {
		if (!isSchemaObject(raw)) return false;
		const branch = (raw as { branch?: unknown }).branch;
		if (typeof branch !== 'number' || branch < 0) return false;
		const initialBranch = isSchemaObject(field.initial)
			? (field.initial as { branch?: unknown }).branch
			: -1;
		if (branch !== initialBranch) return true;
		const chosen = field.branches?.[branch];
		return chosen ? hasEnteredValue(chosen.field, (raw as unknown as FormUnionValue).value) : false;
	}
	if (field.control === 'lines') {
		if (typeof raw !== 'string' || !raw.split(/\r?\n/).some((line) => line.trim() !== '')) {
			return false;
		}
		return !(typeof field.initial === 'string' && raw === field.initial);
	}
	if (typeof raw !== 'string' || raw === '') return false;
	return !(typeof field.initial === 'string' && raw === field.initial);
}

type Reading = { value: unknown } | { errors: [string, string][] } | { omit: true };

function readField(field: FormField, raw: FormValue, path: string): Reading {
	if (field.control === 'object') {
		const children = field.fields ?? [];
		const record = isSchemaObject(raw) ? (raw as FormObjectValue) : {};
		const entries: [string, unknown][] = [];
		const errors: [string, string][] = [];
		let anyPresent = isSchemaObject(raw) && loadedObjects.has(raw);
		for (const child of children) {
			const childRaw = Object.hasOwn(record, child.name) ? record[child.name] : undefined;
			if (hasEnteredValue(child, childRaw)) anyPresent = true;
		}
		if (!field.required && !anyPresent) return { omit: true };
		for (const child of children) {
			const childRaw = Object.hasOwn(record, child.name) ? record[child.name] : undefined;
			const childPath = `${path}.${child.name}`;
			const reading = readField(child, childRaw, childPath);
			if ('errors' in reading) errors.push(...reading.errors);
			else if ('value' in reading) entries.push([child.name, reading.value]);
		}
		if (errors.length > 0) return { errors };
		return { value: Object.fromEntries(entries) };
	}
	if (field.control === 'array') {
		const itemField = field.itemField;
		if (!itemField) return { omit: true };
		const items = Array.isArray(raw) ? raw : [];
		if (items.length === 0) {
			if (!field.required) {
				return loadedObjects.has(items) && !field.rules.minItems ? { value: [] } : { omit: true };
			}
			if (field.rules.minItems !== undefined && field.rules.minItems > 0) {
				return {
					errors: [
						[
							path,
							`Add at least ${field.rules.minItems} ${field.rules.minItems === 1 ? 'item' : 'items'}.`,
						],
					],
				};
			}
			return { errors: [[path, 'This field is required.']] };
		}
		if (field.rules.minItems !== undefined && items.length < field.rules.minItems) {
			return {
				errors: [
					[
						path,
						`Add at least ${field.rules.minItems} ${field.rules.minItems === 1 ? 'item' : 'items'}.`,
					],
				],
			};
		}
		if (field.rules.maxItems !== undefined && items.length > field.rules.maxItems) {
			return {
				errors: [
					[
						path,
						`Enter at most ${field.rules.maxItems} ${field.rules.maxItems === 1 ? 'item' : 'items'}.`,
					],
				],
			};
		}
		const values: unknown[] = [];
		const errors: [string, string][] = [];
		for (let i = 0; i < items.length; i++) {
			const itemPath = `${path}[${i}]`;
			const reading = readField(itemField, items[i], itemPath);
			if ('errors' in reading) errors.push(...reading.errors);
			else if ('value' in reading) values.push(reading.value);
		}
		if (errors.length > 0) return { errors };
		return { value: values };
	}
	if (field.control === 'union') {
		const branches = field.branches ?? [];
		const unionVal =
			isSchemaObject(raw) && typeof (raw as { branch?: unknown }).branch === 'number'
				? (raw as unknown as FormUnionValue)
				: undefined;
		const index = unionVal?.branch ?? (field.required ? 0 : -1);
		if (index < 0) {
			return field.required ? { errors: [[path, 'Choose one of the options.']] } : { omit: true };
		}
		const chosen = branches[index];
		if (!chosen) return { errors: [[path, 'Choose one of the options.']] };
		return readField(chosen.field, unionVal?.value, path);
	}
	const primitive = readPrimitiveField(field, raw);
	if ('error' in primitive) return { errors: [[path, primitive.error]] };
	return primitive;
}

/**
 * Whether a field's controls show nothing a person would expect to be sent. A default and a required
 * choice or checkbox show a value. An optional object nobody loaded or touched is not sent, so it does not.
 */
function isBlank(field: FormField, raw: FormValue): boolean {
	if (raw === undefined) return true;
	// Only `lines` drops blank text; a space can be a choice or a value.
	if (typeof raw === 'string') return (field.control === 'lines' ? raw.trim() : raw) === '';
	if (Array.isArray(raw)) return raw.length === 0;
	if (!isSchemaObject(raw)) return false;
	if (field.control === 'union') {
		const { branch, value } = raw as unknown as FormUnionValue;
		const chosen = field.branches?.[branch];
		return !chosen || (field.required && branch === 0 && isBlank(chosen.field, value));
	}
	if (!field.required && !loadedObjects.has(raw) && !hasEnteredValue(field, raw)) return true;
	return childrenBlank(field, raw as FormObjectValue);
}

const childrenBlank = (field: FormField, value: FormObjectValue): boolean =>
	(field.fields ?? []).every((child) =>
		isBlank(child, Object.hasOwn(value, child.name) ? value[child.name] : undefined)
	);

/**
 * What an object's controls hold now, still marked if the value written to them was. Clearing a
 * loaded object until it holds nothing takes the mark off, which is how a person leaves it out again.
 */
export function keepLoaded(
	field: FormField,
	written: FormValue,
	now: FormObjectValue
): FormObjectValue {
	if (!isSchemaObject(written) || !loadedObjects.has(written)) return now;
	return !childrenBlank(field, now) || childrenBlank(field, written as FormObjectValue)
		? markLoaded(now)
		: now;
}

/** Checks what a person entered (including nested objects, arrays, and unions) and builds the input. */
export function readForm(model: FormModel, values: FormValues): FormReading {
	const entries: [string, unknown][] = [];
	const errors: [string, string][] = [];
	for (const field of model.fields) {
		const reading = readField(
			field,
			Object.hasOwn(values, field.name) ? values[field.name] : undefined,
			field.name
		);
		if ('errors' in reading) errors.push(...reading.errors);
		else if ('value' in reading) {
			if (field.whole) {
				const value = reading.value;
				return {
					ok: true,
					input: isSchemaObject(value)
						? Object.fromEntries(Object.entries(value))
						: (value as Record<string, unknown>),
				};
			}
			entries.push([field.name, reading.value]);
		}
	}
	if (errors.length > 0) return { ok: false, errors: Object.fromEntries(errors) };
	return { ok: true, input: Object.fromEntries(entries) };
}
