/**
 * `specimen --help` and `specimen <command> --help`: what the command definitions say, as one
 * CommandResult's data. Nothing here opens a project, a configuration or a browser.
 */
import { positionalsOf } from './positionals.js';
import {
	type CommandCliSpec,
	camelToKebab,
	collectKnownValueOptions,
	extractSchemaProperties,
	type GeneratedOptionSpec,
	type JsonSchemaNode,
} from './schema-cli.js';

export interface HelpOption {
	flag: string;
	/** What to write after the flag; absent when it takes nothing. */
	value?: string;
	/** The numbers it accepts. */
	range?: string;
	required?: true;
	/** Flags that set it to false. */
	off?: string[];
	aliases?: string[];
	description: string;
}
export interface HelpArgument {
	name: string;
	/** The option that can be given instead. */
	option: string;
	/** What it accepts, when that is a fixed list. */
	value?: string;
	required?: true;
	many?: true;
	description: string;
}
export interface CommandHelp {
	command: string;
	usage: string;
	description: string;
	arguments?: HelpArgument[];
	/** Options of which the command needs at least one. */
	needsOneOf?: string[];
	/** What it needs beside an option's value, when that depends on the value. */
	requiredWith?: Record<string, string[]>;
	options: HelpOption[];
}
export interface CliHelp {
	usage: string;
	/** Each command and the start of its description. */
	commands: Record<string, string>;
	next: string;
}

/** The two an agent writing a page needs, before the rest in registry order. */
const FIRST = ['brief', 'page-check'];
const SUMMARY_LENGTH = 120;

const CLI_OPTIONS: Record<string, string> = {
	root: "The project's directory, which other paths are relative to. Default: the current one.",
	config: 'The configuration file. Default: specimen.config.json.',
	output: 'Also save the result to this file.',
	out: 'Save the proposed module to this file. Refused if the file exists.',
	'left-set': 'With --left-id, the capture set or label the left side is in.',
	'left-id': 'With --left-set, the entry to read from it.',
	'right-set': 'With --right-id, the capture set or label the right side is in.',
	'right-id': 'With --right-set, the entry to read from it.',
};

/** `serve` runs until it is stopped, so it is no AFD command and has no schema. */
const SERVE_HELP: CommandHelp = {
	command: 'serve',
	usage: 'specimen serve [options]',
	description:
		'Serve the interactive bench from the project sources until it is stopped with Ctrl+C. Its URL is in the result, printed once it listens.',
	options: [
		{
			flag: '--port',
			value: 'N',
			range: '0 to 65535',
			description: 'The port to listen on. Default 0: any free one.',
		},
		{
			flag: '--host',
			value: 'ADDRESS',
			description: 'The address to listen on. Default 127.0.0.1.',
		},
		{ flag: '--root', value: 'TEXT', description: CLI_OPTIONS.root as string },
		{ flag: '--config', value: 'TEXT', description: CLI_OPTIONS.config as string },
	],
};

/** The fixed values a schema accepts, when it accepts nothing else. */
function choices(prop: JsonSchemaNode | undefined): string | undefined {
	const values = prop?.enum ?? (prop?.const === undefined ? undefined : [prop.const]);
	return values?.length ? values.join('|') : undefined;
}

/** An object's keys, `?` marking the ones it can leave out. */
function keys(prop: JsonSchemaNode | undefined): string {
	const names = Object.keys(prop?.properties ?? {});
	if (names.length === 0) return '';
	const required = new Set(prop?.required ?? []);
	return ` {${names.map((name) => (required.has(name) ? name : `${name}?`)).join(', ')}}`;
}

function placeholderOf(option: GeneratedOptionSpec, prop: JsonSchemaNode): string | undefined {
	const item = prop.items;
	const objects = (item?.anyOf ?? item?.oneOf ?? [item]).find((branch) => branch?.properties);
	switch (option.kind) {
		case 'boolean':
			return undefined;
		case 'integer':
		case 'number':
			return 'N';
		case 'string':
			return choices(prop) ?? 'TEXT';
		case 'dimensions':
			return 'WIDTHxHEIGHT';
		case 'dimensions-array':
			return 'WIDTHxHEIGHT,...';
		case 'glob-array':
			return 'PATH,...';
		case 'string-array':
		case 'string-or-array':
			return `${choices(item) ?? 'TEXT'},...`;
		case 'captures-array':
			return `N,... or JSON [${keys(objects).trim()}]`;
		case 'json-array':
			return `JSON [${keys(objects).trim()}]`;
		case 'json-object':
			return `JSON${keys(prop)}`;
	}
}

function rangeOf(option: GeneratedOptionSpec, prop: JsonSchemaNode): string | undefined {
	if (option.kind !== 'integer' && option.kind !== 'number') return undefined;
	const { minimum } = prop;
	// Zod gives an unbounded integer the largest one a number holds exactly.
	const maximum = prop.maximum === Number.MAX_SAFE_INTEGER ? undefined : prop.maximum;
	if (minimum === undefined || minimum === Number.MIN_SAFE_INTEGER)
		return maximum === undefined ? undefined : `at most ${maximum}`;
	return maximum === undefined ? `at least ${minimum}` : `${minimum} to ${maximum}`;
}

/** The schema an option's value has to meet. */
function schemaOf(spec: CommandCliSpec, option: GeneratedOptionSpec): JsonSchemaNode {
	const field = spec.properties[option.field] ?? {};
	return option.nestedField
		? (extractSchemaProperties(field).properties[option.nestedField] ?? {})
		: field;
}

