/**
 * @fileoverview Tests for deployment_version = 5, projection.v5.json, pack-manifest.v1.json,
 * and readPackManifest (phase 5 specification, 9.6, T42, P5-B7).
 */

import { describe, expect, it } from 'vitest';
import { readSchema, schemaAjv } from '../scripts/compile.mjs';
import { readBoot } from './read-boot.js';
import { readDeployment } from './read-deployment.js';
import { isReservedPackId, readPackManifest } from './read-pack.js';
import { readProjection } from './read-projection.js';

const SHA = 'a'.repeat(64);

const VALID_PACK_MANIFEST = {
	pack_version: 1 as const,
	id: 'reviewer-pack',
	title: 'Code Reviewer Pack',
	version: '1.0.0',
	description:
		'Role pack with code review skills, commands, specialists, and candidate connectors.',
	bundleSha256: SHA,
	skills: [
		{
			id: 'code-review',
			title: 'Code Review',
			description: 'Reviews diffs for clarity and safety.',
			body: 'Check every trust boundary carefully.',
		},
	],
	commands: [
		{
			id: 'review-diff',
			title: 'Review Diff',
			description: 'Ask the copilot to review the current diff.',
			parameters: [{ name: 'target', title: 'Target', type: 'string' as const, required: false }],
			template: 'Review {{target}} using the code-review checklist.',
		},
	],
	specialists: [
		{
			id: 'checker',
			title: 'Diff Checker',
			description: 'Runs bounded checks using pinned tools.',
			instructions: 'Check the counter and report back.',
			tools: [{ tool: 'counter-get', instance: 'counter', app: 'counter' }],
			input_schema: {
				type: 'object',
				properties: { goal: { type: 'string' } },
				required: ['goal'],
				additionalProperties: false,
			},
			budget: { calls: 4, rounds: 2 },
		},
	],
	candidateConnectors: [
		{ id: 'tracker', transport: 'http' as const, status: 'candidate' as const },
		{
			id: 'issues',
			transport: 'stdio' as const,
			status: 'mounted' as const,
			mountedInstance: 'issues',
		},
	],
};

const VALID_PROJECTION_V5 = {
	deployment_version: 5 as const,
	generation: 'empty',
	workspace: { id: 'acme', name: 'Acme' },
	sandbox_origin: null,
	apps: [],
	packs: [
		{
			id: 'reviewer-pack',
			title: 'Code Reviewer Pack',
			version: '1.0.0',
			bundleSha256: SHA,
			manifestSha256: 'b'.repeat(64),
			enabled: true,
			scopeLevels: ['workspace', 'project'] as const,
			package: 'packs/reviewer-pack/',
		},
	],
};

describe('P5-B7: deployment.v5.json & readDeployment', () => {
	it('accepts deployment_version = 5 with [packs.<id>] while keeping v1-v4 valid', () => {
		const v4 = readDeployment({ deployment_version: 4, apps: {} });
		expect(v4.ok).toBe(true);
		const v5 = readDeployment({
			deployment_version: 5,
			apps: {},
			packs: {
				'reviewer-pack': {
					path: './packs/reviewer',
					enabled: true,
					scope_levels: ['workspace', 'project'],
					projects: ['atlas'],
					tools_allow: { checker: ['counter-get'] },
				},
			},
		});
		expect(v5.ok).toBe(true);
	});

	it('refuses [packs] under deployment_version < 5 cleanly', () => {
		for (const version of [1, 2, 3, 4] as const) {
			const res = readDeployment({
				deployment_version: version,
				apps: {},
				packs: { 'reviewer-pack': { path: './packs/reviewer' } },
			});
			expect(res.ok, `v${version}`).toBe(false);
			if (!res.ok) {
				expect(res.refusals[0]?.key).toBe('packs');
				expect(res.refusals[0]?.suggestion).toContain('deployment_version = 5');
			}
		}
	});

	it('refuses reserved shell domains as pack ids and wildcards in tools_allow', () => {
		expect(isReservedPackId('pack')).toBe(true);
		expect(isReservedPackId('shell')).toBe(true);
		expect(isReservedPackId('reviewer-pack')).toBe(false);
		const reserved = readDeployment({
			deployment_version: 5,
			apps: {},
			packs: { copilot: { path: './packs/bad' } },
		});
		expect(reserved.ok).toBe(false);
		if (!reserved.ok) expect(reserved.refusals[0]?.code).toBe('PACK_INVALID');

		const wildcard = readDeployment({
			deployment_version: 5,
			apps: {},
			packs: {
				'reviewer-pack': {
					path: './packs/reviewer',
					tools_allow: { checker: ['*'] },
				},
			},
		});
		expect(wildcard.ok).toBe(false);
		if (!wildcard.ok) expect(wildcard.refusals[0]?.code).toBe('PACK_INVALID');

		// Windows reserved device names cannot be pack IDs
		for (const winId of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt9']) {
			expect(isReservedPackId(winId), winId).toBe(true);
		}

		// [identity] path = "packs" or "packs/auth" is refused on v5
		for (const badPath of ['packs', 'packs/auth']) {
			const res = readDeployment({
				deployment_version: 5,
				apps: {},
				identity: { mode: 'provider', organization: 'acme', path: badPath, methods: ['passkey'] },
			});
			expect(res.ok, badPath).toBe(false);
		}
	});
});

