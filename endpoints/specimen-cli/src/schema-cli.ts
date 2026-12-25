/**
 * Schema-driven CLI generator for @lushly-dev/specimen-afd commands.
 *
 * Introspects every ZodCommandDefinition returned by createSpecimenCommands(...)
 * via its JSON Schema and automatically generates:
 * - CLI action names (`specimen-foo` -> `foo`, others verbatim)
 * - Allowed value options and boolean flags (including `--no-<flag>` negation)
 * - Flattened flags for nested schema objects (context, filter, axes, evidence,
 *   pin, subjects, budget, captures, target) derived from each command's own schema
 * - Value coercion (integers, numbers, booleans, comma lists, JSON arrays/objects)
 * - Help/usage summary text
 */

import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { createSpecimenCommands, type SpecimenCommandBench } from '@lushly-dev/specimen-afd';

export interface JsonSchemaNode {
	type?: string | string[];
	const?: unknown;
	enum?: unknown[];
	default?: unknown;
	description?: string;
	minimum?: number;
	maximum?: number;
	items?: JsonSchemaNode;
	properties?: Record<string, JsonSchemaNode>;
	required?: string[];
	anyOf?: JsonSchemaNode[];
	oneOf?: JsonSchemaNode[];
}

export type OptionKind =
	| 'boolean'
	| 'integer'
	| 'number'
	| 'string'
	| 'string-array'
	| 'glob-array'
	| 'json-array'
	| 'json-object'
	| 'dimensions'
	| 'dimensions-array'
	| 'captures-array'
	| 'string-or-array';

export interface GeneratedOptionSpec {
	/** CLI flag name without leading `--`. */
	flag: string;
	/** Target top-level schema field name. */
	field: string;
	/** Nested property name when flattened into an object field (e.g. `context.theme`). */
	nestedField?: string;
	/** Value parsing/coercion kind. */
	kind: OptionKind;
	/** If true, this boolean flag sets the target field to `false` (e.g. `--no-axe`, `--unreleased`). */
	negates?: boolean;
	/** If true, passing an empty string value (`--text ""`) is allowed so the command validates it. */
	allowEmpty?: boolean;
	/** If true, this flag wraps a single string into a 1-element array (e.g. `--note`). */
	wrapSingleArray?: boolean;
	/** If true, this option is a CLI-only global/host option not mapped to command input. */
	cliOnly?: boolean;
	/** Canonical flag name this option aliases (used for conflict checking). */
	aliasOf?: string;
}

export interface CommandCliSpec {
	/** Full AFD command name (e.g. `specimen-list`, `decision-record`). */
	commandName: string;
	/** CLI subcommand action name (e.g. `list`, `decision-record`). */
	action: string;
	/** Command description from the AFD definition. */
	description: string;
	/** Top-level schema properties merged across object or union branches. */
	properties: Record<string, JsonSchemaNode>;
	/** Required top-level property names (intersection across union branches). */
	required: string[];
	/** For a union told apart by a fixed value, what each branch requires besides that value. */
	requiredWith: Record<string, string[]>;
	/** Map from CLI option name (without `--`) to its generated option spec. */
	options: Map<string, GeneratedOptionSpec>;
	/** Whether the underlying AFD command requires host-verified confirmation. */
	hostVerified: boolean;
}

export interface ParsedCliArgs {
	action: string;
	positionals: string[];
	options: Map<string, string>;
	flags: Set<string>;
}

