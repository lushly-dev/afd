/**
 * Schema-driven Commander registration for @lushly-dev/violet-afd commands.
 *
 * Introspects every command in the Violet CommandRegistry via its JSON Schema
 * (the same schema MCP tools and `violet call --schema` expose) and generates
 * subcommands, flags, value coercion, and execution wiring automatically.
 */

import fs from 'node:fs';
import {
	type CommandContext,
	type CommandRegistry,
	type CommandResult,
	type JsonSchema,
	legacyCommandName,
} from '@lushly-dev/violet-afd';
import { type Database, createMemoryDatabase } from '@lushly-dev/violet-core';
import type { Command } from 'commander';

export interface GlobalCliOptions {
	db?: string;
	memory?: boolean;
	/** Directories of DTCG node files, read into one tree (`--from`, repeated or comma-separated) */
	from?: string[];
	/** A hosted Violet service to send commands to instead of opening a database (hosted.ts). */
	service?: string;
	/** The file holding the hosted API key (`-` for stdin); VIOLET_API_KEY otherwise. */
	apiKeyFile?: string;
	json?: boolean;
	agent?: boolean;
}

export interface JsonSchemaProperty {
	type?: string | string[];
	enum?: unknown[];
	default?: unknown;
	description?: string;
	items?: JsonSchemaProperty;
	properties?: Record<string, JsonSchemaProperty>;
	anyOf?: JsonSchemaProperty[];
	oneOf?: JsonSchemaProperty[];
}

export interface FieldCliConfig {
	/** Short flag such as '-n' attached to the canonical flag (or alias if alias is set). */
	short?: string;
	/** Legacy long flag alias such as '--parent' or '--sunset'. */
	alias?: string;
	/** Negated boolean alias such as '--no-violations' or '-a, --all' (sets field to false). */
	negatedAlias?: string;
	/** Custom raw string parser (runs instead of default schema coercion). */
	parse?: (raw: string) => unknown;
	/** Optional transform applied after schema-based value parsing. */
	transform?: (value: unknown) => unknown;
}

export interface PositionalConfig {
	/** Commander argument syntax, e.g. '[id]', '[nodeId]', '[nodes...]'. */
	arg: string;
	/** Target schema field name, or omitted when handled by beforeExecute. */
	field?: string;
	/** For variadic positionals targeting a string field, join with this separator. */
	join?: string;
}

export interface ExtraOptionConfig {
	flags: string;
	description: string;
	repeatable?: boolean;
}

export interface ActionHookContext {
	commandName: string;
	input: Record<string, unknown>;
	options: Record<string, unknown>;
	cmd: Command;
	positionals: unknown[];
	globalOpts: GlobalCliOptions;
}

export interface ActionResultContext {
	commandName: string;
	input: Record<string, unknown>;
	options: Record<string, unknown>;
	globalOpts: GlobalCliOptions;
	outputResult: (result: CommandResult<unknown>, globalOpts: GlobalCliOptions) => void;
}

export interface CommandCliOverride {
	/** Override the default command path (default: command.name.split('.')). */
	path?: string[];
	/** Override CLI help description. */
	description?: string;
	/** Positional argument shortcuts mapped to schema fields or handled by beforeExecute. */
	positionals?: PositionalConfig[];
	/** Backwards-compatible short flags, aliases, or value transforms keyed by schema field name. */
	fields?: Record<string, FieldCliConfig>;
	/** Additional CLI-only sugar options (e.g. --mode, --file, --add/--override). */
	extraOptions?: ExtraOptionConfig[];
	/** Also generate flattened flags for every property of a nested object schema field. */
	expandObjectField?: string;
	/** Expand a string enum field into one subcommand per enum value (e.g. `export <format>`). */
	enumSubcommands?: {
		field: string;
		primaryNames?: Record<string, string>;
		aliases?: Record<string, string>;
		defaultsByValue?: Record<string, Record<string, unknown>>;
	};
	/** Run against an in-memory database without opening SQLite. */
	offline?: boolean;
	/** Pre-execution hook; return false to stop before opening DB or calling registry.execute. */
	beforeExecute?: (ctx: ActionHookContext) => boolean | undefined | Promise<boolean | undefined>;
	/** Custom terminal output formatter (used when not --json / --agent, or always if needed). */
	formatResult?: (result: CommandResult<unknown>, ctx: ActionResultContext) => void;
}