describe('P5-B7: projection.v5.json, readProjection & readBoot', () => {
	const ajv = schemaAjv();
	const validateV5 = ajv.getSchema(readSchema('projection', 5).$id) as (data: unknown) => boolean;

	it('accepts valid projection.v5.json and sets hasPacks in readBoot without first-paint bloat', () => {
		expect(validateV5(VALID_PROJECTION_V5)).toBe(true);
		expect(readProjection(VALID_PROJECTION_V5).ok).toBe(true);
		const boot = readBoot(VALID_PROJECTION_V5);
		expect(boot?.hasPacks).toBe(true);
		expect('packs' in (boot ?? {})).toBe(false);
	});

	it('refuses workspace.id = "packs" in v5 projection and readBoot, and requires manifestSha256', () => {
		const reservedWs = {
			...VALID_PROJECTION_V5,
			workspace: { id: 'packs', name: 'Packs' },
		};
		expect(validateV5(reservedWs)).toBe(false);
		expect(readProjection(reservedWs).ok).toBe(false);
		expect(readBoot(reservedWs)).toBeUndefined();

		const firstPack = VALID_PROJECTION_V5.packs[0];
		if (!firstPack) throw new Error('expected pack entry');
		const { manifestSha256: _omitted, ...withoutManifestHash } = firstPack;
		const missingHash = { ...VALID_PROJECTION_V5, packs: [withoutManifestHash] };
		expect(validateV5(missingHash)).toBe(false);
		expect(readProjection(missingHash).ok).toBe(false);
	});

	it('preserves workspace.id = "packs" across readDeployment, readProjection, and readBoot on v2-v4 and rejects it on v5', () => {
		for (const version of [2, 3, 4] as const) {
			const dep = readDeployment({
				deployment_version: version,
				workspace: { id: 'packs', name: 'Packs' },
				apps: {},
			});
			expect(dep.ok, `readDeployment v${version}`).toBe(true);

			const projRaw = {
				deployment_version: version,
				generation: 'empty',
				workspace: { id: 'packs', name: 'Packs' },
				sandbox_origin: null,
				apps: [],
			};
			expect(readProjection(projRaw).ok, `readProjection v${version}`).toBe(true);
			expect(readBoot(projRaw)?.workspace.id, `readBoot v${version}`).toBe('packs');
		}

		const depV5 = readDeployment({
			deployment_version: 5,
			workspace: { id: 'packs', name: 'Packs' },
			apps: {},
		});
		expect(depV5.ok, 'readDeployment v5').toBe(false);

		const projV5 = {
			...VALID_PROJECTION_V5,
			workspace: { id: 'packs', name: 'Packs' },
		};
		expect(readProjection(projV5).ok, 'readProjection v5').toBe(false);
		expect(readBoot(projV5), 'readBoot v5').toBeUndefined();
	});

	it('refuses packs in v4 projection and refuses secrets/paths/suggestedToml in v5 pack rows', () => {
		const inV4 = { ...VALID_PROJECTION_V5, deployment_version: 4 };
		expect(validateV5(inV4)).toBe(false);
		expect(readProjection(inV4).ok).toBe(false);

		for (const badKey of ['path', 'env', 'suggestedToml', 'command', 'url']) {
			const leaked = {
				...VALID_PROJECTION_V5,
				packs: [{ ...VALID_PROJECTION_V5.packs[0], [badKey]: 'leaked' }],
			};
			expect(validateV5(leaked), badKey).toBe(false);
			expect(readProjection(leaked).ok, badKey).toBe(false);
		}

		const mismatchedPackage = {
			...VALID_PROJECTION_V5,
			packs: [{ ...VALID_PROJECTION_V5.packs[0], package: 'packs/other-pack/' }],
		};
		expect(readProjection(mismatchedPackage).ok).toBe(false);
	});
});

