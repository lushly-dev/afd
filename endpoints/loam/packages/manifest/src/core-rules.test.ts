/**
 * `lastSegment`, the skill rule's reading of a path (spec/plugin-manifest.md, `skills`), without the backtracking
 * pattern it replaced (code scanning #12).
 */
import { describe, expect, it } from 'vitest';
import { lastSegment } from './core-rules.js';
import { readManifest } from './read-manifest.js';

/** What the rule read before: the pattern code scanning flagged, kept here to hold the two to the same answers. */
const before = (path: string): string | undefined => path.replace(/\/+$/, '').split('/').at(-1);

describe('lastSegment', () => {
	it.each([
		'skills/triage',
		'skills/triage/',
		'skills/triage///',
		'triage',
		'',
		'/',
		'///',
		'/skills/triage',
		'skills//triage',
		'skills//triage//',
	])('reads %j as the replaced pattern did', (path) => {
		expect(lastSegment(path)).toBe(before(path));
	});

	it('reads a long run of slashes in linear time', () => {
		const path = `${'/'.repeat(200_000)}x/`;
		const started = performance.now();
		expect(lastSegment(path)).toBe('x');
		expect(lastSegment('/'.repeat(200_000))).toBe('');
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});

describe('SKILL_NAME_RESERVED (phase 8, D241)', () => {
	const manifestWithSkill = (pluginId: string, name: string, path = `skills/${name}`) => ({
		manifest_version: 5,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: pluginId,
			title: pluginId,
			version: '0.1.0',
			description: `${pluginId} app.`,
			kind: 'native',
			domains: [pluginId],
		},
		native: { entry: 'dist/index.js' },
		commands: [
			{
				name: `${pluginId}-ping`,
				title: 'Ping',
				description: 'Ping',
				category: pluginId,
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
		ui: { surfaces: { main: { element: `${pluginId}-main` } } },
		skills: [{ name, path }],
	});

	it.each([
		['demo', 'use-loam'],
		['demo', 'loam-sdk'],
		['demo', 'loam-custom'],
	])(
		'P8-S2: refuses reserved shell skill name %s / %j with SKILL_NAME_RESERVED',
		(pluginId, name) => {
			const result = readManifest(manifestWithSkill(pluginId, name));
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.refusals.map((r) => [r.code, r.key])).toContainEqual([
				'SKILL_NAME_RESERVED',
				'skills[0].name',
			]);
		}
	);

	it('P8-S2: admits non-reserved skill names including prefixes that do not start with loam-', () => {
		for (const [pluginId, name] of [
			['hello', 'hello-guide'],
			['loamy', 'loamy-notes'],
			['my', 'my-loam-helper'],
		] as const) {
			const result = readManifest(manifestWithSkill(pluginId, name));
			expect(result.ok, result.ok ? name : `${name}: ${JSON.stringify(result.refusals)}`).toBe(
				true
			);
		}
	});
});
