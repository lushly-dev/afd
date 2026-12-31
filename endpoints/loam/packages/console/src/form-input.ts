/**
 * @fileoverview Console-only input helpers (`readJsonInput`, `valuesFromInput`, `bestEffortInput`)
 * kept apart from `form.ts` so `@lushly-dev/loam-chrome`'s `settings` chunk (which imports
 * `@lushly-dev/loam-console/form`) does not bundle JSON-fallback or call-history hydration helpers.
 */

import type {
	FormBranch,
	FormField,
	FormModel,
	FormObjectValue,
	FormReading,
	FormUnionValue,
	FormValue,
	FormValues,
} from './form.js';
import { defaultValueFor, markLoaded, readForm } from './form-rich.js';

type Schema = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Schema =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

function bestEffortField(field: FormField, raw: FormValue): { present: boolean; value?: unknown } {
	if (raw === undefined) return { present: false };
	const probe = readForm({ fields: [field] }, { [field.name]: raw });
	if (probe.ok) {
		if (field.whole) return { present: true, value: probe.input };
		return Object.hasOwn(probe.input, field.name)
			? { present: true, value: probe.input[field.name] }
			: { present: false };
	}
	switch (field.control) {
		case 'checkbox':
			return typeof raw === 'boolean' ? { present: true, value: raw } : { present: false };
		case 'object': {
			if (!isObject(raw)) return { present: false };
			const record = raw as FormObjectValue;
			const entries: [string, unknown][] = [];
			for (const child of field.fields ?? []) {
				const childRaw = Object.hasOwn(record, child.name) ? record[child.name] : undefined;
				const next = bestEffortField(child, childRaw);
				if (next.present) entries.push([child.name, next.value]);
			}
			return entries.length > 0
				? { present: true, value: Object.fromEntries(entries) }
				: { present: false };
		}
		case 'array': {
			if (!Array.isArray(raw) || raw.length === 0 || !field.itemField) return { present: false };
			const items: unknown[] = [];
			for (const entry of raw) {
				const next = bestEffortField(field.itemField, entry);
				if (next.present) items.push(next.value);
			}
			return items.length > 0 ? { present: true, value: items } : { present: false };
		}
		case 'union': {
			if (!isObject(raw)) return { present: false };
			const u = raw as unknown as FormUnionValue;
			const chosen =
				typeof u.branch === 'number' && u.branch >= 0 ? field.branches?.[u.branch] : undefined;
			return chosen ? bestEffortField(chosen.field, u.value) : { present: false };
		}
		case 'lines': {
			if (typeof raw !== 'string') return { present: false };
			const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
			return lines.length > 0 ? { present: true, value: lines } : { present: false };
		}
		case 'number': {
			if (typeof raw !== 'string' || raw.trim() === '') return { present: false };
			const trimmed = raw.trim();
			const n = NUMBER.test(trimmed) ? Number(trimmed) : Number.NaN;
			return { present: true, value: Number.isFinite(n) ? n : trimmed };
		}
		case 'json': {
			if (typeof raw !== 'string' || raw.trim() === '') return { present: false };
			try {
				return { present: true, value: JSON.parse(raw) };
			} catch {
				return { present: true, value: raw };
			}
		}
		default:
			return typeof raw === 'string' && raw !== ''
				? { present: true, value: raw }
				: { present: false };
	}
}

/**
 * Serialize best-effort current values from a form into a JSON object when toggling to JSON mode,
 * preserving partially filled or not-yet-valid entries instead of wiping to `{}`.
 */
export function bestEffortInput(model: FormModel, values: FormValues): Record<string, unknown> {
	const reading = readForm(model, values);
	if (reading.ok) return reading.input;
	const entries: [string, unknown][] = [];
	for (const field of model.fields) {
		const raw = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
		const next = bestEffortField(field, raw);
		if (!next.present) continue;
		if (field.whole) {
			return isObject(next.value) ? Object.fromEntries(Object.entries(next.value)) : {};
		}
		entries.push([field.name, next.value]);
	}
	return Object.fromEntries(entries);
}