export type DatabaseAccess = { access: 'read' } | { access: 'write'; commandName: string };

export interface RegisterCommandsDeps {
	program: Command;
	registry: CommandRegistry;
	overrides: Record<string, CommandCliOverride>;
	groupDescriptions: Record<string, string>;
	getDatabase: (opts: GlobalCliOptions, request: DatabaseAccess) => Promise<Database | undefined>;
	createContext: (db: Database) => CommandContext;
	outputResult: (result: CommandResult<unknown>, opts: GlobalCliOptions) => void;
	formatError: (msg: string) => string;
	rejectFileMutation: (commandName: string, opts: GlobalCliOptions) => void;
	/**
	 * Run the command on the hosted service `--service` names, or return undefined to run it locally.
	 * Offline commands never reach it.
	 */
	runHosted?: (
		commandName: string,
		input: Record<string, unknown>,
		opts: GlobalCliOptions,
	) => Promise<CommandResult<unknown>> | undefined;
}

/** Convert a camelCase schema field name to kebab-case CLI flag name. */
export function camelToKebab(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** Convert a kebab-case flag name (without leading dashes) to Commander's camelCase option key. */
function kebabToCamel(flag: string): string {
	return flag.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/** Extract the long flag name (without '--') from a Commander flags string. */
function extractLongKey(flags: string): string {
	const match = /--(?:no-)?([a-z0-9-]+)/i.exec(flags);
	return match ? kebabToCamel(match[1]) : '';
}

/** Determine the primary JSON Schema type of a property. */
export function resolvePropertyKind(
	prop: JsonSchemaProperty,
): 'boolean' | 'number' | 'integer' | 'array' | 'object' | 'string' | 'any' {
	const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
	const nonNull = types.filter((t) => t !== 'null');
	if (nonNull.length === 1) {
		const single = nonNull[0];
		if (
			single === 'boolean' ||
			single === 'number' ||
			single === 'integer' ||
			single === 'array' ||
			single === 'object' ||
			single === 'string'
		) {
			return single;
		}
	}
	if (prop.anyOf || prop.oneOf) {
		const variants = (prop.anyOf ?? prop.oneOf ?? []).filter((v) => v.type !== 'null');
		if (variants.length === 1) {
			return resolvePropertyKind(variants[0]);
		}
		return 'any';
	}
	return 'any';
}

/** Check whether a property schema allows null. */
export function isNullableProperty(prop: JsonSchemaProperty): boolean {
	if (Array.isArray(prop.type) && prop.type.includes('null')) return true;
	const branches = prop.anyOf ?? prop.oneOf;
	return Boolean(branches?.some((branch) => branch.type === 'null'));
}

/** Parse a CLI string value according to its JSON Schema property definition. */
export function coerceSchemaValue(
	raw: string,
	prop: JsonSchemaProperty,
	flagName: string,
): unknown {
	if (isNullableProperty(prop) && raw.trim() === 'null') {
		return null;
	}
	const kind = resolvePropertyKind(prop);
	if (kind === 'integer' || kind === 'number') {
		if (!raw.trim()) return Number.NaN;
		return Number(raw);
	}
	if (kind === 'array') {
		const trimmed = raw.trim();
		if (trimmed.startsWith('[')) {
			return parseJsonOrThrow(trimmed, flagName);
		}
		const itemKind = prop.items ? resolvePropertyKind(prop.items) : 'string';
		if (itemKind === 'object' || itemKind === 'array') {
			return parseJsonOrThrow(trimmed, flagName);
		}
		return trimmed
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean);
	}
	if (kind === 'object') {
		const parsed = parseJsonOrThrow(raw, flagName);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			throw new Error(`Invalid JSON object for ${flagName}`);
		}
		return parsed;
	}
	if (kind === 'any') {
		try {
			return JSON.parse(raw);
		} catch {
			return raw;
		}
	}
	return raw;
}

