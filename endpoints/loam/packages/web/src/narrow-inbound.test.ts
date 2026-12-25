import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	narrowBootstrapRegistry,
	narrowInbound,
	narrowYamlCst,
} from '../scripts/narrow-inbound.mjs';

const SERVER_DIST = fileURLToPath(new URL('../../../../../packages/server/dist/', import.meta.url));
const REGISTRY = join(SERVER_DIST, 'bootstrap/registry.js');
const CST = join(
	dirname(createRequire(REGISTRY).resolve('yaml/package.json')),
	'browser/dist/parse/cst.js'
);

describe('narrowing what the desktop’s inbound endpoint never runs', () => {
	it('keeps the reserved names and refuses to build the bootstrap and context tools', async () => {
		const narrowed = narrowBootstrapRegistry(await readFile(REGISTRY, 'utf8'));
		expect(narrowed).toContain('BOOTSTRAP_COMMAND_NAMES = AFD_BOOTSTRAP_COMMAND_NAMES');
		expect(narrowed).toContain('CONTEXT_COMMAND_NAMES = AFD_CONTEXT_COMMAND_NAMES');
		expect(narrowed).not.toMatch(/from '\.\//);
		for (const name of ['createContextCommands', 'getBootstrapCommands'])
			expect(narrowed).toContain(`narrow-inbound: ${name} is disabled in Loam web`);
	});

	it('drops the unused syntax-tree visitor from yaml and keeps the rest', async () => {
		const source = await readFile(CST, 'utf8');
		const narrowed = narrowYamlCst(source);
		expect(narrowed).not.toContain('cst-visit');
		expect(source.length - narrowed.length).toBeLessThan(60);
	});

	it('fails the build when either module changes shape', () => {
		expect(() => narrowBootstrapRegistry('export const x = 1;')).toThrow(/now exports x/);
		expect(() => narrowYamlCst('export const x = 1;')).toThrow(/no longer re-exports/);
	});

	it('transforms those two modules and no other', () => {
		const { transform } = narrowInbound() as unknown as {
			transform(code: string, id: string): unknown;
		};
		expect(() => transform('', REGISTRY)).toThrow(/narrow-inbound/);
		expect(() => transform('', CST)).toThrow(/narrow-inbound/);
		expect(transform('', join(SERVER_DIST, 'tools.js'))).toBeNull();
	});
});
