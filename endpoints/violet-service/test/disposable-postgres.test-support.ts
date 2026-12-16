/**
 * Disposable databases for the #5322 database legs. Each case creates its own database on the
 * server `VIOLET_TEST_NEON_DATABASE_URL` names (set directly, or by test/neon-local.test-support.ts
 * from `VIOLET_TEST_POSTGRES_URL` with `VIOLET_NEON_LOCAL_PROXY=1`) and drops it afterwards, even
 * when the case fails. Nothing here reads `DATABASE_URL` or `VIOLET_NEON_DATABASE_URL`: a case
 * targets only the database it made. Names are a fixed prefix, the process id and a counter.
 * Dropping first closes the service's pooled connections (`resetDatabase()`), so no open client
 * is cut off by the drop.
 */
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { resetDatabase } from '../src/middleware/context.js';

export const baseTestNeonUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;

if (process.env.VIOLET_TEST_POSTGRES === 'required' && !baseTestNeonUrl) {
	throw new Error(
		'VIOLET_TEST_POSTGRES=required needs VIOLET_TEST_NEON_DATABASE_URL (or VIOLET_NEON_LOCAL_PROXY=1 with VIOLET_TEST_POSTGRES_URL)',
	);
}

const DISPOSABLE_NAME = /^violet_5322_[a-z0-9_]+$/;
let sequence = 0;

/** The test server's URL with its database replaced by `database`. */
export function withDatabaseName(connectionString: string, database: string): string {
	const url = new URL(connectionString);
	url.pathname = `/${database}`;
	return url.toString();
}

async function onServer(sql: string): Promise<void> {
	const admin = createNeonPostgresClient(baseTestNeonUrl as string);
	try {
		await admin.query(sql);
	} finally {
		await admin.close();
	}
}

/** Create a database for one case; `drop` removes it. */
export async function createDisposableDatabase(
	label: string,
): Promise<{ name: string; url: string; drop: () => Promise<void> }> {
	if (!baseTestNeonUrl) throw new Error('No disposable Postgres server is configured');
	sequence += 1;
	const name = `violet_5322_${label}_${process.pid}_${sequence}`;
	if (!DISPOSABLE_NAME.test(name)) throw new Error(`Not a disposable database name: ${name}`);
	await onServer(`CREATE DATABASE ${name}`);
	return {
		name,
		url: withDatabaseName(baseTestNeonUrl, name),
		drop: async () => {
			try {
				await resetDatabase();
			} finally {
				await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			}
		},
	};
}

/** Run `fn` against a fresh database, and drop it whether `fn` passes or fails. */
export async function withDisposableDatabase(
	label: string,
	fn: (url: string) => Promise<void>,
): Promise<void> {
	const database = await createDisposableDatabase(label);
	try {
		await fn(database.url);
	} finally {
		await database.drop();
	}
}

/** Whether a database of that name exists on the test server. */
export async function databaseExists(name: string): Promise<boolean> {
	const admin = createNeonPostgresClient(baseTestNeonUrl as string);
	try {
		const rows = await admin.query<{ exists: boolean }>(
			'SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
			[name],
		);
		return rows[0]?.exists === true;
	} finally {
		await admin.close();
	}
}
