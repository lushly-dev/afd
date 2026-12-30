/**
 * @fileoverview `renderForm` (phase 1 specification, 7.7): what a command's input schema asks a person
 * for, and `readForm`, what they entered as the input to send. Pure, so no DOM. A schema is a server's
 * or a package's, so it is untrusted: a keyword of the wrong type is ignored, and a property it names
 * stays data, whatever the name.
 *
 * This `./form` entry stays lean for `@lushly-dev/loam-chrome`'s `settings` chunk (`setting-field.ts`),
 * rendering only phase 1/4 controls (`lines` for string arrays, `json` for nested/union schemas).
 * Structured `object`, `array`, and `union` controls live in `form-rich.ts` for `loam-console`.
 */

export type FormControl =
	| 'text-field'
	| 'text-area'
	| 'select'
	| 'checkbox'
	| 'number'
	| 'lines'
	| 'object'
	| 'array'
	| 'union'
	| 'json';

export interface FormOption {
	value: string;
	label: string;
}

/** What a field's value must be, before the call. The server remains the authority. */
export interface FormRules {
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	minItems?: number;
	maxItems?: number;
	pattern?: string;
	integer?: boolean;
	/** A number's `enum`. A string's is a select's options. */
	oneOf?: number[];
}

export interface FormBranch {
	id: string;
	label: string;
	field: FormField;
}

export type FormPrimitiveValue = string | boolean | undefined;

export interface FormUnionValue {
	readonly branch: number;
	readonly value: FormValue;
}

export interface FormObjectValue {
	readonly [key: string]: FormValue;
}

export type FormValue =
	| FormPrimitiveValue
	| FormObjectValue
	| readonly FormValue[]
	| FormUnionValue;

export interface FormField {
	/** An explicit schema default, distinct from a control's initial value. */
	schemaDefault?: unknown;
	/** The property's name. */
	name: string;
	/** This field's value is the whole input, for a root that lists no properties. */
	whole?: boolean;
	label: string;
	/** The property's description, as plain text, and what the value must be, so it is known before an error. */
	help: string;
	required: boolean;
	control: FormControl;
	/** The control's first value: text for every primitive control but `checkbox`. */
	initial: FormValue;
	/** `checkbox` only: shown checked, from a default, whether or not it is sent. */
	checked?: boolean;
	/** `select` only, in order. An optional select starts with an empty one. */
	options?: FormOption[];
	/** `object` only: nested child fields (up to depth 3). */
	fields?: FormField[];
	/** `array` only: item field schema for each row. */
	itemField?: FormField;
	/** `union` only: selectable `oneOf`/`anyOf` branches. */
	unionKind?: 'oneOf' | 'anyOf';
	branches?: FormBranch[];
	rules: FormRules;
}

export interface FormModel {
	fields: FormField[];
}

export interface RenderFormOptions {
	/**
	 * Enable structured `object`, `array`, and `union` controls (`loam-console`). Defaults to `false` so
	 * native callers such as `setting-field.ts` keep phase 1/4 controls (`lines` for string arrays, `json`
	 * for nested/union schemas).
	 */
	readonly richControls?: boolean;
}

/** What a person entered, by field name. An unchanged optional checkbox is `undefined`. */
export type FormValues = Readonly<Record<string, FormValue>>;

export type FormReading =
	| { ok: true; input: Record<string, unknown> }
	| { ok: false; errors: Record<string, string> };

export type Schema = Readonly<Record<string, unknown>>;

export const isSchemaObject = (value: unknown): value is Schema =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export const schemaText = (value: unknown): string => (typeof value === 'string' ? value : '');

export const schemaNumber = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const isStringList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string');

/** A select's values. The empty string means no choice, so an enum holding it is not one (it is the JSON row). */
const isChoices = (value: unknown): value is string[] => isStringList(value) && !value.includes('');

/** A text area when a string may run past one line's worth (7.7's first row). */
const TEXT_AREA_OVER = 200;

