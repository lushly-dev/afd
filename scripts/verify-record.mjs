/**
 * A record that `pnpm verify` passed on one exact commit, and the rule pre-push accepts it by.
 *
 * `pnpm verify` runs `pnpm check`, which runs every pre-push command and more, then the local
 * suites of each triggered workflow. When it passes in full on a clean checkout, against the
 * default base, it writes this record into the worktree's own git directory, where it cannot be
 * committed. Pre-push (scripts/pre-push.mjs) skips its own commands only when every pushed ref is
 * that commit, its tree and merge base are unchanged, the checkout is still clean and the record
 * is under a day old. Anything else runs pre-push in full. The software factory's merge lane
 * validates each branch this way and then pushes it without running the checks twice.
 *
 * `pnpm branch:squash` folds a branch into one commit with the same tree on the same base, and
 * carries the record to that commit (`carryRecord`), since what verify ran on is unchanged.
 *
 * A step that passed only on the one retry `--retry-failed` gives it keeps `retried: 'passed'` on
 * its result, so a flaky pass is never recorded as a plain one (lushly-dev/afd#3313); pre-push
 * still accepts it, since verify passed, and names the step in its reason.
 *
 * A software factory lane's rerun after main moved (`--carry-from`, scripts/verify-carry.mjs) that
 * carried suites from an earlier pass writes a schema 2 record (`PARTIAL_SCHEMA`): its `carried`
 * steps, the `moved` files and the `priorHead` that passed. Pre-push never accepts one, and an
 * `acceptRecord` older than this rule refuses it for its schema. The lane's verify-record check
 * accepts it only with the earlier pass's record (`prior`), a full schema 1 pass of `priorHead`
 * under a day old in which every carried step passed, when every file that differs between
 * `priorHead` and the pushed commit is in `moved` and main's own `carryRefusal` finds each
 * carried suite unreached by them (lushly-dev/afd#4789).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DEFAULT_BASES } from './affected/scope.mjs';
import { cleanCheckout } from './affected/worktrees.mjs';

export const SCHEMA = 1;
export const PARTIAL_SCHEMA = 2;
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CHECK = 'check (ci.yml)';
const ZERO = /^0+$/;

/**
 * Where this worktree keeps its record: inside its git directory, never in the tree.
 *
 * Git answers `--git-path` relative to the checkout `git` runs in (`.git/...` in a primary clone),
 * so ask for an absolute path: resolving a relative answer against `root` would read this
 * checkout's record for a `git` that runs in another one (#2659).
 */
export function recordPath(git, root) {
	return resolve(
		root,
		git(['rev-parse', '--path-format=absolute', '--git-path', 'afd-verify-record.json']).trim()
	);
}

/** The commit, tree, merge base with the default base, and whether the checkout is clean. */
export function currentIdentity(git) {
	let base = null;
	for (const ref of DEFAULT_BASES)
		try {
			base = git(['merge-base', ref, 'HEAD']).trim();
			break;
		} catch {}
	return {
		head: git(['rev-parse', 'HEAD']).trim(),
		tree: git(['rev-parse', 'HEAD^{tree}']).trim(),
		base,
		clean: cleanCheckout(git),
	};
}

/** The record for a passing run, or why none may be written. */
export function buildRecord({
	before,
	after,
	results,
	scope,
	defaultBase,
	carry = null,
	now = Date.now(),
}) {
	if (!defaultBase) return { reason: 'verify ran against a base other than the default' };
	if (!before.clean) return { reason: 'the checkout had uncommitted changes when verify started' };
	if (!after.clean || after.head !== before.head || after.tree !== before.tree)
		return { reason: 'the checkout changed while verify ran' };
	if (!before.base) return { reason: 'there is no default base to bind the record to' };
	if (!results.some((result) => result.name === CHECK))
		return { reason: 'verify skipped pnpm check' };
	if (results.some((result) => !result.ok)) return { reason: 'a verify step failed' };
	const partial = carry && carry.carried.length > 0;
	return {
		record: {
			schema: partial ? PARTIAL_SCHEMA : SCHEMA,
			head: before.head,
			tree: before.tree,
			base: before.base,
			scope,
			results: results.map(({ name, ok, retried, timeouts }) => ({
				name,
				ok,
				...(retried === 'passed' ? { retried } : {}),
				...(timeouts ? { timeouts } : {}),
			})),
			...(partial
				? {
						priorHead: carry.priorHead,
						moved: [...carry.moved].sort(),
						carried: carry.carried.map(({ name, workflow }) => ({ name, workflow })),
					}
				: {}),
			finishedAt: new Date(now).toISOString(),
		},
	};
}

/**
 * The record for `from` restated for `to`, a commit `pnpm branch:squash` made with the same tree
 * and the same merge base with the default base: verify's results are that tree's against that
 * base, so they hold for it, and its age is kept. Null unless the record is `from`'s own, of this
 * schema, and both checkouts are clean. `carriedFrom` names the commit verify ran on.
 */
export function carryRecord(record, { from, to }) {
	if (!record || record.schema !== SCHEMA || !from.clean || !to.clean) return null;
	if (record.head !== from.head || record.tree !== from.tree || record.base !== from.base)
		return null;
	if (to.tree !== from.tree || !to.base || to.base !== from.base) return null;
	return { ...record, head: to.head, carriedFrom: record.carriedFrom ?? from.head };
}

