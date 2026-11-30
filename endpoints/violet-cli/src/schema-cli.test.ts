/**
 * @fileoverview Schema-to-CLI coverage tests for @lushly-dev/violet-cli
 *
 * Iterates every registered @lushly-dev/violet-afd command and every field in its
 * Zod inputSchema (via JSON Schema) and asserts that the generated Commander CLI
 * exposes a corresponding flag (or mapped enum subcommand) for every schema field.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRegistry, type JsonSchema, initializeCore, registry } from '@lushly-dev/violet-afd';
import { Command } from 'commander';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { VIOLET_COMMAND_OVERRIDES, closeDatabases, createCLI } from './cli.js';
import {
	type CommandCliOverride,
	type JsonSchemaProperty,
	camelToKebab,
	coerceSchemaValue,
	registerRegistryCommands,
	resolveCommandCliPath,
} from './schema-cli.js';

interface MissingFlagIssue {
	command: string;
	field?: string;
	expectedFlag?: string;
	reason: string;
}

/** Independently collect every property from a JSON Schema root and any oneOf/anyOf union branches. */
function collectAllSchemaProperties(
	schema: JsonSchema | undefined,
): Record<string, JsonSchemaProperty> {
	if (!schema) return {};
	const merged: Record<string, JsonSchemaProperty> = {};
	const merge = (props: Record<string, JsonSchemaProperty> | undefined): void => {
		if (!props) return;
		for (const [key, prop] of Object.entries(props)) {
			if (!(key in merged)) merged[key] = prop;
		}
	};
	merge(schema.properties as Record<string, JsonSchemaProperty> | undefined);
	const branches = [
		...((schema as { oneOf?: JsonSchema[] }).oneOf ?? []),
		...((schema as { anyOf?: JsonSchema[] }).anyOf ?? []),
	];
	for (const branch of branches) {
		merge(collectAllSchemaProperties(branch));
	}
	return merged;
}

function isBooleanProperty(prop: JsonSchemaProperty): boolean {
	const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
	const nonNull = types.filter((t) => t !== 'null');
	if (nonNull.length === 1 && nonNull[0] === 'boolean') return true;
	const branches = (prop.anyOf ?? prop.oneOf ?? []).filter((b) => b.type !== 'null');
	return branches.length === 1 && isBooleanProperty(branches[0]);
}

function findCommanderCommand(program: Command, pathSegments: string[]): Command | undefined {
	let current: Command = program;
	for (const segment of pathSegments) {
		const child = current.commands.find(
			(cmd) => cmd.name() === segment || cmd.aliases().includes(segment),
		);
		if (!child) return undefined;
		current = child;
	}
	return current;
}

function checkOptionsOnCommand(
	cliCmd: Command,
	commandName: string,
	displayPath: string,
	properties: Record<string, JsonSchemaProperty>,
	skipFields: ReadonlySet<string> = new Set(),
	expandObjectField?: string,
): MissingFlagIssue[] {
	const issues: MissingFlagIssue[] = [];
	const longs = new Set(cliCmd.options.map((opt) => opt.long).filter(Boolean));
	for (const [propName, prop] of Object.entries(properties)) {
		if (skipFields.has(propName)) continue;
		const kebab = camelToKebab(propName);
		const expectedFlag = `--${kebab}`;
		if (!longs.has(expectedFlag)) {
			issues.push({
				command: commandName,
				field: propName,
				expectedFlag,
				reason: `Command '${displayPath}' is missing flag ${expectedFlag} for schema field '${propName}'`,
			});
		}
		if (isBooleanProperty(prop) && !longs.has(`--no-${kebab}`)) {
			issues.push({
				command: commandName,
				field: propName,
				expectedFlag: `--no-${kebab}`,
				reason: `Command '${displayPath}' is missing negated flag --no-${kebab} for boolean field '${propName}'`,
			});
		}
		if (expandObjectField === propName && prop.properties) {
			for (const subField of Object.keys(prop.properties)) {
				const expectedSubFlag = `--${camelToKebab(subField)}`;
				if (!longs.has(expectedSubFlag)) {
					issues.push({
						command: commandName,
						field: `${propName}.${subField}`,
						expectedFlag: expectedSubFlag,
						reason: `Command '${displayPath}' is missing expanded flag ${expectedSubFlag} for '${propName}.${subField}'`,
					});
				}
			}
		}
	}
	return issues;
}

