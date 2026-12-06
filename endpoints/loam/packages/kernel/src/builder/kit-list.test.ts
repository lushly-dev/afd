/**
 * P7-A2's `app-kit-list` half (phase 7 specification, 4.2 to 4.4 and 6): what `app-kit-list` lists by default is what
 * the renderer frame applies, `@lushly-dev/loam-renderer`'s generated allow-list, in section 6's shape. Each tag takes
 * the list's global attributes and its own, its events, and the methods of 4.4 its element has: the renderer calls one
 * only where the element has it, so a Violet element's come from Violet's manifest, the one the allow-list is
 * generated from, and a plain tag's from the DOM (`focus` on every element, and a form's validity methods).
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { DEFAULT_KIT_ELEMENTS } from './kit-list.js';

interface AllowList {
	methods: string[];
	global: Record<string, string>;
	tags: Record<string, { attributes: Record<string, string>; events: string[] }>;
}

interface Declaration {
	name?: string;
	tagName?: string;
	superclass?: { name?: string };
	members?: Array<{ kind?: string; name?: string; privacy?: string }>;
}

const require = createRequire(import.meta.url);
const listPath = require.resolve('@lushly-dev/loam-renderer/allow.generated.json');
const list = JSON.parse(readFileSync(listPath, 'utf8')) as AllowList;
// Violet's manifest as the renderer's generator reads it: through the renderer's own dependency.
const manifest = JSON.parse(
	readFileSync(
		createRequire(listPath).resolve('@lushly-dev/violet-elements/custom-elements.json'),
		'utf8'
	)
) as { modules: Array<{ declarations?: Declaration[] }> };

const declarations = manifest.modules.flatMap((module) => module.declarations ?? []);
const byName = new Map(declarations.map((declaration) => [declaration.name, declaration]));
const byTag = new Map(declarations.map((declaration) => [declaration.tagName, declaration]));

/** The methods of 4.4 a tag's element has: a Violet element's public ones along its class chain, a plain tag's DOM ones. */
function methodsOf(tag: string): string[] {
	const found = new Set(['focus']);
	if (tag === 'form') for (const name of ['checkValidity', 'reportValidity']) found.add(name);
	for (let at = byTag.get(tag); at; at = byName.get(at.superclass?.name))
		for (const member of at.members ?? [])
			if (member.kind === 'method' && member.privacy !== 'private' && member.name)
				found.add(member.name);
	return list.methods.filter((name) => found.has(name)).sort();
}

describe('P7-A2: app-kit-list lists what the renderer applies (4.2 to 4.4, 6)', () => {
	it('P7-A2: the default kit list equals RENDERER_ALLOW_LIST in section 6’s shape, Violet elements first', () => {
		const expected = Object.entries(list.tags).map(([tag, rule]) => ({
			tag,
			attributes: [
				...new Set([...Object.keys(list.global), ...Object.keys(rule.attributes)]),
			].sort(),
			events: [...rule.events].sort(),
			methods: methodsOf(tag),
		}));
		const violetFirst = [
			...expected.filter(({ tag }) => tag.startsWith('violet-')),
			...expected.filter(({ tag }) => !tag.startsWith('violet-')),
		];
		expect(DEFAULT_KIT_ELEMENTS).toEqual(violetFirst);
	});

	it('P7-A2: a Violet element’s methods come from its manifest, which names 4.4’s on the elements that have them', () => {
		expect(methodsOf('violet-select')).toEqual([
			'checkValidity',
			'focus',
			'hide',
			'reportValidity',
			'show',
		]);
		expect(methodsOf('violet-text-field')).toEqual(['checkValidity', 'focus', 'reportValidity']);
		expect(methodsOf('violet-button')).toEqual(['focus']);
	});
});
