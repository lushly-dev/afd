/**
 * Offline isolation for the unit suite (#5322). The service reads its deployment configuration
 * from process.env (`getProcessEnvBindings` in src/env.ts, the webhook private-address switch and
 * the operator scripts), so a value left in a developer's shell, such as a real `DATABASE_URL`,
 * would otherwise reach a test that builds bindings from the process. This setup file clears
 * every such variable before each test file loads, so a test sees only what it sets itself.
 *
 * The test-only variables (`VIOLET_TEST_*`, `VIOLET_NEON_LOCAL_PROXY`) are kept: they name the
 * disposable Postgres server the database legs create and drop their own databases on.
 * `NODE_ENV` is set to `test`: Vitest keeps a value the shell already has, and the process-env
 * adapter falls back to it. test/offline-env.test.ts fails when src/ or scripts/ start reading
 * a variable this file does not handle.
 */

/** Every process variable the service, its scripts or its webhook policy read. */
export const HOSTED_ENV_VARIABLES = [
	'ENVIRONMENT',
	'VERCEL_ENV',
	'DATABASE_URL',
	'VIOLET_NEON_DATABASE_URL',
	'VIOLET_API_KEYS_JSON',
	'ALLOW_DEV_API_KEY',
	'VIOLET_CORS_ORIGINS',
	'VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT',
	'VIOLET_API_URL',
	'VIOLET_WEBHOOK_ALLOW_PRIVATE',
	'VIOLET_SMOKE_BASE_URL',
	'VIOLET_SMOKE_API_KEY',
	'VIOLET_SMOKE_LIMITED_KEY',
] as const;

for (const name of HOSTED_ENV_VARIABLES) {
	delete process.env[name];
}
process.env.NODE_ENV = 'test';
