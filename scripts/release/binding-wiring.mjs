/**
 * Whether a ci-ok workflow really runs the scoped-major binding (scripts/scoped-major-binding.mjs,
 * #5308) on every pull request and merge group, read as GitHub reads it: parsed strictly, never
 * searched as text, so a comment, a skipped or tolerated step, a filtered trigger, an environment
 * or container set for the job or the workflow, a step before it other than a pinned checkout, or a
 * checkout that leaves the script or one of its imports out does not count. Anything this cannot
 * read as the one form below is refused: the rule fails closed on any shape it does not know.
 *
 * The form is exact on purpose. ci-ok's own file comes from the change under test, so the binding
 * is trusted only where this file is the base's and the change leaves it as it is; admission reads
 * both (scripts/release/scoped-majors.mjs).
 */
import { posix } from 'node:path';
import { validateWorkflowYaml } from '../ci/check-workflow-yaml.mjs';

/**
 * Where the binding must run: ci-ok, which the queue requires, and the author gate, which an
 * organization ruleset requires from main's copy, so a change that edits ci-ok still meets it.
 */
export const BINDING_WORKFLOWS = Object.freeze({
	'.github/workflows/ci-ok.yml': 'ci-ok',
	'.github/workflows/author-gate.yml': 'author',
});
/** The binding script and every module it imports, as ci-ok's checkout of the base must hold them. */
export const BINDING_FILES = Object.freeze([
	'scripts/scoped-major-binding.mjs',
	'scripts/release/scoped-scope.mjs',
	'scripts/release/tracks.mjs',
]);
export const BASE_REF =
	'${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}';
/** The step, key for key. */
export const BINDING_STEP = Object.freeze({
	name: 'Bind scoped admissions to their pull request',
	env: Object.freeze({
		GITHUB_TOKEN: '${{ github.token }}',
		PR_NUMBER: '${{ github.event.pull_request.number }}',
		PR_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
		HEAD_SHA: '${{ github.sha }}',
		HEAD_REF: '${{ github.event.merge_group.head_ref }}',
		BASE_SHA: '${{ github.event.merge_group.base_sha }}',
		// Nothing an earlier step exported may load code into node before the binding runs.
		NODE_OPTIONS: '',
	}),
	run: "node .verdict/scripts/scoped-major-binding.mjs ${{ github.event_name == 'merge_group' && '--merge-group' || '--pull-request' }}",
});

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (value) =>
	isRecord(value)
		? Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, sorted(value[key])])
			)
		: value;
/**
 * The only keys the binding's job may carry. Any other may skip, tolerate or redirect what the job
 * runs, or what it runs beside or in: if, needs, continue-on-error, strategy, defaults, env,
 * container, services (which start before the first step), environment, concurrency and so on.
 */
const JOB_KEYS = ['name', 'runs-on', 'timeout-minutes', 'permissions', 'steps'];
/** The runner both workflows use: the path checks below follow its case-sensitive file system. */
const RUNNER = 'ubuntu-latest';
/**
 * The checkout this repository pins, by its full sha: a sha alone is not enough, since GitHub can
 * resolve one that exists only in a fork. A bump of the pin changes this list in the same review.
 */
export const CHECKOUT_PINS = Object.freeze([
	'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
]);
/** The only keys a step before the binding, and the base checkout's `with`, may carry. */
const STEP_KEYS = ['name', 'uses', 'with'];
const VERDICT_KEYS = [
	'ref',
	'path',
	'persist-credentials',
	'sparse-checkout',
	'sparse-checkout-cone-mode',
];
/**
 * Where a step checks out to, normalised; '' for the workspace itself, and null for a path that is
 * not plainly relative (absolute, above the workspace, or an expression), which could reach
 * .verdict by another spelling.
 */
const placed = (step) => {
	if (!isRecord(step?.with) || step.with.path === undefined) return '';
	if (typeof step.with.path !== 'string' || step.with.path.includes('${{')) return null;
	const path = posix.normalize(step.with.path);
	return posix.isAbsolute(path) || path === '..' || path.startsWith('../') ? null : path;
};
const pinned = (step) =>
	isRecord(step) &&
	Object.keys(step).every((key) => STEP_KEYS.includes(key)) &&
	CHECKOUT_PINS.includes(step.uses) &&
	(step.with === undefined || isRecord(step.with)) &&
	placed(step) !== null;
const underVerdict = (step) => placed(step) === '.verdict' || placed(step)?.startsWith('.verdict/');

/**
 * Every way `text`, the workflow at `file`, fails to run the binding in its job on each pull
 * request and merge group, as messages.
 */
