import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	narrowBetterAuthUrlSource,
	narrowBetterFetch,
	narrowBetterFetchSource,
} from '../scripts/narrow-auth.mjs';

const require = createRequire(import.meta.url);
const BETTER_AUTH_CLIENT = require.resolve('better-auth/client');
const BETTER_FETCH_ESM = join(
	dirname(createRequire(BETTER_AUTH_CLIENT).resolve('@better-fetch/fetch')),
	'index.js'
);
const BETTER_AUTH_URL = join(dirname(BETTER_AUTH_CLIENT), '..', 'utils', 'url.mjs');

describe('narrowing @better-fetch/fetch and better-auth URL utils for Loam web', () => {
	it('narrows @better-fetch/fetch ESM while keeping config.query merging and fail-closed guards', async () => {
		expect(BETTER_FETCH_ESM.replaceAll('\\', '/')).toMatch(/\/dist\/index\.js$/);
		const source = await readFile(BETTER_FETCH_ESM, 'utf8');
		const narrowed = narrowBetterFetchSource(source);
		expect(narrowed).not.toContain('LinearRetryStrategy');
		expect(narrowed).toContain('retry strategy is disabled in Loam web');
		expect(narrowed).toContain('auth header option is disabled in Loam web');
		expect(narrowed).toContain('Standard Schema validation is disabled in Loam web');
		expect(narrowed).toContain('schema plugin is disabled in Loam web');
		expect(narrowed).toContain('config.query !== void 0');
		expect(() => narrowBetterFetchSource('export const x = 1;')).toThrow(/marker changed/);
	});

	it('narrows better-auth utils/url.mjs to browser URL resolution with fail-closed server stubs', async () => {
		const source = await readFile(BETTER_AUTH_URL, 'utf8');
		const narrowed = narrowBetterAuthUrlSource(source);
		expect(narrowed).toContain('export function getBaseURL(');
		expect(narrowed).toContain('export function trimTrailingSlashes(');
		expect(narrowed).toContain('server-side Request baseURL resolution is disabled');
		expect(narrowed).not.toContain('process.env');
		expect(() => narrowBetterAuthUrlSource('export const x = 1;')).toThrow(/changed shape/);
	});

	it('rejects unreviewed upstream edits to better-auth utils/url.mjs', async () => {
		const source = await readFile(BETTER_AUTH_URL, 'utf8');
		expect(() => narrowBetterAuthUrlSource(`${source}\n// upstream validation edit\n`)).toThrow(
			/changed shape/
		);
	});

	it('leaves unrelated files untouched', () => {
		const plugin = narrowBetterFetch() as { transform(code: string, id: string): unknown };
		expect(plugin.transform('export const x = 1;', '/x/auth.ts')).toBeNull();
	});
});
