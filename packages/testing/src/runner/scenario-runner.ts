/**
 * @lushly-dev/afd-testing - Shared scenario run loop
 *
 * One loop for `ScenarioExecutor` (CLI) and `InProcessExecutor`: fixture
 * setup, step reference resolution, cancellation, timeouts, skipping and the
 * scenario outcome all behave the same whichever way steps are executed.
 */

import type {
	Actor,
	ActorKind,
	Clock,
	ClockInstant,
	CommandResult,
	ManualClock,
	Recovery,
} from '@lushly-dev/afd-core';
import { isCommandRecovery } from '@lushly-dev/afd-core/errors';
import { clampTimerDelay } from '@lushly-dev/afd-core/internal/timer';
import { InvalidExpectationError } from '../types/matchers.js';
import type {
	AssertionResult,
	ScenarioError,
	ScenarioOutcome,
	ScenarioResult,
	StepError,
	StepOutcome,
	StepResult,
} from '../types/report.js';
import { createStepError } from '../types/report.js';
import type {
	Expectation,
	FollowExpectation,
	Scenario,
	Step,
	StepActor,
	StepScope,
} from '../types/scenario.js';
import { UNSUPPORTED_SCENARIO_FIELDS } from '../types/scenario.js';
import { evaluateResult } from './evaluator.js';
import {
	resolveExpectationReferences,
	resolveStepReferences,
	StepReferenceError,
} from './step-references.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Options for a single `execute()` call.
 */
export interface ExecuteScenarioOptions {
	/**
	 * Cancels the run. The running step is abandoned (a handler that accepts
	 * the signal can stop early), the remaining steps are skipped, and the
	 * scenario is reported as an `error` with the abort reason.
	 */
	signal?: AbortSignal;
}

/** Step outcomes produced by executing a step (never `'skip'`, which the runner owns). */
export type ExecutedStepOutcome = Exclude<StepOutcome, 'skip'>;

/** Result of executing a non-skipped step. */
export type ExecutedStepResult = Omit<StepResult, 'outcome'> & {
	outcome: ExecutedStepOutcome;
};

/** Lifecycle callbacks shared by executors and `runScenario`. */
export interface ScenarioHooks {
	/**
	 * Awaited hook invoked immediately before a non-skipped step executes (after
	 * step references resolve). Not called for skipped steps, reference-resolution
	 * errors, or during dry runs.
	 */
	beforeStep?: (step: Step, stepId: string, signal: AbortSignal) => Promise<void> | void;
	/**
	 * Awaited hook invoked immediately after a non-skipped step finishes (including
	 * expectation failures and non-abort step errors), unless reference resolution
	 * failed, `beforeStep` failed, or the run was aborted. Not called for skipped
	 * steps or during dry runs.
	 */
	afterStep?: (step: Step, result: StepResult, signal: AbortSignal) => Promise<void> | void;
	onStepComplete?: (step: Step, result: StepResult) => void;
	onScenarioStart?: (scenario: Scenario) => void;
	onScenarioComplete?: (result: ScenarioResult) => void;
}

/** Per-step execution context (actor, scope, and clock) resolved by `runScenario`. */
export interface StepExecutionContext {
	/** Resolved actor for this step (from `step.actor` or `RunConfig.actor`). */
	actor?: Actor;
	/** Resolved scope for this step (from `step.scope` or `RunConfig.scope`). */
	scope?: unknown;
	/** Scenario clock (seeded from `scenario.clock`, `RunConfig.clock`, or `step.advanceClockMs`). */
	clock?: Clock;
}

/** Result of preparing a scenario (fixture setup). */
export interface SetupOutcome {
	/** When set, setup failed and no step runs */
	error?: string;
	/** Non-fatal warnings to report on the scenario result */
	warnings?: string[];
}

