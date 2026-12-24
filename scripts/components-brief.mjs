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
 * `specimen brief`'s, such as `--detail full`; `--help` lists them.
 *
 * It needs `pnpm install` and nothing built: Specimen's CLI is JavaScript, and is built here (about
 * two seconds) when it is missing or older than its source.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markPath } from './components-brief-hook.mjs';
import { asksForHelp, fail, prepareCli, REPO_ROOT } from './specimen-cli.mjs';
import { CONSUMERS, LIBRARY, SPECIMEN_CLI } from './umbel-components.mjs';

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

/** `specimen brief`'s help, with the option this script adds. */
function help(cli) {
	const { status, stdout } = spawnSync(process.execPath, [cli, 'brief', '--help'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	if (status !== 0) return status ?? 1;
	const result = JSON.parse(stdout);
	result.data.usage = 'node scripts/components-brief.mjs [components...] [options]';
	result.data.options.unshift({
		flag: '--consumer',
		value: Object.keys(CONSUMERS.consumers).join('|'),
		description: "Leave out the library's rules this consumer replaces with its own.",
	});
	process.stdout.write(`${JSON.stringify(result)}\n`);
	return 0;
}

function main(argv) {
	const helping = asksForHelp(argv);
	const { args, error, suggestion } = helping ? {} : briefArguments(argv);
	if (error) return fail('INVALID_INPUT', error, suggestion);
	const unprepared = prepareCli(`, or read the records in ${LIBRARY}/pack/data instead`);
	if (unprepared !== undefined) return unprepared;
	const cli = join(REPO_ROOT, SPECIMEN_CLI);
	if (helping) return help(cli);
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
