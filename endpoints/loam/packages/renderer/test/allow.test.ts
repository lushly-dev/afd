/**
 * P7-A2's allow-list half (phase 7 specification, 4.2 to 4.4, D202), under Node: the checked-in
 * `allow.generated.json` is what Violet's manifest gives today, and it admits only what 4.2 allows, each attribute with
 * a closed value type. The renderer applying it in each engine is `test/browser/renderer.test.ts`.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { generateAllowList, PLAIN_TAGS, WORKER_KIT_TAGS } from '../scripts/allow-list.mjs';
import { RENDERER_ALLOW_LIST } from '../src/allow.js';

const require = createRequire(import.meta.url);
const manifest = JSON.parse(
	readFileSync(require.resolve('@lushly-dev/violet-elements/custom-elements.json'), 'utf8')
);

const list = RENDERER_ALLOW_LIST;
const attributesOf = (tag: string) => ({ ...list.global, ...list.tags[tag]?.attributes });

describe('P7-A2: the allow-list is generated from Violet’s manifest (4.2)', () => {
	it('P7-A2: allow.generated.json equals what the manifest gives; run `pnpm -F @lushly-dev/loam-renderer generate` when it does not', () => {
		expect(list).toEqual(generateAllowList(manifest));
	});

	it('P7-A2: the tags are the 18 Violet kit elements and 4.2’s plain tags, and nothing that loads', () => {
		expect(Object.keys(list.tags).sort()).toEqual([...WORKER_KIT_TAGS, ...PLAIN_TAGS].sort());
		expect(WORKER_KIT_TAGS).toHaveLength(18);
		for (const tag of [
			'img',
			'video',
			'audio',
			'iframe',
			'object',
			'embed',
			'link',
			'script',
			'style',
			'svg',
			'canvas',
			'a',
			'base',
			'meta',
			'loam-list',
			'loam-embed',
			'loam-status-item',
		])
			expect(Object.hasOwn(list.tags, tag), tag).toBe(false);
	});

	it('P7-A2: no tag takes class, style, an event handler, a URL or autocomplete; the text field’s type is closed', () => {
		for (const tag of Object.keys(list.tags)) {
			const names = Object.keys(attributesOf(tag));
			for (const name of names) {
				expect(name, `${tag} ${name}`).not.toMatch(
					/^(class|style|on.*|href|src|srcset|action|formaction|xlink:.*|autocomplete)$/
				);
			}
		}
		expect(list.types['input-type']).toEqual({
			type: 'enum',
			values: ['text', 'search', 'email', 'number', 'tel', 'url'],
		});
		expect(list.tags['violet-text-field']?.attributes.type).toBe('input-type');
		// D202's examples: `inputmode` and the button's `type` are closed too.
		expect(list.types[list.tags['violet-text-field']?.attributes.inputmode ?? '']).toMatchObject({
			type: 'enum',
		});
		expect(list.types[list.tags['violet-button']?.attributes.type ?? '']).toEqual({
			type: 'enum',
			values: ['button', 'submit', 'reset'],
		});
	});

	it('P7-A2: every attribute names a closed type (D202): an enum, a boolean, a ranged number, a bounded string or a scoped id', () => {
		for (const [tag, rule] of Object.entries(list.tags))
			for (const [name, type] of Object.entries({ ...list.global, ...rule.attributes })) {
				const closed = list.types[type];
				expect(closed, `${tag} ${name}`).toBeDefined();
				if (closed?.type === 'string') {
					expect(closed.maxLength, `${tag} ${name}`).toBeLessThanOrEqual(4096);
				}
				if (closed?.type === 'number') {
					expect(Number.isFinite(closed.min) && Number.isFinite(closed.max)).toBe(true);
				}
			}
		// The ids of 4.2, and every ARIA IDREF attribute, are scoped.
		for (const name of [
			'id',
			'aria-labelledby',
			'aria-describedby',
			'aria-controls',
			'aria-owns',
			'aria-activedescendant',
			'aria-errormessage',
			'aria-details',
			'aria-flowto',
		])
			expect(['idref', 'idrefs'], name).toContain(list.global[name]);
		expect(list.tags.label?.attributes.for).toBe('idref');
	});

	it('P7-A2: no element retypes a global attribute, so a kit manifest cannot widen an id or IDREF past its scope', () => {
		for (const [tag, rule] of Object.entries(list.tags))
			for (const name of Object.keys(rule.attributes))
				expect(list.global, `${tag} ${name}`).not.toHaveProperty(name);
	});

	it('P7-A2: events are click and what each element’s manifest declares; live properties follow the declared attributes', () => {
		expect(list.tags['violet-text-field']?.events).toEqual(['change', 'click', 'input']);
		expect(list.tags['violet-select']?.events).toEqual(['change', 'click', 'input', 'open-change']);
		expect(list.tags['violet-checkbox']?.events).toEqual(['change', 'click', 'input']);
		expect(list.tags['violet-option']?.events).toEqual(['click', 'request-select']);
		expect(list.tags.div?.events).toEqual(['click']);
		expect(list.tags['violet-switch']?.properties).toEqual(['checked', 'value']);
		expect(list.tags['violet-text-area']?.properties).toEqual(['value']);
		expect(list.tags['violet-button']?.properties).toEqual([]);
		expect(list.methods).toEqual(['focus', 'checkValidity', 'reportValidity', 'show', 'hide']);
	});

	it('P7-A2: a manifest attribute with no closed type stops the generation', () => {
		const changed = structuredClone(manifest);
		for (const module of changed.modules)
			for (const declaration of module.declarations ?? [])
				if (declaration.tagName === 'violet-badge')
					declaration.attributes.push({ name: 'count', type: { text: 'number' } });
		expect(() => generateAllowList(changed)).toThrow(/violet-badge count: no closed type/);
	});
});
