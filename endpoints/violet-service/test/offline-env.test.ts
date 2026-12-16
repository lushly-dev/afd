/**
 * The unit suite runs offline whatever the shell holds (#5322): test/offline-env.test-support.ts
 * clears the service's deployment variables before each test file, and this file proves it does,
 * that Vitest loads it, and that it still covers every variable src/ and scripts/ read.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOW_PRIVATE_ENV } from '@lushly-dev/violet-core/webhooks';
import { describe, expect, it } from 'vitest';
import { getProcessEnvBindings } from '../src/env.js';
import vitestConfig from '../vitest.config.js';
import { HOSTED_ENV_VARIABLES } from './offline-env.test-support.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Read by src/ and set to `test` by the setup rather than cleared. */
const KEPT = new Set(['NODE_ENV']);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith('.ts') ? [path] : [];
	});
}

/**
 * The ways src/ and scripts/ reach process.env today. Any other access, such as
 * process.env['NAME'] or destructuring, is reported as unrecognised so the guard is updated.
 */
const KNOWN_ACCESS: Record<string, readonly string[]> = {
	'process.env[ALLOW_PRIVATE_ENV]': [ALLOW_PRIVATE_ENV],
	// scripts/migrate.ts hands the whole environment to runMigrateCommand.
	'{ env: process.env,': [],
};

/** The variables one source file reads, and any process.env access the guard does not know. */
function envReads(text: string): { names: string[]; unrecognised: string[] } {
	const names: string[] = [];
	const unrecognised: string[] = [];
	for (const match of text.matchAll(/process\.env\b(\.([A-Z0-9_]+))?/g)) {
		if (match[2]) {
			names.push(match[2]);
			continue;
		}
		const around = text.slice(Math.max(0, match.index - 7), match.index + 40);
		// A known form must be this access itself, starting where it starts.
		const form = Object.keys(KNOWN_ACCESS).find((key) =>
			text.startsWith(key, match.index - key.indexOf('process.env')),
		);
		if (form) names.push(...(KNOWN_ACCESS[form] ?? []));
		else unrecognised.push(around.trim());
	}
	// What the migrate command reads from the environment it is handed.
	for (const match of text.matchAll(/options\.env\.([A-Z0-9_]+)/g)) names.push(match[1] as string);
	return { names, unrecognised };
}

describe('offline unit environment', { timeout: 30_000 }, () => {
	it('is loaded by vitest.config.ts before the Neon proxy setup', () => {
		const setupFiles = vitestConfig.test?.setupFiles;
		expect(Array.isArray(setupFiles) ? setupFiles[0] : setupFiles).toBe(
			'test/offline-env.test-support.ts',
		);
	});

	// Importing the list runs the setup again, so this case shows the bindings a test gets. The
	// first case fails if vitest.config.ts stops loading the setup; the child process below shows
	// that the setup clears what a shell sets.
	it('builds process bindings with no database, keys or hosted environment', () => {
		const present = HOSTED_ENV_VARIABLES.filter((name) => process.env[name] !== undefined);
		expect(present).toEqual([]);

		const bindings = getProcessEnvBindings();
		expect(bindings.DATABASE_URL).toBeUndefined();
		expect(bindings.VIOLET_NEON_DATABASE_URL).toBeUndefined();
		expect(bindings.VERCEL_ENV).toBeUndefined();
		expect(bindings.API_KEYS).toBeUndefined();
		expect(bindings.API_KEY_BOOTSTRAP).toBeUndefined();
		expect(bindings.ENVIRONMENT).toBe('test');
	});

	it('clears values a shell sets, and keeps the disposable test server', () => {
		const shell: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test' };
		for (const name of HOSTED_ENV_VARIABLES) shell[name] = `ambient-${name.toLowerCase()}`;
		shell.DATABASE_URL = 'postgres://ambient:secret@db.invalid:5432/ambient';
		shell.VIOLET_TEST_POSTGRES_URL = 'postgres://postgres@127.0.0.1:5432/postgres';

		const probe = `
			await import('./test/offline-env.test-support.ts');
			const names = ${JSON.stringify(HOSTED_ENV_VARIABLES)};
			console.log(JSON.stringify({
				left: names.filter((name) => process.env[name] !== undefined),
				testServer: process.env.VIOLET_TEST_POSTGRES_URL,
			}));
		`;
		const raw = execFileSync(
			process.execPath,
			['--import', 'tsx', '--input-type=module', '-e', probe],
			{ cwd: pkgRoot, encoding: 'utf8', env: shell },
		);
		expect(JSON.parse(raw.trim())).toEqual({
			left: [],
			testServer: 'postgres://postgres@127.0.0.1:5432/postgres',
		});
	});

	it('sets NODE_ENV to test even when the shell says production', () => {
		// Vitest keeps a NODE_ENV the shell already has, and the process-env adapter falls back to it.
		const probe = `
			await import('./test/offline-env.test-support.ts');
			const { getProcessEnvBindings } = await import('./src/env.ts');
			console.log(JSON.stringify({
				nodeEnv: process.env.NODE_ENV,
				environment: getProcessEnvBindings().ENVIRONMENT,
			}));
		`;
		const raw = execFileSync(
			process.execPath,
			['--import', 'tsx', '--input-type=module', '-e', probe],
			{ cwd: pkgRoot, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'production' } },
		);
		expect(JSON.parse(raw.trim())).toEqual({ nodeEnv: 'test', environment: 'test' });
	});

	it('covers every process variable src/ and scripts/ read', () => {
		const read = new Set<string>();
		const unrecognised: string[] = [];
		for (const file of [
			...sourceFiles(join(pkgRoot, 'src')),
			...sourceFiles(join(pkgRoot, 'scripts')),
		]) {
			const found = envReads(readFileSync(file, 'utf8'));
			for (const name of found.names) read.add(name);
			for (const access of found.unrecognised) {
				unrecognised.push(`${file.slice(pkgRoot.length + 1)}: ${access}`);
			}
		}
		expect(unrecognised).toEqual([]);
		const uncovered = [...read].filter(
			(name) => !KEPT.has(name) && !(HOSTED_ENV_VARIABLES as readonly string[]).includes(name),
		);
		expect(uncovered).toEqual([]);
		// The list holds nothing the service no longer reads.
		expect(HOSTED_ENV_VARIABLES.filter((name) => !read.has(name))).toEqual([]);
	});
});
