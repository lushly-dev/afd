/**
 * @fileoverview Schema-to-CLI coverage tests for @lushly-dev/specimen-cli
 *
 * Iterates every command definition from @lushly-dev/specimen-afd and every field
 * in its Zod `inputSchema`, asserting that the generated CLI accepts a flag for
 * every schema field and fails if any schema field has no CLI flag.
 */

import { defineCommand, success, type ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { createSpecimenCommands, type SpecimenCommandBench } from '@lushly-dev/specimen-afd';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runCli } from './cli.js';
import {
	buildInputFromOptions,
	buildSpecimenCliSpecs,
	type CommandCliSpec,
	camelToKebab,
	commandNameToCliAction,
	type JsonSchemaNode,
	parseSpecimenArgs,
} from './schema-cli.js';

interface MissingFlagIssue {
	command: string;
	action: string;
	field?: string;
	expectedFlag?: string;
	reason: string;
}

/** Independently extract top-level properties from a Zod JSON Schema (including union branches). */
function collectZodSchemaProperties(schema: JsonSchemaNode): Record<string, JsonSchemaNode> {
	const merged: Record<string, JsonSchemaNode> = {};
	const add = (props: Record<string, JsonSchemaNode> | undefined): void => {
		if (!props) return;
		for (const [key, prop] of Object.entries(props)) {
			if (!(key in merged)) merged[key] = prop;
		}
	};
	add(schema.properties);
	for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
		add(collectZodSchemaProperties(branch));
	}
	return merged;
}

/**
 * Inspect every command's Zod `inputSchema` and verify that the generated CLI
 * exposes and parses a top-level `--kebab-case` flag for every schema field.
 */
function findMissingSchemaFlags(
	commands: readonly ZodCommandDefinition[],
	specs: Map<string, CommandCliSpec>
): MissingFlagIssue[] {
	const issues: MissingFlagIssue[] = [];

	for (const cmd of commands) {
		const action = commandNameToCliAction(cmd.name);
		const spec = specs.get(action);
		if (!spec) {
			issues.push({
				command: cmd.name,
				action,
				reason: `No CLI action '${action}' generated for command '${cmd.name}'`,
			});
			continue;
		}

		const zodJsonSchema = z.toJSONSchema(cmd.inputSchema, {
			target: 'draft-07',
			io: 'input',
			unrepresentable: 'any',
		}) as JsonSchemaNode;
		const properties = collectZodSchemaProperties(zodJsonSchema);

		for (const [field, prop] of Object.entries(properties)) {
			const flag = camelToKebab(field);
			const optSpec = spec.options.get(flag);
			if (!optSpec || optSpec.cliOnly || optSpec.field !== field || optSpec.nestedField) {
				issues.push({
					command: cmd.name,
					action,
					field,
					expectedFlag: `--${flag}`,
					reason: `Action '${action}' is missing top-level flag --${flag} for schema field '${field}'`,
				});
				continue;
			}

			// Verify the parser actually accepts the generated flag for this action.
			const argv =
				optSpec.kind === 'boolean' ? [action, `--${flag}`] : [action, `--${flag}`, 'sample'];
			try {
				parseSpecimenArgs(argv, specs);
			} catch (error) {
				issues.push({
					command: cmd.name,
					action,
					field,
					expectedFlag: `--${flag}`,
					reason: `Action '${action}' rejected --${flag}: ${error instanceof Error ? error.message : String(error)}`,
				});
			}

			// Boolean fields must also accept `--no-<flag>`.
			const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
			if (types.includes('boolean') && !spec.options.has(`no-${flag}`)) {
				issues.push({
					command: cmd.name,
					action,
					field,
					expectedFlag: `--no-${flag}`,
					reason: `Action '${action}' is missing negated flag --no-${flag} for boolean field '${field}'`,
				});
			}
		}
	}

	return issues;
}

