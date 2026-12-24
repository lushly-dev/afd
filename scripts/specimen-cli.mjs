/**
 * This checkout's Specimen CLI, for the scripts agents run before anything is built. It is JavaScript,
 * so it needs only `pnpm install`, and is built here (about two seconds) when missing or stale.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnTool } from './release/exec-tool.mjs';
import { SPECIMEN_CLI } from './umbel-components.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** What the CLI is built from. */
const SOURCES = [
	'packages/core/src',
	'packages/server/src',
	'foundations/specimen/src',
	'integrations/specimen-afd/src',
	'endpoints/specimen-cli/src',
];

/** Whether the built CLI is missing or older than a source file. */
export function needsBuild(root) {
	const built = statSync(join(root, SPECIMEN_CLI), { throwIfNoEntry: false })?.mtimeMs;
	if (built === undefined) return true;
	if (SOURCES.some((source) => !existsSync(join(root, dirname(source), 'dist')))) return true;
	return SOURCES.some((source) =>
		readdirSync(join(root, source), { recursive: true, withFileTypes: true }).some(
			(entry) =>
				entry.isFile() &&
				!entry.name.endsWith('.test.ts') &&
				statSync(join(entry.parentPath, entry.name)).mtimeMs > built
		)
	);
}

/** Whether the arguments ask for help. The CLI answers that, about its own command. */
export const asksForHelp = (args) => args.some((arg) => arg === '--help' || arg === '-h');

/** Print a failed CommandResult, the one JSON value stdout holds, and return its exit code. */
export function fail(code, message, suggestion) {
	process.stdout.write(
		`${JSON.stringify({ success: false, error: { code, message, suggestion } })}\n`
	);
	return 1;
}

/** Build workspace packages and what they need; what the build printed when it fails. */
export function buildPackages(names) {
	const build = spawnTool(
		'pnpm',
		[...names.flatMap((name) => ['-F', `${name}...`]), '--workspace-concurrency=2', 'build'],
		// Its output is not the answer: stdout holds one JSON value.
		{ cwd: REPO_ROOT, encoding: 'utf8' }
	);
	if (build.status === 0) return undefined;
	process.stderr.write(`${build.stdout ?? ''}${build.stderr ?? ''}`);
	return build.error?.message ?? 'its output is on stderr';
}

/** Build the CLI when it needs it; the exit code of a printed failure when it cannot run. */
export function prepareCli(instead) {
	if (!existsSync(join(REPO_ROOT, 'node_modules')))
		return fail(
			'DEPENDENCIES_MISSING',
			"This checkout has no node_modules, so Specimen's CLI cannot run.",
			'Run pnpm install --frozen-lockfile in the repository root, then this command again.'
		);
	const failed = needsBuild(REPO_ROOT) ? buildPackages(['@lushly-dev/specimen-cli']) : undefined;
	return failed === undefined
		? undefined
		: fail(
				'BUILD_FAILED',
				`Specimen's CLI could not be built: ${failed}`,
				`Fix what stderr reports${instead}.`
			);
}
