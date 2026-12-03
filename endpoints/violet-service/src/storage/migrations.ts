import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../../migrations');

interface MigrationRow {
	filename: string;
}

export interface MigrationStatus {
	applied: string[];
	pending: string[];
	/** Applied in the database but missing from this checkout (newer code ran there). */
	unknown: string[];
}

/** Migration files in apply order. */
export async function listMigrationFiles(): Promise<string[]> {
	return (await readdir(migrationsDir))
		.filter((file) => file.endsWith('.sql'))
		.sort((a, b) => a.localeCompare(b));
}

/**
 * Describe a connection string's target without credentials, so operators can
 * confirm which Neon endpoint and database a migration will touch.
 */
export function describeConnectionTarget(connectionString: string): string {
	try {
		const url = new URL(connectionString);
		const database = url.pathname.replace(/^\//, '') || '(default database)';
		return `${url.hostname}${url.port ? `:${url.port}` : ''}/${database}`;
	} catch {
		return '(unparseable connection string)';
	}
}

/** Compare migration files with what the target database has applied. */
export function compareMigrations(files: string[], appliedInDb: string[]): MigrationStatus {
	const applied = new Set(appliedInDb);
	return {
		applied: files.filter((file) => applied.has(file)),
		pending: files.filter((file) => !applied.has(file)),
		unknown: appliedInDb.filter((file) => !files.includes(file)).sort(),
	};
}

/**
 * Read-only check of the target schema using an existing client. Creates
 * nothing, so it is safe to call from health checks and deploy gates.
 */
export async function getClientMigrationStatus(
	client: ReturnType<typeof createNeonPostgresClient>,
): Promise<MigrationStatus> {
	const files = await listMigrationFiles();
	const [table] = await client.query<{ name: string | null }>(
		"SELECT to_regclass('public.schema_migrations')::text AS name",
	);

	if (!table?.name) {
		return compareMigrations(files, []);
	}

	const rows = await client.query<MigrationRow>('SELECT filename FROM schema_migrations');
	return compareMigrations(
		files,
		rows.map((row) => row.filename),
	);
}

/**
 * Read-only check of the target schema. Creates nothing, so it is safe to run
 * against production before promoting a deployment.
 */
export async function getNeonMigrationStatus(connectionString: string): Promise<MigrationStatus> {
	const client = createNeonPostgresClient(connectionString);

	try {
		return await getClientMigrationStatus(client);
	} finally {
		await client.close();
	}
}

export async function runNeonMigrations(connectionString: string): Promise<void> {
	const client = createNeonPostgresClient(connectionString);

	try {
		await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

		const files = await listMigrationFiles();

		for (const filename of files) {
			const applied = await client.query<MigrationRow>(
				'SELECT filename FROM schema_migrations WHERE filename = $1',
				[filename],
			);

			if (applied.length > 0) {
				continue;
			}

			const sql = await readFile(path.join(migrationsDir, filename), 'utf8');
			await client.transaction(async (tx) => {
				await tx.query(sql);
				await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
			});
		}
	} finally {
		await client.close();
	}
}
