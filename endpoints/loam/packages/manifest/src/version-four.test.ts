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
		expect(VERSION_FOUR_KEYS).toEqual([{ pointer: '/agents' }]);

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
