/**
 * `pnpm -F @lushly-dev/violet-api migrate [--check]`: applies `migrations/` to
 * VIOLET_NEON_DATABASE_URL (else DATABASE_URL), or with `--check` reports what is pending
 * without writing. The command itself is scripts/migrate-command.ts, which the tests call.
 */
import { runMigrateCommand } from './migrate-command.js';

process.exitCode = await runMigrateCommand({ env: process.env, argv: process.argv.slice(2) });