/**
 * A string's choices: its one `const`, with or without a `type`; its `enum`; or `anyOf` of `const` strings, the title
 * naming each when it has one.
 */
export function choicesOf(schema: Schema): FormOption[] | null {
	const { const: only, type = 'string' } = schema;
	if (type === 'string' && typeof only === 'string' && only !== '') {
		return [{ value: only, label: only }];
	}
	if (schema.type === 'string' && isChoices(schema.enum)) {
		return schema.enum.map((value) => ({ value, label: value }));
	}
	const { anyOf } = schema;
	if (!Array.isArray(anyOf) || anyOf.length === 0) return null;
	const options: FormOption[] = [];
	for (const branch of anyOf) {
		if (!isSchemaObject(branch) || typeof branch.const !== 'string' || branch.const === '')
			return null;
		options.push({ value: branch.const, label: schemaText(branch.title) || branch.const });
	}
	return options;
}

export function rulesOf(schema: Schema): FormRules {
	const rules: FormRules = {};
	const minLength = schemaNumber(schema.minLength);
	const maxLength = schemaNumber(schema.maxLength);
	const minimum = schemaNumber(schema.minimum);
	const maximum = schemaNumber(schema.maximum);
	if (minLength !== undefined) rules.minLength = minLength;
	if (maxLength !== undefined) rules.maxLength = maxLength;
	if (minimum !== undefined) rules.minimum = minimum;
	if (maximum !== undefined) rules.maximum = maximum;
	if (typeof schema.pattern === 'string') rules.pattern = schema.pattern;
	if (Array.isArray(schema.enum) && schema.enum.every((item) => typeof item === 'number')) {
		rules.oneOf = schema.enum;
	}
	return rules;
}

/** What a value must be, in words, so a person need not fail to learn it (WCAG 3.3.2). */
function hintsOf(control: FormControl, rules: FormRules): string {
	const { minLength, maxLength, minimum, maximum, minItems, maxItems, pattern, integer, oneOf } =
		rules;
	const hints: string[] = [];
	if (control === 'lines') hints.push('One per line.');
	if (minLength !== undefined) hints.push(`At least ${minLength} characters.`);
	if (maxLength !== undefined) hints.push(`At most ${maxLength} characters.`);
	if (pattern !== undefined) hints.push(`Must match ${pattern}.`);
	if (integer) hints.push('A whole number.');
	if (minimum !== undefined) hints.push(`${minimum} or more.`);
	if (maximum !== undefined) hints.push(`${maximum} or less.`);
	if (minItems !== undefined)
		hints.push(`At least ${minItems} ${minItems === 1 ? 'item' : 'items'}.`);
	if (maxItems !== undefined)
		hints.push(`At most ${maxItems} ${maxItems === 1 ? 'item' : 'items'}.`);
	if (oneOf !== undefined) hints.push(`One of ${oneOf.join(', ')}.`);
	return hints.join(' ');
}

export const withHints = (field: FormField): FormField => {
	const hints = hintsOf(field.control, field.rules);
	return hints === '' ? field : { ...field, help: field.help ? `${field.help} ${hints}` : hints };
};