/** Help on one command: its arguments, then its options with the required ones first. */
export function commandHelp(spec: CommandCliSpec): CommandHelp {
	const positionals = positionalsOf(spec.action);
	const all = [...spec.options.values()];
	// `--context` and the like take JSON; the flags of their fields say the same one by one.
	const flattened = new Set(all.flatMap(({ nestedField, field }) => (nestedField ? [field] : [])));
	const bound = new Set(positionals.flatMap(({ fields }) => fields));
	const describe = (option: GeneratedOptionSpec) =>
		schemaOf(spec, option).description ?? CLI_OPTIONS[option.flag] ?? '';
	const own = (field: string) => spec.options.get(camelToKebab(field)) as GeneratedOptionSpec;

	const options = all
		.filter(
			(option) =>
				!option.aliasOf &&
				(option.nestedField || !(flattened.has(option.field) || bound.has(option.field)))
		)
		.map((option): HelpOption => {
			const prop = schemaOf(spec, option);
			const value = option.cliOnly ? 'TEXT' : placeholderOf(option, prop);
			const range = rangeOf(option, prop);
			const others = all.filter(({ aliasOf }) => aliasOf === option.flag);
			const off = others.filter(({ negates }) => negates).map(({ flag }) => `--${flag}`);
			const aliases = others.filter(({ negates }) => !negates).map(({ flag }) => `--${flag}`);
			return {
				flag: `--${option.flag}`,
				...(value ? { value } : {}),
				...(range ? { range } : {}),
				...(!option.nestedField && spec.required.includes(option.field) ? { required: true } : {}),
				...(off.length ? { off } : {}),
				...(aliases.length ? { aliases } : {}),
				description: describe(option),
			};
		});
	const rank = ({ flag, required }: HelpOption) =>
		required ? 0 : spec.options.get(flag.slice(2))?.cliOnly ? 2 : 1;

	const args = positionals.map((positional): HelpArgument => {
		const { fields, many, description } = positional;
		const targets = fields.map(own);
		const value =
			targets.length === 1 && choices(schemaOf(spec, targets[0] as GeneratedOptionSpec));
		const required =
			positional.required || (fields.length === 1 && spec.required.includes(fields[0] as string));
		return {
			name: positional.name ?? targets.map(({ flag }) => flag).join('|'),
			option: targets.map(({ flag }) => `--${flag}`).join(' or '),
			...(value ? { value } : {}),
			...(required ? { required } : {}),
			...(many ? { many } : {}),
			description: description ?? targets.map(describe).join(' '),
		};
	});
	const oneOf = spec.required
		.filter((field) => flattened.has(field))
		.flatMap((field) =>
			all.filter((option) => option.field === field && option.nestedField && !option.aliasOf)
		);
	const requiredWith = Object.entries(spec.requiredWith).flatMap(([choice, fields]) =>
		fields.length ? [[choice, fields.map((field) => `--${camelToKebab(field)}`)]] : []
	);
	const shown = args.map(({ name, required, many }) => {
		const text = `${name}${many ? '...' : ''}`;
		return required ? `<${text}>` : `[${text}]`;
	});
	return {
		command: spec.action,
		usage: ['specimen', spec.action, ...shown, '[options]'].join(' '),
		description: spec.description,
		...(args.length ? { arguments: args } : {}),
		...(oneOf.length ? { needsOneOf: oneOf.map(({ flag }) => `--${flag}`) } : {}),
		...(requiredWith.length ? { requiredWith: Object.fromEntries(requiredWith) } : {}),
		options: options.sort((left, right) => rank(left) - rank(right)),
	};
}

/** A description's first sentence, cut at a word when it is long. */
function summary(description: string): string {
	const sentence = description.split(/\.\s/)[0]?.replace(/\.$/, '') ?? description;
	if (sentence.length <= SUMMARY_LENGTH) return sentence;
	return `${sentence.slice(0, sentence.lastIndexOf(' ', SUMMARY_LENGTH)).replace(/[,:;(]+$/, '')}…`;
}

/** Help on the CLI: every command. */
export function cliHelp(specs: Map<string, CommandCliSpec>): CliHelp {
	const names = [...FIRST, ...[...specs.keys()].filter((name) => !FIRST.includes(name))];
	return {
		usage: 'specimen <command> [arguments] [options]',
		commands: {
			...Object.fromEntries(
				names.flatMap((name) => {
					const spec = specs.get(name);
					return spec ? [[name, summary(spec.description)]] : [];
				})
			),
			serve: summary(SERVE_HELP.description),
		},
		next: 'specimen <command> --help gives its arguments and options.',
	};
}

/** The first argument that is neither a flag nor an option's value: the command, when there is one. */
function words(args: string[], specs: Map<string, CommandCliSpec>): string[] {
	const takesValue = collectKnownValueOptions(specs);
	const found: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (!arg.startsWith('--')) found.push(arg);
		else if (takesValue.has(arg.slice(2)) && !args[index + 1]?.startsWith('--')) index++;
	}
	return found;
}

/** The command a call names, whatever else is wrong with it. */
export function namedCommand(
	args: string[],
	specs: Map<string, CommandCliSpec>
): string | undefined {
	return words(args, specs).find((word) => word !== '-h');
}

/**
 * The help a call asks for: `--help` or `-h` anywhere, or `help` in the command's place.
 * `undefined` when it asks for none. No option takes a value that starts with `--`.
 */
export function requestedHelp(
	args: string[],
	specs: Map<string, CommandCliSpec>
): CliHelp | CommandHelp | undefined {
	const found = words(args, specs);
	const named = found.filter((word) => word !== '-h');
	const asked = named[0] === 'help';
	if (!asked && !args.includes('--help') && !found.includes('-h')) return undefined;
	const command = asked ? named[1] : named[0];
	if (command === undefined) return cliHelp(specs);
	if (command === 'serve') return SERVE_HELP;
	const spec = specs.get(command);
	if (!spec) throw new Error(`Unknown command: ${command}`);
	return commandHelp(spec);
}