/** Configuration for `runScenario`. */
export interface RunConfig extends ScenarioHooks {
	stopOnFailure: boolean;
	dryRun?: boolean;
	signal?: AbortSignal;
	/** Optional base clock (overridden when `scenario.clock` is declared). */
	clock?: Clock;
	/** Optional default actor when a step does not specify `step.actor`. */
	actor?: Actor;
	/** Optional default scope when a step does not specify `step.scope`. */
	scope?: unknown;
	/**
	 * Whether this executor can honour `scenario.clock`, `step.actor`, `step.scope`, and
	 * `step.advanceClockMs` (default: `true`). Remote/subprocess transports set
	 * this to `false` so scenarios declaring them fail closed before dispatch.
	 */
	supportsActorAndClock?: boolean;
	/**
	 * Whether this executor can send a step's `meta` as the call's `_meta` (default: `true`).
	 * A transport that cannot (the subprocess CLI) sets this to `false`, so a scenario declaring
	 * it fails closed before dispatch.
	 */
	supportsMeta?: boolean;
	setup?: (signal: AbortSignal, context?: StepExecutionContext) => Promise<SetupOutcome>;
	runStep: (
		step: Step,
		stepId: string,
		signal: AbortSignal,
		context?: StepExecutionContext
	) => Promise<ExecutedStepResult>;
}

const VALID_ACTOR_KINDS: ReadonlySet<string> = new Set<ActorKind>([
	'human',
	'agent',
	'service',
	'script',
	'test',
]);

function toClockEpochMs(at: ClockInstant): number {
	const ms = at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : at;
	if (!Number.isFinite(ms)) {
		throw new RangeError(`Invalid clock instant: ${String(at)}`);
	}
	return ms;
}

function isValidClockInstant(value: unknown): value is string | number {
	if (typeof value === 'number') return Number.isFinite(value);
	if (typeof value === 'string') return value.trim() !== '' && Number.isFinite(Date.parse(value));
	return false;
}

/** Browser-safe manual clock compatible with `@lushly-dev/afd-core`'s `ManualClock`. */
function createScenarioClock(initial: string | number): ManualClock {
	let current = toClockEpochMs(initial);
	return {
		now: () => current,
		set(next: ClockInstant) {
			current = toClockEpochMs(next);
		},
		advance(ms: number) {
			if (!Number.isFinite(ms)) {
				throw new RangeError(`Invalid clock advance: ${String(ms)}`);
			}
			current += ms;
		},
	};
}

function isManualClock(clock: Clock): clock is ManualClock {
	return (
		typeof (clock as Partial<ManualClock>).advance === 'function' &&
		typeof (clock as Partial<ManualClock>).set === 'function'
	);
}

/** Normalize a step's `actor` shorthand or object into a fresh `Actor` copy. */
export function normalizeStepActor(actor: StepActor): Actor {
	if (typeof actor === 'string') {
		return { kind: actor };
	}
	return { ...actor };
}

function isValidStepActor(actor: unknown): actor is StepActor {
	if (typeof actor === 'string') {
		return VALID_ACTOR_KINDS.has(actor);
	}
	if (typeof actor !== 'object' || actor === null || Array.isArray(actor)) {
		return false;
	}
	const obj = actor as Record<string, unknown>;
	if (typeof obj.kind !== 'string' || !VALID_ACTOR_KINDS.has(obj.kind)) {
		return false;
	}
	for (const key of ['id', 'label', 'onBehalfOf'] as const) {
		if (obj[key] !== undefined && typeof obj[key] !== 'string') {
			return false;
		}
	}
	return true;
}

function isValidStepScope(scope: unknown): scope is StepScope {
	if (typeof scope === 'string') {
		return scope.trim() !== '';
	}
	return typeof scope === 'object' && scope !== null && !Array.isArray(scope);
}

// ============================================================================
// Formatting helpers
// ============================================================================

function formatValue(value: unknown): string {
	if (value === undefined) return 'undefined';
	if (value === null) return 'null';
	if (typeof value === 'string') {
		return value.length > 40 ? `"${value.slice(0, 40)}..."` : `"${value}"`;
	}
	if (typeof value === 'object') {
		try {
			const str = JSON.stringify(value);
			return str.length > 60 ? `${str.slice(0, 60)}...` : str;
		} catch {
			return '[object]';
		}
	}
	return String(value);
}

/**
 * Format failed assertions into a human-readable error message.
 */
function formatAssertionFailures(failures: AssertionResult[]): string {
	const [first] = failures;
	if (!first) {
		return 'Assertions failed';
	}
	if (failures.length === 1) {
		return formatAssertionFailure(first);
	}
	const lines = failures.map((f) => `  - ${formatAssertionFailure(f)}`);
	return `${failures.length} assertions failed:\n${lines.join('\n')}`;
}

