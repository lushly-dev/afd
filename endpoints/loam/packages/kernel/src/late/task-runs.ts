/**
 * @fileoverview What the `task-*` commands of `tasks.ts` run, loaded with the first of them, or once a mounted app is
 * open: the checks before a task starts, a task's record, its reads and its end (Mail F8, spec §6). One per kernel, so
 * its locks hold for every call. The rows themselves are kept by `task-rows.ts`, which a boot needs without this.
 */

import { type CommandContext, type CommandResult, failure, success } from '@lushly-dev/afd-core';
import { INTERNAL_COMMANDS } from '../commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import { archivedRefusal, canOpen, disabledRefusal } from '../scope/main-state.js';
import type { ScopeV1 } from '../scope/records.js';
import { DOCUMENT_KIT } from './command-kit.js';
import {
	CURSOR_RE,
	cutStatusMessage,
	expiryOf,
	generateTaskId,
	isMcpTaskStatus,
	isRecord,
	publicTask,
	resultGoneWarning,
	TASK_LIST_DEFAULT_LIMIT,
	TASK_MAX_PER_PERSON,
	TASK_MAX_RUNNING_PER_INSTANCE,
	TASK_RETENTION_MS,
	taskNotFound,
	taskNotSupported,
	taskUnreadable,
	validCreateTaskInfo,
} from './task-records.js';
import {
	isFinished,
	isRunning,
	startedByOf,
	TASK_ID_RE,
	TASK_TABLE,
	type TaskRows,
	withLock,
} from './task-rows.js';
import type {
	CreateTasksDeps,
	StoredTaskV1,
	TaskListInput,
	TaskPreflight,
	TaskRefInput,
	TaskStartInput,
} from './tasks.js';

export type TaskRuns = ReturnType<typeof createTaskRuns>;