/** Convert a camelCase schema field name to kebab-case CLI flag name. */
export function camelToKebab(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** Derive the Specimen CLI subcommand name from an AFD command name. */
export function commandNameToCliAction(commandName: string): string {
	return commandName.startsWith('specimen-') ? commandName.slice('specimen-'.length) : commandName;
}

/** A property two union branches declare: the first's schema, with the fixed values of both. */
function withChoicesOf(known: JsonSchemaNode, other: JsonSchemaNode): JsonSchemaNode {
	const values = (node: JsonSchemaNode) =>
		node.enum ?? (node.const === undefined ? undefined : [node.const]);
	const [own, added] = [values(known), values(other)];
	if (!own || !added) return known;
	const { const: _, ...rest } = known;
	return { ...rest, enum: [...new Set([...own, ...added])] };
}

/** Extract top-level properties from a command's JSON Schema (including union branches). */
export function extractSchemaProperties(schema: JsonSchemaNode): {
	properties: Record<string, JsonSchemaNode>;
	required: string[];
} {
	if (schema.properties) {
		return { properties: schema.properties, required: schema.required ?? [] };
	}
	const branches = schema.anyOf ?? schema.oneOf ?? [];
	const properties: Record<string, JsonSchemaNode> = {};
	let required: string[] | undefined;

	for (const branch of branches) {
		for (const [key, prop] of Object.entries(branch.properties ?? {})) {
			const known = properties[key];
			properties[key] = known ? withChoicesOf(known, prop) : prop;
		}
		const branchReq = new Set(branch.required ?? []);
		required =
			required === undefined ? [...branchReq] : required.filter((field) => branchReq.has(field));
	}

	return { properties, required: required ?? [] };
}

/** Parse a `WIDTHxHEIGHT` dimension string. */
export function parseDimensions(value: string): { width: number; height: number } {
	const match = /^(\d+)x(\d+)$/.exec(value);
	if (!match) throw new Error(`Invalid dimensions: ${value}; use WIDTHxHEIGHT`);
	return { width: Number(match[1]), height: Number(match[2]) };
}

/** Split comma-separated list while preserving `{a,b}` and `[a,b]` glob expressions. */
export function splitTopLevelList(raw: string): string[] {
	const items: string[] = [];
	let current = '';
	let braceDepth = 0;
	let bracketDepth = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i] as string;
		if (ch === '{') braceDepth++;
		else if (ch === '}' && braceDepth > 0) braceDepth--;
		else if (ch === '[') bracketDepth++;
		else if (ch === ']' && bracketDepth > 0) bracketDepth--;
		if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
			if (current.length > 0) items.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	if (current.length > 0) items.push(current);
	return items;
}

