/**
 * Manifest profile version 4 (phase 5 specification, 9.5; P5-B5): `app-manifest.v4.json` extends v3 on core v2,
 * adding top-level `agents` for `native` and `view` apps. One validator reads versions 1 to 4, and
 * `manifest-version-keys` refuses `agents` under versions 1, 2 and 3.
 */

import { describe, expect, it } from 'vitest';
import { readCore, readSchema } from '../scripts/compile.mjs';
import { VERSION_FOUR_KEYS } from './loam-rules.js';
import { readManifest } from './read-manifest.js';

const baseSpecialist = (overrides: Record<string, unknown> = {}) => ({
	id: 'analyst',
	title: 'Tally Analyst',
	description: 'Summarizes counts and history for the user.',
	instructions: 'Read the tally and report trends.\n\tKeep it brief.',
	tools: ['tally-get'],
	...overrides,
});

const nativeManifest = (
	version = 4,
	extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
	manifest_version: version,
	protocol: 1,
	afd_contract: '1.0',
	plugin: {
		id: 'tally',
		title: 'Tally',
		version: '0.1.0',
		description: 'A counter app with a specialist.',
		kind: 'native',
		domains: ['tally'],
		license: 'MIT',
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace'] },
	commands: [
		{
			name: 'tally-get',
			description: 'Read the count',
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
			effects: ['inspect'],
		},
		{
			name: 'tally-secret',
			description: 'Hidden from agents',
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
			effects: ['inspect'],
			expose: { agent: false },
		},
	],
	...extra,
});

