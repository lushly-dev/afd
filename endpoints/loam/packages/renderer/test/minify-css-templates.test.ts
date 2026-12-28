import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import {
	deterministicShortPropName,
	minifyCssChunk,
	minifyCssTemplatesInSource,
	minifyHtmlChunk,
	shortenPrivateCssPropsInOutputs,
} from '../scripts/minify-css-templates.mjs';

describe('minifyCssChunk', () => {
	it('strips CSS comments and collapses formatting whitespace while preserving calc() and strings', () => {
		const input = `
			/* block comment */
			:host {
				--_gap: var(--violet-space-sm, 8px);
				padding: calc(10px + var(--_gap)) 4px;
				content: "  keep   spaces  ";
				color: red;
			}
			@media (forced-colors: active) {
				:host { border: 1px solid CanvasText; }
			}
		`;
		const out = minifyCssChunk(input);
		expect(out).not.toContain('block comment');
		expect(out).toContain('calc(10px + var(--_gap))');
		expect(out).toContain('content:"  keep   spaces  "');
		expect(out).toContain('@media (forced-colors:active){:host{border:1px solid CanvasText}}');
	});

	it('preserves empty-whitespace custom property values and interpolation boundary spaces', () => {
		expect(minifyCssChunk(':host { --empty: ; }')).toBe(':host{--empty: ;}');
		expect(minifyCssChunk('  1px solid ', { preserveStart: true, preserveEnd: true })).toBe(
			' 1px solid '
		);
	});

	it('preserves quoted string whitespace across template interpolations', () => {
		const source = 'const s = css`:host { content: "${x}  :   tail"; color: red; }`;';
		const fakeParse = () => {
			const q0Start = source.indexOf(':host');
			const q0End = source.indexOf('${x}');
			const q1Start = q0End + '${x}'.length;
			const q1End = source.lastIndexOf('`');
			return {
				type: 'TaggedTemplateExpression',
				tag: { type: 'Identifier', name: 'css' },
				quasi: {
					type: 'TemplateLiteral',
					quasis: [
						{ start: q0Start, end: q0End, value: { raw: source.slice(q0Start, q0End) } },
						{ start: q1Start, end: q1End, value: { raw: source.slice(q1Start, q1End) } },
					],
				},
			};
		};
		const out = minifyCssTemplatesInSource(source, fakeParse);
		expect(out).toBe('const s = css`:host{content:"${x}  :   tail";color:red}`;');
	});

	it.each([
		['one value', '/* ${legacy} */ :host { color: red; }', '/* ${legacy} */ :host{color:red}'],
		[
			'two values',
			'/* ${a} and ${b} */ :host { color: red; }',
			'/* ${a} and ${b} */ :host{color:red}',
		],
		[
			'a comment per value',
			'a { /* ${x} */ /* ${y} */ color: ${z}; }',
			'a{/* ${x} */ /* ${y} */ color: ${z}}',
		],
		[
			'comments without a value beside one with',
			'/* gone */ a { /* ${x} */ color: red; /* gone */ } b { /* gone */ top: ${y}; } /* gone */',
			'a{/* ${x} */ color:red}b{top: ${y}}',
		],
	])('keeps a comment that crosses an interpolation around its value: %s', (_, css, expected) => {
		expect(minifyCssTemplatesInSource(`const s = css\`${css}\`;`, parseAst)).toBe(
			`const s = css\`${expected}\`;`
		);
	});

	it('strips CSS comments without inserting spaces that split compound selectors', () => {
		expect(minifyCssChunk('a/**/.highlight { border: 1px/**/solid red; }')).toBe(
			'a.highlight{border:1px solid red}'
		);
	});

	it('strips CSS comments before ID selectors without turning compound selectors into descendants', () => {
		expect(minifyCssChunk('div/**/#id { color: red; }')).toBe('div#id{color:red}');
	});
});

describe('minifyHtmlChunk', () => {
	it('collapses tag formatting whitespace and comments while preserving attribute strings and text newlines', () => {
		const input = `
			<!-- comment -->
			<div
				part="control"
				aria-label="keep  two  spaces"
			>
				<span>One</span>
				<span>Two</span>
			</div>
		`;
		const out = minifyHtmlChunk(input);
		expect(out).not.toContain('comment');
		expect(out).toContain('<div part="control" aria-label="keep  two  spaces">');
		expect(out).toContain('<span>One</span>\n\t\t\t\t<span>Two</span>');
	});

	it('leaves templates containing pre/code/textarea untouched', () => {
		const pre = '<pre>\n\tkeep   indent\n</pre>';
		expect(minifyHtmlChunk(pre)).toBe(pre);
	});
});

describe('shortenPrivateCssPropsInOutputs', () => {
	it('shortens private --_ properties deterministically across chunks while keeping --violet-* and excludes intact', () => {
		const { map, outputs } = shortenPrivateCssPropsInOutputs(
			[
				{
					name: 'a.js',
					code: ':host{--_long-token:var(--violet-color-text);--_sidebar-width:240px;color:var(--_long-token);margin:var(--_long-token)}',
				},
				{
					name: 'b.js',
					code: 'el.style.getPropertyValue("--_long-token");--_other-token:1px;width:var(--_sidebar-width);gap:var(--_other-token)',
				},
			],
			{
				candidates: ['--_long-token', '--_other-token', '--_sidebar-width'],
				exclude: ['--_sidebar-width'],
			}
		);
		expect(map.get('--_long-token')).toBe('--_a');
		expect(map.get('--_other-token')).toBe('--_b');
		expect(map.has('--_sidebar-width')).toBe(false);
		expect(outputs[0]?.code).toContain('var(--violet-color-text)');
		expect(outputs[0]?.code).toContain('--_sidebar-width:240px');
		expect(outputs[0]?.code).toContain('--_a:var(--violet-color-text)');
		expect(outputs[1]?.code).toContain('getPropertyValue("--_a")');
		expect(outputs[1]?.code).toContain('--_b:1px');
	});

	it('avoids colliding with an existing short --_a property even outside candidates', () => {
		const { map } = shortenPrivateCssPropsInOutputs(
			[{ name: 'a.js', code: ':host{--_a:1px;--_very-long-name:2px;gap:var(--_very-long-name)}' }],
			{ candidates: ['--_very-long-name'] }
		);
		expect(map.get('--_very-long-name')).not.toBe('--_a');
		expect(deterministicShortPropName('--_target-size')).toMatch(/^--_[0-9][a-zA-Z0-9]{3}$/);
		expect(deterministicShortPropName('--_target-size')).toBe(
			deterministicShortPropName('--_target-size')
		);
	});

	it('fails closed on dynamic --_ property construction', () => {
		expect(() =>
			shortenPrivateCssPropsInOutputs([{ name: 'bad.js', code: 'const k = `--_${name}`;' }])
		).toThrow(/dynamic --_ prefix/);
		expect(() =>
			shortenPrivateCssPropsInOutputs([{ name: 'bad2.js', code: 'const k = "--_" + name;' }])
		).toThrow(/dynamic --_ prefix/);
	});
});
