/**
 * `pnpm migrate` and `pnpm migrate:check` touch only the database they name (#5322). Every case
 * gives the command an explicit environment, never the process's, and the database cases run on
 * a target and a decoy database made for the case and dropped after it.
 */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { describe, expect, it } from 'vitest';
import { describeFailure, runMigrateCommand } from '../scripts/migrate-command.js';
import { listMigrationFiles } from '../src/storage/migrations.js';
import {
	baseTestNeonUrl,
	createDisposableDatabase,
	databaseExists,
	withDisposableDatabase,
} from './disposable-postgres.test-support.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function migrate(env: Record<string, string | undefined>, ...argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runMigrateCommand({
		env,
		argv,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out, err };
}

async function appliedIn(url: string): Promise<string[] | null> {
	const client = createNeonPostgresClient(url);
	try {
		const [table] = await client.query<{ name: string | null }>(
			"SELECT to_regclass('public.schema_migrations')::text AS name",
		);
		if (!table?.name) return null;
		const rows = await client.query<{ filename: string }>(
			'SELECT filename FROM schema_migrations ORDER BY filename',
		);
		return rows.map((row) => row.filename);
	} finally {
		await client.close();
	}
}

/** A password no output may hold. */
const SENTINEL = 'sentinel-pw-5322';