export function barePrimitiveField(name: string, schema: unknown, required: boolean): FormField {
	const common = {
		name,
		label: (isSchemaObject(schema) && schemaText(schema.title)) || name,
		help: isSchemaObject(schema) ? schemaText(schema.description) : '',
		required,
	};
	if (!isSchemaObject(schema)) {
		return {
			...common,
			label: `${common.label} (JSON)`,
			control: 'json',
			initial: undefined,
			rules: {},
		};
	}
	const fallback = schema.default;
	const rules = rulesOf(schema);
	const choices = choicesOf(schema);
	if (choices) {
		const defaulted =
			typeof fallback === 'string' && choices.some(({ value }) => value === fallback)
				? fallback
				: undefined;
		return {
			...common,
			control: 'select',
			// A required select has no empty option, so it starts on one of its values, as a native one does.
			initial: defaulted ?? (required ? choices[0]?.value : ''),
			options: required ? choices : [{ value: '', label: 'None' }, ...choices],
			rules: {},
		};
	}
	switch (schema.type) {
		case 'string':
			// An enum that is not a select's choices: only JSON can say what it holds.
			if (schema.enum !== undefined) break;
			return {
				...common,
				// A single-line field would show a default's line break as nothing, and send it.
				control:
					(rules.maxLength ?? 0) > TEXT_AREA_OVER ||
					(typeof fallback === 'string' && fallback.includes('\n'))
						? 'text-area'
						: 'text-field',
				initial: typeof fallback === 'string' ? fallback : undefined,
				rules,
			};
		case 'boolean':
			return {
				...common,
				control: 'checkbox',
				// Optional and untouched, it is left out of the input, even when a default shows it checked.
				initial: required ? fallback === true : undefined,
				checked: fallback === true,
				rules: {},
			};
		case 'number':
		case 'integer':
			return {
				...common,
				control: 'number',
				initial: schemaNumber(fallback)?.toString(),
				rules: { ...rules, ...(schema.type === 'integer' ? { integer: true } : {}) },
			};
		case 'array':
			if (isSchemaObject(schema.items) && schema.items.type === 'string') {
				return {
					...common,
					control: 'lines',
					initial: isStringList(fallback) ? fallback.join('\n') : undefined,
					rules: {},
				};
			}
			break;
	}
	return {
		...common,
		label: `${common.label} (JSON)`,
		control: 'json',
		initial: fallback === undefined ? undefined : JSON.stringify(fallback, null, 2),
		rules: {},
	};
}

/** A root that says what it takes some other way than `properties`, so "No input" would be untrue. */
const OTHER_WAYS = ['anyOf', 'oneOf', 'allOf', '$ref', 'not', 'if', 'patternProperties'];

export const takesInputSomeOtherWay = (schema: Schema): boolean =>
	OTHER_WAYS.some((keyword) => Object.hasOwn(schema, keyword)) ||
	(isSchemaObject(schema.additionalProperties) &&
		Object.keys(schema.additionalProperties).length > 0);