function formatAssertionFailure(failure: AssertionResult): string {
	if (failure.matcher === 'array' && failure.description) return failure.description;
	// Formatting the value again would run its getters and read inherited items in sparse results.
	if (
		['length', 'minLength', 'maxLength'].includes(failure.matcher) &&
		typeof failure.actual === 'object' &&
		failure.actual !== null &&
		failure.description
	) {
		return failure.description;
	}
	// An unreadable recovery can look like the expected one, so say why it fails.
	if (failure.matcher === 'readable' && failure.description) {
		return `${failure.description}; got ${formatValue(failure.actual)}`;
	}
	return `${failure.path}: expected ${formatValue(failure.expected)}, got ${formatValue(failure.actual)}`;
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ============================================================================
// Step evaluation
// ============================================================================

/**
 * Evaluate a command result against a step's expectation.
 *
 * A malformed expectation is reported as a step `error` of type `parse_error`.
 */
export function evaluateStep(
	step: Step,
	stepId: string,
	commandResult: CommandResult<unknown>,
	durationMs: number,
	withDetails = false
): ExecutedStepResult {
	let evaluation: ReturnType<typeof evaluateResult>;
	try {
		evaluation = evaluateResult(commandResult, step.expect);
	} catch (err) {
		if (!(err instanceof InvalidExpectationError)) throw err;
		return {
			stepId,
			command: step.command,
			outcome: 'error',
			durationMs,
			commandResult,
			assertions: [],
			error: createStepError('parse_error', `Invalid expectation: ${err.message}`),
		};
	}

	const failed = evaluation.assertions.filter((a) => !a.passed);
	return {
		stepId,
		command: step.command,
		outcome: evaluation.passed ? 'pass' : 'fail',
		durationMs,
		commandResult,
		assertions: evaluation.assertions,
		error: evaluation.passed
			? undefined
			: createStepError(
					'expectation_mismatch',
					formatAssertionFailures(failed),
					withDetails ? { expected: step.expect, actual: commandResult } : undefined
				),
	};
}

function errorStep(
	step: Step,
	stepId: string,
	startTime: number,
	type: StepError['type'],
	message: string
): ExecutedStepResult {
	return {
		stepId,
		command: step.command,
		outcome: 'error',
		durationMs: Date.now() - startTime,
		error: createStepError(type, message),
		assertions: [],
	};
}

// ============================================================================
// Following a recovery
// ============================================================================

const SUCCEEDS: Expectation = { success: true };

/** The refused step's result, failed with `message` and the follow calls made so far. */
function followFailed(
	result: StepResult,
	message: string,
	follow: StepResult[] = []
): ExecutedStepResult {
	return {
		...(result as ExecutedStepResult),
		outcome: 'fail',
		error: createStepError('expectation_mismatch', `follow: ${message}`),
		...(follow.length > 0 ? { follow } : {}),
	};
}

/** Whether a followed call came straight back to the refusal it was meant to get past. */
function sameRefusal(refused: Step, refusal: CommandResult<unknown>, call: StepResult): boolean {
	const result = call.commandResult;
	return (
		call.command === refused.command &&
		result?.success === false &&
		result.error?.code !== undefined &&
		result.error.code === refusal.error?.code
	);
}

/**
 * Take the step a refusal's structured recovery describes and judge whether it got further
 * (`spec/recovery.md`, "What a test can check"). The calls run through the executor like any
 * step, so they change the state later steps see, as following the advice would.
 */
async function followRecovery(
	step: Step,
	follow: FollowExpectation,
	stepId: string,
	result: StepResult,
	signal: AbortSignal,
	config: RunConfig,
	stepContext?: StepExecutionContext
): Promise<StepResult> {
	const refusal = result.commandResult;
	const recovery: unknown = refusal?.error?.recovery;
	if (refusal?.success !== false) {
		return followFailed(result, 'the step did not return a refusal to follow');
	}
	if (recovery == null) {
		return followFailed(result, `the ${refusal.error?.code} refusal carries no recovery to follow`);
	}
	if (!isCommandRecovery(recovery)) {
		return followFailed(result, `the ${refusal.error?.code} refusal's recovery is unreadable`);
	}
	const kind = (recovery as Recovery).kind;
	if (kind === 'external' || kind === 'stop') {
		return followFailed(
			result,
			`a ${kind} recovery has nothing a program can follow; assert it with expect.error.recovery`
		);
	}
	if (follow.retry && !(recovery.kind === 'call' && recovery.thenRetry)) {
		return followFailed(result, "'follow.retry' needs a call recovery with thenRetry");
	}
	const recoveryInput = 'input' in recovery ? (recovery.input ?? {}) : {};
	const needs = 'needs' in recovery ? (recovery.needs ?? []) : [];
	// Rule 3: what the recovery knows goes in input, what the caller chooses in needs, never both.
	const both = needs.filter((field) => Object.hasOwn(recoveryInput, field));
	if (both.length > 0) {
		return followFailed(result, `the recovery names ${both.join(', ')} in both input and needs`);
	}
	// The scenario chooses only what the recovery leaves to the caller, so it cannot correct a
	// recovery that is wrong.
	const unneeded = Object.keys(follow.input ?? {}).filter((field) => !needs.includes(field));
	if (unneeded.length > 0) {
		return followFailed(
			result,
			`follow.input gives ${unneeded.join(', ')}, which the recovery does not leave to the caller`
		);
	}
	const missing = needs.filter((field) => follow.input?.[field] === undefined);
	if (missing.length > 0) {
		return followFailed(
			result,
			`the recovery needs ${missing.join(', ')}; give ${missing.length > 1 ? 'them' : 'it'} in follow.input`
		);
	}

	const inheritedContext = {
		...(step.actor !== undefined ? { actor: step.actor } : {}),
		...(step.scope !== undefined ? { scope: step.scope } : {}),
	};
	// Only a repeat of the refused call, unchanged, carries its `_meta` (an idempotency key is
	// bound to one command and input).
	const repeatMeta = step.meta !== undefined ? { meta: step.meta } : {};
	const calls: Step[] = [];
	if (recovery.kind === 'call') {
		calls.push({
			command: recovery.command,
			input: { ...recoveryInput, ...follow.input },
			...inheritedContext,
			expect: follow.expect ?? SUCCEEDS,
		});
		if (recovery.thenRetry) {
			calls.push({
				command: step.command,
				input: step.input,
				...repeatMeta,
				...inheritedContext,
				expect: follow.retry ?? SUCCEEDS,
			});
		}
	} else if (recovery.kind === 'fix-input') {
		calls.push({
			command: step.command,
			input: { ...step.input, ...recoveryInput, ...follow.input },
			...inheritedContext,
			expect: follow.expect ?? SUCCEEDS,
		});
	} else {
		calls.push({
			command: step.command,
			input: step.input,
			...repeatMeta,
			...inheritedContext,
			expect: follow.expect ?? SUCCEEDS,
		});
	}

	const made: StepResult[] = [];
	for (const [index, call] of calls.entries()) {
		const outcome = await runWithAbort(
			() => config.runStep(call, `${stepId}.follow.${index + 1}`, signal, stepContext),
			signal
		);
		made.push(outcome);
		if (sameRefusal(step, refusal, outcome)) {
			return followFailed(
				result,
				`${call.command} came back with the same ${refusal.error?.code} refusal`,
				made
			);
		}
		if (outcome.outcome !== 'pass') {
			const why = outcome.error?.message ?? 'its expectation did not hold';
			return followFailed(result, `${call.command}: ${why}`, made);
		}
	}
	return { ...result, follow: made };
}

/**
 * Determine the overall scenario outcome from step counts.
 */
export function determineOutcome(passed: number, failed: number, skipped: number): ScenarioOutcome {
	if (failed === 0 && skipped === 0) return 'pass';
	if (passed === 0) return 'fail';
	if (failed > 0) return 'partial';
	return 'fail';
}

// ============================================================================
// Cancellation
// ============================================================================

/** Abort reason used for scenario timeouts. */
class ScenarioTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TimeoutError';
	}
}