describe('P5-B5: manifest profile version 4 (agents[])', () => {
	it('extends app-manifest.v3 on core v2 and accepts valid native and view specialists', () => {
		const four = readSchema('app-manifest', 4) as unknown as {
			$ref: string;
			properties: { manifest_version: { enum: number[] } };
		};
		expect(four.$ref).toBe(`${readCore(2).$id}#/$defs/manifest`);
		expect(four.properties.manifest_version).toEqual({ enum: [1, 2, 3, 4] });
		expect(VERSION_FOUR_KEYS).toEqual([
			{ pointer: '/agents' },
			{ pointer: '/ui/route_reader' },
			{ pointer: '/calls/*/documents' },
			{ pointer: '/ui/documents/*/expose' },
		]);

		const ok = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { query: { type: 'string', maxLength: 200 } },
							required: ['query'],
							additionalProperties: false,
						},
						budget: {
							calls: 8,
							rounds: 3,
							inputTokens: 50_000,
							outputTokens: 2_048,
							seconds: 45,
						},
					}),
				],
			})
		);
		expect(ok.ok ? [] : ok.refusals).toEqual([]);
		if (ok.ok) expect(ok.manifest.agents).toHaveLength(1);

		const viewOk = readManifest({
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'notes',
				title: 'Notes',
				version: '0.1.0',
				description: 'A view app with a specialist.',
				kind: 'view',
				domains: ['notes'],
				license: 'MIT',
			},
			view: { handlers: 'dist/handlers.html' },
			app: { scope_levels: ['workspace'] },
			commands: [
				{
					name: 'notes-list',
					description: 'List notes',
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
					effects: ['inspect'],
				},
			],
			agents: [baseSpecialist({ id: 'summarizer', tools: ['notes-list'] })],
		});
		expect(viewOk.ok ? [] : viewOk.refusals).toEqual([]);
	});

	it('refuses agents under manifest_version 1, 2, and 3 with MANIFEST_SURFACE_UNAVAILABLE', () => {
		for (const version of [1, 2, 3]) {
			const read = readManifest(nativeManifest(version, { agents: [baseSpecialist()] }));
			expect(read.ok, `v${version}`).toBe(false);
			if (read.ok) continue;
			expect(read.refusals).toEqual([
				expect.objectContaining({
					code: 'MANIFEST_SURFACE_UNAVAILABLE',
					key: 'agents',
					suggestion: 'Set manifest_version = 4.',
				}),
			]);
		}
	});

	it('refuses agents on mounted apps with MANIFEST_AGENTS_MOUNTED_FORBIDDEN', () => {
		const read = readManifest({
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'mailfix',
				title: 'Mailfix',
				version: '0.1.0',
				description: 'A mounted mail server.',
				kind: 'mounted',
				domains: ['mailfix'],
				license: 'MIT',
			},
			mount: { prefix: 'mailfix', transport: 'http' },
			agents: [baseSpecialist({ tools: ['mailfix-list'] })],
		});
		expect(read.ok).toBe(false);
		if (read.ok) return;
		expect(read.refusals).toContainEqual(
			expect.objectContaining({
				code: 'MANIFEST_AGENTS_MOUNTED_FORBIDDEN',
				key: 'agents',
			})
		);
	});

	it('refuses reserved specialist ids, duplicate ids, and unknown properties', () => {
		for (const id of ['copilot', 'main']) {
			const read = readManifest(nativeManifest(4, { agents: [baseSpecialist({ id })] }));
			expect(read.ok, id).toBe(false);
			if (read.ok) continue;
			expect(read.refusals[0]?.code).toBe('MANIFEST_ID_RESERVED');
		}
		const dup = readManifest(nativeManifest(4, { agents: [baseSpecialist(), baseSpecialist()] }));
		expect(dup.ok).toBe(false);
		if (!dup.ok) {
			expect(dup.refusals).toContainEqual(
				expect.objectContaining({ code: 'MANIFEST_DUPLICATE', key: 'agents[1].id' })
			);
		}
		const extraProp = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ extra: true })] })
		);
		expect(extraProp.ok).toBe(false);
		if (!extraProp.ok) {
			expect(extraProp.refusals[0]?.code).toBe('MANIFEST_UNKNOWN_KEY');
		}
	});

	it('enforces strict same-manifest tool subsetting with MANIFEST_SPECIALIST_TOOL_INVALID', () => {
		for (const badTool of ['project-create', 'other-read', '*', 'tally-secret']) {
			const read = readManifest(
				nativeManifest(4, { agents: [baseSpecialist({ tools: [badTool] })] })
			);
			expect(read.ok, badTool).toBe(false);
			if (read.ok) continue;
			expect(read.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_SPECIALIST_TOOL_INVALID',
					key: 'agents[0].tools[0]',
				})
			);
		}
	});

	it('enforces text character rules on title, description, and instructions', () => {
		const bidi = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ title: 'Bad\u202ETitle' })] })
		);
		expect(bidi.ok).toBe(false);
		if (!bidi.ok) expect(bidi.refusals[0]?.code).toBe('MANIFEST_TEXT_INVALID');

		const formatChar = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ description: 'Zero\u200Bwidth' })] })
		);
		expect(formatChar.ok).toBe(false);
		if (!formatChar.ok) expect(formatChar.refusals[0]?.code).toBe('MANIFEST_TEXT_INVALID');

		const cr = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ instructions: 'Line1\rLine2' })] })
		);
		expect(cr.ok).toBe(false);
		if (!cr.ok) expect(cr.refusals[0]?.code).toBe('MANIFEST_TEXT_INVALID');

		const zwj = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ instructions: 'Hidden\u200Dtext' })] })
		);
		expect(zwj.ok).toBe(false);
		if (!zwj.ok) expect(zwj.refusals[0]?.code).toBe('MANIFEST_TEXT_INVALID');
	});

	it('validates input_schema object type, size <= 16 KiB, depth <= 6, reserved fields, and unpacked path', () => {
		const unpacked = readManifest(
			nativeManifest(4, { agents: [baseSpecialist({ input_schema: 'schemas/analyst.json' })] })
		);
		expect(unpacked.ok).toBe(false);
		if (!unpacked.ok) {
			expect(unpacked.refusals).toContainEqual(
				expect.objectContaining({ code: 'MANIFEST_NOT_PACKED', key: 'agents[0].input_schema' })
			);
		}

		for (const field of ['sessionId', 'background']) {
			const reserved = readManifest(
				nativeManifest(4, {
					agents: [
						baseSpecialist({
							input_schema: {
								type: 'object',
								properties: { [field]: { type: 'string' } },
								additionalProperties: false,
							},
						}),
					],
				})
			);
			expect(reserved.ok, field).toBe(false);
			if (!reserved.ok) {
				expect(reserved.refusals).toContainEqual(
					expect.objectContaining({
						code: 'MANIFEST_INPUT_SCHEMA_INVALID',
						key: `agents[0].input_schema.properties.${field}`,
					})
				);
			}
		}

		const nonObject = readManifest(
			nativeManifest(4, {
				agents: [baseSpecialist({ input_schema: { type: 'string' } })],
			})
		);
		expect(nonObject.ok).toBe(false);
		if (!nonObject.ok) {
			expect(nonObject.refusals[0]?.code).toBe('MANIFEST_INPUT_SCHEMA_INVALID');
		}

		const tooLarge = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { pad: { type: 'string', description: 'a'.repeat(17_000) } },
						},
					}),
				],
			})
		);
		expect(tooLarge.ok).toBe(false);
		if (!tooLarge.ok) {
			expect(tooLarge.refusals[0]?.code).toBe('MANIFEST_INPUT_SCHEMA_INVALID');
		}

		// Depth 7 exceeds the limit of 6.
		const tooDeep = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: {
								a: {
									type: 'object',
									properties: {
										b: {
											type: 'object',
											properties: {
												c: { type: 'string' },
											},
										},
									},
								},
							},
						},
					}),
				],
			})
		);
		expect(tooDeep.ok).toBe(false);
		if (!tooDeep.ok) {
			expect(tooDeep.refusals[0]?.code).toBe('MANIFEST_INPUT_SCHEMA_INVALID');
		}
	});

	it('refuses reserved top-level keys across allOf/oneOf/anyOf/$ref while allowing nested properties', () => {
		const viaAllOf = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { goal: { type: 'string' } },
							allOf: [{ type: 'object', properties: { sessionId: { type: 'string' } } }],
						},
					}),
				],
			})
		);
		expect(viaAllOf.ok).toBe(false);
		if (!viaAllOf.ok) {
			expect(viaAllOf.refusals[0]?.code).toBe('MANIFEST_INPUT_SCHEMA_INVALID');
			expect(viaAllOf.refusals[0]?.key).toContain('sessionId');
		}

		const viaAnyOf = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { goal: { type: 'string' } },
							anyOf: [{ type: 'object', properties: { background: { type: 'boolean' } } }],
						},
					}),
				],
			})
		);
		expect(viaAnyOf.ok).toBe(false);
		if (!viaAnyOf.ok) {
			expect(viaAnyOf.refusals[0]?.code).toBe('MANIFEST_INPUT_SCHEMA_INVALID');
			expect(viaAnyOf.refusals[0]?.key).toContain('background');
		}

		const nestedAllowed = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						id: 'demo-auditor',
						input_schema: {
							type: 'object',
							properties: {
								nested: {
									type: 'object',
									properties: {
										sessionId: { type: 'string' },
										background: { type: 'boolean' },
									},
								},
							},
						},
					}),
				],
			})
		);
		expect(nestedAllowed.ok).toBe(true);

		const viaEscapedRef = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							$defs: {
								'a/b~c': {
									type: 'object',
									properties: { sessionId: { type: 'string' } },
								},
							},
							allOf: [{ $ref: '#/$defs/a~1b~0c' }],
						},
					}),
				],
			})
		);
		expect(viaEscapedRef.ok).toBe(false);
		if (!viaEscapedRef.ok) {
			expect(viaEscapedRef.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_INPUT_SCHEMA_INVALID',
					key: expect.stringContaining('sessionId'),
				})
			);
		}

		// Exact 16,384-byte serialized schema passes; 16,385 bytes is refused (matching Rust plugin_validate).
		const baseSchema = {
			type: 'object',
			properties: { pad: { type: 'string', description: '' } },
		};
		const overhead = new TextEncoder().encode(JSON.stringify(baseSchema)).byteLength;
		const atLimit = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { pad: { type: 'string', description: 'a'.repeat(16_384 - overhead) } },
						},
					}),
				],
			})
		);
		expect(atLimit.ok).toBe(true);
		const overLimit = readManifest(
			nativeManifest(4, {
				agents: [
					baseSpecialist({
						input_schema: {
							type: 'object',
							properties: { pad: { type: 'string', description: 'a'.repeat(16_385 - overhead) } },
						},
					}),
				],
			})
		);
		expect(overLimit.ok).toBe(false);
	});
});