function matchesBranchType(field: FormField, data: unknown): boolean {
	switch (field.control) {
		case 'checkbox':
			return typeof data === 'boolean';
		case 'number':
			return typeof data === 'number';
		case 'select':
			return typeof data === 'string' && (field.options?.some((o) => o.value === data) ?? false);
		case 'text-field':
		case 'text-area':
			return typeof data === 'string';
		case 'lines':
		case 'array':
			return Array.isArray(data);
		case 'object':
			return isObject(data);
		default:
			return true;
	}
}

const isRequiredSelect = (field: FormField): boolean =>
	field.control === 'select' && field.required;

/** A fixed choice such as kind can still identify an object with an invalid secondary choice. */
function holdsChoices({ fields = [] }: FormField, data: unknown, fixedOnly: boolean): boolean {
	const choices = fields.filter(
		(child) => isRequiredSelect(child) && (!fixedOnly || child.options?.length === 1)
	);
	if (!choices.length) return false;
	return (
		isObject(data) &&
		choices.every(
			(child) => Object.hasOwn(data, child.name) && matchesBranchType(child, data[child.name])
		)
	);
}

/**
 * What a loaded object's field shows when the object lacks it: its start, but with no required choice filled in, which
 * would turn input the command refuses into input it accepts.
 */
function lackingValueFor(field: FormField): FormValue {
	if (field.required) {
		if (isRequiredSelect(field)) return '';
		if (field.control === 'object') {
			return Object.fromEntries(
				(field.fields ?? []).map((child) => [child.name, lackingValueFor(child)])
			);
		}
		const first = field.control === 'union' ? field.branches?.[0] : undefined;
		if (first) return { branch: 0, value: lackingValueFor(first.field) };
	}
	return defaultValueFor(field);
}

/** Compare JSON by value, allowing only schema defaults for keys absent from the saved call. */
function preserves(data: unknown, sent: unknown, field?: FormField, raw?: FormValue): boolean {
	if (data === sent) return true;
	if (field?.control === 'union') {
		const selected = raw as FormUnionValue;
		return preserves(data, sent, field.branches?.[selected.branch]?.field, selected.value);
	}
	if (Array.isArray(data) && Array.isArray(sent)) {
		return (
			data.length === sent.length &&
			data.every((item, i) =>
				preserves(item, sent[i], field?.itemField, Array.isArray(raw) ? raw[i] : undefined)
			)
		);
	}
	if (!isObject(data) || !isObject(sent)) return false;
	return preservesObject(data, sent, field?.fields, raw as FormObjectValue);
}

function preservesObject(
	data: Schema,
	sent: Schema,
	fields?: readonly FormField[],
	raw?: FormValues
): boolean {
	if (Object.keys(data).some((key) => !Object.hasOwn(sent, key))) return false;
	return Object.keys(sent).every((key) => {
		const child = fields?.find((candidate) => candidate.name === key);
		return Object.hasOwn(data, key)
			? preserves(data[key], sent[key], child, raw?.[key])
			: preserves(child?.schemaDefault, sent[key]);
	});
}