/** Run scripts/migrate.ts as `pnpm migrate` does, with only the given environment. */
function runScript(env: NodeJS.ProcessEnv, ...argv: string[]) {
	try {
		const stdout = execFileSync(
			process.execPath,
			['--import', 'tsx', 'scripts/migrate.ts', ...argv],
			{
				cwd: pkgRoot,
				encoding: 'utf8',
				env: { PATH: process.env.PATH, ...env },
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		return { status: 0, stdout, stderr: '' };
	} catch (error) {
		const failed = error as { status: number; stdout: string; stderr: string };
		return { status: failed.status, stdout: failed.stdout, stderr: failed.stderr };
	}
}

/** What the command must never print: the URL's `user:password` pair, when it has a password. */
function credentialsOf(url: string): string[] {
	const { username, password } = new URL(url);
	return password ? [`${username}:${password}`] : [];
}

// Spawning tsx can take several seconds on a loaded machine.
describe('migrate command without a target', { timeout: 30_000 }, () => {
	it('refuses before connecting anywhere', async () => {
		const result = await migrate({});
		expect(result.code).toBe(1);
		expect(result.out).toEqual([]);
		expect(result.err).toEqual([
			'Set VIOLET_NEON_DATABASE_URL or DATABASE_URL before running migrations.',
		]);
	});

	it('exits 1 from the package script with the same message', () => {
		const result = runScript({}, '--check');
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('Set VIOLET_NEON_DATABASE_URL or DATABASE_URL');
	});
});

describe('migrate command with a malformed target', { timeout: 30_000 }, () => {
	// The port is out of range, so the URL is refused before any connection is tried.
	const malformed = `postgres://operator:${SENTINEL}@db.invalid:99999/violet`;

	it('fails with exit code 1 and never prints the password', async () => {
		for (const argv of [[], ['--check']]) {
			const result = await migrate({ DATABASE_URL: malformed }, ...argv);
			expect(result.code).toBe(1);
			expect(result.out).toEqual(['Target: (unparseable connection string)']);
			expect(result.err).toHaveLength(1);
			expect(result.err[0]).toMatch(
				/^Migration (check )?failed on \(unparseable connection string\): /,
			);
			expect([...result.out, ...result.err].join('\n')).not.toContain(SENTINEL);
		}
	});

	it('still exits 1 with its reason when the password holds a stray %', async () => {
		const stray = `postgres://operator:${SENTINEL}%zz@db.invalid:99999/violet`;
		const result = await migrate({ DATABASE_URL: stray });
		expect(result.code).toBe(1);
		expect(result.err[0]).toMatch(/^Migration failed on \(unparseable connection string\): \S/);
		expect([...result.out, ...result.err].join('\n')).not.toContain(SENTINEL);
	});

	it('names a reason when the server refuses the connection', async () => {
		// The Neon driver dials the host's WebSocket endpoint and drops the port, so this reaches
		// loopback port 443 (or, under VIOLET_NEON_LOCAL_PROXY, the in-process proxy, which refuses
		// it). Either way the attempt fails on this machine.
		const refused = `postgres://operator:${SENTINEL}@127.0.0.1:1/violet`;
		const result = await migrate({ DATABASE_URL: refused }, '--check');
		expect(result.code).toBe(1);
		expect(result.out).toEqual(['Target: 127.0.0.1:1/violet']);
		expect(result.err[0]).toMatch(/^Migration check failed on 127\.0\.0\.1:1\/violet: \S/);
		expect([...result.out, ...result.err].join('\n')).not.toContain(SENTINEL);
	});

	it('reads the cause inside an empty error event, without its credentials', () => {
		const url = `postgres://operator:${SENTINEL}@db.invalid/violet`;
		const event = Object.assign(new Event('error'), {
			message: '',
			error: Object.assign(new TypeError(`connect failed for ${url}`), { code: 'ECONNREFUSED' }),
		});
		const text = describeFailure(event, url);
		expect(text).toBe('ECONNREFUSED: connect failed for [redacted]');
	});

	it('keeps a thrown string as its reason, with the password taken out', () => {
		const url = `postgres://operator:${SENTINEL}@db.invalid/violet`;
		expect(describeFailure(`socket hang up (${SENTINEL})`, url)).toBe(
			'socket hang up ([redacted])',
		);
		expect(describeFailure(Object.assign(new RangeError(''), {}), url)).toBe('RangeError');
	});

	it('redacts the code, a raw @ in the password, and survives an error that throws', () => {
		const raw = `postgres://operator:${SENTINEL}@at@db.invalid/violet`;
		const coded = Object.assign(new Error(`bad login for ${SENTINEL}@at`), { code: SENTINEL });
		expect(describeFailure(coded, raw)).toBe('[redacted]: bad login for [redacted]');
		expect(describeFailure(new Error(`pw is ${SENTINEL}@at!`), raw)).toBe('pw is [redacted]!');
		const hostile = Object.defineProperty({}, 'message', {
			get() {
				throw new Error(`getter leaked ${raw}`);
			},
		});
		expect(describeFailure(hostile, raw)).toBe('unreadable failure');
		expect(describeFailure(Object.create(null), raw)).toBe('Error');
	});

	it('keeps the password out of the package script output too', () => {
		const result = runScript({ VIOLET_NEON_DATABASE_URL: malformed });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('Migration failed on (unparseable connection string)');
		expect(`${result.stdout}${result.stderr}`).not.toContain(SENTINEL);
	});
});

// Each case creates, migrates and drops databases, each connection authenticating anew.
describe.skipIf(!baseTestNeonUrl)(
	'migrate command on disposable databases',
	{ timeout: 60_000 },
	() => {
		it('checks read-only, then migrates only VIOLET_NEON_DATABASE_URL over DATABASE_URL', async () => {
			let names: string[] = [];
			await withDisposableDatabase('mig_target', async (targetUrl) => {
				await withDisposableDatabase('mig_decoy', async (decoyUrl) => {
					const target = { url: targetUrl, name: new URL(targetUrl).pathname.slice(1) };
					const decoy = { url: decoyUrl, name: new URL(decoyUrl).pathname.slice(1) };
					names = [target.name, decoy.name];
					await checkThenMigrate(target, decoy);
				});
			});
			for (const name of names) expect(await databaseExists(name)).toBe(false);
		});

		async function checkThenMigrate(
			target: { url: string; name: string },
			decoy: { url: string; name: string },
		): Promise<void> {
			const files = await listMigrationFiles();
			const env = { VIOLET_NEON_DATABASE_URL: target.url, DATABASE_URL: decoy.url };

			const before = await migrate(env, '--check');
			expect(before.code).toBe(1);
			expect(before.out[0]).toBe(`Target: ${new URL(target.url).host}/${target.name}`);
			for (const secret of credentialsOf(target.url)) {
				expect([...before.out, ...before.err].join('\n')).not.toContain(secret);
			}
			expect(before.out).toContain('Applied: (none)');
			expect(before.out).toContain(`Pending: ${files.join(', ')}`);
			expect(before.err[0]).toMatch(/^Schema is behind this checkout/);
			// --check creates nothing, not even the bookkeeping table.
			expect(await appliedIn(target.url)).toBeNull();

			const applied = await migrate(env);
			expect(applied.code).toBe(0);
			expect(applied.out.at(-1)).toBe('Neon migrations applied successfully.');
			expect(await appliedIn(target.url)).toEqual(files);
			expect(await appliedIn(decoy.url)).toBeNull();

			const after = await migrate(env, '--check');
			expect(after).toMatchObject({ code: 0, err: [] });
			expect(after.out).toContain('Pending: (none)');
			expect(after.out.at(-1)).toBe('Schema is up to date with this checkout.');

			// Running again applies nothing twice.
			expect((await migrate(env)).code).toBe(0);
			expect(await appliedIn(target.url)).toEqual(files);
			expect(await appliedIn(decoy.url)).toBeNull();
		}

		it('targets DATABASE_URL when it is the only one set, and names newer migrations', async () => {
			const target = await createDisposableDatabase('mig_fallback');
			try {
				const env = { DATABASE_URL: target.url };
				expect((await migrate(env)).code).toBe(0);

				const client = createNeonPostgresClient(target.url);
				try {
					await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [
						'9999_from_a_newer_checkout.sql',
					]);
				} finally {
					await client.close();
				}

				const check = await migrate(env, '--check');
				expect(check.code).toBe(0);
				expect(check.out[0]).toBe(`Target: ${new URL(target.url).host}/${target.name}`);
				expect(check.out).toContain(
					'Applied but not in this checkout: 9999_from_a_newer_checkout.sql',
				);
			} finally {
				await target.drop();
			}
		});
	},
);