export function bindingWiringProblems(file, text) {
	const BINDING_WORKFLOW = file;
	const BINDING_JOB = BINDING_WORKFLOWS[file];
	if (!BINDING_JOB) return [`${file} is not a workflow the binding runs in`];
	if (typeof text !== 'string') return [`${BINDING_WORKFLOW} cannot be read`];
	const parsed = validateWorkflowYaml(text);
	if (!parsed.valid) return [`${BINDING_WORKFLOW} is not strict YAML: ${parsed.errors.join('; ')}`];
	const workflow = parsed.value;
	const problems = [];
	const on = workflow.on;
	if (!isRecord(on) || !Object.hasOwn(on, 'pull_request') || !Object.hasOwn(on, 'merge_group'))
		problems.push(`${BINDING_WORKFLOW} does not run on both pull_request and merge_group`);
	else {
		const pull = on.pull_request ?? {};
		const group = on.merge_group ?? {};
		if (!isRecord(pull) || !isRecord(group))
			problems.push(`${BINDING_WORKFLOW}'s pull_request and merge_group triggers are not blocks`);
		else {
			for (const key of Object.keys(pull))
				if (!['branches', 'types'].includes(key))
					problems.push(`${BINDING_WORKFLOW}'s pull_request trigger is filtered by ${key}`);
			// Exactly [main]: a later pattern such as '!main' would drop main again.
			if (
				pull.branches !== undefined &&
				!(Array.isArray(pull.branches) && pull.branches.length === 1 && pull.branches[0] === 'main')
			)
				problems.push(`${BINDING_WORKFLOW}'s pull_request trigger is not on main alone`);
			if (
				pull.types !== undefined &&
				!(
					Array.isArray(pull.types) &&
					['opened', 'synchronize', 'reopened'].every((type) => pull.types.includes(type))
				)
			)
				problems.push(
					`${BINDING_WORKFLOW}'s pull_request trigger skips opened, synchronize or reopened`
				);
			if (Object.keys(group).length)
				problems.push(`${BINDING_WORKFLOW}'s merge_group trigger is filtered`);
		}
	}
	if (workflow.defaults !== undefined)
		problems.push(`${BINDING_WORKFLOW} sets defaults, which may change how the step runs`);
	if (workflow.env !== undefined)
		problems.push(`${BINDING_WORKFLOW} sets env, which reaches the binding step`);
	const job = isRecord(workflow.jobs) ? workflow.jobs[BINDING_JOB] : undefined;
	if (!isRecord(job)) return [...problems, `${BINDING_WORKFLOW} has no ${BINDING_JOB} job`];
	for (const key of Object.keys(job))
		if (!JOB_KEYS.includes(key))
			problems.push(
				`${BINDING_WORKFLOW}'s ${BINDING_JOB} job sets ${key}, which may skip, tolerate or change what the binding runs; it takes only ${JOB_KEYS.join(', ')}`
			);
	if (job['runs-on'] !== RUNNER)
		problems.push(`${BINDING_WORKFLOW}'s ${BINDING_JOB} job must run on ${RUNNER}`);
	const steps = Array.isArray(job.steps) ? job.steps : [];
	const mentions = (step) => JSON.stringify(step).includes('scoped-major-binding');
	const binding = steps.filter(
		(step) => isRecord(step) && typeof step.run === 'string' && mentions(step)
	);
	if (binding.length !== 1 || steps.filter(mentions).length !== binding.length + 1)
		problems.push(
			`${BINDING_WORKFLOW}'s ${BINDING_JOB} job must check out the binding and run it in exactly one step`
		);
	const at = steps.indexOf(binding[0]);
	if (binding.length === 1 && !same(sorted(binding[0]), sorted(BINDING_STEP)))
		problems.push(
			`${BINDING_WORKFLOW}'s binding step is not ${JSON.stringify(BINDING_STEP)}, key for key, with nothing that skips or tolerates it`
		);
	// Every step that writes under .verdict: exactly one, the base checkout, at .verdict itself.
	const checkouts = steps.filter(underVerdict);
	const checkout = checkouts[0];
	const files =
		typeof checkout?.with?.['sparse-checkout'] === 'string'
			? checkout.with['sparse-checkout'].split('\n').map((line) => line.trim())
			: [];
	if (
		checkouts.length !== 1 ||
		!pinned(checkout) ||
		checkout.with.path !== '.verdict' ||
		Object.keys(checkout.with).some((key) => !VERDICT_KEYS.includes(key)) ||
		checkout.with.ref !== BASE_REF ||
		checkout.with['sparse-checkout-cone-mode'] !== false ||
		BINDING_FILES.some((file) => !files.includes(file)) ||
		// An exclusion could take back a file a line above it names.
		files.some((line) => line.startsWith('!')) ||
		(at >= 0 && steps.indexOf(checkout) !== at - 1)
	)
		problems.push(
			`${BINDING_WORKFLOW}'s ${BINDING_JOB} job must check out the base commit (${BASE_REF}) of this repository at .verdict, with ${CHECKOUT_PINS.join(' or ')} and only ${VERDICT_KEYS.join(', ')}, unconditionally and straight before the binding step, with ${BINDING_FILES.join(', ')} and no exclusion, and nothing else may write under .verdict`
		);
	// Only this repository's pinned checkout runs before it, with no env or condition of its own: no
	// step may change its environment, PATH or the files it loads.
	if (at >= 0 && steps.slice(0, at).some((step) => !pinned(step)))
		problems.push(
			`${BINDING_WORKFLOW}'s ${BINDING_JOB} job runs a step before the binding step other than ${CHECKOUT_PINS.join(' or ')} with only ${STEP_KEYS.join(', ')} and a plainly relative path`
		);
	return problems;
}