function parseCapturesOption(raw: string): unknown {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith('[')) {
		try {
			return JSON.parse(trimmed);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Invalid JSON for --captures: ${detail}`);
		}
	}
	return trimmed
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const step = Number(part);
			if (!Number.isInteger(step) || step <= 0) {
				throw new Error(
					`Invalid step number in --captures: ${part}; pass positive step numbers or a JSON array`
				);
			}
			return step;
		});
}

function isDimensionsSchema(prop: JsonSchemaNode): boolean {
	return Boolean(
		prop.type === 'object' &&
			prop.properties &&
			'width' in prop.properties &&
			'height' in prop.properties &&
			Object.keys(prop.properties).length === 2
	);
}

function inferOptionKind(field: string, prop: JsonSchemaNode, isAxis = false): OptionKind {
	const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
	const primary = types.find((t) => t !== 'null');

	if (primary === 'boolean') return 'boolean';
	if (primary === 'integer') return 'integer';
	if (primary === 'number') return 'number';
	if (primary === 'string') return 'string';
	if (primary === 'object') {
		if (isDimensionsSchema(prop)) {
			return 'dimensions';
		}
		return 'json-object';
	}
	if (primary === 'array') {
		if (field === 'files') return 'glob-array';
		if (isAxis && (field === 'viewport' || field === 'container')) return 'dimensions-array';
		const item = prop.items;
		if (item?.type === 'object') return 'json-array';
		if (field === 'captures' && (item?.anyOf || item?.oneOf)) return 'captures-array';
		if (item?.anyOf || item?.oneOf) return 'json-array';
		return 'string-array';
	}
	if (prop.anyOf || prop.oneOf) {
		const branches = prop.anyOf ?? prop.oneOf ?? [];
		if (branches.some(isDimensionsSchema)) return 'dimensions';
		const hasString = branches.some((b) => b.type === 'string');
		const hasArray = branches.some((b) => b.type === 'array');
		if (hasString && hasArray) return 'string-or-array';
		return 'json-object';
	}
	return 'string';
}

const FLATTENED_OBJECTS = new Set([
	'context',
	'filter',
	'axes',
	'evidence',
	'pin',
	'subjects',
	'budget',
	'captures',
	'target',
]);

const ALLOW_EMPTY_FIELDS = new Set(['text', 'reason']);

function registerFieldOptions(
	options: Map<string, GeneratedOptionSpec>,
	action: string,
	field: string,
	prop: JsonSchemaNode
): void {
	const kebab = camelToKebab(field);
	const kind = inferOptionKind(field, prop);
	const allowEmpty = ALLOW_EMPTY_FIELDS.has(field);

	if (kind === 'boolean') {
		options.set(kebab, { flag: kebab, field, kind: 'boolean' });
		options.set(`no-${kebab}`, {
			flag: `no-${kebab}`,
			field,
			kind: 'boolean',
			negates: true,
			aliasOf: kebab,
		});
	} else {
		options.set(kebab, { flag: kebab, field, kind, allowEmpty });
	}

	// Legacy flag aliases for specific schema field names
	if (field === 'timeoutMs') {
		options.set('timeout', { flag: 'timeout', field, kind: 'integer', aliasOf: kebab });
	} else if (field === 'allowContextDifferences') {
		options.set('allow-context', {
			flag: 'allow-context',
			field,
			kind: 'string-array',
			aliasOf: kebab,
		});
	} else if (field === 'notes' && action === 'baseline') {
		options.set('note', {
			flag: 'note',
			field,
			kind: 'string',
			wrapSingleArray: true,
			aliasOf: kebab,
		});
	} else if (field === 'themes' && action === 'themes') {
		options.set('theme', { flag: 'theme', field, kind: 'string-array', aliasOf: kebab });
	} else if (field === 'released' && action === 'decision-list') {
		options.set('unreleased', {
			flag: 'unreleased',
			field,
			kind: 'boolean',
			negates: true,
			aliasOf: kebab,
		});
	} else if (field === 'onlyChanged' && action === 'pattern-compare') {
		options.set('all-statements', {
			flag: 'all-statements',
			field,
			kind: 'boolean',
			negates: true,
			aliasOf: kebab,
		});
	} else if (field === 'beforeJournal' && action === 'design-observe') {
		options.set('before', { flag: 'before', field, kind: 'string', aliasOf: kebab });
	}

	if (FLATTENED_OBJECTS.has(field)) {
		registerFlattenedObjectOptions(options, action, field, prop);
	}
}

function registerFlattenedObjectOptions(
	options: Map<string, GeneratedOptionSpec>,
	action: string,
	field: string,
	prop: JsonSchemaNode
): void {
	// Skip flattening `context` on `matrix` because `axes` owns `--theme`/`--viewport`/etc.
	if (field === 'context' && action === 'matrix') return;
	// On `job-create` / `coverage`, `captures` is an array or string, not an object.
	if (prop.type !== 'object' && !prop.anyOf && !prop.oneOf) return;

	const { properties: subProps } = extractSchemaProperties(prop);
	const isAxis = field === 'axes';
	const prefix = field === 'pin' ? 'pin-' : '';

	for (const [subField, subProp] of Object.entries(subProps)) {
		// On `themes`, `--theme` is already bound to top-level `themes` list.
		if (action === 'themes' && field === 'context' && subField === 'theme') continue;

		const rawFlag = `${prefix}${camelToKebab(subField)}`;
		// Avoid overwriting an existing top-level option (e.g. `capture` top-level `ids`, `coverage` top-level `pattern`).
		const flag = options.has(rawFlag) ? `${field}-${rawFlag}` : rawFlag;
		const subKind = inferOptionKind(subField, subProp, isAxis);

		options.set(flag, { flag, field, nestedField: subField, kind: subKind });

		if (field === 'filter' && subField === 'tags' && !options.has('tag')) {
			options.set('tag', {
				flag: 'tag',
				field,
				nestedField: subField,
				kind: subKind,
				aliasOf: flag,
			});
		}
	}
}

/** What each branch of a union requires, by the flag and fixed value that select the branch. */
function requiredByBranch(schema: JsonSchemaNode): Record<string, string[]> {
	return Object.fromEntries(
		(schema.anyOf ?? schema.oneOf ?? []).flatMap(({ properties = {}, required = [] }) => {
			const fixed = Object.entries(properties).find(([, prop]) => prop.const !== undefined);
			if (!fixed) return [];
			const [name, { const: value }] = fixed;
			return [[`--${camelToKebab(name)} ${value}`, required.filter((field) => field !== name)]];
		})
	);
}

/** Build the CLI specification table directly from `@lushly-dev/specimen-afd` commands. */
export function buildSpecimenCliSpecs(
	commands: readonly ZodCommandDefinition[] = createSpecimenCommands({} as SpecimenCommandBench)
): Map<string, CommandCliSpec> {
	const specs = new Map<string, CommandCliSpec>();

	for (const cmd of commands) {
		const action = commandNameToCliAction(cmd.name);
		const schema = (cmd.jsonSchema ?? { type: 'object', properties: {} }) as JsonSchemaNode;
		const { properties, required } = extractSchemaProperties(schema);
		const options = new Map<string, GeneratedOptionSpec>();

		// Global CLI-only options
		options.set('root', { flag: 'root', field: 'root', kind: 'string', cliOnly: true });
		options.set('output', { flag: 'output', field: 'output', kind: 'string', cliOnly: true });
		if (action !== 'diff') {
			options.set('config', { flag: 'config', field: 'config', kind: 'string', cliOnly: true });
		}

		// Register all schema-derived options (and their flattened sub-object flags)
		for (const [field, prop] of Object.entries(properties)) {
			registerFieldOptions(options, action, field, prop);
		}

		// CLI-only sugar flags
		if (action === 'diff') {
			for (const flag of ['left-set', 'left-id', 'right-set', 'right-id']) {
				options.set(flag, { flag, field: flag, kind: 'string', cliOnly: true });
			}
		} else if (action === 'suggest') {
			options.set('out', { flag: 'out', field: 'out', kind: 'string', cliOnly: true });
		}

		const hostVerified =
			(cmd as ZodCommandDefinition & { confirmationMode?: string }).confirmationMode ===
			'host-verified';

		specs.set(action, {
			commandName: cmd.name,
			action,
			description: cmd.description,
			properties,
			required,
			requiredWith: requiredByBranch(schema),
			options,
			hostVerified,
		});
	}

	return specs;
}

const GLOBAL_VALUE_OPTIONS = new Set(['root', 'config', 'output']);

/** Collect every option name that takes a value across all generated specs. */
export function collectKnownValueOptions(specs: Map<string, CommandCliSpec>): Set<string> {
	const known = new Set<string>(GLOBAL_VALUE_OPTIONS);
	for (const spec of specs.values()) {
		for (const [key, opt] of spec.options) {
			if (opt.kind !== 'boolean') {
				known.add(key);
			}
		}
	}
	return known;
}

/** Parse raw argv against the schema-generated command specifications. */
export function parseSpecimenArgs(
	args: string[],
	specs: Map<string, CommandCliSpec>
): { parsed: ParsedCliArgs; spec: CommandCliSpec } {
	const knownValueOptions = collectKnownValueOptions(specs);
	// Pass 1: find the command action token (the first positional, skipping leading options with known arities).
	let actionIndex = -1;
	for (let i = 0; i < args.length; i++) {
		const item = args[i];
		if (!item) continue;
		if (!item.startsWith('--')) {
			actionIndex = i;
			break;
		}
		const key = item.slice(2);
		if (knownValueOptions.has(key)) {
			const next = args[i + 1];
			if (next === undefined || next.startsWith('--') || !next) {
				throw new Error(`Option ${item} needs a value`);
			}
			i++;
		}
	}

	if (actionIndex < 0) {
		throw new Error('Choose a command');
	}
	const action = args[actionIndex] as string;
	const spec = specs.get(action);
	if (!spec) {
		throw new Error(`Unknown command: ${action}`);
	}

	// Pass 2: parse all options and positionals strictly against this command's generated schema options.
	const positionals: string[] = [];
	const options = new Map<string, string>();
	const flags = new Set<string>();

	for (let i = 0; i < args.length; i++) {
		if (i === actionIndex) continue;
		const item = args[i];
		// Skipping it would leave no id, which for many commands means every specimen.
		if (!item) throw new Error(`An argument to ${action} is empty; it needs a value`);
		if (!item.startsWith('--')) {
			positionals.push(item);
			continue;
		}
		const key = item.slice(2);
		if (options.has(key) || flags.has(key)) throw new Error(`Duplicate option: ${item}`);
		const optSpec = spec.options.get(key);
		if (!optSpec) {
			throw new Error(`Option --${key} does not apply to ${action}`);
		}
		if (optSpec.kind === 'boolean') {
			flags.add(key);
			continue;
		}
		const value = args[++i];
		if (value === undefined || value.startsWith('--') || (!value && !optSpec.allowEmpty)) {
			throw new Error(`Option ${item} needs a value`);
		}
		options.set(key, value);
	}

	return { parsed: { action, positionals, options, flags }, spec };
}

/** Coerce one raw CLI option string into its schema-typed JS value. */
export function coerceOptionValue(raw: string, opt: GeneratedOptionSpec): unknown {
	switch (opt.kind) {
		case 'integer': {
			const n = Number(raw);
			if (!raw.trim() || !Number.isInteger(n)) {
				throw new Error(`--${opt.flag} expects a whole number`);
			}
			return n;
		}
		case 'number':
			return raw.trim() ? Number(raw) : Number.NaN;
		case 'dimensions':
			return parseDimensions(raw);
		case 'dimensions-array':
			return raw
				.split(',')
				.map((part) => part.trim())
				.filter(Boolean)
				.map(parseDimensions);
		case 'string-array': {
			const trimmed = raw.trim();
			if (trimmed.startsWith('[')) {
				return parseJsonArray(trimmed, opt.flag);
			}
			return raw
				.split(',')
				.map((part) => part.trim())
				.filter(Boolean);
		}
		case 'glob-array': {
			const jsonStrings = tryParseJsonStringArray(raw);
			if (jsonStrings !== undefined) return jsonStrings;
			return splitTopLevelList(raw);
		}
		case 'string-or-array': {
			const jsonStrings = tryParseJsonStringArray(raw);
			if (jsonStrings !== undefined) {
				return jsonStrings.length === 1 ? jsonStrings[0] : jsonStrings;
			}
			const parts = raw
				.split(',')
				.map((part) => part.trim())
				.filter(Boolean);
			return parts.length === 1 ? parts[0] : parts;
		}
		case 'json-array':
			return parseJsonArray(raw, opt.flag);
		case 'json-object': {
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				throw new Error(`--${opt.flag} expects a valid JSON object`);
			}
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				throw new Error(`--${opt.flag} expects a JSON object`);
			}
			return parsed;
		}
		case 'captures-array':
			return parseCapturesOption(raw);
		case 'string':
			return opt.wrapSingleArray ? [raw] : raw;
		case 'boolean':
			return !opt.negates;
	}
}

function tryParseJsonStringArray(raw: string): string[] | undefined {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('[')) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
			return parsed;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function parseJsonArray(raw: string, flagName: string): unknown[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`--${flagName} expects a valid JSON array`);
	}
	if (!Array.isArray(parsed)) {
		throw new Error(`--${flagName} expects a JSON array`);
	}
	return parsed;
}

/** Build the validated command input object from parsed options and flags. */
export function buildInputFromOptions(
	parsed: ParsedCliArgs,
	spec: CommandCliSpec
): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	const assignedFields = new Map<string, string>();

	const recordField = (targetKey: string, flagName: string) => {
		const prev = assignedFields.get(targetKey);
		if (prev && prev !== flagName) {
			throw new Error(`Give either --${prev} or --${flagName}, not both.`);
		}
		assignedFields.set(targetKey, flagName);
	};

	for (const [key, raw] of parsed.options) {
		const opt = spec.options.get(key);
		if (!opt || opt.cliOnly) continue;

		const coerced = coerceOptionValue(raw, opt);
		if (opt.nestedField) {
			recordField(`${opt.field}.${opt.nestedField}`, opt.flag);
			const existing = (input[opt.field] as Record<string, unknown> | undefined) ?? {};
			existing[opt.nestedField] = coerced;
			input[opt.field] = existing;
		} else {
			recordField(opt.field, opt.flag);
			if (
				typeof coerced === 'object' &&
				coerced !== null &&
				!Array.isArray(coerced) &&
				typeof input[opt.field] === 'object' &&
				input[opt.field] !== null
			) {
				input[opt.field] = {
					...(coerced as Record<string, unknown>),
					...(input[opt.field] as Record<string, unknown>),
				};
			} else {
				input[opt.field] = coerced;
			}
		}
	}

	for (const key of parsed.flags) {
		const opt = spec.options.get(key);
		if (!opt || opt.cliOnly) continue;
		recordField(opt.nestedField ? `${opt.field}.${opt.nestedField}` : opt.field, opt.flag);
		const value = !opt.negates;
		if (opt.nestedField) {
			const existing = (input[opt.field] as Record<string, unknown> | undefined) ?? {};
			existing[opt.nestedField] = value;
			input[opt.field] = existing;
		} else {
			input[opt.field] = value;
		}
	}

	return input;
}

/** What to do about a call that failed: read the named command's help, or pick a command. */
export function formatCliUsageSuggestion(
	specs: Map<string, CommandCliSpec>,
	command?: string
): string {
	return command !== undefined && specs.has(command)
		? `Run specimen ${command} --help for its arguments and options, and check values and file paths.`
		: `Use specimen <command> (serve, ${[...specs.keys()].join(', ')}). specimen --help says what each does.`;
}
