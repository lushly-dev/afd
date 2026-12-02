import {
	describeConnectionTarget,
	getNeonMigrationStatus,
	runNeonMigrations,
} from '../src/storage/migrations.js';

const connectionString = process.env.VIOLET_NEON_DATABASE_URL || process.env.DATABASE_URL;
const checkOnly = process.argv.includes('--check');

if (!connectionString) {
	throw new Error('Set VIOLET_NEON_DATABASE_URL or DATABASE_URL before running migrations.');
}

// Print the target without credentials so the operator can confirm the branch.
console.log(`Target: ${describeConnectionTarget(connectionString)}`);

if (checkOnly) {
	const status = await getNeonMigrationStatus(connectionString);
	console.log(`Applied: ${status.applied.length ? status.applied.join(', ') : '(none)'}`);
	console.log(`Pending: ${status.pending.length ? status.pending.join(', ') : '(none)'}`);
	if (status.unknown.length) {
		console.log(`Applied but not in this checkout: ${status.unknown.join(', ')}`);
	}
	if (status.pending.length) {
		console.error(
			'Schema is behind this checkout. Run pnpm -F @lushly-dev/violet-api migrate against this target.',
		);
		process.exitCode = 1;
	} else {
		console.log('Schema is up to date with this checkout.');
	}
} else {
	await runNeonMigrations(connectionString);
	console.log('Neon migrations applied successfully.');
}