export function createTaskRuns({ deps, definitionOf }: CreateTasksDeps, rows: TaskRows) {
	const { store, scope } = deps;
	const {
		taskLocks,
		putTask,
		deleteTask,
		allWorkspaceTasks,
		settleOnce,
		reconcileLocked,
		reconcileById,
		canCallerAccess,
	} = rows;
	const workspaceId = () => scope.workspace.id;
	const nowOf = (context: CommandContext): number => DOCUMENT_KIT.callNow(context);

	/** Per-person mutexes, taken before a task's own (`task-rows.ts`), never after one. */
	const personLocks = new Map<string, Promise<void>>();

	const taskStateFor = (instance: string, command: string): string | undefined =>
		deps.apps().taskHost?.(instance)?.taskInfo(command).taskState ??
		deps.apps().owners.get(command)?.taskState;

	/** Settle a task Loam can no longer read, and say so. */
	async function endUnreadable(row: StoredTaskV1, now: number, taskState: string | undefined) {
		await settleOnce({ ...row, state: 'unreadable', lastReadAt: now });
		return taskUnreadable(taskState);
	}

	/** Steps 1–4 of spec §6.3. Shared by `copilot/enforce.ts` and `task-start`. */
	async function preflight(rawInput: unknown, context: CommandContext): Promise<TaskPreflight> {
		const arg = isRecord(rawInput) ? rawInput : {};
		const commandName = typeof arg.command === 'string' ? arg.command : '';
		const cmdInput = isRecord(arg.input) ? arg.input : {};
		const apps = deps.apps();
		const owner = apps.owners.get(commandName);
		const definition = definitionOf(commandName);
		const caller = (context as KernelFieldContext).caller;

		// Step 1: Command exists and is exposed to caller's interface.
		if (INTERNAL_COMMANDS.includes(commandName)) {
			if (caller === undefined && deps.registryLookupRefusal) {
				const iface = context.interface === 'agent' ? 'agent' : 'palette';
				const ref = await deps.registryLookupRefusal(iface, commandName);
				if (ref) return { ok: false, result: ref };
			}
			return {
				ok: false,
				result: kernelFailure(
					'COMMAND_NOT_FOUND',
					`Command '${commandName}' not found`,
					'List available commands first'
				),
			};
		}
		// Said before any person is asked for it (#6402).
		const kept = apps.keptFrom?.(commandName, context);
		if (kept) return { ok: false, result: failure(kept) };
		if (caller === undefined) {
			const iface = context.interface === 'agent' ? 'agent' : 'palette';
			if (deps.registryLookupRefusal) {
				const ref = await deps.registryLookupRefusal(iface, commandName);
				if (ref) return { ok: false, result: ref };
			} else {
				if (!definition) {
					return {
						ok: false,
						result: kernelFailure(
							'COMMAND_NOT_FOUND',
							`Command '${commandName}' not found`,
							'List available commands first'
						),
					};
				}
				if (iface === 'agent' && definition.expose?.agent === false) {
					return {
						ok: false,
						result: failure({
							code: 'COMMAND_NOT_EXPOSED',
							message: `Command '${commandName}' is not exposed to agent`,
							suggestion: 'Check the command exposure settings',
							retryable: false,
							recovery: { kind: 'external' },
						}),
					};
				}
				if (iface === 'palette' && definition.expose?.palette === false) {
					return {
						ok: false,
						result: failure({
							code: 'COMMAND_NOT_EXPOSED',
							message: `Command '${commandName}' is not exposed to palette`,
							suggestion: 'Check the command exposure settings',
							retryable: false,
							recovery: { kind: 'external' },
						}),
					};
				}
			}
		} else if (!definition) {
			return {
				ok: false,
				result: kernelFailure(
					'COMMAND_NOT_FOUND',
					`Command '${commandName}' not found`,
					'List available commands first'
				),
			};
		}
		// Shell command, worker app, native or view app -> HOST_LOAM_TASK_NOT_SUPPORTED.
		if (!owner?.recorded) {
			return { ok: false, result: taskNotSupported(commandName) };
		}

		// Step 2: Caller's grants (app [[calls]] grant + expose.apps; specialist tools checked in delegations.ts).
		if (typeof caller === 'string') {
			const granted = owner.apps === true && apps.callsGranted?.(caller, commandName) === true;
			if (!granted) {
				return {
					ok: false,
					result: kernelFailure(
						'CALL_NOT_GRANTED',
						`App '${caller}' is not granted to call '${commandName}'`,
						`Declare '${commandName}' under [[calls]] in ${caller}'s manifest and expose it to apps`
					),
				};
			}
		}

		// Step 3: Scope, enablement, archive and mapped space pin.
		const callScope: ScopeV1 = (context as KernelFieldContext).scope ?? {
			workspace: workspaceId(),
		};
		if (!scope.allows(context.actor as AccessActorV1, callScope)) {
			return { ok: false, result: DOCUMENT_KIT.projectNotFound() };
		}
		const disabled = disabledRefusal(scope, owner.instance);
		if (disabled) return { ok: false, result: disabled };
		const host = apps.taskHost?.(owner.instance);
		if (!host) return { ok: false, result: taskNotSupported(commandName) };
		const scoped = host.checkScopeAndPin(commandName, cmdInput, context);
		if (!scoped.ok) return scoped;
		const openRefusal = canOpen(apps, scope, owner.instance, callScope.project);
		if (openRefusal) return { ok: false, result: openRefusal };
		const info = host.taskInfo(commandName);
		if (callScope.project !== undefined && info.mutation) {
			const proj = scope.projects.get(callScope.project);
			if (proj?.status === 'archived') {
				return { ok: false, result: archivedRefusal(proj) };
			}
		}

		// Step 4: Whether it can be a task.
		if (!info.eligible) {
			return { ok: false, result: taskNotSupported(commandName) };
		}

		return {
			ok: true,
			command: commandName,
			input: cmdInput,
			pinnedInput: scoped.input,
			instance: owner.instance,
			host,
			mutation: info.mutation,
			...(info.taskState !== undefined ? { taskState: info.taskState } : {}),
		};
	}

	async function start(
		input: TaskStartInput,
		context: CommandContext
	): Promise<CommandResult<unknown>> {
		const pre = await preflight(input, context);
		if (!pre.ok) return pre.result;
		const now = nowOf(context);
		const person = personOf(context as { actor?: AccessActorV1 });
		const startedBy = startedByOf(context);
		const callScope: ScopeV1 = (context as KernelFieldContext).scope ?? {
			workspace: workspaceId(),
		};

		// Steps 6 & 7: Bounds (spec §6.4) + write `starting` record under per-person lock BEFORE `callToolAsTask`.
		const reserved = await withLock(
			personLocks,
			person,
			async (): Promise<{ ok: true; id: string } | { ok: false; result: CommandResult<never> }> => {
				const all = await allWorkspaceTasks();
				const mine: StoredTaskV1[] = [];
				for (const row of all) {
					if (row.person !== person) continue;
					const kept = await reconcileById(row.id, now);
					if (kept) mine.push(kept);
				}
				const runningOnInstance = mine.filter(
					(row) => row.instance === pre.instance && isRunning(row.state)
				);
				if (runningOnInstance.length >= TASK_MAX_RUNNING_PER_INSTANCE) {
					return {
						ok: false,
						result: kernelFailure(
							'RATE_LIMITED',
							`At most ${TASK_MAX_RUNNING_PER_INSTANCE} running tasks per person on '${pre.instance}'`,
							'Use task-list, and wait for one to finish',
							{ retryable: true }
						),
					};
				}
				if (mine.length >= TASK_MAX_PER_PERSON) {
					const evictable = mine
						.filter((row) => !isRunning(row.state))
						.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
					const oldest = evictable[0];
					if (!oldest) {
						return {
							ok: false,
							result: kernelFailure(
								'RATE_LIMITED',
								`At most ${TASK_MAX_PER_PERSON} tasks per person in this workspace`,
								'Use task-list, and wait for one to finish',
								{ retryable: true }
							),
						};
					}
					await withLock(taskLocks, oldest.id, () => deleteTask(oldest.id));
				}

				const id = generateTaskId();
				const starting: StoredTaskV1 = {
					id,
					workspace: workspaceId(),
					scope: { ...callScope },
					person,
					startedBy,
					instance: pre.instance,
					command: pre.command,
					mutation: pre.mutation,
					state: 'starting',
					createdAt: now,
					lastReadAt: now,
					expiresAt: now + TASK_RETENTION_MS,
					cancelRequested: false,
				};
				try {
					await putTask(starting);
				} catch {
					return {
						ok: false,
						result: failure({
							code: 'INTERNAL_ERROR',
							message: 'Could not write the task record before starting the task',
							suggestion: 'Try again; nothing was sent to the instance',
							retryable: true,
						}),
					};
				}
				return { ok: true, id };
			}
		);
		if (!reserved.ok) return reserved.result;
		const { id } = reserved;

		const dropUnsettledStarting = async (): Promise<void> => {
			await withLock(taskLocks, id, async () => {
				const current = await store.get<StoredTaskV1>(TASK_TABLE, id);
				if (current && current.settled !== true) await deleteTask(id);
			});
		};

		const started = await pre.host.startTask(pre.command, pre.pinnedInput, context);
		if (!started.ok) {
			await dropUnsettledStarting();
			return started.result;
		}
		if (started.kind === 'inline') {
			await dropUnsettledStarting();
			if (!started.result.success) return started.result;
			return success({ result: started.result });
		}

		const info = started.task;
		if (!validCreateTaskInfo(info)) {
			const rawId = (info as { taskId?: unknown } | undefined)?.taskId;
			if (typeof rawId === 'string' && rawId.length > 0 && rawId.length <= 128) {
				await pre.host.cancelTask(rawId).catch(() => {});
			}
			await dropUnsettledStarting();
			return kernelFailure(
				'MOUNT_RESULT_INVALID',
				'The server returned a malformed task handle',
				"Report this to the server's owner"
			);
		}

		return withLock(taskLocks, id, async () => {
			const current = await store.get<StoredTaskV1>(TASK_TABLE, id);
			if (current?.state !== 'starting' || current.settled === true) {
				await pre.host.cancelTask(info.taskId).catch(() => {});
				return taskUnreadable(pre.taskState);
			}
			const afterNow = nowOf(context);
			const createdMs = info.createdAt ? Date.parse(info.createdAt) : Number.NaN;
			const baseCreated = Number.isFinite(createdMs) ? createdMs : afterNow;
			const statusMessage = cutStatusMessage(info.statusMessage);
			const working: StoredTaskV1 = {
				...current,
				upstream: info.taskId,
				state: 'working',
				lastReadAt: afterNow,
				upstreamExpiresAt: baseCreated + info.ttlMs,
				...(statusMessage !== undefined ? { statusMessage } : {}),
				...(typeof info.pollIntervalMs === 'number' && info.pollIntervalMs > 0
					? { pollIntervalMs: info.pollIntervalMs }
					: {}),
			};
			try {
				await putTask(working);
			} catch {
				await pre.host.cancelTask(info.taskId).catch(() => {});
				await deleteTask(id);
				return failure({
					code: 'INTERNAL_ERROR',
					message: 'Could not save the started task record, so the upstream task was cancelled',
					suggestion: 'Try starting the task again',
					retryable: true,
				});
			}
			return success({ task: publicTask(working) });
		});
	}

	async function get(
		input: TaskRefInput,
		context: CommandContext
	): Promise<CommandResult<unknown>> {
		if (!TASK_ID_RE.test(input.task)) return taskNotFound();
		return withLock(taskLocks, input.task, async () => {
			const raw = await store.get<StoredTaskV1>(TASK_TABLE, input.task);
			if (!raw || raw.workspace !== workspaceId()) return taskNotFound();
			const now = nowOf(context);
			const row = await reconcileLocked(raw, now);
			if (!row) return taskNotFound();
			if (!canCallerAccess(row, context)) return taskNotFound();
			const taskState = taskStateFor(row.instance, row.command);

			// Case 1: starting (< 60 s, reconciled above).
			if (row.state === 'starting') {
				return success({ task: publicTask(row) });
			}
			// Case 4: unreadable (or running past upstreamExpiresAt, reconciled above).
			if (row.state === 'unreadable') {
				return taskUnreadable(taskState);
			}
			// Case 3: finished and past upstreamExpiresAt.
			if (
				isFinished(row.state) &&
				row.upstreamExpiresAt !== undefined &&
				now >= row.upstreamExpiresAt
			) {
				if (row.state === 'completed' || row.state === 'failed') {
					return success({ task: publicTask(row) }, { warnings: [resultGoneWarning(taskState)] });
				}
				return success({ task: publicTask(row) });
			}
			// Case 2: running and read less than pollIntervalMs ago.
			if (
				isRunning(row.state) &&
				row.pollIntervalMs !== undefined &&
				row.pollIntervalMs > 0 &&
				now - row.lastReadAt < row.pollIntervalMs
			) {
				return success({ task: publicTask(row) });
			}

			// Otherwise send getTask (10 s deadline).
			const host = deps.apps().taskHost?.(row.instance);
			if (!host || !row.upstream) {
				const next: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
				await settleOnce(next);
				return taskUnreadable(taskState);
			}
			const got = await host.getTask(row.upstream, context.signal);
			if (!got.ok) {
				if (got.unknown) {
					if (isFinished(row.state)) {
						const tightened: StoredTaskV1 = {
							...row,
							lastReadAt: now,
							upstreamExpiresAt:
								row.upstreamExpiresAt !== undefined ? Math.min(row.upstreamExpiresAt, now) : now,
						};
						await putTask(tightened);
						if (row.state === 'completed' || row.state === 'failed') {
							return success(
								{ task: publicTask(tightened) },
								{ warnings: [resultGoneWarning(taskState)] }
							);
						}
						return success({ task: publicTask(tightened) });
					}
					return endUnreadable(row, now, taskState);
				}
				return got.result;
			}

			const { state, parsedResult } = got;
			const statusMessage = cutStatusMessage(state.statusMessage);
			const finishedNow = isFinished(state.status);
			const finishedAt = finishedNow ? (row.finishedAt ?? now) : row.finishedAt;
			let upstreamExpiresAt = row.upstreamExpiresAt;
			const candidate = expiryOf(state, row.createdAt);
			if (candidate !== undefined) {
				if (finishedNow) {
					upstreamExpiresAt =
						upstreamExpiresAt !== undefined ? Math.min(upstreamExpiresAt, candidate) : candidate;
				} else if (upstreamExpiresAt === undefined) {
					upstreamExpiresAt = candidate;
				}
			}
			let next: StoredTaskV1 = {
				...row,
				state: state.status,
				...(statusMessage !== undefined ? { statusMessage } : {}),
				lastReadAt: now,
				...(finishedAt !== undefined ? { finishedAt } : {}),
				...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
				...(typeof state.pollIntervalMs === 'number' && state.pollIntervalMs > 0
					? { pollIntervalMs: state.pollIntervalMs }
					: {}),
			};
			if (finishedNow) {
				next = await settleOnce(next);
			} else {
				await putTask(next);
			}

			if (state.status === 'input_required') {
				return success(
					{ task: publicTask(next) },
					{
						reasoning: 'This task is waiting on a question Loam cannot answer',
						suggestions: ['Cancel it with task-cancel'],
					}
				);
			}
			if (state.status === 'completed' || state.status === 'failed') {
				return success({ task: publicTask(next), result: parsedResult });
			}
			return success({ task: publicTask(next) });
		});
	}

	async function list(
		input: TaskListInput,
		context: CommandContext
	): Promise<CommandResult<unknown>> {
		let cursorAt: number | undefined;
		let cursorId: string | undefined;
		if (input.cursor !== undefined) {
			const match = CURSOR_RE.exec(input.cursor);
			if (!match) {
				return kernelFailure(
					'VALIDATION_ERROR',
					'Invalid task-list cursor',
					'Pass the nextCursor returned by a previous task-list call'
				);
			}
			cursorAt = Number(match[1]);
			cursorId = match[2];
		}
		const now = nowOf(context);
		const rows = await allWorkspaceTasks();
		const visible: StoredTaskV1[] = [];
		for (const raw of rows) {
			const row = await reconcileById(raw.id, now);
			if (!row) continue;
			if (!canCallerAccess(row, context)) continue;
			if (input.instance !== undefined && row.instance !== input.instance) continue;
			if (input.command !== undefined && row.command !== input.command) continue;
			if (input.state === 'running' && !isRunning(row.state)) continue;
			if (input.state === 'finished' && !isFinished(row.state)) continue;
			if (input.state === 'unreadable' && row.state !== 'unreadable') continue;
			visible.push(row);
		}
		visible.sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
		const afterCursor =
			cursorAt !== undefined && cursorId !== undefined
				? visible.filter(
						(row) => row.createdAt < cursorAt || (row.createdAt === cursorAt && row.id < cursorId)
					)
				: visible;
		const limit = input.limit ?? TASK_LIST_DEFAULT_LIMIT;
		const page = afterCursor.slice(0, limit);
		const hasMore = afterCursor.length > limit;
		const last = page.at(-1);
		return success({
			tasks: page.map(publicTask),
			...(hasMore && last ? { nextCursor: `v1.${last.createdAt}.${last.id}` } : {}),
		});
	}

	async function cancel(
		input: TaskRefInput,
		context: CommandContext
	): Promise<CommandResult<unknown>> {
		if (!TASK_ID_RE.test(input.task)) return taskNotFound();
		return withLock(taskLocks, input.task, async () => {
			const raw = await store.get<StoredTaskV1>(TASK_TABLE, input.task);
			if (!raw || raw.workspace !== workspaceId()) return taskNotFound();
			const now = nowOf(context);
			const row = await reconcileLocked(raw, now);
			if (!row) return taskNotFound();
			if (!canCallerAccess(row, context)) return taskNotFound();
			const taskState = taskStateFor(row.instance, row.command);

			if (row.state === 'unreadable') return taskUnreadable(taskState);
			if (isFinished(row.state)) return success({ task: publicTask(row) });
			if (row.state === 'starting') {
				return success(
					{ task: publicTask(row) },
					{
						suggestions: ['This task is still starting; call task-cancel again once it is working'],
					}
				);
			}
			if (!row.upstream) {
				return endUnreadable(row, now, taskState);
			}

			const host = deps.apps().taskHost?.(row.instance);
			if (!host) {
				return endUnreadable(row, now, taskState);
			}
			const cancelled = await host.cancelTask(row.upstream, context.signal);
			if (!cancelled.ok) {
				if (cancelled.unknown) {
					return endUnreadable(row, now, taskState);
				}
				return cancelled.result;
			}

			const returned = cancelled.state;
			const nextStatus = isMcpTaskStatus(returned?.status) ? returned.status : row.state;
			const statusMessage = cutStatusMessage(returned?.statusMessage) ?? row.statusMessage;
			const endedNow = isFinished(nextStatus);
			const finishedAt = endedNow ? (row.finishedAt ?? now) : row.finishedAt;
			let upstreamExpiresAt = row.upstreamExpiresAt;
			const candidate = expiryOf(returned, row.createdAt);
			if (endedNow && candidate !== undefined) {
				upstreamExpiresAt =
					upstreamExpiresAt !== undefined ? Math.min(upstreamExpiresAt, candidate) : candidate;
			}
			let next: StoredTaskV1 = {
				...row,
				cancelRequested: true,
				state: nextStatus,
				...(statusMessage !== undefined ? { statusMessage } : {}),
				lastReadAt: now,
				...(finishedAt !== undefined ? { finishedAt } : {}),
				...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
			};
			if (endedNow) {
				next = await settleOnce(next);
			} else {
				await putTask(next);
			}
			return success({ task: publicTask(next) });
		});
	}

	async function cancelPreflight(
		rawInput: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		const id = isRecord(rawInput) && typeof rawInput.task === 'string' ? rawInput.task : '';
		if (!TASK_ID_RE.test(id)) return taskNotFound();
		const now = nowOf(context);
		const row = await reconcileById(id, now);
		if (!row || row.workspace !== workspaceId() || !canCallerAccess(row, context)) {
			return taskNotFound();
		}
		if (row.state === 'unreadable') {
			return taskUnreadable(taskStateFor(row.instance, row.command));
		}
		return undefined;
	}

	return { start, get, list, cancel, preflight, cancelPreflight };
}
