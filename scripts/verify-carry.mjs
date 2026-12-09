/**
 * What a software factory lane's rerun may carry from the branch's last full `pnpm verify` pass
 * when only main moved under it (lushly-dev/afd#4789).
 *
 * The lane validates a branch merged onto main. When main moves after that pass and its changes
 * reach the branch, the lane validates it again on the new main. It passes `--carry-from <head>`,
 * the commit that passed, and `--moved <files...>`, every file in which the new merged commit
 * differs from it (`git diff --name-only --no-renames <head> HEAD`). Verify then plans exactly
 * what it would plan without them and always runs `check (ci.yml)`. A planned suite whose
 * workflow's own `pull_request.paths` match no moved file is carried: its inputs are the files
 * those paths name, unchanged since the pass. That is the rule `pnpm verify` and CI already use
 * to skip a workflow whose paths a change misses. Each workflow's paths name the workflow file
 * itself and the `.github/actions/*` it uses.
 *
 * Nothing is carried when a moved file is one that the planning itself, or every suite, reads:
 * the scope's global inputs, the lockfile and toolchain pins, `.gitattributes`, the lanes in
 * architecture.json,
 * any `.github/` file outside a workflow or action, and the scripts verify runs from
 * (`carryBlocker`). `scripts/affected/suites.generated.mjs` is the exception. It is generated
 * from the workflows (`pnpm check:ci` keeps it in step, in `check`), so a suite whose definition
 * changed is one whose workflow file moved, and that suite runs again.
 *
 * The record of such a run is schema 2 (scripts/verify-record.mjs). Only the lane's
 * verify-record check accepts it, together with the record of the pass it carries from.
 * The check runs from main's own checkout and asks `carryRefusal` again whether each carried
 * suite was carried rightly, so the branch's copy of this file does not decide it alone.
 */
import { GLOBAL_FILES } from './affected/scope.mjs';
import { matchesFilters } from './affected/suites.mjs';

/** Moved files that leave nothing to carry, beyond the scope's GLOBAL_FILES. */
const BLOCKING_FILES = new Set([
	'pnpm-lock.yaml',
	'Cargo.lock',
	'architecture.json',
	'scripts/cargo-target.mjs',
	'scripts/rust-sweep.mjs',
	'scripts/sync-ci.mjs',
	'scripts/release/exec-tool.mjs',
	'scripts/release/tracks.mjs',
]);
/** Prefixes of the scripts verify plans and runs with, and of the toolchain pins. */
const BLOCKING_PREFIXES = ['scripts/affected', 'scripts/verify-', 'scripts/ci/', '.cargo/'];
/** Generated from the workflows, so a changed suite is one whose workflow file moved. */
const GENERATED = 'scripts/affected/suites.generated.mjs';
const TOOLCHAIN = /(^|\/)(rust-toolchain(\.toml)?|\.cargo\/.*)$/;
/** Rewrites the checked-out bytes of files no diff names (line endings, `-text`). */
const ATTRIBUTES = /(^|\/)\.gitattributes$/;

/** Why `file` moving leaves nothing to carry, or null when suites may still be carried. */
export function blocks(file) {
	if (file === GENERATED) return null;
	if (GLOBAL_FILES.has(file) || BLOCKING_FILES.has(file)) return `${file} moved`;
	if (BLOCKING_PREFIXES.some((prefix) => file.startsWith(prefix))) return `${file} moved`;
	if (TOOLCHAIN.test(file)) return `${file} pins a toolchain`;
	if (ATTRIBUTES.test(file)) return `${file} changes how files are checked out`;
	if (
		file.startsWith('.github/') &&
		!file.startsWith('.github/workflows/') &&
		!file.startsWith('.github/actions/')
	)
		return `${file} moved`;
	return null;
}

/** The first moved file that leaves nothing to carry, as a reason, or null. */
export function carryBlocker(moved) {
	for (const file of moved) {
		const reason = blocks(file);
		if (reason) return reason;
	}
	return null;
}

/**
 * The moved file that reaches a workflow, or null: one its pull-request paths match, or its own
 * file. A workflow with no paths filter runs on every change, so any moved file reaches it.
 */
export function reachingFile(workflow, trigger, moved) {
	const own = `.github/workflows/${workflow}`;
	for (const file of moved) {
		if (file === own) return file;
		if (trigger.paths === null || matchesFilters(trigger.paths, file)) return file;
	}
	return null;
}

/**
 * Split verify's plan into the steps to run and the suites to carry. `read(suite)` gives the
 * workflow's pull-request trigger, as `planSuites` reads it. With a blocker, nothing is carried.
 * @returns {{ plan: object[], carried: { workflow: string, steps: object[] }[], blocker: string | null }}
 */
export function splitPlan(plan, moved, read) {
	const blocker = carryBlocker(moved);
	if (blocker) return { plan, carried: [], blocker };
	const kept = [];
	const carried = new Map();
	for (const entry of plan) {
		const { workflow } = entry.suite;
		const trigger = read(entry.suite);
		if (trigger && reachingFile(workflow, trigger, moved) === null) {
			if (!carried.has(workflow)) carried.set(workflow, { workflow, steps: [] });
			carried.get(workflow).steps.push(entry);
		} else kept.push(entry);
	}
	return { plan: kept, carried: [...carried.values()], blocker: null };
}

/**
 * Why the record's carried steps may not be carried over `moved`, or null when they may.
 * `read(workflow)` gives a workflow's pull-request trigger in the checkout being pushed, or null.
 * @param {{ name: string, workflow: string }[]} carried
 */
export function carryRefusal(carried, moved, read) {
	const blocker = carryBlocker(moved);
	if (blocker) return `nothing may be carried: ${blocker}`;
	for (const { name, workflow } of carried) {
		if (typeof workflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(workflow))
			return `the carried step ${name} names no workflow`;
		// A step's name is `<workflow>: <run>` (verifySteps), so the paths read are its own.
		if (typeof name !== 'string' || !name.startsWith(`${workflow}: `))
			return `the carried step ${name} is not a step of ${workflow}`;
		const trigger = read(workflow);
		if (!trigger) return `${workflow}, carried, has no pull_request trigger`;
		const file = reachingFile(workflow, trigger, moved);
		if (file) return `${name} was carried, but ${file} reaches ${workflow}`;
	}
	return null;
}
