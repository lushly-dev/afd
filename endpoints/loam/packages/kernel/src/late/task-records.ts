/**
 * @fileoverview A task's record as `task-runs.ts` keeps it: its bounds and id, what a caller sees of it, and the
 * refusals its commands share (Mail F8, spec §6.1 to §6.7). Loaded with that module.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { kernelFailure } from '../errors.js';
import type { McpTaskInfo, McpTaskStatus } from '../types.js';
import type { StoredTaskV1, TaskRecordV1 } from './tasks.js';

export const TASK_RETENTION_MS = 24 * 60 * 60 * 1000;
export const TASK_MAX_RUNNING_PER_INSTANCE = 8;
export const TASK_MAX_PER_PERSON = 32;
const TASK_STATUS_MESSAGE_MAX = 256;
export const TASK_LIST_DEFAULT_LIMIT = 50;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export const CURSOR_RE = /^v1\.(\d+)\.(tsk_[a-z2-7]{26})$/;
const MCP_TASK_STATUSES: ReadonlySet<string> = new Set([
	'working',
	'input_required',
	'completed',
	'failed',
	'cancelled',
]);
export const isMcpTaskStatus = (value: unknown): value is McpTaskStatus =>
	typeof value === 'string' && MCP_TASK_STATUSES.has(value);

/** Generate `tsk_` + 26 lowercase base32 characters from 130 cryptographic random bits (spec §6.1). */
export function generateTaskId(): string {
	const bytes = new Uint8Array(17);
	crypto.getRandomValues(bytes);
	let bits = 0;
	let value = 0;
	let out = '';
	for (let i = 0; i < bytes.length && out.length < 26; i++) {
		value = (value << 8) | (bytes[i] as number);
		bits += 8;
		while (bits >= 5 && out.length < 26) {
			bits -= 5;
			out += BASE32_ALPHABET[(value >>> bits) & 31];
		}
	}
	return `tsk_${out}`;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export function cutStatusMessage(message: unknown): string | undefined {
	if (typeof message !== 'string' || message.length === 0) return undefined;
	return message.slice(0, TASK_STATUS_MESSAGE_MAX);
}

export function publicTask(row: StoredTaskV1): TaskRecordV1 {
	return {
		id: row.id,
		instance: row.instance,
		command: row.command,
		state: row.state,
		...(row.statusMessage !== undefined ? { statusMessage: row.statusMessage } : {}),
		startedBy: row.startedBy,
		createdAt: row.createdAt,
		lastReadAt: row.lastReadAt,
		...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
		expiresAt: row.expiresAt,
		...(row.pollIntervalMs !== undefined ? { pollIntervalMs: row.pollIntervalMs } : {}),
		cancelRequested: row.cancelRequested,
	};
}

/** Byte-identical `NOT_FOUND` for unknown id, dropped record, or another caller's task (spec §6.2, §6.7). */
export function taskNotFound(): CommandResult<never> {
	return kernelFailure(
		'NOT_FOUND',
		'No such task for this caller',
		"Use task-list to see your tasks. For work you did not start, read its command's task_state command, which the command list shows",
		{ retryable: false, recovery: { kind: 'call', command: 'task-list' } }
	);
}

export function taskNotSupported(command: string): CommandResult<never> {
	return kernelFailure(
		'HOST_LOAM_TASK_NOT_SUPPORTED',
		`'${command}' cannot run as a task here`,
		`Call ${command} directly`,
		{ retryable: false }
	);
}

export function taskUnreadable(taskState: string | undefined): CommandResult<never> {
	const suggestion = taskState
		? `Read ${taskState} for whether the work runs now and how its latest run ended, before starting it again with task-start`
		: "Read the app's own state for whether the work runs now and how its latest run ended, before starting it again with task-start";
	return kernelFailure(
		'HOST_LOAM_TASK_UNREADABLE',
		'Loam can no longer read this task, and never saw it finish',
		suggestion,
		{ retryable: false }
	);
}

export function resultGoneWarning(taskState: string | undefined) {
	return {
		code: 'HOST_LOAM_TASK_RESULT_GONE',
		message: taskState
			? `The instance no longer keeps this task's result; read ${taskState} for whether the work runs now and how its latest run ended`
			: "The instance no longer keeps this task's result; read the app's own state for current state",
	};
}

export function validCreateTaskInfo(info: McpTaskInfo | undefined): info is McpTaskInfo {
	if (!info || typeof info !== 'object') return false;
	if (typeof info.taskId !== 'string' || info.taskId.length < 1 || info.taskId.length > 128)
		return false;
	if (typeof info.ttlMs !== 'number' || !Number.isSafeInteger(info.ttlMs) || info.ttlMs < 0)
		return false;
	return true;
}

/** When the server says it drops a task, from the time it made it (or `createdAt`); undefined with no usable `ttlMs`. */
export function expiryOf(
	state: { ttlMs?: unknown; createdAt?: unknown } | undefined,
	createdAt: number
): number | undefined {
	if (typeof state?.ttlMs !== 'number' || !Number.isSafeInteger(state.ttlMs) || state.ttlMs < 0)
		return undefined;
	const made = typeof state.createdAt === 'string' ? Date.parse(state.createdAt) : Number.NaN;
	return (Number.isFinite(made) ? made : createdAt) + state.ttlMs;
}