/** Convert an existing JSON value into the form value shape for `field` (for "Load into form"). */
export function valueFromData(field: FormField, data: unknown, optionalParent = false): FormValue {
	if (data === undefined) return defaultValueFor(field);
	switch (field.control) {
		case 'checkbox':
			return typeof data === 'boolean' ? data : field.initial;
		case 'select':
			// A blank select can omit the field or leave an optional parent empty.
			if ((optionalParent || !field.required) && !matchesBranchType(field, data)) return '';
			return typeof data === 'string' ? data : '';
		case 'number':
			return typeof data === 'number' && Number.isFinite(data) ? String(data) : '';
		case 'lines':
			return Array.isArray(data) ? data.map((v) => String(v)).join('\n') : '';
		case 'object': {
			const record = isObject(data) ? data : {};
			const value = Object.fromEntries(
				(field.fields ?? []).map((child) => [
					child.name,
					Object.hasOwn(record, child.name)
						? valueFromData(child, record[child.name], optionalParent || !field.required)
						: lackingValueFor(child),
				])
			);
			return isObject(data) ? markLoaded(value) : value;
		}
		case 'array': {
			if (!Array.isArray(data) || !field.itemField) return [];
			const item = field.itemField;
			return markLoaded(data.map((entry) => valueFromData(item, entry)));
		}
		case 'union': {
			const branches = field.branches ?? [];
			let readable: FormUnionValue | undefined;
			for (let i = 0; i < branches.length; i++) {
				const branch = branches[i] as FormBranch;
				const candidate = valueFromData(branch.field, data, optionalParent);
				const probe = readForm({ fields: [branch.field] }, { [branch.field.name]: candidate });
				if (!probe.ok || !matchesBranchType(branch.field, data)) continue;
				const value = { branch: i, value: candidate };
				if (preserves(data, probe.input[branch.field.name], branch.field, candidate)) return value;
				readable ??= value;
			}
			// Let the caller detect a lossy read instead of mistaking it for an unfinished call.
			if (readable) return readable;
			// Prefer a complete set of choices, then the fixed choices alone (e.g. shell-open's kind).
			const matching = (fixedOnly: boolean) =>
				branches.findIndex(
					({ field }) => matchesBranchType(field, data) && holdsChoices(field, data, fixedOnly)
				);
			const match = matching(false);
			const choice = match >= 0 ? match : matching(true);
			// A variant without choices can still hold unfinished input, such as a document without scope.
			const untagged = ({ field }: FormBranch) =>
				matchesBranchType(field, data) &&
				!field.fields?.some(isRequiredSelect) &&
				(!isObject(data) || field.fields?.some(({ name }) => Object.hasOwn(data, name)));
			const index = choice >= 0 ? choice : Math.max(branches.findIndex(untagged), 0);
			const fallbackBranch = branches[index];
			return fallbackBranch
				? { branch: index, value: valueFromData(fallbackBranch.field, data, optionalParent) }
				: { branch: -1, value: undefined };
		}
		case 'json':
			return JSON.stringify(data, null, 2);
		default:
			return typeof data === 'string' ? data : '';
	}
}

/** Hydrate a full `FormValues` map from a saved input object (used by "Load into form" and JSON->Form). */
export function valuesFromInput(
	model: FormModel,
	input: Readonly<Record<string, unknown>>
): Record<string, FormValue> {
	if (model.fields.length === 1 && model.fields[0]?.whole) {
		const whole = model.fields[0];
		return { [whole.name]: valueFromData(whole, input) };
	}
	return Object.fromEntries(
		model.fields.map((field) => [
			field.name,
			Object.hasOwn(input, field.name)
				? valueFromData(field, input[field.name])
				: lackingValueFor(field),
		])
	);
}

/** Keep unfinished fields editable, but never offer to run a different, valid call. */
export function loadFormValues(model: FormModel, input: Schema): FormValues | undefined {
	const values = valuesFromInput(model, input);
	const whole = model.fields[0]?.whole ? model.fields[0] : undefined;
	if (!whole && Object.keys(input).some((key) => !Object.hasOwn(values, key))) return undefined;
	const sent = bestEffortInput(model, values);
	const same = whole
		? preserves(input, sent, whole, values[whole.name])
		: preservesObject(input, sent, model.fields, values);
	return same ? values : undefined;
}

/** Validate raw JSON text from the explicit JSON fallback editor before dispatch. */
export function readJsonInput(raw: string): FormReading {
	const trimmed = raw.trim();
	if (trimmed === '') return { ok: true, input: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { ok: false, errors: { input: 'Enter valid JSON.' } };
	}
	if (!isObject(parsed)) {
		return { ok: false, errors: { input: 'Enter a JSON object.' } };
	}
	return { ok: true, input: Object.fromEntries(Object.entries(parsed)) };
}
