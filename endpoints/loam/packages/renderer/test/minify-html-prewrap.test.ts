import { describe, expect, it } from 'vitest';
import { minifyHtmlChunk } from '../scripts/minify-css-templates.mjs';

describe('minifyHtmlChunk pre-wrap whitespace preservation', () => {
	it('preserves text-node newlines needed by white-space: pre-wrap elements', () => {
		const input = '<div style="white-space: pre-wrap">line 1\nline 2</div>';
		expect(minifyHtmlChunk(input)).toBe(input);
	});
});
