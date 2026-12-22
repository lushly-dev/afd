#!/usr/bin/env node
/**
 * Brief on the `violet-*` components a page uses, before writing markup with them. It runs
 * `specimen brief` on violet-elements' pack in this checkout and prints its CommandResult.
 *
 *   node scripts/components-brief.mjs button text-field     these components, full tags or short names
 *   node scripts/components-brief.mjs --file src/page.ts    the ones a file uses already
 *   node scripts/components-brief.mjs                       every component, with its summary
 *
 * `--consumer loam` leaves out the library's rules Loam replaces with its own. Every other option is
 * `specimen brief`'s, such as `--detail full` (endpoints/specimen-cli/README.md).
 *
 * It needs `pnpm install` and nothing built: Specimen's CLI is JavaScript, and is built here (about
 * two seconds) when it is missing or older than its source.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markPath } from './components-brief-hook.mjs';
import { CONSUMERS, LIBRARY, SPECIMEN_CLI } from './umbel-components.mjs';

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

/** `specimen brief`'s arguments: `--consumer` becomes the rules that consumer leaves out. */
export function briefArguments(args) {
	const rest = [];
	const own = [];
	let consumer;
	for (let index = 0; index < args.length; index++) {
		const [name, inline] = args[index].split(/=(.*)/s, 2);
		if (name === '--consumer') consumer = inline ?? args[++index] ?? '';
		// The CLI takes this option once, so the caller's rules join the consumer's.
		else if (name === '--exclude-rules') own.push(inline ?? args[++index] ?? '');
		else rest.push(args[index]);
	}
	if (consumer !== undefined && !Object.hasOwn(CONSUMERS.consumers, consumer))
		return {
			error: `No consumer ${consumer || '(none given)'}`,
			suggestion: `Use --consumer ${Object.keys(CONSUMERS.consumers).join(' or --consumer ')}, or leave it out.`,
		};
	const excluded = [
		...(consumer === undefined ? [] : CONSUMERS.consumers[consumer].exclude_rules),
		...own,
	];
	return {
		args: [
			...(rest.some((arg) => /^--packs(?:=|$)/.test(arg))
				? []
				: ['--packs', join(REPO_ROOT, LIBRARY)]),
			...(excluded.length ? ['--exclude-rules', excluded.join(',')] : []),
			...rest,
		],
	};
}

function fail(code, message, suggestion) {
	process.stdout.write(
		`${JSON.stringify({ success: false, error: { code, message, suggestion } })}\n`
	);
	return 1;
}

function main(argv) {
	const { args, error, suggestion } = briefArguments(argv);
	if (error) return fail('INVALID_INPUT', error, suggestion);
	if (!existsSync(join(REPO_ROOT, 'node_modules')))
		return fail(
			'DEPENDENCIES_MISSING',
			'This checkout has no node_modules, so the brief cannot run.',
			'Run pnpm install --frozen-lockfile in the repository root, then this command again.'
		);
	if (needsBuild(REPO_ROOT)) {
		const filter = '@lushly-dev/specimen-cli...';
		const build = spawnSync(
			'pnpm',
			['-F', filter, '--workspace-concurrency=2', 'build'],
			// Its output is not the answer: stdout holds one JSON value.
			{ cwd: REPO_ROOT, encoding: 'utf8', shell: process.platform === 'win32' }
		);
		if (build.status !== 0) {
			process.stderr.write(`${build.stdout ?? ''}${build.stderr ?? ''}`);
			return fail(
				'BUILD_FAILED',
				`Specimen's CLI could not be built: ${build.error?.message ?? 'its output is on stderr'}`,
				`Fix what stderr reports, or read the records in ${LIBRARY}/pack/data instead.`
			);
		}
	}
	const cli = join(REPO_ROOT, SPECIMEN_CLI);
	const { status } = spawnSync(process.execPath, [cli, 'brief', ...args], { stdio: 'inherit' });
	// The markup hook asks once a session for a brief: this was it.
	const session = process.env.CLAUDE_CODE_SESSION_ID;
	if (status === 0 && session) {
		try {
			mkdirSync(dirname(markPath(session)), { recursive: true });
			writeFileSync(markPath(session), `briefed ${new Date().toISOString()}\n`);
		} catch {
			// Without the mark, the hook asks once more.
		}
	}
	return status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	process.exitCode = main(process.argv.slice(2));
