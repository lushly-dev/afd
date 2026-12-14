/**
 * @fileoverview Mounted instance task operations (Mail F8, spec §6.3–§6.5, §7.4): `task_state` catalog validation,
 * `task-start` eligibility/scope/pin/dispatch, `getTask` and `cancelTask` with their 10 s / 60 s deadlines and
 * `parseMountedResult` parsing. Kept apart from `mounted.ts` to keep that module under the file-size ceiling.
 */

import type { Actor, CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import type { MountedTaskHostV1 } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure, PAGE_DECIDED } from '../errors.js';
import type { ScopeV1 } from '../scope/records.js';
import type { McpTaskState, McpTaskStatus, McpToolCallResult, MountTransport } from '../types.js';
import type { CatalogCommandV1, MountedReading, MountFailureCode, PinnedInput } from './mounted.js';
import { MOUNT_TIMEOUT_UNSETTLED } from './mounted-failures.js';
import { previewSpecOf } from './mounted-release.js';
import type { AppRecord } from './operations.js';
import type { AppsHost } from './types.js';

export const MODERN_MCP_VERSION = '2026-07-28';

/**
 * Validate `entry.commands[command.name].task_state` against the discovered catalog (spec §7.4):
 * must name another read-only command of the same instance exposed to at least the interfaces
 * `command` is exposed to.
 */
export function validTaskStateOf(
	entry: Pick<ProjectionAppV1, 'commands'>,
	command: CatalogCommandV1,
	admitted: readonly CatalogCommandV1[]
): string | undefined {
	const override =
		entry.commands && Object.hasOwn(entry.commands, command.name)
			? (entry.commands[command.name] as { task_state?: unknown } | undefined)
			: undefined;
	const stateName = override?.task_state;
	if (typeof stateName !== 'string' || stateName === '' || stateName === command.name) {
		return undefined;
	}
	const target = admitted.find((each) => each.name === stateName);
	if (!target || target.mutation) return undefined;
	if (command.expose.palette && !target.expose.palette) return undefined;
	if (command.expose.agent && !target.expose.agent) return undefined;
	if (command.expose.apps && !target.expose.apps) return undefined;
	return stateName;
}

export interface MountedTaskHostDeps {
	instance: string;
	record: AppRecord;
	entry: ProjectionAppV1;
	host: AppsHost;
	reading: MountedReading;
	relayed: boolean;
	getTransport(): MountTransport | undefined;
	getCatalogCommands(): readonly CatalogCommandV1[];
	isPlainMcp(): boolean;
	pinnedFor(command: CatalogCommandV1, input: unknown, context: CommandContext): PinnedInput;
	unlistedProject(
		slug: string | undefined,
		actor: Actor | undefined,
		workspace: string
	): CommandResult<never> | undefined;
	parseMountedResult(result: McpToolCallResult, instance: string): CommandResult;
	failureOf(cause: unknown, signal: AbortSignal | undefined): MountFailureCode;
	mountFailure(code: MountFailureCode): CommandResult<never>;
	raced<T>(work: Promise<T>, signal: AbortSignal): Promise<T>;
	discoveryDeadlineMs: number;
	callDeadlineMs: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const MCP_TASK_STATUSES: ReadonlySet<string> = new Set([
	'working',
	'input_required',
	'completed',
	'failed',
	'cancelled',
]);

const isMcpTaskStatus = (value: unknown): value is McpTaskStatus =>
	typeof value === 'string' && MCP_TASK_STATUSES.has(value);

/** Timer-backed deadline AbortSignal so both real clocks and fake timers trigger cleanly. */
function createDeadline(ms: number): { signal: AbortSignal; clear(): void } {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
	}, ms);
	return {
		signal: controller.signal,
		clear: () => clearTimeout(timer),
	};
}

/** Whether the entry declares any `preview` on `commandName` (spec §6.3 step 4). */
export function hasDeclaredPreview(entry: ProjectionAppV1, commandName: string): boolean {
	if (previewSpecOf(entry, commandName) !== undefined) return true;
	const named =
		entry.commands && Object.hasOwn(entry.commands, commandName)
			? (entry.commands[commandName] as { preview?: unknown } | undefined)
			: undefined;
	return named?.preview !== undefined;
}

/** Whether `transport` implements all three MCP Tasks methods of `MountTransportV4` (spec §5.1). */
export function hasTaskMethods(
	transport: MountTransport | undefined
): transport is MountTransport &
	Required<Pick<MountTransport, 'callToolAsTask' | 'getTask' | 'cancelTask'>> {
	return (
		typeof transport?.callToolAsTask === 'function' &&
		typeof transport?.getTask === 'function' &&
		typeof transport?.cancelTask === 'function'
	);
}