/**
 * Create an abort reason for a timeout, recognised as a `timeout` error.
 */
export function createTimeoutReason(timeoutMs: number): Error {
	return new ScenarioTimeoutError(`Scenario timed out after ${timeoutMs}ms`);
}

function describeAbort(signal: AbortSignal): ScenarioError {
	const reason: unknown = signal.reason;
	const name = typeof reason === 'object' && reason !== null && 'name' in reason ? reason.name : '';
	const message = reason instanceof Error && reason.message ? reason.message : '';
	if (name === 'TimeoutError') {
		return { type: 'timeout', message: message || 'Scenario timed out' };
	}
	return {
		type: 'aborted',
		message: message ? `Scenario aborted: ${message}` : 'Scenario aborted',
	};
}

/**
 * Combine the caller's signal and the scenario's own timeout. `dispose()`
 * clears the timer and the listener so nothing outlives the run.
 */
function createRunSignal(
	timeoutMs: number | undefined,
	parent: AbortSignal | undefined
): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const forward = () => controller.abort(parent?.reason);
	if (parent?.aborted) {
		forward();
	} else {
		parent?.addEventListener('abort', forward, { once: true });
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	if (timeoutMs !== undefined && !controller.signal.aborted) {
		timer = setTimeout(
			() => controller.abort(createTimeoutReason(timeoutMs)),
			clampTimerDelay(timeoutMs)
		);
	}

	return {
		signal: controller.signal,
		dispose: () => {
			if (timer !== undefined) clearTimeout(timer);
			parent?.removeEventListener('abort', forward);
		},
	};
}