function checkEnumSubcommands(
	program: Command,
	commandName: string,
	properties: Record<string, JsonSchemaProperty>,
	override: CommandCliOverride,
): MissingFlagIssue[] {
	const issues: MissingFlagIssue[] = [];
	const enumSpec = override.enumSubcommands;
	if (!enumSpec) return issues;
	const { field, primaryNames } = enumSpec;
	const enumValues = (properties[field]?.enum ?? []) as string[];
	const groupPath = override.path ?? [commandName];

	// Canonical dispatch directly on the group command must expose every field including the enum field itself.
	const groupCmd = findCommanderCommand(program, groupPath);
	if (!groupCmd) {
		issues.push({
			command: commandName,
			field,
			reason: `Missing canonical enum group command '${groupPath.join(' ')}'`,
		});
	} else {
		issues.push(...checkOptionsOnCommand(groupCmd, commandName, groupPath.join(' '), properties));
	}

	const fixed = new Set([field]);
	for (const enumValue of enumValues) {
		const leafName = primaryNames?.[enumValue] ?? enumValue;
		const subCmd = findCommanderCommand(program, [...groupPath, leafName]);
		if (!subCmd) {
			issues.push({
				command: commandName,
				field,
				reason: `Missing enum subcommand '${[...groupPath, leafName].join(' ')}' for ${field}=${enumValue}`,
			});
			continue;
		}
		issues.push(
			...checkOptionsOnCommand(
				subCmd,
				commandName,
				[...groupPath, leafName].join(' '),
				properties,
				fixed,
			),
		);
	}
	return issues;
}

function checkStandardCommand(
	program: Command,
	commandName: string,
	properties: Record<string, JsonSchemaProperty>,
	override: CommandCliOverride | undefined,
	overrides: Record<string, CommandCliOverride>,
): MissingFlagIssue[] {
	const segments = resolveCommandCliPath(commandName, overrides);
	const cliCmd = findCommanderCommand(program, segments);
	if (!cliCmd) {
		return [
			{ command: commandName, reason: `No CLI command registered at '${segments.join(' ')}'` },
		];
	}
	return checkOptionsOnCommand(
		cliCmd,
		commandName,
		segments.join(' '),
		properties,
		new Set(),
		override?.expandObjectField,
	);
}

/**
 * Verify that every command in `targetRegistry` and every field in its `inputSchema`
 * is exposed on `program` via a generated `--kebab-case` option (or enum subcommand).
 */
function findMissingSchemaFlags(
	program: Command,
	targetRegistry: CommandRegistry,
	overrides: Record<string, CommandCliOverride>,
): MissingFlagIssue[] {
	const issues: MissingFlagIssue[] = [];
	for (const cmdMeta of targetRegistry.list()) {
		const schema = targetRegistry.getInputJsonSchema(cmdMeta.name);
		const properties = collectAllSchemaProperties(schema);
		const override = overrides[cmdMeta.name];
		if (override?.enumSubcommands) {
			issues.push(...checkEnumSubcommands(program, cmdMeta.name, properties, override));
		} else {
			issues.push(...checkStandardCommand(program, cmdMeta.name, properties, override, overrides));
		}
	}
	return issues;
}

