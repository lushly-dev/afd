#!/usr/bin/env node
/**
 * External verify-record check for the software factory's hook-free machine push
 * (Loam OS M1 step 11, lushly-dev/afd#2923).
 *
 * The lane runs this from its clean checkout of the base branch (never the branch's copy)
 * with the verify-record output file copied out of the machine (`--record`), the slot
 * checkout (`--worktree`), and the exact git pre-push update line (`--updates` or stdin):
 *
 *   node scripts/verify-record-check.mjs \
 *     --record <path> --worktree <slot-path> --updates "<localRef> <localSha> <remoteRef> <remoteSha>"
 *
 * A schema 2 record, a rerun after main moved that carried suites from an earlier pass
 * (scripts/verify-carry.mjs), is accepted only with `--prior <path> --prior-head <commit>`, the
 * earlier pass's record the lane copied out of its own run and the head the host saw that run
 * pass on, which the record must name. The check reads what changed since that head in the slot
 * checkout (`git diff --name-only --no-renames -z <prior head> HEAD`), and this checkout's own
 * `carryRefusal` decides whether each carried suite was carried rightly, reading the workflow's
 * paths in the slot checkout and comparing `architecture.json` at `priorHead` and `HEAD` when it
 * moved.
 *
 * Prints JSON `{ accepted, reason }` to stdout; exits 0 when accepted, 3 when refused, and
 * 1 when the inputs cannot be read.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTrigger } from './affected/suites.mjs';
import { carryRefusal } from './verify-carry.mjs';
import { acceptRecord, currentIdentity, readRecord } from './verify-record.mjs';

export const REFUSED = 3;

export function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (
			flag === '--record' ||
			flag === '--worktree' ||
			flag === '--updates' ||
			flag === '--prior' ||
			flag === '--prior-head'
		) {
			const value = argv[i + 1];
			if (value === undefined) throw new Error(`missing value for ${flag}`);
			out[flag.slice(2)] = value;
			i += 1;
		} else {
			throw new Error(`unknown argument: ${flag}`);
		}
	}
	return out;
}

/** A workflow's pull-request trigger in `worktree`, or null when it has none or cannot be read. */
export function workflowTrigger(worktree, workflow, readText = readFileSync) {
	try {
		return readTrigger(readText(join(worktree, '.github/workflows', workflow), 'utf8'));
	} catch {
		return null;
	}
}

/** Reads `file` at `ref` from git, or null when missing or unreadable so carry checks fail closed. */
function readGitFile(runner, ref, file) {
	try {
		return runner(['show', `${ref}:${file}`]);
	} catch {
		return null;
	}
}

export function checkExternalRecord({
	recordPath,
	priorPath,
	priorHead,
	worktree,
	updates,
	git,
	read = readRecord,
	readTriggerOf = (workflow) => workflowTrigger(worktree, workflow),
	now = Date.now(),
}) {
	if (!recordPath) return { code: REFUSED, accepted: false, reason: 'no record path provided' };
	if (!worktree) return { code: REFUSED, accepted: false, reason: 'no worktree path provided' };
	const runner = git ?? ((args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }));
	let record;
	try {
		record = read(recordPath);
	} catch (error) {
		return {
			code: REFUSED,
			accepted: false,
			reason: `the verify record could not be parsed: ${error.message}`,
		};
	}
	let prior = null;
	let changedSincePrior = null;
	if (priorPath) {
		try {
			prior = read(priorPath);
		} catch (error) {
			return {
				code: REFUSED,
				accepted: false,
				reason: `the earlier pass's record could not be parsed: ${error.message}`,
			};
		}
		// The head the lane saw the earlier run pass on, never only the one its file names.
		if (!priorHead || prior?.head !== priorHead)
			return {
				code: REFUSED,
				accepted: false,
				reason: `the earlier pass's record names ${prior?.head}, not the head its run passed on (${priorHead})`,
			};
		if (/^[0-9a-f]{40}$/.test(priorHead))
			try {
				// NUL-separated, so a path git would quote is read as the file it names.
				changedSincePrior = runner(['diff', '--name-only', '--no-renames', '-z', priorHead, 'HEAD'])
					.split('\0')
					.filter(Boolean);
			} catch {}
	}
	const identity = currentIdentity(runner);
	const validPriorHead = typeof priorHead === 'string' && /^[0-9a-f]{40}$/.test(priorHead);
	const readFile = validPriorHead
		? (side, file) =>
				side === 'prior'
					? readGitFile(runner, priorHead, file)
					: side === 'current'
						? readGitFile(runner, 'HEAD', file)
						: null
		: undefined;
	const decision = acceptRecord({
		record,
		identity,
		updates: updates ?? '',
		prior,
		changedSincePrior,
		carryRefusal: (carried, moved) => carryRefusal(carried, moved, readTriggerOf, { readFile }),
		now,
	});
	return { code: decision.accepted ? 0 : REFUSED, ...decision };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const parsed = parseArgs(process.argv.slice(2));
		let updates = parsed.updates;
		if (updates === undefined) {
			try {
				updates = readFileSync(0, 'utf8');
			} catch {
				updates = '';
			}
		}
		const result = checkExternalRecord({
			recordPath: parsed.record,
			priorPath: parsed.prior,
			priorHead: parsed['prior-head'],
			worktree: parsed.worktree,
			updates,
		});
		console.log(JSON.stringify({ accepted: result.accepted, reason: result.reason }));
		process.exitCode = result.code;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