/**
 * Invoke `fn` only if `signal` is not already aborted, then settle with its
 * result or reject with the abort reason as soon as `signal` aborts.
 *
 * When `fn` aborts synchronously and returns a rejecting promise, the returned
 * promise is still observed so it never leaks an unhandled rejection.
 */
function runWithAbort<T>(fn: () => Promise<T> | T, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(signal.reason);
	}
	let returned: Promise<T> | T;
	try {
		returned = fn();
	} catch (err) {
		return Promise.reject(err);
	}
	const promise = Promise.resolve(returned);
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(err: unknown) => {
				signal.removeEventListener('abort', onAbort);
				reject(err);
			}
		);
	});
}

// ============================================================================
// Run loop
// ============================================================================

/**
 * Report scenario fields the runner cannot honour instead of ignoring them.
 */
function configurationError(
	scenario: Scenario,
	options: { supportsActorAndClock?: boolean; supportsMeta?: boolean } = {}
): ScenarioError | undefined {
	const declared: Record<string, unknown> = {
		verify: scenario.verify,
		isolation: scenario.isolation,
		dependsOn: scenario.dependsOn,
	};
	for (const [field, message] of Object.entries(UNSUPPORTED_SCENARIO_FIELDS)) {
		if (declared[field] !== undefined) {
			return { type: 'unsupported', message };
		}
	}
	const { timeout, clock } = scenario;
	if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
		return {
			type: 'unsupported',
			message: "'timeout' must be a positive number of milliseconds",
		};
	}
	if (clock !== undefined && !isValidClockInstant(clock)) {
		return {
			type: 'unsupported',
			message: "'clock' must be a valid ISO timestamp string or finite epoch milliseconds",
		};
	}
	if (options.supportsActorAndClock === false && clock !== undefined) {
		return {
			type: 'unsupported',
			message:
				"Scenario declares 'clock', which this transport cannot apply; run with an in-process executor instead",
		};
	}
	for (const [index, step] of (scenario.steps ?? []).entries()) {
		const stepNum = index + 1;
		if (step.actor !== undefined && !isValidStepActor(step.actor)) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} 'actor' must be a valid ActorKind or Actor object`,
			};
		}
		if (options.supportsActorAndClock === false && step.actor !== undefined) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} declares 'actor', which this transport cannot apply; run with an in-process executor instead`,
			};
		}
		if (step.scope !== undefined && !isValidStepScope(step.scope)) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} 'scope' must be a non-empty string or object`,
			};
		}
		if (options.supportsActorAndClock === false && step.scope !== undefined) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} declares 'scope', which this transport cannot apply; run with an in-process executor instead`,
			};
		}
		if (
			step.meta !== undefined &&
			(typeof step.meta !== 'object' || step.meta === null || Array.isArray(step.meta))
		) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} 'meta' must be an object`,
			};
		}
		if (options.supportsMeta === false && step.meta !== undefined) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} declares 'meta', which this transport cannot send; run with an in-process or MCP executor instead`,
			};
		}
		if (
			step.advanceClockMs !== undefined &&
			!(
				typeof step.advanceClockMs === 'number' &&
				Number.isFinite(step.advanceClockMs) &&
				step.advanceClockMs >= 0
			)
		) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} 'advanceClockMs' must be a non-negative number of milliseconds`,
			};
		}
		if (options.supportsActorAndClock === false && step.advanceClockMs !== undefined) {
			return {
				type: 'unsupported',
				message: `Step ${stepNum} declares 'advanceClockMs', which this transport cannot apply; run with an in-process executor instead`,
			};
		}
	}
	return undefined;
}

/**
 * Initialize the clock for a scenario run.
 *
 * - If `scenario.clock` is declared, creates a fresh `ManualClock` at that instant.
 * - Else if any step advances the clock (`advanceClockMs`), uses `config.clock` when it is
 *   already a `ManualClock`, or wraps its initial instant (or `Date.now()`) in a `ManualClock`.
 * - Otherwise preserves `config.clock` verbatim (may be `undefined`).
 */
function initializeScenarioClock(
	scenario: Scenario,
	configuredClock: Clock | undefined
): { clock?: Clock; mutable?: ManualClock } {
	if (scenario.clock !== undefined) {
		const mutable = createScenarioClock(scenario.clock);
		return { clock: mutable, mutable };
	}
	const needsAdvance = (scenario.steps ?? []).some((step) => step.advanceClockMs !== undefined);
	if (needsAdvance) {
		if (configuredClock && isManualClock(configuredClock)) {
			return { clock: configuredClock, mutable: configuredClock };
		}
		const mutable = createScenarioClock(configuredClock ? configuredClock.now() : Date.now());
		return { clock: mutable, mutable };
	}
	return { clock: configuredClock };
}

async function executeStep(
	step: Step,
	stepId: string,
	stepOutputs: ReadonlyArray<CommandResult<unknown>>,
	signal: AbortSignal,
	config: RunConfig,
	stepContext?: StepExecutionContext
): Promise<StepResult> {
	const startTime = Date.now();

	let input: Record<string, unknown> | undefined;
	let expect: Expectation;
	let follow: FollowExpectation | undefined;
	let resolvedActor = step.actor;
	let resolvedScope = step.scope;
	let meta: Record<string, unknown> | undefined;
	try {
		input = resolveStepReferences(step.input, stepOutputs);
		meta = resolveStepReferences(step.meta, stepOutputs);
		expect = resolveExpectationReferences(step.expect, stepOutputs);
		if (step.follow) {
			const followInput = resolveStepReferences(step.follow.input, stepOutputs);
			const followExpect = step.follow.expect
				? resolveExpectationReferences(step.follow.expect, stepOutputs)
				: undefined;
			const followRetry = step.follow.retry
				? resolveExpectationReferences(step.follow.retry, stepOutputs)
				: undefined;
			follow = {
				...step.follow,
				...(followInput !== undefined ? { input: followInput } : {}),
				...(followExpect !== undefined ? { expect: followExpect } : {}),
				...(followRetry !== undefined ? { retry: followRetry } : {}),
			};
		}
		if (step.actor && typeof step.actor === 'object') {
			const resolved = resolveStepReferences(
				step.actor as unknown as Record<string, unknown>,
				stepOutputs
			);
			if (resolved) {
				for (const field of ['id', 'label', 'onBehalfOf'] as const) {
					if (field in resolved && typeof resolved[field] !== 'string') {
						throw new StepReferenceError(
							`Resolved step actor.${field} must be a string (got ${resolved[field] === null ? 'null' : typeof resolved[field]})`
						);
					}
				}
			}
			resolvedActor = resolved as unknown as Step['actor'];
		}
		if (typeof step.scope === 'string') {
			const wrapped = resolveStepReferences({ __scope: step.scope }, stepOutputs);
			const candidate = wrapped?.__scope;
			const isValidString = typeof candidate === 'string' && candidate.trim() !== '';
			const isPlainObject =
				typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
			if (!isValidString && !isPlainObject) {
				throw new StepReferenceError(
					`Resolved step scope must be a non-empty string or plain object (got ${candidate === null ? 'null' : Array.isArray(candidate) ? 'array' : typeof candidate})`
				);
			}
			resolvedScope = candidate as Step['scope'];
		} else if (step.scope && typeof step.scope === 'object') {
			resolvedScope = resolveStepReferences(step.scope, stepOutputs);
		}
	} catch (err) {
		const type = err instanceof StepReferenceError ? 'reference_error' : 'unknown';
		return errorStep(step, stepId, startTime, type, messageOf(err));
	}

	// Always pass a shallow copy so hooks or executors cannot mutate the parsed Scenario.
	const resolvedStep: Step = {
		...step,
		...(input !== undefined ? { input } : {}),
		...(meta !== undefined ? { meta } : {}),
		...(resolvedActor !== undefined ? { actor: resolvedActor } : {}),
		...(resolvedScope !== undefined ? { scope: resolvedScope } : {}),
		expect,
		...(follow !== undefined ? { follow } : {}),
	};

	const effectiveActor =
		resolvedActor !== undefined
			? normalizeStepActor(resolvedActor)
			: stepContext?.actor !== undefined
				? { ...stepContext.actor }
				: undefined;
	const rawEffectiveScope = resolvedScope !== undefined ? resolvedScope : stepContext?.scope;
	const effectiveScope =
		rawEffectiveScope !== undefined &&
		typeof rawEffectiveScope === 'object' &&
		rawEffectiveScope !== null
			? structuredClone(rawEffectiveScope)
			: rawEffectiveScope;
	const effectiveStepContext: StepExecutionContext | undefined =
		effectiveActor !== undefined || effectiveScope !== undefined || stepContext?.clock !== undefined
			? {
					...(effectiveActor !== undefined ? { actor: effectiveActor } : {}),
					...(effectiveScope !== undefined ? { scope: effectiveScope } : {}),
					...(stepContext?.clock !== undefined ? { clock: stepContext.clock } : {}),
				}
			: undefined;

	const abortOrError = (
		err: unknown,
		existing?: Pick<StepResult, 'commandResult' | 'assertions'>
	): StepResult => {
		const base = signal.aborted
			? (() => {
					const reason = describeAbort(signal);
					return errorStep(
						step,
						stepId,
						startTime,
						reason.type === 'timeout' ? 'timeout' : 'unknown',
						reason.message
					);
				})()
			: errorStep(step, stepId, startTime, 'unknown', messageOf(err));

		return {
			...base,
			...(existing?.commandResult !== undefined ? { commandResult: existing.commandResult } : {}),
			...(existing?.assertions ? { assertions: existing.assertions } : {}),
		};
	};

	if (config.beforeStep) {
		try {
			await runWithAbort(() => config.beforeStep?.(resolvedStep, stepId, signal), signal);
		} catch (err) {
			return abortOrError(err);
		}
	}

	let result: StepResult;
	try {
		result = await runWithAbort(
			() => config.runStep(resolvedStep, stepId, signal, effectiveStepContext),
			signal
		);
	} catch (err) {
		if (signal.aborted) {
			return abortOrError(err);
		}
		// Non-abort rejections become error step results and flow through afterStep
		// just like executors that catch and return an error StepResult.
		result = errorStep(step, stepId, startTime, 'unknown', messageOf(err));
	}

	if (signal.aborted) {
		return abortOrError(signal.reason, result);
	}

	if (resolvedStep.follow && result.outcome === 'pass') {
		try {
			result = await followRecovery(
				resolvedStep,
				resolvedStep.follow,
				stepId,
				result,
				signal,
				config,
				effectiveStepContext
			);
		} catch (err) {
			return abortOrError(err, result);
		}
		if (signal.aborted) {
			return abortOrError(signal.reason, result);
		}
	}

	if (config.afterStep && result.outcome !== 'skip') {
		try {
			await runWithAbort(() => config.afterStep?.(resolvedStep, result, signal), signal);
		} catch (err) {
			return abortOrError(err, result);
		}
	}

	return result;
}

/**
 * Run a scenario: setup, then each step in order.
 */
export async function runScenario(scenario: Scenario, config: RunConfig): Promise<ScenarioResult> {
	const startedAt = new Date();
	const startTime = Date.now();
	config.onScenarioStart?.(scenario);

	const run = createRunSignal(scenario.timeout, config.signal);
	const stepResults: StepResult[] = [];
	const stepOutputs: Array<CommandResult<unknown>> = [];
	let passedSteps = 0;
	let failedSteps = 0;
	let skippedSteps = 0;
	let scenarioError = configurationError(scenario, {
		supportsActorAndClock: config.supportsActorAndClock,
		supportsMeta: config.supportsMeta,
	});
	let skipReason = scenarioError?.message;
	let warnings: string[] | undefined;

	const clockState = scenarioError
		? { clock: config.clock }
		: initializeScenarioClock(scenario, config.clock);

	try {
		if (!scenarioError && config.setup) {
			const setupFn = config.setup;
			const setupContext: StepExecutionContext | undefined =
				clockState.clock !== undefined || config.actor !== undefined
					? {
							...(config.actor !== undefined ? { actor: { ...config.actor } } : {}),
							...(clockState.clock !== undefined ? { clock: clockState.clock } : {}),
						}
					: undefined;
			try {
				const setup = await runWithAbort(() => setupFn(run.signal, setupContext), run.signal);
				warnings = setup.warnings && setup.warnings.length > 0 ? setup.warnings : undefined;
				if (setup.error) {
					scenarioError = { type: 'fixture_failed', message: setup.error };
				}
			} catch (err) {
				scenarioError = run.signal.aborted
					? describeAbort(run.signal)
					: { type: 'fixture_failed', message: `Fixture setup failed: ${messageOf(err)}` };
			}
			skipReason = scenarioError?.message;
		}

		for (const [index, step] of scenario.steps.entries()) {
			const stepId = `step-${index + 1}`;
			if (!skipReason && run.signal.aborted) {
				scenarioError = describeAbort(run.signal);
				skipReason = scenarioError.message;
			}

			let result: StepResult;
			if (skipReason) {
				result = {
					stepId,
					command: step.command,
					outcome: 'skip',
					durationMs: 0,
					assertions: [],
					skippedReason: skipReason,
				};
			} else if (config.dryRun) {
				result = { stepId, command: step.command, outcome: 'pass', durationMs: 0, assertions: [] };
			} else {
				if (step.advanceClockMs !== undefined && step.advanceClockMs > 0) {
					clockState.mutable?.advance(step.advanceClockMs);
				}
				const stepActor =
					step.actor !== undefined
						? normalizeStepActor(step.actor)
						: config.actor !== undefined
							? { ...config.actor }
							: undefined;
				const stepScope =
					step.scope !== undefined
						? step.scope
						: config.scope !== undefined
							? config.scope
							: undefined;
				const stepContext: StepExecutionContext | undefined =
					stepActor !== undefined || stepScope !== undefined || clockState.clock !== undefined
						? {
								...(stepActor !== undefined ? { actor: stepActor } : {}),
								...(stepScope !== undefined ? { scope: stepScope } : {}),
								...(clockState.clock !== undefined ? { clock: clockState.clock } : {}),
							}
						: undefined;
				result = await executeStep(step, stepId, stepOutputs, run.signal, config, stepContext);
				if (run.signal.aborted) {
					scenarioError = describeAbort(run.signal);
					skipReason = scenarioError.message;
				}
			}

			stepResults.push(result);
			stepOutputs.push(result.commandResult ?? { success: result.outcome === 'pass' });

			switch (result.outcome) {
				case 'pass':
					passedSteps++;
					break;
				case 'fail':
				case 'error':
					failedSteps++;
					if (!skipReason && config.stopOnFailure && !step.continueOnFailure) {
						skipReason = 'Previous step failed';
					}
					break;
				case 'skip':
					skippedSteps++;
					break;
			}

			config.onStepComplete?.(step, result);
		}
	} finally {
		run.dispose();
	}

	const result: ScenarioResult = {
		scenarioPath: scenario.sourcePath ?? '',
		jobName: scenario.job,
		jobDescription: scenario.description,
		outcome: scenarioError ? 'error' : determineOutcome(passedSteps, failedSteps, skippedSteps),
		durationMs: Date.now() - startTime,
		stepResults,
		passedSteps,
		failedSteps,
		skippedSteps,
		startedAt,
		completedAt: new Date(),
		...(scenarioError ? { error: scenarioError } : {}),
		...(warnings ? { warnings } : {}),
	};

	config.onScenarioComplete?.(result);
	return result;
}