/** Build the `MountedTaskHostV1` bridge for one mounted instance. */
export function createMountedTaskHost(deps: MountedTaskHostDeps): MountedTaskHostV1 {
	const {
		instance,
		record,
		entry,
		host,
		reading,
		relayed,
		getTransport,
		getCatalogCommands,
		isPlainMcp,
		pinnedFor,
		unlistedProject,
		parseMountedResult,
		failureOf,
		mountFailure,
		raced,
		discoveryDeadlineMs,
		callDeadlineMs,
	} = deps;

	const findCommand = (name: string): CatalogCommandV1 | undefined =>
		getCatalogCommands().find((each) => each.name === name);

	const unavailableResult = (): CommandResult<never> => {
		const base = mountFailure('MOUNT_UNREACHABLE');
		return kernelFailure(
			'MOUNT_UNREACHABLE',
			base.error?.message ?? 'The instance cannot be reached',
			base.error?.suggestion ?? 'Is the instance running?',
			{
				retryable: true,
				details: {
					...(record.error !== undefined ? { cause: record.error.code } : {}),
					[PAGE_DECIDED]: true,
				},
			}
		);
	};

	const buildMeta = (
		command: CatalogCommandV1,
		context: CommandContext
	): Record<string, unknown> | undefined => {
		const { scope, caller } = context as KernelFieldContext;
		const appCaller =
			relayed &&
			entry.transport === 'http' &&
			context.interface === 'apps' &&
			typeof caller === 'string' &&
			command.expose.apps === true &&
			!command.expose.palette &&
			!command.expose.agent
				? caller
				: undefined;
		if (!scope && !appCaller) return undefined;
		return {
			...(scope ? { 'dev.loam/scope': scope } : {}),
			...(appCaller ? { 'dev.loam/caller': appCaller } : {}),
		};
	};

	return {
		instance,
		taskInfo(commandName) {
			const catalog = getCatalogCommands();
			const command = catalog.find((each) => each.name === commandName);
			const taskState = command ? validTaskStateOf(entry, command, catalog) : undefined;
			const entryAllows = (entry as { tasks?: unknown }).tasks === true;
			const eligible =
				entryAllows &&
				reading.protocolVersion === MODERN_MCP_VERSION &&
				!isPlainMcp() &&
				hasTaskMethods(getTransport()) &&
				command !== undefined &&
				(command.task === 'optional' || command.task === 'required') &&
				!hasDeclaredPreview(entry, command.name) &&
				command.approval !== 'required';
			return {
				eligible,
				mutation: command?.mutation === true,
				...(command?.task !== undefined ? { task: command.task } : {}),
				...(taskState !== undefined ? { taskState } : {}),
			};
		},
		canReadScope(scope: ScopeV1, actor: Actor | undefined) {
			if (record.state === 'refused' || record.state === 'gated') return false;
			if (host.scope.workspaceApps.get(instance)?.overrides.enabled === false) return false;
			if (host.gate?.gated(instance) === true) return false;
			const slug = scope.project ? host.scope.projects.get(scope.project)?.slug : undefined;
			if (unlistedProject(slug, actor, scope.workspace) !== undefined) return false;
			return host.scope.opensIn(instance, record.scopeLevels, scope.project);
		},
		checkScopeAndPin(commandName, input, context) {
			const { scope } = context as KernelFieldContext;
			const slug = scope?.project ? host.scope.projects.get(scope.project)?.slug : undefined;
			const refused = unlistedProject(slug, context.actor, scope?.workspace ?? '');
			if (refused) return { ok: false, result: refused };
			const command = findCommand(commandName);
			if (!command) return { ok: true, input };
			return pinnedFor(command, input, context);
		},
		async startTask(commandName, pinnedInput, context) {
			const command = findCommand(commandName);
			const live = getTransport();
			if (record.state === 'failed' || !live || !hasTaskMethods(live) || !command) {
				return { ok: false, result: unavailableResult() };
			}
			const deadline = createDeadline(callDeadlineMs);
			const signal = context.signal
				? AbortSignal.any([deadline.signal, context.signal])
				: deadline.signal;
			const meta = buildMeta(command, context);
			try {
				const answer = await raced(
					command.firstClass
						? live.callToolAsTask(command.tool, pinnedInput, signal, meta)
						: live.callToolAsTask(
								'afd-call',
								{ command: command.tool, input: pinnedInput },
								signal,
								meta
							),
					signal
				);
				if ('task' in answer && answer.task !== undefined) {
					return { ok: true, kind: 'task', task: answer.task };
				}
				if ('result' in answer && answer.result !== undefined) {
					return {
						ok: true,
						kind: 'inline',
						result: parseMountedResult(answer.result, instance),
					};
				}
				return { ok: false, result: mountFailure('MOUNT_RESULT_INVALID') };
			} catch (cause) {
				if (context.signal?.aborted) {
					return {
						ok: false,
						result: kernelFailure('CALL_ABORTED', 'The call was aborted', 'Run it again', {
							details: { [PAGE_DECIDED]: true },
						}),
					};
				}
				if (
					(cause as { code?: unknown } | null | undefined)?.code === 'HOST_LOAM_TASK_NOT_SUPPORTED'
				) {
					return {
						ok: false,
						result: kernelFailure(
							'HOST_LOAM_TASK_NOT_SUPPORTED',
							'This command cannot run as a task here',
							`Call ${commandName} directly`,
							{ retryable: false }
						),
					};
				}
				const code = failureOf(cause, signal);
				if (code === 'RATE_LIMITED') {
					return {
						ok: false,
						result: kernelFailure(
							'RATE_LIMITED',
							'Too many tasks are held on this instance',
							'Use task-list, and wait for one to finish',
							{ retryable: true }
						),
					};
				}
				if (code === 'MOUNT_TIMEOUT' && command.mutation) {
					// The instance may have started it, with no handle back: the same answer as a call's (#4944).
					const { message, suggestion, retryable } = MOUNT_TIMEOUT_UNSETTLED;
					return { ok: false, result: kernelFailure(code, message, suggestion, { retryable }) };
				}
				return { ok: false, result: mountFailure(code) };
			} finally {
				deadline.clear();
			}
		},
		async getTask(upstreamId, callerSignal) {
			const live = getTransport();
			if (record.state === 'failed' || !live || !hasTaskMethods(live)) {
				return { ok: false, result: unavailableResult() };
			}
			const deadline = createDeadline(discoveryDeadlineMs);
			const signal = callerSignal
				? AbortSignal.any([deadline.signal, callerSignal])
				: deadline.signal;
			let state: McpTaskState;
			try {
				state = await raced(live.getTask(upstreamId, signal), signal);
			} catch (cause) {
				if (callerSignal?.aborted) {
					return {
						ok: false,
						result: kernelFailure('CALL_ABORTED', 'The call was aborted', 'Run it again', {
							details: { [PAGE_DECIDED]: true },
						}),
					};
				}
				const code = failureOf(cause, signal);
				if (code === 'MOUNT_TASK_UNKNOWN') return { ok: false, unknown: true };
				return { ok: false, result: mountFailure(code) };
			} finally {
				deadline.clear();
			}
			if (!isRecord(state) || !isMcpTaskStatus(state.status)) {
				return { ok: false, result: mountFailure('MOUNT_RESULT_INVALID') };
			}
			if (state.status === 'completed') {
				const parsedResult = isRecord(state.result)
					? parseMountedResult(state.result as McpToolCallResult, instance)
					: mountFailure('MOUNT_RESULT_INVALID');
				return { ok: true, state, parsedResult };
			}
			if (state.status === 'failed') {
				return { ok: true, state, parsedResult: mountFailure('MOUNT_RESULT_INVALID') };
			}
			return { ok: true, state };
		},
		async cancelTask(upstreamId, callerSignal) {
			const live = getTransport();
			if (record.state === 'failed' || !live || !hasTaskMethods(live)) {
				return { ok: false, result: unavailableResult() };
			}
			const deadline = createDeadline(discoveryDeadlineMs);
			const signal = callerSignal
				? AbortSignal.any([deadline.signal, callerSignal])
				: deadline.signal;
			try {
				const state: unknown = await raced(
					Promise.resolve(live.cancelTask(upstreamId, signal)),
					signal
				);
				if (state === undefined || state === null) return { ok: true };
				if (!isRecord(state)) return { ok: false, result: mountFailure('MOUNT_RESULT_INVALID') };
				if (state.status !== undefined && !isMcpTaskStatus(state.status)) {
					return { ok: false, result: mountFailure('MOUNT_RESULT_INVALID') };
				}
				return { ok: true, state: state as Partial<McpTaskState> };
			} catch (cause) {
				if (callerSignal?.aborted) {
					return {
						ok: false,
						result: kernelFailure('CALL_ABORTED', 'The call was aborted', 'Run it again', {
							details: { [PAGE_DECIDED]: true },
						}),
					};
				}
				const code = failureOf(cause, signal);
				if (code === 'MOUNT_TASK_UNKNOWN') return { ok: false, unknown: true };
				return { ok: false, result: mountFailure(code) };
			} finally {
				deadline.clear();
			}
		},
	};
}