/** The phase 1/4 schema form (primitives, enums, string-array lines, and JSON). */
export function renderForm(schema: unknown): FormModel {
	if (!isSchemaObject(schema)) return { fields: [] };
	const required = Array.isArray(schema.required) ? schema.required : [];
	const properties = isSchemaObject(schema.properties) ? Object.entries(schema.properties) : [];
	if (properties.length > 0) {
		return {
			fields: properties.map(([name, sub]) =>
				withHints(barePrimitiveField(name, sub, required.includes(name)))
			),
		};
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

/** What a field shows and sends first; `undefined` for an unchanged optional checkbox. */
export function initialValues(model: FormModel): Record<string, FormValue> {
	return Object.fromEntries(model.fields.map((field) => [field.name, field.initial]));
}

/** A field's error, if it has one: `errors` is keyed by a schema's names, which may be `constructor`. */
export const errorOf = (errors: Readonly<Record<string, string>>, name: string): string | null =>
	Object.hasOwn(errors, name) ? (errors[name] as string) : null;

/** JSON Schema counts characters, not UTF-16 code units. */
const lengthOf = (value: string): number => [...value].length;

/**
 * A pattern runs in the page, on what a person typed, so a schema's can stall the tab: a mounted server's
 * first way in (7.7, 9.9). With no group or alternation, at most two quantifiers and a value of at most
 * {@link PATTERN_VALUE_MAX} characters, backtracking stays quadratic at worst. Anything else is not run here,
 * and the server is the authority.
 */
const PATTERN_MAX = 256;
const PATTERN_VALUE_MAX = 1_000;

function patternIsBounded(pattern: string): boolean {
	if (pattern.length > PATTERN_MAX) return false;
	// Without what an escape or a character class holds, whose `+` and `)` mean themselves.
	const plain = pattern.replace(/\\./g, '_').replace(/\[[^\]]*\]/g, '_');
	if (/[()|]/.test(plain)) return false;
	return (plain.match(/[*+?{]/g) ?? []).length <= 2;
}

function compiled(pattern: string): RegExp | null {
	if (!patternIsBounded(pattern)) return null;
	try {
		return new RegExp(pattern, 'u');
	} catch {
		// A pattern that does not compile is skipped (7.7).
		return null;
	}
}

function checkString(value: string, rules: FormRules): string | null {
	const { minLength, maxLength, pattern } = rules;
	if (minLength !== undefined && lengthOf(value) < minLength) {
		return `Enter at least ${minLength} characters.`;
	}
	if (maxLength !== undefined && lengthOf(value) > maxLength) {
		return `Enter at most ${maxLength} characters.`;
	}
	if (
		pattern !== undefined &&
		value.length <= PATTERN_VALUE_MAX &&
		compiled(pattern)?.test(value) === false
	) {
		return `Enter a value that matches ${pattern}.`;
	}
	return null;
}

function checkNumber(value: number, rules: FormRules): string | null {
	const { minimum, maximum, integer, oneOf } = rules;
	if (integer && !Number.isInteger(value)) return 'Enter a whole number.';
	// Past 2^53 what is sent would differ from what is shown.
	if (integer && !Number.isSafeInteger(value))
		return 'Enter a smaller number: this one would be rounded.';
	if (oneOf !== undefined && !oneOf.includes(value)) return `Enter one of ${oneOf.join(', ')}.`;
	if (minimum !== undefined && value < minimum) return `Enter ${minimum} or more.`;
	if (maximum !== undefined && value > maximum) return `Enter ${maximum} or less.`;
	return null;
}

const NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

export type PrimitiveReading = { value: unknown } | { error: string } | { omit: true };

export function readPrimitiveField(field: FormField, raw: FormValue): PrimitiveReading {
	if (field.control === 'checkbox') {
		return typeof raw === 'boolean' ? { value: raw } : { omit: true };
	}
	const entered = typeof raw === 'string' ? raw : '';
	const lines =
		field.control === 'lines' ? entered.split(/\r?\n/).filter((line) => line.trim() !== '') : [];
	if (entered === '' || (field.control === 'lines' && lines.length === 0)) {
		return field.required ? { error: 'This field is required.' } : { omit: true };
	}
	switch (field.control) {
		case 'lines':
			return { value: lines };
		case 'select':
			return field.options?.some(({ value }) => value === entered)
				? { value: entered }
				: { error: 'Choose one of the options.' };
		case 'number': {
			// JSON's numbers and a leading point, and so not `Number`'s 0x10 or an empty string's 0.
			const value = NUMBER.test(entered.trim()) ? Number(entered) : Number.NaN;
			if (!Number.isFinite(value)) return { error: 'Enter a number.' };
			const error = checkNumber(value, field.rules);
			return error === null ? { value } : { error };
		}
		case 'json':
			try {
				return { value: JSON.parse(entered) };
			} catch {
				return { error: 'Enter valid JSON.' };
			}
		default: {
			const error = checkString(entered, field.rules);
			return error === null ? { value: entered } : { error };
		}
	}
}

/**
 * Checks what a person entered, and builds the input. `Object.fromEntries`, so a property a schema
 * names `__proto__` is sent as data and sets no prototype.
 */
export function readForm(model: FormModel, values: FormValues): FormReading {
	const entries: [string, unknown][] = [];
	const errors: [string, string][] = [];
	for (const field of model.fields) {
		const reading = readPrimitiveField(
			field,
			Object.hasOwn(values, field.name) ? values[field.name] : undefined
		);
		if ('error' in reading) errors.push([field.name, reading.error]);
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