describe('Violet CLI schema-to-flag coverage', () => {
	let program: Command;

	beforeAll(() => {
		if (registry.list().length === 0) {
			initializeCore();
		}
		program = createCLI(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		closeDatabases();
	});

	it('exposes a CLI subcommand and flag for every registered violet-afd command and schema field', () => {
		const registered = registry.list();
		expect(registered.length).toBeGreaterThan(0);

		const issues = findMissingSchemaFlags(program, registry, VIOLET_COMMAND_OVERRIDES);
		expect(issues).toEqual([]);
	});

	it('automatically generates subcommands for previously CLI-uncovered commands like webhooks, token.remove, export.tree, and interface.check', () => {
		expect(findCommanderCommand(program, ['webhooks', 'register'])).toBeDefined();
		expect(findCommanderCommand(program, ['webhooks', 'list'])).toBeDefined();
		expect(findCommanderCommand(program, ['token', 'remove'])).toBeDefined();
		expect(findCommanderCommand(program, ['export', 'tree'])).toBeDefined();
		expect(findCommanderCommand(program, ['export', 'swift'])).toBeDefined();
		expect(findCommanderCommand(program, ['import', 'tree'])).toBeDefined();
		expect(findCommanderCommand(program, ['interface', 'check'])).toBeDefined();
		expect(findCommanderCommand(program, ['compare-nodes'])).toBeDefined();
	});

	it('executes newly generated canonical flags end-to-end', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-schema-cli-'));
		const dbPath = path.join(tmpDir, 'violet.db');
		const logs: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args.join(' '));
		});
		try {
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'node',
				'create',
				'--id',
				'custom-id',
				'--name',
				'Custom Node',
				'--include-policy',
				'override',
			]);
			const created = JSON.parse(logs.join('\n'));
			expect(created.success).toBe(true);
			expect(created.data.node).toMatchObject({
				id: 'custom-id',
				name: 'Custom Node',
				includePolicy: 'override',
			});

			logs.length = 0;
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'export',
				'tree',
				'--root-id',
				'custom-id',
			]);
			const exported = JSON.parse(logs.join('\n'));
			expect(exported.success).toBe(true);
		} finally {
			closeDatabases();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('fails when a schema field has no corresponding CLI flag', () => {
		const testRegistry = new CommandRegistry();
		testRegistry.register({
			name: 'demo.widget',
			description: 'Synthetic command for negative test',
			category: 'system',
			inputSchema: z.object({
				name: z.string(),
				unexposedField: z.boolean().optional(),
			}),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: async () => ({ success: true, data: { ok: true } }),
		});

		const incompleteProgram = new Command();
		const demoGroup = incompleteProgram.command('demo');
		demoGroup.command('widget').option('--name <value>', 'name');

		const issues = findMissingSchemaFlags(incompleteProgram, testRegistry, {});
		expect(issues).toEqual([
			expect.objectContaining({
				command: 'demo.widget',
				field: 'unexposedField',
				expectedFlag: '--unexposed-field',
			}),
			expect.objectContaining({
				command: 'demo.widget',
				field: 'unexposedField',
				expectedFlag: '--no-unexposed-field',
			}),
		]);
	});

	it('rejects conflicting positional and explicit flag without modifying the database', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-conflict-'));
		const dbPath = path.join(tmpDir, 'violet.db');
		const errors: string[] = [];
		const logs: string[] = [];
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errors.push(args.join(' '));
		});
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args.join(' '));
		});
		try {
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'node',
				'create',
				'--id',
				'a',
				'--name',
				'A',
			]);
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'node',
				'create',
				'--id',
				'b',
				'--name',
				'B',
			]);
			exitSpy.mockClear();

			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'node',
				'delete',
				'a',
				'--id',
				'b',
			]);
			expect(exitSpy).toHaveBeenCalledWith(1);
			expect(errors.join('\n')).toMatch(/Conflicting arguments/);

			// Confirm neither 'a' nor 'b' was deleted.
			logs.length = 0;
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'node',
				'list',
			]);
			const list = JSON.parse(logs.join('\n'));
			const ids = list.data.nodes.map((n: { id: string }) => n.id);
			expect(ids).toContain('a');
			expect(ids).toContain('b');
		} finally {
			closeDatabases();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('preserves CLI defaults for import.json merge, tokens.catalog limit, node.update updates, and canonical export --format', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-defaults-'));
		const dbPath = path.join(tmpDir, 'violet.db');
		const importFile = path.join(tmpDir, 'tokens.json');
		fs.writeFileSync(importFile, JSON.stringify({ second: { $value: '#00ff00', $type: 'color' } }));
		const logs: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args.join(' '));
		});
		try {
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'node',
				'create',
				'--id',
				'n1',
				'--name',
				'N1',
			]);
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'token',
				'add',
				'--node-id',
				'n1',
				'--token-id',
				'first',
				'--value',
				'#ff0000',
			]);

			// Default import json merges instead of failing with TOKEN_ALREADY_EXISTS on re-import.
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'import',
				'json',
				'n1',
				importFile,
			]);
			logs.length = 0;
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'import',
				'json',
				'n1',
				importFile,
			]);
			expect(JSON.parse(logs.join('\n')).success).toBe(true);

			// node update <id> with no field flags passes updates: {} and succeeds.
			logs.length = 0;
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'node',
				'update',
				'n1',
			]);
			expect(JSON.parse(logs.join('\n')).success).toBe(true);

			// catalog defaults to limit 50 (returns success).
			logs.length = 0;
			await createCLI(true).parseAsync(['node', 'violet', '--db', dbPath, '--json', 'catalog']);
			expect(JSON.parse(logs.join('\n')).success).toBe(true);

			// Canonical `violet export --format json n1 -o <file>` dispatches directly on export group.
			const canonicalOut = path.join(tmpDir, 'canonical.json');
			logs.length = 0;
			await createCLI(true).parseAsync([
				'node',
				'violet',
				'--db',
				dbPath,
				'--json',
				'export',
				'--format',
				'json',
				'n1',
				'-o',
				canonicalOut,
			]);
			expect(fs.existsSync(canonicalOut)).toBe(true);
			expect(JSON.parse(fs.readFileSync(canonicalOut, 'utf-8'))).toBeDefined();
		} finally {
			closeDatabases();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('coerces nullable values, rejects empty numeric strings and non-object JSON, and registers union schema fields', () => {
		expect(coerceSchemaValue('null', { type: ['string', 'null'] }, '--node-filter')).toBeNull();
		expect(Number.isNaN(coerceSchemaValue('', { type: 'integer' }, '--offset'))).toBe(true);
		expect(() => coerceSchemaValue('123', { type: 'object' }, '--updates')).toThrow(
			/Invalid JSON object/,
		);
		expect(() => coerceSchemaValue('[1,2]', { type: 'object' }, '--updates')).toThrow(
			/Invalid JSON object/,
		);

		const unionRegistry = new CommandRegistry();
		unionRegistry.register({
			name: 'demo.union',
			description: 'Synthetic union command',
			category: 'system',
			inputSchema: z.union([
				z.object({ alphaField: z.string() }),
				z.object({ betaFlag: z.boolean() }),
			]),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: async () => ({ success: true, data: { ok: true } }),
		});

		const unionProgram = new Command();
		registerRegistryCommands({
			program: unionProgram,
			registry: unionRegistry,
			overrides: {},
			groupDescriptions: {},
			getDatabase: async () => {
				throw new Error('not used');
			},
			createContext: () => ({}) as never,
			outputResult: () => {},
			formatError: (msg) => msg,
			rejectFileMutation: () => {},
		});
		expect(findMissingSchemaFlags(unionProgram, unionRegistry, {})).toEqual([]);
	});

	it('refuses mutating and undeclared commands under --from based on registry metadata, while allowing read-only commands', async () => {
		const testRegistry = new CommandRegistry();
		const executed: string[] = [];
		const rejected: string[] = [];

		testRegistry.register({
			name: 'custom.write',
			description: 'Synthetic mutating command',
			category: 'system',
			mutation: true,
			inputSchema: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: async () => {
				executed.push('custom.write');
				return { success: true, data: { ok: true } };
			},
		});
		testRegistry.register({
			name: 'custom.undeclared',
			description: 'Synthetic command without mutation metadata',
			category: 'system',
			inputSchema: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: async () => {
				executed.push('custom.undeclared');
				return { success: true, data: { ok: true } };
			},
		});
		testRegistry.register({
			name: 'custom.read',
			description: 'Synthetic read-only command',
			category: 'system',
			mutation: false,
			inputSchema: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: async () => {
				executed.push('custom.read');
				return { success: true, data: { ok: true } };
			},
		});

		const makeProgram = () => {
			const program = new Command();
			program.option('--from <dir>');
			registerRegistryCommands({
				program,
				registry: testRegistry,
				overrides: {},
				groupDescriptions: {},
				getDatabase: async () => ({}) as never,
				createContext: (db) => ({ db }),
				outputResult: () => {},
				formatError: (msg) => msg,
				rejectFileMutation: (commandName) => {
					rejected.push(commandName);
				},
			});
			return program;
		};

		await makeProgram().parseAsync(['node', 'violet', '--from', './tokens', 'custom', 'write']);
		await makeProgram().parseAsync([
			'node',
			'violet',
			'--from',
			'./tokens',
			'custom',
			'undeclared',
		]);
		await makeProgram().parseAsync(['node', 'violet', '--from', './tokens', 'custom', 'read']);

		expect(rejected).toEqual(['custom.write', 'custom.undeclared']);
		expect(executed).toEqual(['custom.read']);
	});
});