export function writeRecord(path, record) {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(record, null, '\t')}\n`);
	renameSync(temporary, path);
}

export function readRecord(path) {
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, 'utf8'));
}

const isPlainObject = (value) =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const isValidResults = (results) =>
	Array.isArray(results) &&
	results.every(
		(result) =>
			isPlainObject(result) && typeof result.name === 'string' && typeof result.ok === 'boolean'
	);

/**
 * Whether pre-push may accept the record for this push.
 * @param {string} updates git's pre-push input: `<local ref> <local sha> <remote ref> <remote sha>` lines
 * @param prior for a schema 2 record, the record of the pass it carries steps from
 * @param changedSincePrior every file that differs between `prior.head` and the pushed commit
 * @param carryRefusal main's own rule (scripts/verify-carry.mjs), given the carried steps and the moved files
 */
export function acceptRecord({
	record,
	identity,
	updates,
	prior = null,
	changedSincePrior = null,
	carryRefusal = null,
	now = Date.now(),
	maxAgeMs = MAX_AGE_MS,
}) {
	const reject = (reason) => ({ accepted: false, reason });
	const pushed = updates
		.split('\n')
		.map((line) => line.trim().split(/\s+/))
		.filter((fields) => fields.length === 4);
	if (pushed.length === 0) return reject('git named no ref being pushed');
	for (const [localRef, sha] of pushed) {
		if (ZERO.test(sha)) continue; // a deletion pushes no commit
		if (sha !== identity.head) return reject(`${localRef} is not the checked-out commit`);
	}
	if (!record) return reject('no verify record');
	if (!isPlainObject(record)) return reject('the verify record is malformed');
	const partial = record.schema === PARTIAL_SCHEMA;
	if (record.schema !== SCHEMA && !partial) return reject('the verify record has another schema');
	if (record.head !== identity.head) return reject('the verify record is for another commit');
	if (record.tree !== identity.tree) return reject('the verify record is for another tree');
	if (!identity.clean) return reject('the checkout has uncommitted changes');
	if (!identity.base || record.base !== identity.base)
		return reject('the merge base with origin/main moved since verify');
	const age = typeof record.finishedAt === 'string' ? now - Date.parse(record.finishedAt) : NaN;
	if (!(age >= 0 && age <= maxAgeMs)) return reject('the verify record is over a day old');
	if (!isValidResults(record.results)) return reject('the verify record has malformed results');
	if (!record.results.some((result) => result.name === CHECK && result.ok))
		return reject('the verify record does not cover pnpm check');
	if (record.results.some((result) => !result.ok)) return reject('the verify record has a failure');
	let carriedNote = '';
	if (partial) {
		const refused = refuseCarried({
			record,
			prior,
			changedSincePrior,
			carryRefusal,
			now,
			maxAgeMs,
		});
		if (refused) return reject(refused);
		carriedNote = `, carrying ${record.carried.length} step${record.carried.length === 1 ? '' : 's'} from its pass on ${prior.head}`;
	} else if (record.carried !== undefined)
		return reject('the verify record carries steps without the schema that says so');
	const retried = record.results.filter((result) => result.retried === 'passed');
	const flaky = retried.length
		? `; ${retried.map((result) => result.name).join(', ')} passed only on ${retried.length > 1 ? 'their retries' : 'its retry'}`
		: '';
	return {
		accepted: true,
		reason: `pnpm verify passed on ${record.head} at ${record.finishedAt}${carriedNote}${flaky}`,
	};
}

/** Why a schema 2 record's carried steps may not stand on `prior`, or null when they may. */
function refuseCarried({ record, prior, changedSincePrior, carryRefusal, now, maxAgeMs }) {
	const carried = record.carried;
	if (!Array.isArray(carried) || carried.length === 0)
		return 'the partial verify record carries no step';
	if (
		!Array.isArray(record.moved) ||
		!record.moved.every((file) => typeof file === 'string') ||
		typeof record.priorHead !== 'string'
	)
		return 'the partial verify record names no earlier pass or moved files';
	if (!prior) return 'the verify record carries steps from an earlier pass, and none was given';
	if (!isPlainObject(prior) || prior.schema !== SCHEMA)
		return 'the earlier pass is not a full verify record';
	if (prior.carried !== undefined)
		return 'the earlier pass carries steps without the schema that says so';
	if (prior.head !== record.priorHead) return 'the earlier pass is for another commit';
	const priorAge = typeof prior.finishedAt === 'string' ? now - Date.parse(prior.finishedAt) : NaN;
	if (!(priorAge >= 0 && priorAge <= maxAgeMs)) return 'the earlier pass is over a day old';
	if (!isValidResults(prior.results)) return 'the earlier pass has malformed results';
	if (!prior.results.some((result) => result.name === CHECK && result.ok))
		return 'the earlier pass does not cover pnpm check';
	if (prior.results.some((result) => !result.ok)) return 'the earlier pass has a failure';
	for (const step of carried) {
		if (!isPlainObject(step) || typeof step.name !== 'string')
			return 'the partial verify record has a malformed carried step';
		const { name } = step;
		if (record.results.some((result) => result.name === name))
			return `${name} is both run and carried`;
		if (!prior.results.some((result) => result.name === name && result.ok))
			return `${name} is carried but did not pass in the earlier pass`;
	}
	if (!Array.isArray(changedSincePrior))
		return 'what changed since the earlier pass could not be read';
	const moved = new Set(record.moved);
	const unnamed = changedSincePrior.find((file) => !moved.has(file));
	if (unnamed !== undefined)
		return `${unnamed} changed since the earlier pass, and the record does not name it`;
	if (typeof carryRefusal !== 'function') return 'no carry rule was given to check the record';
	return carryRefusal(carried, record.moved);
}