describe('P5-B7: pack-manifest.v1.json & readPackManifest', () => {
	const ajv = schemaAjv();
	const validatePack = ajv.getSchema(readSchema('pack-manifest', 1).$id) as (
		data: unknown
	) => boolean;

	it('agrees with Ajv on a valid sanitized pack manifest', () => {
		expect(validatePack(VALID_PACK_MANIFEST)).toBe(true);
		const read = readPackManifest(VALID_PACK_MANIFEST);
		expect(read.ok).toBe(true);
	});

	it('refuses extra fields on CandidateConnectorV1 (strictly 4 fields, never suggestedToml/env/url)', () => {
		for (const extra of ['suggestedToml', 'url', 'command', 'args', 'env']) {
			const bad = {
				...VALID_PACK_MANIFEST,
				candidateConnectors: [
					{ id: 'tracker', transport: 'http', status: 'candidate', [extra]: 'secret' },
				],
			};
			expect(validatePack(bad), extra).toBe(false);
			expect(readPackManifest(bad).ok, extra).toBe(false);
		}
		const candidateWithMount = {
			...VALID_PACK_MANIFEST,
			candidateConnectors: [
				{ id: 'tracker', transport: 'http', status: 'candidate', mountedInstance: 'tracker' },
			],
		};
		expect(validatePack(candidateWithMount)).toBe(false);
		expect(readPackManifest(candidateWithMount).ok).toBe(false);
	});

	it('refuses reserved input_schema fields, Loam in title, and over-budget skill bodies', () => {
		const reservedInput = {
			...VALID_PACK_MANIFEST,
			specialists: [
				{
					...VALID_PACK_MANIFEST.specialists[0],
					input_schema: { type: 'object', properties: { sessionId: { type: 'string' } } },
				},
			],
		};
		expect(readPackManifest(reservedInput).ok).toBe(false);

		const loamTitle = { ...VALID_PACK_MANIFEST, title: 'Loam Helper' };
		expect(readPackManifest(loamTitle).ok).toBe(false);

		const hugeSkill = {
			...VALID_PACK_MANIFEST,
			skills: [{ ...VALID_PACK_MANIFEST.skills[0], body: 'x'.repeat(16_385) }],
		};
		expect(validatePack(hugeSkill)).toBe(false);
		expect(readPackManifest(hugeSkill).ok).toBe(false);
	});

	it('refuses forbidden multi-segment shell domains, reserved instances, non-object schemas, and composed reserved fields', () => {
		const viewStateTool = {
			...VALID_PACK_MANIFEST,
			specialists: [
				{
					...VALID_PACK_MANIFEST.specialists[0],
					tools: [{ tool: 'view-state-set', instance: 'counter', app: 'counter' }],
				},
			],
		};
		expect(readPackManifest(viewStateTool).ok).toBe(false);

		for (const reserved of ['shell', 'loam', 'p']) {
			const badInst = {
				...VALID_PACK_MANIFEST,
				specialists: [
					{
						...VALID_PACK_MANIFEST.specialists[0],
						tools: [{ tool: 'counter-get', instance: reserved, app: 'counter' }],
					},
				],
			};
			expect(readPackManifest(badInst).ok, reserved).toBe(false);
		}

		const nonObjectSchema = {
			...VALID_PACK_MANIFEST,
			specialists: [
				{
					...VALID_PACK_MANIFEST.specialists[0],
					input_schema: { type: 'string' },
				},
			],
		};
		expect(readPackManifest(nonObjectSchema).ok).toBe(false);

		const composedReserved = {
			...VALID_PACK_MANIFEST,
			specialists: [
				{
					...VALID_PACK_MANIFEST.specialists[0],
					input_schema: {
						type: 'object',
						allOf: [{ $ref: '#/$defs/extra' }],
						$defs: { extra: { properties: { background: { type: 'boolean' } } } },
					},
				},
			],
		};
		expect(readPackManifest(composedReserved).ok).toBe(false);

		// Reserved instances on candidateConnectors.mountedInstance are refused by both readPackManifest and Ajv
		for (const reserved of ['shell', 'loam', 'p']) {
			const badConn = {
				...VALID_PACK_MANIFEST,
				candidateConnectors: [
					{
						id: 'tracker',
						transport: 'stdio' as const,
						status: 'mounted' as const,
						mountedInstance: reserved,
					},
				],
			};
			expect(validatePack(badConn), `ajv mountedInstance=${reserved}`).toBe(false);
			expect(readPackManifest(badConn).ok, `readPackManifest mountedInstance=${reserved}`).toBe(
				false
			);
		}

		// 10-hop acyclic $defs chain ending in a reserved field (sessionId / background) must be refused (no 8-level truncation)
		for (const reservedField of ['sessionId', 'background'] as const) {
			const defs: Record<string, unknown> = {};
			for (let hop = 0; hop < 10; hop++) {
				defs[`d${hop}`] =
					hop < 9
						? { $ref: `#/$defs/d${hop + 1}` }
						: { properties: { [reservedField]: { type: 'string' } } };
			}
			const deepChain = {
				...VALID_PACK_MANIFEST,
				specialists: [
					{
						...VALID_PACK_MANIFEST.specialists[0],
						input_schema: {
							type: 'object',
							allOf: [{ $ref: '#/$defs/d0' }],
							$defs: defs,
						},
					},
				],
			};
			const res = readPackManifest(deepChain);
			expect(res.ok, `10-hop chain ${reservedField}`).toBe(false);
			if (!res.ok) {
				expect(res.refusals.some((r) => r.message.includes(reservedField))).toBe(true);
			}
		}

		// Cyclic $defs terminate cleanly without infinite recursion
		const cyclicDefs = {
			...VALID_PACK_MANIFEST,
			specialists: [
				{
					...VALID_PACK_MANIFEST.specialists[0],
					input_schema: {
						type: 'object',
						allOf: [{ $ref: '#/$defs/a' }],
						$defs: {
							a: { $ref: '#/$defs/b' },
							b: { $ref: '#/$defs/a', properties: { goal: { type: 'string' } } },
						},
					},
				},
			],
		};
		expect(readPackManifest(cyclicDefs).ok).toBe(true);
	});
});
