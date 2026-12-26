#!/usr/bin/env node
/**
 * What a pull request or merge group runs of the suites that moved to a daily run (#5962): the Loam
 * editor walk and the Botcore factory plugin's versions. `scripts/policy/moved-tests.json` holds
 * the paths; "What to test" in CONTRIBUTING.md holds the rules.
 *
 * LIGHT is `on` when the repository variable LIGHT_MERGE_TESTS_STEP_1 is `on` and the run is a pull
 * request or its merge group. Otherwise the answer is what it was before the move. When it is `on`:
 *   - the walk runs only when the change touches its unit;
 *   - the plugin runs on Linux, both versions. A change to the plugin also runs macOS, and runs
 *     Windows unless every plugin file it touches is listed in `notWindowsSensitive`. So a file
 *     nobody has listed runs Windows.
 * A change to a suite's workflow, to the scenarios it runs from outside its unit (`tests`), to
 * this script or to the policy runs that suite whole. So does a change whose files cannot be
 * listed. Any error exits 1: the job fails, and `ci-ok` with it.
 *
 *   node scripts/moved-tests.mjs walk       writes run=true|false to GITHUB_OUTPUT; TODAY is the
 *                                           answer of the gate the walk had. WALK_ONLY=true, from a
 *                                           release (full-set.yml), runs it whatever that says
 *   node scripts/moved-tests.mjs factory    writes matrix=<the versions as JSON>
 *
 * AFD_BASE and AFD_SCOPE name the change, as for scripts/affected.mjs.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASES, resolveScope } from './affected/scope.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const POLICY = JSON.parse(
	readFileSync(join(root, 'scripts/policy/moved-tests.json'), 'utf8')
);

/** The plugin's versions. Every merge runs the Linux ones; the reason is in CONTRIBUTING.md. */
export const VERSIONS = [
	{ os: 'ubuntu-latest', python: '3.12' },
	{ os: 'ubuntu-latest', python: '3.11' },
	{ os: 'macos-latest', python: '3.12' },
	{ os: 'windows-latest', python: '3.12' },
];

/** The first changed file under one of `paths` (a folder ends in `/`). */
const touched = (files, paths) =>
	files.find((file) =>
		paths.some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path))
	);

/** Whether the files are unknown: unknown is not unaffected. */
const unlisted = (scope) => scope.mode === 'all' && scope.files.length === 0;

/**
 * @param {{ light: boolean, today: boolean, scope: { mode: string, files: string[] } }} input
 * @returns {{ run: boolean, reason: string }}
 */
export function runsWalk({ light, today, scope }) {
	if (!today) return { run: false, reason: 'the change does not reach Loam' };
	if (!light) return { run: true, reason: 'the full set applies' };
	if (unlisted(scope)) return { run: true, reason: 'the changed files are unknown' };
	const file = touched(scope.files, [...POLICY.shared, ...POLICY.walk.unit]);
	return file
		? { run: true, reason: `${file} changed` }
		: { run: false, reason: 'the change is outside its unit; the daily run covers it' };
}

/**
 * @param {{ light: boolean, scope: { mode: string, files: string[] } }} input
 * @returns {{ versions: typeof VERSIONS, reason: string }}
 */
export function factoryVersions({ light, scope }) {
	if (!light) return { versions: VERSIONS, reason: 'the full set applies' };
	if (unlisted(scope)) return { versions: VERSIONS, reason: 'the changed files are unknown' };
	const { unit, workflow, tests, notWindowsSensitive } = POLICY.factory;
	const whole = touched(scope.files, [...POLICY.shared, workflow, ...tests]);
	if (whole) return { versions: VERSIONS, reason: `${whole} changed` };
	const own = scope.files.filter((file) => file.startsWith(unit));
	if (own.length === 0)
		return {
			versions: VERSIONS.filter(({ os }) => os === 'ubuntu-latest'),
			reason: 'the change is outside the plugin; the daily run covers macOS and Windows',
		};
	const sensitive = own.find((file) => !notWindowsSensitive.includes(file.slice(unit.length)));
	return sensitive
		? { versions: VERSIONS, reason: `${sensitive} changed` }
		: {
				versions: VERSIONS.filter(({ os }) => os !== 'windows-latest'),
				reason: 'every changed plugin file is listed as not Windows-sensitive',
			};
}

/** The change AFD_BASE and AFD_SCOPE name, in the repository at `at`. */
export const changeOf = (env, at = root) =>
	resolveScope({
		root: at,
		all: env.AFD_SCOPE === 'all',
		bases: env.AFD_BASE ? [env.AFD_BASE] : DEFAULT_BASES,
	});

export function main([suite], env, { write, log = console.log, scope = changeOf }) {
	if (!['walk', 'factory'].includes(suite)) throw new Error('name a suite: walk or factory');
	if (!['on', 'off'].includes(env.LIGHT)) throw new Error('LIGHT must be on or off');
	const light = env.LIGHT === 'on';
	// The change decides nothing with the switch off, so a run that needs no diff reads none.
	const changed = light ? scope(env) : { mode: 'all', files: [] };
	if (suite === 'factory') {
		const { versions, reason } = factoryVersions({ light, scope: changed });
		log(`${versions.map(({ os, python }) => `${os} ${python}`).join(', ')}: ${reason}`);
		write(`matrix=${JSON.stringify(versions)}`);
		return;
	}
	const only = env.WALK_ONLY === 'true';
	if (!only && !['true', 'false'].includes(env.TODAY))
		throw new Error('TODAY must be true or false');
	const { run, reason } = only
		? { run: true, reason: 'a release asked for it' }
		: runsWalk({ light, today: env.TODAY === 'true', scope: changed });
	log(`run=${run}: ${reason}`);
	write(`run=${run}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { GITHUB_OUTPUT: output } = process.env;
	main(process.argv.slice(2), process.env, {
		write: (line) => {
			if (output) appendFileSync(output, `${line}\n`);
		},
	});
}
