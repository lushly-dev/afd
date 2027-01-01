#!/usr/bin/env node
/**
 * The pre-push hook: accept a current `pnpm verify` record for the pushed commit, or run the
 * `pre-push-checks` lefthook group in full (scripts/verify-record.mjs says when a record counts).
 * Git passes the refs being pushed on stdin; lefthook forwards them (`use_stdin`).
 *
 * A push that only updates the factory lane's own refs is accepted without either: a
 * `refs/factory/queue/*` push hands a branch to the lane, which validates that head and pushes the
 * branch itself under its own record, and `refs/factory/hosts/*` holds a host's record, not code.
 * A push that only deletes remote refs (every line's local SHA is all zeros) sends no commit and
 * is accepted without either (#4819).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execTool } from './release/exec-tool.mjs';
import { acceptRecord, currentIdentity, readRecord, recordPath } from './verify-record.mjs';
import { localTimeoutRun, retryFiles } from './verify-timeouts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FACTORY_REF = /^refs\/factory\/(queue|hosts)\/./;
const ZERO_SHA = /^0{40}(?:0{24})?$/;

/** Whether every ref in git's pre-push input is a factory lane ref (and there is at least one). */
export function onlyFactoryRefs(updates) {
	const remoteRefs = updates
		.split('\n')
		.map((line) => line.trim().split(/\s+/))
		.filter((fields) => fields.length === 4)
		.map((fields) => fields[2]);
	return remoteRefs.length > 0 && remoteRefs.every((ref) => FACTORY_REF.test(ref));
}

/** Whether every non-empty line in git's pre-push input is a ref deletion (and there is at least one). */
export function onlyDeletions(updates) {
	const lines = updates
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return false;
	return lines.every((line) => {
		const fields = line.split(/\s+/);
		return fields.length === 4 && ZERO_SHA.test(fields[1]);
	});
}

/** The decision, without running anything: `{ accepted, reason }`. */
export function decide({ updates, git, read = readRecord, now = Date.now() }) {
	if (onlyFactoryRefs(updates))
		return {
			accepted: true,
			reason: 'only the factory lane refs; the lane validates its branches',
		};
	if (onlyDeletions(updates))
		return {
			accepted: true,
			reason: 'only ref deletions; no commit is pushed',
		};
	try {
		const identity = currentIdentity(git);
		return acceptRecord({ record: read(recordPath(git, root)), identity, updates, now });
	} catch (error) {
		return { accepted: false, reason: `the verify record could not be read: ${error.message}` };
	}
}

/**
 * Strip Git's hook environment (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE`, etc.) before
 * starting suites: a test that runs `git init` or `git config` in a temporary directory without
 * clearing those variables would otherwise write to AFD's own repository (#2257).
 */
export function cleanHookEnvironment(environment = process.env) {
	return Object.fromEntries(
		Object.entries(environment).filter(([name]) => !/^(git_|AFD_TIMEOUT_RUN$)/i.test(name))
	);
}

/** Run the `pre-push-checks` lefthook group without Git's hook environment. */
export function runPrePushChecks({
	cwd = root,
	env = process.env,
	lefthook = join(root, 'node_modules/.bin/lefthook'),
	stdio = 'inherit',
} = {}) {
	const clean = cleanHookEnvironment(env);
	const run = cwd === root ? localTimeoutRun(clean) : null;
	try {
		execTool(lefthook, ['run', 'pre-push-checks'], { cwd, env: run?.env ?? clean, stdio });
		if (run) return retryFiles(run.files(), undefined, { env: clean });
	} finally {
		run?.close();
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
	let updates = '';
	try {
		updates = readFileSync(0, 'utf8');
	} catch {}
	const { accepted, reason } = decide({ updates, git });
	if (accepted) {
		console.log(`pre-push: ${reason}; nothing to run here`);
	} else {
		console.log(`pre-push: running the checks (${reason})`);
		try {
			await runPrePushChecks();
		} catch (error) {
			if (!error.status) console.error(`pre-push: ${error.message}`);
			process.exitCode = error.status || 1;
		}
	}
}
