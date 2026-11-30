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
 * Prints JSON `{ accepted, reason }` to stdout; exits 0 when accepted, 3 when refused, and
 * 1 when the inputs cannot be read.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptRecord, currentIdentity, readRecord } from './verify-record.mjs';

export const REFUSED = 3;

export function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === '--record' || flag === '--worktree' || flag === '--updates') {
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

export function checkExternalRecord({
	recordPath,
	worktree,
	updates,
	git,
	read = readRecord,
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
	const identity = currentIdentity(runner);
	const decision = acceptRecord({ record, identity, updates: updates ?? '', now });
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