describe('Specimen CLI schema-to-flag coverage', () => {
	const commands = createSpecimenCommands({} as SpecimenCommandBench);
	const specs = buildSpecimenCliSpecs(commands);

	it('generates a CLI action and flag for every specimen-afd command and every Zod inputSchema field', () => {
		expect(commands.length).toBeGreaterThan(0);
		const issues = findMissingSchemaFlags(commands, specs);
		expect(issues).toEqual([]);
	});

	it('exposes and coerces previously missing schema fields automatically', () => {
		// timeoutMs on render
		const renderParsed = parseSpecimenArgs(['render', 'button', '--timeout-ms', '15000'], specs);
		expect(buildInputFromOptions(renderParsed.parsed, renderParsed.spec)).toEqual({
			timeoutMs: 15000,
		});

		// observations boolean & negation on matrix
		const matrixParsed = parseSpecimenArgs(
			['matrix', 'button', '--no-observations', '--timeout-ms', '5000'],
			specs
		);
		expect(buildInputFromOptions(matrixParsed.parsed, matrixParsed.spec)).toEqual({
			observations: false,
			timeoutMs: 5000,
		});

		// provisional, panel, changeAuthor on decision-record
		const decParsed = parseSpecimenArgs(
			[
				'decision-record',
				'--chosen',
				'accept',
				'--reason',
				'Panel agreed',
				'--provisional',
				'--panel',
				'{"reviewers":["r1"],"split":"3-0"}',
				'--change-author',
				'alice',
			],
			specs
		);
		expect(buildInputFromOptions(decParsed.parsed, decParsed.spec)).toEqual({
			chosen: 'accept',
			reason: 'Panel agreed',
			provisional: true,
			panel: { reviewers: ['r1'], split: '3-0' },
			changeAuthor: 'alice',
		});
	});

	it('fails when a Zod inputSchema field has no corresponding CLI flag', () => {
		const synthetic = defineCommand({
			name: 'specimen-synthetic-check',
			description: 'Synthetic command to prove missing schema fields are caught',
			category: 'specimen',
			expose: { mcp: true, cli: true },
			version: '0.1.0',
			input: z.object({
				targetId: z.string(),
				unmappedOption: z.boolean().optional(),
			}),
			output: z.object({ ok: z.boolean() }),
			handler: async () => success({ ok: true }),
		});

		const generated = buildSpecimenCliSpecs([synthetic]);
		// Simulate drift by removing one schema field's flag from the generated spec.
		generated.get('synthetic-check')?.options.delete('unmapped-option');

		const issues = findMissingSchemaFlags([synthetic], generated);
		expect(issues).toEqual([
			expect.objectContaining({
				command: 'specimen-synthetic-check',
				action: 'synthetic-check',
				field: 'unmappedOption',
				expectedFlag: '--unmapped-option',
			}),
		]);
	});

	it('parses command-specific options before the action name and preserves glob brackets vs JSON arrays', () => {
		const beforeAction = parseSpecimenArgs(['--kind', 'story', 'list'], specs);
		expect(beforeAction.parsed.action).toBe('list');
		expect(buildInputFromOptions(beforeAction.parsed, beforeAction.spec)).toEqual({
			kind: 'story',
		});

		const globBrackets = parseSpecimenArgs(['decision-check', '--files', '[ab]utton.ts'], specs);
		expect(buildInputFromOptions(globBrackets.parsed, globBrackets.spec)).toEqual({
			files: ['[ab]utton.ts'],
		});

		const jsonFiles = parseSpecimenArgs(
			['decision-check', '--files', '["src/a.ts","src/b.ts"]'],
			specs
		);
		expect(buildInputFromOptions(jsonFiles.parsed, jsonFiles.spec)).toEqual({
			files: ['src/a.ts', 'src/b.ts'],
		});

		const jsonSupersedes = parseSpecimenArgs(
			['decision-record', '--supersedes', '["dec-1","dec-2"]'],
			specs
		);
		expect(buildInputFromOptions(jsonSupersedes.parsed, jsonSupersedes.spec)).toEqual({
			supersedes: ['dec-1', 'dec-2'],
		});
	});

	it('rejects conflicting positional and explicit flag and suite-only options before opening a bench', async () => {
		let benchOpened = false;
		const stdoutLines: string[] = [];
		const io = {
			stdout: (text: string) => stdoutLines.push(text),
			stderr: () => {},
			createBench: async () => {
				benchOpened = true;
				throw new Error('bench should not be created');
			},
		};

		const packConflict = await runCli(['pack-check', 'a', '--component', 'b'], io);
		expect(packConflict).toBe(1);
		expect(benchOpened).toBe(false);
		expect(JSON.parse(stdoutLines.at(-1) ?? '{}').error.code).toBe('SPECIMEN_CLI_ERROR');

		const idsConflict = await runCli(['run', 'btn-1', '--ids', 'btn-2'], io);
		expect(idsConflict).toBe(1);
		expect(benchOpened).toBe(false);
		expect(JSON.parse(stdoutLines.at(-1) ?? '{}').error.code).toBe('SPECIMEN_CLI_ERROR');

		const noRetryConflict = await runCli(['run', 'btn-1', '--no-retry'], io);
		expect(noRetryConflict).toBe(1);
		expect(benchOpened).toBe(false);
		expect(JSON.parse(stdoutLines.at(-1) ?? '{}').error.code).toBe('SPECIMEN_CLI_ERROR');
	});
});
