#!/usr/bin/env node
/**
 * Fails once an issue the Umbel store capability register names is closed (#4547).
 *
 * `endpoints/umbel/store/capabilities.json` lists each optional store capability and each in-tree
 * backend's answer. A "no" names the decision that makes it permanent or an open issue. An entry
 * with an issue is accepted only while that issue is open: once it closes, the backend has gained
 * the method (and the backends job's register test fails on its answer) or the "no" needs a
 * decision instead, so this check fails until the entry is changed. The register's shape and its
 * answers are held by the Rust tests named in its `$comment`; this script reads issue states only.
 *
 * It asks GitHub with `gh` (GH_TOKEN in CI) and fails when it cannot: an issue whose state it could
 * not read is never taken as open.
 *
 * Usage: node scripts/check-store-capabilities.mjs [--register <path>]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_REGISTER = 'endpoints/umbel/store/capabilities.json';

/** Each `{ capability, backend, issue }` the register's answers name. */
export function registerIssues(register) {
	const entries = [];
	for (const capability of register?.capabilities ?? []) {
		for (const [backend, answer] of Object.entries(capability?.answers ?? {})) {
			if (answer?.issue !== undefined)
				entries.push({ capability: capability.id, backend, issue: answer.issue });
		}
	}
	return entries;
}

/** `gh`'s answer for one issue: its state, `OPEN` or `CLOSED`. */
function ghIssueState(issue) {
	const out = execFileSync('gh', ['issue', 'view', String(issue), '--json', 'state'], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return JSON.parse(out).state;
}

/**
 * The problems with the register's issues, asking `issueState` for each issue once. An issue
 * number that is not a positive integer, a closed issue and one whose state cannot be read are
 * each a problem.
 */
export function check(register, issueState = ghIssueState) {
	const problems = [];
	const states = new Map();
	for (const { capability, backend, issue } of registerIssues(register)) {
		const where = `${capability} (${backend})`;
		if (!Number.isSafeInteger(issue) || issue <= 0) {
			problems.push(`${where}: "${issue}" is not an issue number`);
			continue;
		}
		if (!states.has(issue)) {
			try {
				states.set(issue, String(issueState(issue)).toUpperCase());
			} catch (error) {
				states.set(issue, { error: String(error?.message ?? error).split('\n')[0] });
			}
		}
		const state = states.get(issue);
		if (typeof state === 'object') {
			problems.push(
				`${where}: the state of #${issue} could not be read (${state.error}); sign in with gh or set GH_TOKEN`
			);
		} else if (state !== 'OPEN') {
			problems.push(
				`${where}: #${issue} is ${state.toLowerCase()}, so its "no" is no longer accepted: answer supports: true if the backend gained the method, or name the decision that makes the "no" permanent`
			);
		}
	}
	return { problems, issues: states.size };
}

export function run(
	argv,
	{ issueState = ghIssueState, log = console.log, error = console.error } = {}
) {
	let path = DEFAULT_REGISTER;
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--register' && argv[i + 1]) {
			path = argv[i + 1];
			i += 1;
		} else {
			error(`check-store-capabilities: unknown argument ${argv[i]}`);
			return 2;
		}
	}
	let register;
	try {
		register = JSON.parse(readFileSync(resolve(root, path), 'utf8'));
	} catch (cause) {
		error(`check-store-capabilities: cannot read ${path}: ${cause.message}`);
		return 1;
	}
	const { problems, issues } = check(register, issueState);
	if (problems.length > 0) {
		for (const problem of problems) error(`${path}: ${problem}`);
		return 1;
	}
	log(`check-store-capabilities: ${issues} issue(s) named in ${path}, each open`);
	return 0;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exitCode = run(process.argv.slice(2));
}