function parseJsonOrThrow(raw: string, flagName: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		throw new Error(`Invalid JSON for ${flagName}`);
	}
}

/** Parse a JSON object from either an inline JSON string or a file path. */
export function parseJsonOrFile(raw: string, flagName: string): Record<string, string> {
	const trimmed = raw.trim();
	if (trimmed.startsWith('{')) {
		return parseJsonOrThrow(trimmed, flagName) as Record<string, string>;
	}
	try {
		return JSON.parse(fs.readFileSync(raw, 'utf-8')) as Record<string, string>;
	} catch (err) {
		throw new Error(
			`Failed to read ${flagName}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/** Build a human-readable Commander option description from a JSON Schema property. */
function describeProperty(field: string, prop: JsonSchemaProperty): string {
	const parts: string[] = [];
	if (prop.description) {
		parts.push(prop.description);
	} else if (prop.enum && prop.enum.length > 0) {
		parts.push(`${field}: ${prop.enum.join(', ')}`);
	} else {
		parts.push(field);
	}
	if (
		prop.enum &&
		prop.enum.length > 0 &&
		prop.description &&
		!prop.description.includes(String(prop.enum[0]))
	) {
		parts.push(`(${prop.enum.join('|')})`);
	}
	if (prop.default !== undefined && typeof prop.default !== 'object') {
		parts.push(`[default: ${String(prop.default)}]`);
	}
	return parts.join(' ');
}

function valuePlaceholder(prop: JsonSchemaProperty): string {
	const kind = resolvePropertyKind(prop);
	if (kind === 'integer' || kind === 'number') return '<number>';
	if (kind === 'object') return '<json>';
	if (kind === 'array') {
		const itemKind = prop.items ? resolvePropertyKind(prop.items) : 'string';
		return itemKind === 'object' ? '<json>' : '<values>';
	}
	return '<value>';
}

interface RegisteredFieldBinding {
	field: string;
	prop: JsonSchemaProperty;
	canonicalKey: string;
	aliasKey?: string;
	negatedKey?: string;
	negatedAliasKey?: string;
	parse?: (raw: string) => unknown;
	transform?: (value: unknown) => unknown;
	targetObject?: string;
}

/** Attach Commander options for one JSON Schema property and any configured aliases. */
function attachFieldOptions(
	cmd: Command,
	field: string,
	prop: JsonSchemaProperty,
	config: FieldCliConfig | undefined,
	targetObject?: string,
): RegisteredFieldBinding {
	const kebab = camelToKebab(field);
	const kind = resolvePropertyKind(prop);
	const desc = describeProperty(field, prop);
	const canonicalKey = kebabToCamel(kebab);

	const binding: RegisteredFieldBinding = {
		field,
		prop,
		canonicalKey,
		parse: config?.parse,
		transform: config?.transform,
		targetObject,
	};

	if (kind === 'boolean') {
		const primaryFlag =
			config?.short && !config.alias ? `${config.short}, --${kebab}` : `--${kebab}`;
		cmd.option(primaryFlag, desc);
		cmd.option(`--no-${kebab}`, `Disable --${kebab}`);
		binding.negatedKey = canonicalKey;
	} else {
		const placeholder = valuePlaceholder(prop);
		const primaryFlag =
			config?.short && !config.alias
				? `${config.short}, --${kebab} ${placeholder}`
				: `--${kebab} ${placeholder}`;
		cmd.option(primaryFlag, desc);
	}

	if (config?.alias) {
		const aliasFlags =
			kind === 'boolean'
				? config.short
					? `${config.short}, ${config.alias}`
					: config.alias
				: config.short
					? `${config.short}, ${config.alias} ${valuePlaceholder(prop)}`
					: `${config.alias} ${valuePlaceholder(prop)}`;
		cmd.option(aliasFlags, desc);
		binding.aliasKey = extractLongKey(config.alias);
	}

	if (config?.negatedAlias) {
		cmd.option(config.negatedAlias, `Disable --${kebab}`);
		binding.negatedAliasKey = extractLongKey(config.negatedAlias);
	}

	return binding;
}

/** Extract coerced input fields from Commander's parsed options using value sources. */
function collectBoundInput(
	cmd: Command,
	options: Record<string, unknown>,
	bindings: RegisteredFieldBinding[],
	inheritParentOptions = false,
): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	const parentCmd = inheritParentOptions ? (cmd.parent ?? undefined) : undefined;
	const parentOpts = parentCmd ? (parentCmd.opts() as Record<string, unknown>) : undefined;

	for (const binding of bindings) {
		const rawResult = resolveBindingValue(cmd, options, binding, parentCmd, parentOpts);
		if (!rawResult.provided) continue;

		const finalValue = binding.transform ? binding.transform(rawResult.value) : rawResult.value;
		if (binding.targetObject) {
			const existing = (input[binding.targetObject] as Record<string, unknown> | undefined) ?? {};
			existing[binding.field] = finalValue;
			input[binding.targetObject] = existing;
		} else {
			input[binding.field] = finalValue;
		}
	}

	return input;
}

function readCliOption(
	cmd: Command,
	options: Record<string, unknown>,
	key: string,
	parentCmd?: Command,
	parentOpts?: Record<string, unknown>,
): { provided: boolean; value: unknown } {
	if (cmd.getOptionValueSource(key) === 'cli') {
		return { provided: true, value: options[key] };
	}
	if (parentCmd && parentOpts && parentCmd.getOptionValueSource(key) === 'cli') {
		return { provided: true, value: parentOpts[key] };
	}
	return { provided: false, value: undefined };
}

function resolveBindingValue(
	cmd: Command,
	options: Record<string, unknown>,
	binding: RegisteredFieldBinding,
	parentCmd?: Command,
	parentOpts?: Record<string, unknown>,
): { provided: boolean; value: unknown } {
	const kind = resolvePropertyKind(binding.prop);
	const flagName = `--${camelToKebab(binding.field)}`;
	const parseValue = (raw: unknown) => {
		if (kind === 'boolean') return Boolean(raw);
		return binding.parse
			? binding.parse(String(raw))
			: coerceSchemaValue(String(raw), binding.prop, flagName);
	};

	const canonical = readCliOption(cmd, options, binding.canonicalKey, parentCmd, parentOpts);
	if (canonical.provided) {
		return { provided: true, value: parseValue(canonical.value) };
	}

	if (binding.aliasKey) {
		const alias = readCliOption(cmd, options, binding.aliasKey, parentCmd, parentOpts);
		if (alias.provided) {
			return { provided: true, value: parseValue(alias.value) };
		}
	}

	if (binding.negatedAliasKey) {
		const negated = readCliOption(cmd, options, binding.negatedAliasKey, parentCmd, parentOpts);
		if (negated.provided) {
			return { provided: true, value: false };
		}
	}

	return { provided: false, value: undefined };
}

/** Find or create a parent command group on `program`. */
function getOrCreateGroup(
	program: Command,
	groupName: string,
	groupDescriptions: Record<string, string>,
): Command {
	const existing = program.commands.find((c) => c.name() === groupName);
	if (existing) return existing;
	return program
		.command(groupName)
		.description(groupDescriptions[groupName] ?? `${groupName} commands`);
}

/** Compute the CLI command path segments for a registered command name. */
export function resolveCommandCliPath(
	commandName: string,
	overrides: Record<string, CommandCliOverride>,
): string[] {
	const override = overrides[commandName];
	if (override?.path) return override.path;
	// A renamed command keeps the path its old dotted name gave it (`violet node create`).
	return (legacyCommandName(commandName) ?? commandName).split('.');
}

function collectRepeatable(value: string, previous: string[]): string[] {
	return [...previous, value];
}

/** Register one Commander leaf command from a registry command's JSON Schema. */
/** Extract every property from root `properties` plus any `oneOf`/`anyOf` union branches. */
export function extractSchemaProperties(schema: JsonSchema): Record<string, JsonSchemaProperty> {
	const merged: Record<string, JsonSchemaProperty> = {};
	const addProps = (props: Record<string, JsonSchemaProperty> | undefined): void => {
		if (!props) return;
		for (const [key, value] of Object.entries(props)) {
			if (!(key in merged)) {
				merged[key] = value;
			}
		}
	};
	addProps(schema.properties as Record<string, JsonSchemaProperty> | undefined);
	const unionBranches = [
		...((schema as { oneOf?: JsonSchema[] }).oneOf ?? []),
		...((schema as { anyOf?: JsonSchema[] }).anyOf ?? []),
	];
	for (const branch of unionBranches) {
		addProps(extractSchemaProperties(branch));
	}
	return merged;
}

function registerLeafCommand(
	parent: Command,
	leafName: string,
	commandName: string,
	description: string,
	schema: JsonSchema,
	override: CommandCliOverride | undefined,
	deps: RegisterCommandsDeps,
	fixedInput?: Record<string, unknown>,
	defaultInput?: Record<string, unknown>,
	aliasName?: string,
	existingCommand?: Command,
): Command {
	const positionals = override?.positionals ?? [];
	const argSuffix = positionals.map((p) => p.arg).join(' ');
	const spec = argSuffix ? `${leafName} ${argSuffix}` : leafName;
	const leaf =
		existingCommand ?? parent.command(spec).description(override?.description ?? description);
	if (existingCommand && positionals.length > 0) {
		for (const p of positionals) {
			leaf.argument(p.arg);
		}
	}
	if (aliasName) {
		leaf.alias(aliasName);
	}

	const properties = extractSchemaProperties(schema);
	const bindings: RegisteredFieldBinding[] = [];
	const fixedKeys = new Set(Object.keys(fixedInput ?? {}));

	for (const [field, prop] of Object.entries(properties)) {
		if (fixedKeys.has(field)) continue;
		bindings.push(attachFieldOptions(leaf, field, prop, override?.fields?.[field]));

		if (override?.expandObjectField === field && prop.properties) {
			for (const [subField, subProp] of Object.entries(prop.properties)) {
				bindings.push(
					attachFieldOptions(leaf, subField, subProp, override?.fields?.[subField], field),
				);
			}
		}
	}

	for (const extra of override?.extraOptions ?? []) {
		if (extra.repeatable) {
			leaf.option(extra.flags, extra.description, collectRepeatable, []);
		} else {
			leaf.option(extra.flags, extra.description);
		}
	}

	leaf.action(async (...actionArgs: unknown[]) => {
		const cmd = actionArgs.at(-1) as Command;
		const options = actionArgs.at(-2) as Record<string, unknown>;
		const positionalValues = actionArgs.slice(0, -2);
		const globalOpts = deps.program.opts<GlobalCliOptions>();

		const cmdDef = deps.registry.get(commandName);
		if (globalOpts.from && cmdDef?.mutation !== false) {
			deps.rejectFileMutation(commandName, globalOpts);
			return;
		}

		let input: Record<string, unknown>;
		try {
			const isEnumSubcommand = Boolean(fixedInput && Object.keys(fixedInput).length > 0);
			if (isEnumSubcommand && cmd.parent) {
				for (const fixedKey of Object.keys(fixedInput ?? {})) {
					const optKey = kebabToCamel(camelToKebab(fixedKey));
					if (cmd.parent.getOptionValueSource(optKey) === 'cli') {
						throw new Error(
							`Conflicting arguments: '--${camelToKebab(fixedKey)}' cannot be combined with subcommand '${cmd.name()}'.`,
						);
					}
				}
			}
			const boundInput = collectBoundInput(cmd, options, bindings, isEnumSubcommand);
			input = {
				...(defaultInput ?? {}),
				...boundInput,
				...(fixedInput ?? {}),
			};
			applyPositionals(input, boundInput, positionals, positionalValues, properties);
		} catch (error) {
			console.error(deps.formatError(error instanceof Error ? error.message : String(error)));
			process.exit(1);
			return;
		}

		if (override?.beforeExecute) {
			const proceed = await override.beforeExecute({
				commandName,
				input,
				options,
				cmd,
				positionals: positionalValues,
				globalOpts,
			});
			if (proceed === false) return;
		}

		const hosted = override?.offline ? undefined : deps.runHosted?.(commandName, input, globalOpts);
		let result: CommandResult<unknown>;
		if (hosted) {
			result = await hosted;
		} else {
			const access: DatabaseAccess =
				cmdDef?.mutation === false ? { access: 'read' } : { access: 'write', commandName };
			const db = override?.offline
				? createMemoryDatabase()
				: await deps.getDatabase(globalOpts, access);
			if (!db) return;
			result = await deps.registry.execute(commandName, input, deps.createContext(db));
		}

		// A refusal from the service goes out whole: a command's own formatter may print only its message
		if (override?.formatResult && !(hosted && !result.success)) {
			override.formatResult(result, {
				commandName,
				input,
				options,
				globalOpts,
				outputResult: deps.outputResult,
			});
			return;
		}
		deps.outputResult(result, globalOpts);
	});

	return leaf;
}

function applyPositionals(
	input: Record<string, unknown>,
	boundInput: Record<string, unknown>,
	positionals: PositionalConfig[],
	positionalValues: unknown[],
	properties: Record<string, JsonSchemaProperty>,
): void {
	for (let i = 0; i < positionals.length; i++) {
		const pos = positionals[i];
		const value = positionalValues[i];
		if (!pos.field || value === undefined) continue;
		if (Array.isArray(value) && value.length === 0) continue;
		if (boundInput[pos.field] !== undefined) {
			const flag = `--${camelToKebab(pos.field)}`;
			throw new Error(
				`Conflicting arguments: specify '${pos.field}' either positionally (${pos.arg}) or with ${flag}, not both.`,
			);
		}

		if (Array.isArray(value) && pos.join !== undefined) {
			input[pos.field] = value.join(pos.join);
		} else if (!Array.isArray(value) && properties[pos.field]) {
			input[pos.field] = coerceSchemaValue(String(value), properties[pos.field], pos.arg);
		} else {
			input[pos.field] = value;
		}
	}
}

/** Register every command in `registry` onto `program` from its JSON Schema. */
export function registerRegistryCommands(deps: RegisterCommandsDeps): void {
	for (const cmdMeta of deps.registry.list()) {
		const schema = deps.registry.getInputJsonSchema(cmdMeta.name) ?? {
			type: 'object',
			properties: {},
		};
		const override = deps.overrides[cmdMeta.name];

		if (override?.enumSubcommands) {
			const { field, primaryNames, aliases, defaultsByValue } = override.enumSubcommands;
			const properties = extractSchemaProperties(schema);
			const enumValues = (properties[field]?.enum ?? []) as string[];
			const groupPath = override.path ?? [cmdMeta.name];
			const group = getOrCreateGroup(deps.program, groupPath[0], deps.groupDescriptions);

			// Also register canonical dispatch directly on the group command (e.g. `violet export --format json ...`)
			registerLeafCommand(
				deps.program,
				groupPath[0],
				cmdMeta.name,
				cmdMeta.description,
				schema,
				override,
				deps,
				undefined,
				undefined,
				undefined,
				group,
			);

			for (const enumValue of enumValues) {
				const leafName = primaryNames?.[enumValue] ?? enumValue;
				const aliasName = aliases?.[enumValue];
				registerLeafCommand(
					group,
					leafName,
					cmdMeta.name,
					`Export tokens as ${enumValue}`,
					schema,
					override,
					deps,
					{ [field]: enumValue },
					defaultsByValue?.[enumValue],
					aliasName,
				);
			}
			continue;
		}

		const segments = resolveCommandCliPath(cmdMeta.name, deps.overrides);
		if (segments.length === 1) {
			registerLeafCommand(
				deps.program,
				segments[0],
				cmdMeta.name,
				cmdMeta.description,
				schema,
				override,
				deps,
			);
		} else {
			const group = getOrCreateGroup(deps.program, segments[0], deps.groupDescriptions);
			registerLeafCommand(
				group,
				segments.slice(1).join('-'),
				cmdMeta.name,
				cmdMeta.description,
				schema,
				override,
				deps,
			);
		}
	}
}
