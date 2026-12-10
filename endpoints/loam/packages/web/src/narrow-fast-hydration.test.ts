import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	narrowFastHydration,
	narrowHydrationMarkers,
	narrowHydrationRepeatRanges,
} from '../scripts/narrow-fast-hydration.mjs';

const chromePackage = fileURLToPath(new URL('../../chrome/package.json', import.meta.url));
const FAST_ESM = dirname(createRequire(chromePackage).resolve('@lushly-dev/fast-element'));

describe('narrowing @lushly-dev/fast-element SSR hydration helpers for Loam web', () => {
	it('replaces hydration/markers.js with a fail-closed stub preserving HydrationMarkup', async () => {
		const source = await readFile(join(FAST_ESM, 'hydration', 'markers.js'), 'utf8');
		const narrowed = narrowHydrationMarkers(source);
		expect(narrowed).toContain('export const HydrationMarkup = undefined;');
		expect(narrowed).toContain('SSR hydration is disabled in Loam web');
		expect(() => narrowHydrationMarkers('export const x = 1;')).toThrow(/changed shape/);
	});

	it('replaces hydration/repeat-ranges.js with a fail-closed stub', async () => {
		const source = await readFile(join(FAST_ESM, 'hydration', 'repeat-ranges.js'), 'utf8');
		const narrowed = narrowHydrationRepeatRanges(source);
		expect(narrowed).toContain('SSR hydration is disabled in Loam web');
		expect(() => narrowHydrationRepeatRanges('export const x = 1;')).toThrow(/changed shape/);
	});

	it('leaves unrelated files untouched', () => {
		const plugin = narrowFastHydration() as { transform(code: string, id: string): unknown };
		expect(plugin.transform('export const x = 1;', '/x/repeat.js')).toBeNull();
	});
});
