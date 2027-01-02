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
 * architecture.json when their scope-affecting definition changed between the prior pass and the
 * current checkout, any `.github/` file outside a workflow or action, and the scripts verify runs
 * from (`carryBlocker`). Non-lane edits to `architecture.json` (units, public surfaces, boundary
 * rules, prose reasons) do not change `scripts/affected/scope.mjs` or `laneGate`: `check (ci.yml)`
 * always reruns `check:boundaries`, and workflows whose `pull_request.paths` name
 * `architecture.json` (`alfred.yml`, `loam.yml`, `umbel.yml`) still rerun via `reachingFile`
 * (lushly-dev/afd#4880). Likewise, `botcore.toml` is not read by `scope.mjs`, so only workflows
 * whose paths name it (`alfred.yml`, `botcore-factory.yml`) rerun. `scripts/affected/suites.generated.mjs`
 * is the exception among scripts: it is generated from the workflows (`pnpm check:ci` keeps it in
 * step, in `check`), so a suite whose definition changed is one whose workflow file moved, and
 * that suite runs again.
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

const isPlainObject = (value) =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

function canonicalValue(value) {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (isPlainObject(value)) {
		const out = Object.create(null);
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) out[key] = canonicalValue(value[key]);
		}
		return out;
	}
	return value;
}

/**
 * Normalizes the scope-relevant `lanes` entries of `architecture.json`, or returns null when the
 * text cannot be parsed as a valid architecture object with an optional array of lane objects.
 * Only `reason` (documentation prose) is omitted, so any new functional field fails closed.
 */
function parseArchitectureLanes(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	const lanes = parsed.lanes === undefined ? [] : parsed.lanes;
	if (!Array.isArray(lanes)) return null;
	const normalized = [];
	for (const lane of lanes) {
		if (!isPlainObject(lane)) return null;
		const { reason: _reason, ...rest } = lane;
		normalized.push(canonicalValue(rest));
	}
	return normalized;
}

/**
 * Why an `architecture.json` move leaves nothing to carry, or null when its `lanes` definition is
 * unchanged between `prior` and `current`. Fails closed whenever either side cannot be read or
 * parsed, or when no file reader was supplied.
 */
function architectureBlocker(readFile) {
	if (typeof readFile !== 'function') return 'architecture.json moved';
	let priorText;
	let currentText;
	try {
		priorText = readFile('prior', 'architecture.json');
		currentText = readFile('current', 'architecture.json');
	} catch {
		return 'architecture.json moved (could not read both versions)';
	}
	if (typeof priorText !== 'string' || typeof currentText !== 'string')
		return 'architecture.json moved (could not read both versions)';
	const priorLanes = parseArchitectureLanes(priorText);
	const currentLanes = parseArchitectureLanes(currentText);
	if (priorLanes === null || currentLanes === null)
		return 'architecture.json moved (could not parse lanes)';
	if (JSON.stringify(priorLanes) !== JSON.stringify(currentLanes))
		return 'architecture.json lanes changed';
	return null;
}

/**
 * Why `file` moving leaves nothing to carry, or null when suites may still be carried.
 * @param {{ readFile?: (side: 'prior' | 'current', path: string) => string | null }} [options]
 */
export function blocks(file, options = {}) {
	if (file === GENERATED) return null;
	if (file === 'architecture.json') return architectureBlocker(options.readFile);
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
export function carryBlocker(moved, options = {}) {
	for (const file of moved) {
		const reason = blocks(file, options);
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
export function splitPlan(plan, moved, read, options = {}) {
	const blocker = carryBlocker(moved, options);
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
export function carryRefusal(carried, moved, read, options = {}) {
	const blocker = carryBlocker(moved, options);
	if (blocker) return `nothing may be carried: ${blocker}`;
	if (!Array.isArray(carried)) return 'the carried steps list is malformed';
	for (const step of carried) {
		if (!isPlainObject(step)) return 'a carried step is malformed';
		const { name, workflow } = step;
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