describe('manifest profile version 4: ui.route_reader (#3586)', () => {
	const routeCommand = (overrides: Record<string, unknown> = {}) => ({
		name: 'tally-route-read',
		description: 'Resolve a routed tally view for copilot attachments',
		input_schema: {
			type: 'object',
			properties: { route: { type: 'string' } },
			required: ['route'],
			additionalProperties: false,
		},
		effects: ['inspect'],
		expose: { agent: false },
		...overrides,
	});

	it('accepts a valid ui.route_reader on native and view v4 manifests', () => {
		const nativeOk = readManifest(
			nativeManifest(4, {
				commands: [...(nativeManifest(4).commands as unknown[]), routeCommand()],
				ui: { route_reader: { command: 'tally-route-read' } },
			})
		);
		expect(nativeOk.ok ? [] : nativeOk.refusals).toEqual([]);
		if (nativeOk.ok) {
			expect(nativeOk.manifest.ui?.route_reader).toEqual({ command: 'tally-route-read' });
		}

		const viewOk = readManifest({
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'notes',
				title: 'Notes',
				version: '0.1.0',
				description: 'A view app with a route reader.',
				kind: 'view',
				domains: ['notes'],
				license: 'MIT',
			},
			view: { handlers: 'dist/handlers.html' },
			app: { scope_levels: ['workspace'] },
			commands: [routeCommand({ name: 'notes-route-read' })],
			ui: { route_reader: { command: 'notes-route-read' } },
		});
		expect(viewOk.ok ? [] : viewOk.refusals).toEqual([]);
	});

	it('refuses ui.route_reader under manifest_version 1, 2, and 3 with MANIFEST_SURFACE_UNAVAILABLE', () => {
		for (const version of [1, 2, 3]) {
			const read = readManifest(
				nativeManifest(version, {
					commands: [...(nativeManifest(version).commands as unknown[]), routeCommand()],
					ui: { route_reader: { command: 'tally-route-read' } },
				})
			);
			expect(read.ok, `v${version}`).toBe(false);
			if (read.ok) continue;
			expect(read.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_SURFACE_UNAVAILABLE',
					key: 'ui.route_reader',
					suggestion: 'Set manifest_version = 4.',
				})
			);
		}
	});

	it('refuses ui.route_reader on mounted apps and unknown properties in ui.route_reader', () => {
		const mounted = readManifest({
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'mailfix',
				title: 'Mailfix',
				version: '0.1.0',
				description: 'A mounted mail server.',
				kind: 'mounted',
				domains: ['mailfix'],
				license: 'MIT',
			},
			mount: { prefix: 'mailfix', transport: 'http' },
			ui: { route_reader: { command: 'mailfix-route-read' } },
		});
		expect(mounted.ok).toBe(false);
		if (!mounted.ok) {
			expect(mounted.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_ROUTE_READER_INVALID',
					key: 'ui.route_reader',
				})
			);
		}

		const extraProp = readManifest(
			nativeManifest(4, {
				commands: [...(nativeManifest(4).commands as unknown[]), routeCommand()],
				ui: { route_reader: { command: 'tally-route-read', extra: true } },
			})
		);
		expect(extraProp.ok).toBe(false);
		if (!extraProp.ok) {
			expect(extraProp.refusals[0]?.code).toBe('MANIFEST_UNKNOWN_KEY');
		}
	});

	it('enforces read-only, no-prompt, palette-exposed, non-view, route-only input rules', () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			['undeclared command', { ui: { route_reader: { command: 'tally-missing' } } }],
			[
				'non-inspect effects',
				{
					grants: [{ name: 'store', reason: 'test' }],
					commands: [routeCommand({ effects: ['store-write'] })],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'confirm_prompt',
				{
					commands: [routeCommand({ confirm_prompt: 'Confirm read?' })],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'expose.palette = false',
				{
					commands: [routeCommand({ expose: { palette: false, agent: false } })],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'missing route property',
				{
					commands: [
						routeCommand({
							input_schema: { type: 'object', properties: {}, additionalProperties: false },
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'non-string route property',
				{
					commands: [
						routeCommand({
							input_schema: {
								type: 'object',
								properties: { route: { type: 'number' } },
								required: ['route'],
								additionalProperties: false,
							},
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'optional route (not required)',
				{
					commands: [
						routeCommand({
							input_schema: {
								type: 'object',
								properties: { route: { type: 'string' } },
								additionalProperties: false,
							},
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'extra required property through a reference',
				{
					commands: [
						routeCommand({
							input_schema: {
								type: 'object',
								properties: { route: { type: 'string' }, id: { type: 'string' } },
								required: ['route'],
								$defs: {
									extra: {
										type: 'object',
										properties: { id: { type: 'string' } },
										required: ['id'],
									},
								},
								allOf: [{ $ref: '#/$defs/extra' }],
							},
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
			[
				'extra required property',
				{
					commands: [
						routeCommand({
							input_schema: {
								type: 'object',
								properties: { route: { type: 'string' }, id: { type: 'string' } },
								required: ['route', 'id'],
								additionalProperties: false,
							},
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				},
			],
		];

		for (const [label, extra] of cases) {
			const read = readManifest(nativeManifest(4, extra));
			expect(read.ok, label).toBe(false);
			if (read.ok) continue;
			expect(read.refusals, label).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_ROUTE_READER_INVALID',
					key: 'ui.route_reader',
				})
			);
		}

		// View resource linked to route reader command is refused.
		const viewLinked = readManifest({
			manifest_version: 4,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'notes',
				title: 'Notes',
				version: '0.1.0',
				description: 'A view app.',
				kind: 'view',
				domains: ['notes'],
				license: 'MIT',
			},
			view: { handlers: 'dist/handlers.html' },
			app: { scope_levels: ['workspace'] },
			commands: [
				routeCommand({
					name: 'notes-route-read',
					tool_meta: { ui: { resourceUri: 'ui://notes/main' } },
				}),
			],
			ui: {
				resources: [{ uri: 'ui://notes/main', path: 'dist/main.html' }],
				route_reader: { command: 'notes-route-read' },
			},
		});
		expect(viewLinked.ok).toBe(false);
		if (!viewLinked.ok) {
			expect(viewLinked.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_ROUTE_READER_INVALID',
					key: 'ui.route_reader',
				})
			);
		}
	});

	it('reads what a route reader needs in allOf, anyOf and oneOf branches (#6281)', () => {
		const properties = { route: { type: 'string' }, id: { type: 'string' } };
		const needs = (...required: string[]) => ({ type: 'object', properties, required });
		const refusals = (branches: Record<string, unknown>) => {
			const read = readManifest(
				nativeManifest(4, {
					commands: [
						routeCommand({
							input_schema: {
								type: 'object',
								properties: { ...properties, route: { type: 'string', pattern: '^/tally/' } },
								required: ['route'],
								...branches,
							},
						}),
					],
					ui: { route_reader: { command: 'tally-route-read' } },
				})
			);
			return read.ok ? [] : read.refusals.map(({ code }) => code);
		};
		const two = { type: 'object', minProperties: 2 };
		for (const branches of [
			{ allOf: [needs('route'), needs('id')] },
			{ allOf: [two] },
			{ anyOf: [needs('id'), two] },
			{ oneOf: [needs('id'), needs('route', 'id')] },
			{ allOf: [{ type: 'object', anyOf: [needs('id')] }] },
		]) {
			expect(refusals(branches), JSON.stringify(branches)).toEqual([
				'MANIFEST_ROUTE_READER_INVALID',
			]);
		}
		for (const branches of [
			{ allOf: [needs('route'), { type: 'object', minProperties: 1 }] },
			{ anyOf: [needs('route'), needs('id')] },
			{ oneOf: [needs('id'), needs('route')] },
		]) {
			expect(refusals(branches), JSON.stringify(branches)).toEqual([]);
		}
	});

	it('refuses ui.route_reader when input_schema declares minProperties > 1 (#3586)', () => {
		const read = readManifest(
			nativeManifest(4, {
				commands: [
					routeCommand({
						input_schema: {
							type: 'object',
							properties: { route: { type: 'string' }, id: { type: 'string' } },
							required: ['route'],
							minProperties: 2,
							additionalProperties: false,
						},
					}),
				],
				ui: { route_reader: { command: 'tally-route-read' } },
			})
		);
		expect(read.ok).toBe(false);
		if (!read.ok) {
			expect(read.refusals).toContainEqual(
				expect.objectContaining({
					code: 'MANIFEST_ROUTE_READER_INVALID',
					key: 'ui.route_reader',
				})
			);
		}
	});
});

describe('manifest profile version 4: calls[].documents and ui.documents[].expose (#882)', () => {
	const documentManifest = (
		version = 4,
		expose?: Record<string, unknown>
	): Record<string, unknown> => ({
		manifest_version: version,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: 'notes',
			title: 'Notes',
			version: '0.1.0',
			description: 'A notes document plugin.',
			kind: 'native',
			domains: ['notes'],
			license: 'MIT',
		},
		native: { entry: 'dist/native.js' },
		app: { scope_levels: ['workspace', 'project'] },
		grants: [{ name: 'store', reason: 'Store note documents' }],
		commands: [
			{
				name: 'notes-save',
				description: 'Save a note',
				input_schema: {
					type: 'object',
					properties: { document: { type: 'string' }, body: { type: 'string' } },
					required: ['document', 'body'],
					additionalProperties: false,
				},
				effects: ['store-write'],
			},
		],
		ui: {
			documents: [
				{
					id: 'notes',
					title: 'Note',
					icon: 'system/document',
					content_schema: { type: 'object', properties: { body: { type: 'string' } } },
					content_version: 1,
					instance_commands: ['notes-save'],
					editor: { element: 'notes-editor' },
					binding: {
						model: 'command',
						selection: 'none',
						locator: 'none',
						conflict: 'last-writer-wins',
					},
					templates: [{ id: 'blank', title: 'Untitled note', content: { body: '' } }],
					...(expose !== undefined ? { expose } : {}),
				},
			],
		},
	});

	it('accepts calls[].documents alone or with commands, and ui.documents[].expose as boolean or action subset', () => {
		const docsOnly = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Create notes' }],
				calls: [
					{
						app: 'notes',
						documents: [
							{
								type: 'notes',
								actions: ['create', 'rename', 'update', 'move', 'trash', 'restore'],
							},
							{ type: 'notes-memo', actions: ['create'] },
						],
					},
				],
			})
		);
		expect(docsOnly.ok ? [] : docsOnly.refusals).toEqual([]);

		const both = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Create and edit notes' }],
				calls: [
					{
						app: 'notes',
						commands: ['notes-save'],
						documents: [{ type: 'notes', actions: ['create'] }],
					},
				],
			})
		);
		expect(both.ok ? [] : both.refusals).toEqual([]);

		for (const expose of [{ apps: true }, { apps: false }, { apps: ['create', 'rename'] }]) {
			const ok = readManifest(documentManifest(4, expose));
			expect(ok.ok ? [] : ok.refusals, JSON.stringify(expose)).toEqual([]);
		}
	});

	it('refuses calls[].documents and ui.documents[].expose under manifest_version 1, 2, and 3', () => {
		for (const version of [1, 2, 3]) {
			const callRead = readManifest(
				nativeManifest(version, {
					grants: [{ name: 'calls', reason: 'Create notes' }],
					calls: [{ app: 'notes', documents: [{ type: 'notes', actions: ['create'] }] }],
				})
			);
			expect(callRead.ok, `calls v${version}`).toBe(false);
			if (!callRead.ok) {
				expect(callRead.refusals).toContainEqual(
					expect.objectContaining({
						code: 'MANIFEST_SURFACE_UNAVAILABLE',
						key: 'calls[0].documents',
						suggestion: 'Set manifest_version = 4.',
					})
				);
			}

			const exposeRead = readManifest(documentManifest(version, { apps: true }));
			expect(exposeRead.ok, `expose v${version}`).toBe(false);
			if (!exposeRead.ok) {
				expect(exposeRead.refusals).toContainEqual(
					expect.objectContaining({
						code: 'MANIFEST_SURFACE_UNAVAILABLE',
						key: 'ui.documents[0].expose',
						suggestion: 'Set manifest_version = 4.',
					})
				);
			}
		}
	});

	it('refuses invalid calls[].documents shapes, ownership mismatches, duplicates, and empty calls entries', () => {
		const neither = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Missing targets' }],
				calls: [{ app: 'notes' }],
			})
		);
		expect(neither.ok).toBe(false);
		if (!neither.ok) {
			expect(neither.refusals).toContainEqual(
				expect.objectContaining({ code: 'MANIFEST_INVALID', key: 'calls[0]' })
			);
		}

		const wrongOwner = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Wrong type owner' }],
				calls: [{ app: 'notes', documents: [{ type: 'other-doc', actions: ['create'] }] }],
			})
		);
		expect(wrongOwner.ok).toBe(false);
		if (!wrongOwner.ok) {
			expect(wrongOwner.refusals).toContainEqual(
				expect.objectContaining({
					code: 'DOCUMENT_TYPE_ID_INVALID',
					key: 'calls[0].documents[0].type',
				})
			);
		}

		const dupType = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Duplicate type' }],
				calls: [
					{
						app: 'notes',
						documents: [
							{ type: 'notes', actions: ['create'] },
							{ type: 'notes', actions: ['rename'] },
						],
					},
				],
			})
		);
		expect(dupType.ok).toBe(false);
		if (!dupType.ok) {
			expect(dupType.refusals).toContainEqual(
				expect.objectContaining({ code: 'MANIFEST_DUPLICATE', key: 'calls[0].documents[1].type' })
			);
		}

		const dupAction = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Duplicate action' }],
				calls: [{ app: 'notes', documents: [{ type: 'notes', actions: ['create', 'create'] }] }],
			})
		);
		expect(dupAction.ok).toBe(false);

		const badAction = readManifest(
			nativeManifest(4, {
				grants: [{ name: 'calls', reason: 'Bad action' }],
				calls: [{ app: 'notes', documents: [{ type: 'notes', actions: ['delete'] }] }],
			})
		);
		expect(badAction.ok).toBe(false);

		const emptyExpose = readManifest(documentManifest(4, { apps: [] }));
		expect(emptyExpose.ok).toBe(false);

		const dupExpose = readManifest(documentManifest(4, { apps: ['create', 'create'] }));
		expect(dupExpose.ok).toBe(false);

		const noGrant = readManifest(
			nativeManifest(4, {
				calls: [{ app: 'notes', documents: [{ type: 'notes', actions: ['create'] }] }],
			})
		);
		expect(noGrant.ok).toBe(false);
		if (!noGrant.ok) {
			expect(noGrant.refusals).toContainEqual(
				expect.objectContaining({ code: 'GRANT_REQUIRED', key: 'calls' })
			);
		}
	});

	it('refuses ui.documents[].expose without apps at the schema level (#882)', () => {
		const missingExposeApps = readManifest(documentManifest(4, {}));
		expect(missingExposeApps.ok).toBe(false);
	});
});
