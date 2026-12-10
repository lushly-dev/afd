/**
 * @fileoverview Background tasks watcher and controller (Mail step F8e, spec §6.6 & §9.1):
 * keeps the title bar's running-task count in sync via `task-list`, polls each running task via
 * `task-get` at `max(pollIntervalMs, 2 s)` backing off ×2 up to 30 s while the page is visible
 * (and never in the background), pushes a `notification-push` naming the app and command when a
 * task finishes while visible, and exposes live task state + `task-cancel` / `task_state` actions
 * to `loam-task-panel`.
 *
 * Loaded lazily after stage B, just like `inbox-bell.ts`, so first paint carries none of this.
 */

import type { AppSummary, KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { accessChanged } from '../inbox/inbox-words.js';

export const TASK_POLL_FLOOR_MS = 2_000;
export const TASK_POLL_CEILING_MS = 30_000;
const RESULT_PREVIEW_MAX = 2_000;

export type KernelTaskState =
	| 'starting'
	| 'working'
	| 'input_required'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'unreadable';

/** Public task record returned by `task-*` commands (spec §6.7). Never carries `upstream`. */
export interface TaskRecordV1 {
	id: string;
	instance: string;
	command: string;
	state: KernelTaskState;
	statusMessage?: string;
	startedBy: string;
	createdAt: number;
	lastReadAt: number;
	finishedAt?: number;
	expiresAt: number;
	pollIntervalMs?: number;
	cancelRequested: boolean;
}

/** In-memory per-task detail read during this session (never persisted; spec §6.1, Q8). */
export interface TaskResultCacheEntry {
	result?: unknown;
	resultGoneMessage?: string;
	unreadableMessage?: string;
	unreadableSuggestion?: string;
}

export interface TasksSnapshot {
	readonly tasks: readonly TaskRecordV1[];
	readonly results: ReadonlyMap<string, TaskResultCacheEntry>;
	readonly loading: boolean;
	readonly error: string | null;
}

export interface TasksController {
	snapshot(): TasksSnapshot;
	subscribe(listener: () => void): () => void;
	refresh(): Promise<void>;
	readTask(id: string): Promise<void>;
	cancelTask(id: string): Promise<{ ok: boolean; message: string }>;
	runTaskState(command: string): Promise<{ ok: boolean; text: string }>;
	appTitle(instance: string): string;
	commandTitle(command: string): string;
	taskStateOf(command: string): string | undefined;
}

/** What the watcher reads and writes on `loam-shell`. */
export interface TasksWatcherShell {
	readonly kernel: LoamKernel | null;
	readonly ownerDocument?: Document;
	readonly appList?: readonly AppSummary[];
	runningTasks: number;
}

export interface WatchTasksOptions {
	isVisible?(): boolean;
	setTimer?(fn: () => void, ms: number): unknown;
	clearTimer?(handle: unknown): void;
}

export const isRunningTaskState = (state: KernelTaskState): boolean =>
	state === 'starting' || state === 'working' || state === 'input_required';

export const isFinishedTaskState = (state: KernelTaskState): boolean =>
	state === 'completed' || state === 'failed' || state === 'cancelled';

/** Format `startedBy` (`person`, `agent:<id>`, `app:<instance>`) in plain human words. */
export function formatStartedBy(
	startedBy: string,
	appTitle: (instance: string) => string,
	agentTitle?: (id: string) => string | undefined
): string {
	if (startedBy === 'person') return 'Started by you';
	if (startedBy === 'agent:shell-agent') return 'Started by Copilot';
	if (startedBy.startsWith('agent:')) {
		const raw = startedBy.slice('agent:'.length);
		const label = agentTitle?.(raw);
		if (label) return `Started by ${label}`;
		const short = raw.length > 12 ? `${raw.slice(0, 8)}…` : raw;
		return `Started by Agent (${short})`;
	}
	if (startedBy.startsWith('app:')) return `Started by ${appTitle(startedBy.slice('app:'.length))}`;
	return `Started by ${startedBy}`;
}

/** Format an elapsed duration in compact human units (e.g. `0s`, `42s`, `3m 12s`, `1h 5m`). */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/** State label text (never color alone; loam-design principle 5). */
export function stateLabelOf(task: Pick<TaskRecordV1, 'state' | 'cancelRequested'>): string {
	switch (task.state) {
		case 'starting':
			return 'Starting';
		case 'working':
			return task.cancelRequested ? 'Cancel requested' : 'Running';
		case 'input_required':
			return 'Waiting for input';
		case 'completed':
			return 'Completed';
		case 'failed':
			return 'Failed';
		case 'cancelled':
			return 'Cancelled';
		case 'unreadable':
			return 'Unreadable';
	}
}

const baseIntervalOf = (pollIntervalMs: number | undefined): number =>
	Math.max(
		typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
			? pollIntervalMs
			: TASK_POLL_FLOOR_MS,
		TASK_POLL_FLOOR_MS
	);

const taskSignature = (task: TaskRecordV1): string =>
	`${task.state}\0${task.statusMessage ?? ''}\0${task.cancelRequested ? '1' : '0'}`;

const touchesTasks = (event: KernelEvent): boolean =>
	event.success &&
	(event.command === 'task-start' ||
		event.command === 'task-cancel' ||
		event.command === 'task-settle');

/** Format a task's `CommandResult` or plain value as bounded plain text (never markup). */
export function formatTaskResult(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value.slice(0, RESULT_PREVIEW_MAX);
	if (typeof value === 'object' && 'success' in (value as Record<string, unknown>)) {
		const res = value as {
			success?: boolean;
			data?: unknown;
			error?: { message?: string; suggestion?: string };
		};
		if (!res.success && res.error) {
			const parts = [res.error.message, res.error.suggestion].filter(Boolean);
			return parts.join('. ').slice(0, RESULT_PREVIEW_MAX);
		}
		if (res.data !== undefined) {
			try {
				return JSON.stringify(res.data, null, 2).slice(0, RESULT_PREVIEW_MAX);
			} catch {
				return String(res.data).slice(0, RESULT_PREVIEW_MAX);
			}
		}
		return 'Completed.';
	}
	try {
		return JSON.stringify(value, null, 2).slice(0, RESULT_PREVIEW_MAX);
	} catch {
		return String(value).slice(0, RESULT_PREVIEW_MAX);
	}
}

interface ActiveWatcher {
	readonly kernel: LoamKernel;
	readonly controller: TasksController;
	refs: number;
	disposeNow(): void;
}

const WATCHERS = new WeakMap<object, ActiveWatcher>();

/** Read the attached controller for `shell`, if `watchTasks` has started. */
export function getTasksController(shell: object): TasksController | undefined {
	return WATCHERS.get(shell)?.controller;
}

interface TaskPollEntry {
	baseMs: number;
	delayMs: number;
	lastSig: string | undefined;
	inFlight: boolean;
	handle: unknown;
}

/**
 * Watch the person's background tasks on `kernel`, keep `shell.runningTasks` current, poll running
 * tasks while visible (§6.6), and push a notification when a running task finishes while visible (§9.1).
 *
 * Idempotent per `(shell, kernel)`: calling `watchTasks` again on an already-watched shell reuses the
 * single watcher (preventing duplicate pollers/subscriptions) and disposes once every handle is released.
 */
export function watchTasks(
	shell: TasksWatcherShell,
	kernel: LoamKernel,
	options: WatchTasksOptions = {}
): () => void {
	const existing = WATCHERS.get(shell);
	if (existing) {
		if (existing.kernel === kernel) {
			existing.refs++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				existing.refs--;
				if (existing.refs <= 0) existing.disposeNow();
			};
		}
		existing.disposeNow();
	}

	const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer =
		options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const isVisible =
		options.isVisible ?? (() => (shell.ownerDocument?.visibilityState ?? 'visible') === 'visible');

	let disposed = false;
	let reads = 0;
	let accessEpoch = 0;
	let loading = false;
	let error: string | null = null;
	let tasks: TaskRecordV1[] = [];
	const results = new Map<string, TaskResultCacheEntry>();
	const pollers = new Map<string, TaskPollEntry>();
	const seenRunning = new Set<string>();
	const notified = new Set<string>();
	const userCancelled = new Set<string>();
	const listeners = new Set<() => void>();

	const emit = () => {
		for (const listener of [...listeners]) listener();
	};

	const appTitle = (instance: string): string =>
		shell.appList?.find((app) => app.instance === instance)?.title ?? instance;

	const commandSummary = (command: string) =>
		kernel.listCommands().find((item) => item.name === command);

	const commandTitle = (command: string): string => commandSummary(command)?.title ?? command;

	const taskStateOf = (command: string): string | undefined => commandSummary(command)?.taskState;

	const updateRunningCount = () => {
		shell.runningTasks = tasks.filter((task) => isRunningTaskState(task.state)).length;
	};

	const stopPoller = (id: string) => {
		const entry = pollers.get(id);
		if (!entry) return;
		if (entry.handle !== undefined) clearTimer(entry.handle);
		pollers.delete(id);
	};

	const stopAllPollers = () => {
		for (const id of [...pollers.keys()]) stopPoller(id);
	};

	const notifyFinished = (task: TaskRecordV1) => {
		if (!isFinishedTaskState(task.state)) return;
		if (!seenRunning.has(task.id) || notified.has(task.id)) return;
		seenRunning.delete(task.id);
		// Skip pushing an inbox notice when the person themselves clicked Cancel in the panel.
		if (task.state === 'cancelled' && userCancelled.has(task.id)) {
			notified.add(task.id);
			return;
		}
		if (!isVisible()) return;
		notified.add(task.id);
		const app = appTitle(task.instance);
		const cmd = commandTitle(task.command);
		const stateWord =
			task.state === 'completed' ? 'completed' : task.state === 'failed' ? 'failed' : 'cancelled';
		const title = `${app}: ${cmd} ${stateWord}`.slice(0, 120);
		// §11: NEVER place unlabelled instance `statusMessage` into `notification-push` body.
		const body = `${cmd} (${app}) ${stateWord}.`.slice(0, 1000);
		const tone =
			task.state === 'completed' ? 'success' : task.state === 'failed' ? 'danger' : 'info';
		void kernel
			.call('notification-push', {
				title,
				body,
				tone,
			})
			.catch(() => {});
	};

	const upsertTask = (next: TaskRecordV1) => {
		const idx = tasks.findIndex((item) => item.id === next.id);
		if (idx >= 0) {
			tasks = [...tasks.slice(0, idx), next, ...tasks.slice(idx + 1)];
		} else {
			tasks = [next, ...tasks];
		}
		tasks.sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
	};

	const schedulePoller = (id: string, entry: TaskPollEntry) => {
		if (disposed || !isVisible() || entry.inFlight || entry.handle !== undefined) return;
		entry.handle = setTimer(() => {
			entry.handle = undefined;
			void pollOne(id, entry);
		}, entry.delayMs);
	};

	async function pollOne(id: string, entry: TaskPollEntry): Promise<void> {
		if (disposed || !isVisible() || entry.inFlight || pollers.get(id) !== entry) return;
		entry.inFlight = true;
		const epoch = accessEpoch;
		try {
			const res = await kernel.call<{ task: TaskRecordV1; result?: unknown }>('task-get', {
				task: id,
			});
			if (disposed || epoch !== accessEpoch || pollers.get(id) !== entry) return;
			if (res.success && res.data?.task) {
				const next = res.data.task;
				upsertTask(next);
				const gone = res.warnings?.find((w) => w.code === 'HOST_LOAM_TASK_RESULT_GONE');
				if (res.data.result !== undefined) {
					results.set(id, { result: res.data.result });
				} else if (gone) {
					results.set(id, { resultGoneMessage: gone.message });
				}
				updateRunningCount();
				if (!isRunningTaskState(next.state)) {
					stopPoller(id);
					notifyFinished(next);
					emit();
					return;
				}
				seenRunning.add(id);
				const nextBase = baseIntervalOf(next.pollIntervalMs ?? entry.baseMs);
				const sig = taskSignature(next);
				entry.baseMs = nextBase;
				if (entry.lastSig === undefined || sig !== entry.lastSig) {
					entry.lastSig = sig;
					entry.delayMs = nextBase;
				} else {
					entry.delayMs = Math.max(nextBase, Math.min(entry.delayMs * 2, TASK_POLL_CEILING_MS));
				}
				emit();
			} else if (res.error?.code === 'HOST_LOAM_TASK_UNREADABLE') {
				const existingTask = tasks.find((item) => item.id === id);
				if (existingTask) upsertTask({ ...existingTask, state: 'unreadable' });
				results.set(id, {
					unreadableMessage: res.error.message,
					...(res.error.suggestion ? { unreadableSuggestion: res.error.suggestion } : {}),
				});
				seenRunning.delete(id);
				stopPoller(id);
				updateRunningCount();
				emit();
				return;
			} else if (res.error?.code === 'NOT_FOUND') {
				tasks = tasks.filter((item) => item.id !== id);
				results.delete(id);
				seenRunning.delete(id);
				stopPoller(id);
				updateRunningCount();
				emit();
				return;
			} else {
				// Transient lane error: back off without dropping the task.
				entry.delayMs = Math.max(entry.baseMs, Math.min(entry.delayMs * 2, TASK_POLL_CEILING_MS));
			}
		} catch {
			if (!disposed && epoch === accessEpoch && pollers.get(id) === entry) {
				entry.delayMs = Math.max(entry.baseMs, Math.min(entry.delayMs * 2, TASK_POLL_CEILING_MS));
			}
		} finally {
			entry.inFlight = false;
			if (!disposed && epoch === accessEpoch && pollers.get(id) === entry && isVisible()) {
				schedulePoller(id, entry);
			}
		}
	}

	const syncPollers = () => {
		const runningIds = new Set<string>();
		for (const task of tasks) {
			if (isRunningTaskState(task.state)) {
				runningIds.add(task.id);
				seenRunning.add(task.id);
				let entry = pollers.get(task.id);
				if (!entry) {
					const baseMs = baseIntervalOf(task.pollIntervalMs);
					entry = {
						baseMs,
						delayMs: baseMs,
						lastSig: taskSignature(task),
						inFlight: false,
						handle: undefined,
					};
					pollers.set(task.id, entry);
				}
				if (isVisible()) schedulePoller(task.id, entry);
			} else {
				stopPoller(task.id);
				notifyFinished(task);
			}
		}
		for (const id of [...pollers.keys()]) {
			if (!runningIds.has(id)) stopPoller(id);
		}
	};

	async function refresh(): Promise<void> {
		if (disposed) return;
		const mine = ++reads;
		const epoch = accessEpoch;
		loading = true;
		emit();
		try {
			const res = await kernel.call<{ tasks: TaskRecordV1[] }>('task-list', { limit: 50 });
			if (disposed || mine !== reads || epoch !== accessEpoch) return;
			loading = false;
			if (!res.success || !res.data) {
				// Preserve existing rows & pollers on transient list failure; surface the error.
				error = res.error
					? [res.error.message, res.error.suggestion].filter(Boolean).join('. ')
					: 'Could not load background tasks.';
				emit();
				return;
			}
			error = null;
			tasks = [...res.data.tasks];
			const ids = new Set(tasks.map((t) => t.id));
			for (const id of [...results.keys()]) {
				if (!ids.has(id)) results.delete(id);
			}
			updateRunningCount();
			syncPollers();
			emit();
		} catch {
			if (disposed || mine !== reads || epoch !== accessEpoch) return;
			loading = false;
			error = 'Could not load background tasks.';
			emit();
		}
	}

	async function readTask(id: string): Promise<void> {
		if (disposed) return;
		const epoch = accessEpoch;
		try {
			const res = await kernel.call<{ task: TaskRecordV1; result?: unknown }>('task-get', {
				task: id,
			});
			if (disposed || epoch !== accessEpoch) return;
			if (res.success && res.data?.task) {
				error = null;
				const next = res.data.task;
				upsertTask(next);
				const gone = res.warnings?.find((w) => w.code === 'HOST_LOAM_TASK_RESULT_GONE');
				if (res.data.result !== undefined) {
					results.set(id, { result: res.data.result });
				} else if (gone) {
					results.set(id, { resultGoneMessage: gone.message });
				}
				updateRunningCount();
				syncPollers();
				emit();
			} else if (res.error?.code === 'HOST_LOAM_TASK_UNREADABLE') {
				const existingTask = tasks.find((item) => item.id === id);
				if (existingTask) upsertTask({ ...existingTask, state: 'unreadable' });
				results.set(id, {
					unreadableMessage: res.error.message,
					...(res.error.suggestion ? { unreadableSuggestion: res.error.suggestion } : {}),
				});
				seenRunning.delete(id);
				stopPoller(id);
				updateRunningCount();
				emit();
			} else if (res.error?.code === 'NOT_FOUND') {
				tasks = tasks.filter((item) => item.id !== id);
				results.delete(id);
				seenRunning.delete(id);
				stopPoller(id);
				updateRunningCount();
				emit();
			} else {
				error = res.error
					? [res.error.message, res.error.suggestion].filter(Boolean).join('. ')
					: 'Could not read task.';
				emit();
			}
		} catch {
			if (disposed || epoch !== accessEpoch) return;
			error = 'Could not read task.';
			emit();
		}
	}

	async function cancelTask(id: string): Promise<{ ok: boolean; message: string }> {
		if (disposed) return { ok: false, message: '' };
		const epoch = accessEpoch;
		try {
			const res = await kernel.call<{ task: TaskRecordV1 }>('task-cancel', { task: id });
			if (disposed || epoch !== accessEpoch) return { ok: false, message: '' };
			if (res.success && res.data?.task) {
				const next = res.data.task;
				if (next.state === 'cancelled' || next.cancelRequested) userCancelled.add(id);
				upsertTask(next);
				updateRunningCount();
				syncPollers();
				emit();
				const title = commandTitle(next.command);
				const message =
					next.state === 'cancelled'
						? `Cancelled ${title}.`
						: next.cancelRequested
							? `Cancel requested for ${title}.`
							: `${title} is ${next.state}.`;
				return { ok: true, message };
			}
			if (res.error?.code === 'HOST_LOAM_TASK_UNREADABLE') {
				const existingTask = tasks.find((item) => item.id === id);
				if (existingTask) upsertTask({ ...existingTask, state: 'unreadable' });
				results.set(id, {
					unreadableMessage: res.error.message,
					...(res.error.suggestion ? { unreadableSuggestion: res.error.suggestion } : {}),
				});
				seenRunning.delete(id);
				stopPoller(id);
				updateRunningCount();
				emit();
			}
			const message = res.error
				? [res.error.message, res.error.suggestion].filter(Boolean).join('. ')
				: 'Could not cancel task.';
			return { ok: false, message };
		} catch {
			if (disposed || epoch !== accessEpoch) return { ok: false, message: '' };
			return { ok: false, message: 'Could not cancel task.' };
		}
	}

	async function runTaskState(command: string): Promise<{ ok: boolean; text: string }> {
		try {
			const summary = commandSummary(command);
			if (summary?.needsInput) {
				const opened = await kernel.call('palette-run', { command });
				if (opened.success) return { ok: true, text: `Opened ${commandTitle(command)} prompt.` };
				return {
					ok: false,
					text: opened.error
						? [opened.error.message, opened.error.suggestion].filter(Boolean).join('. ')
						: `Could not open ${command}.`,
				};
			}
			const res = await kernel.call(command, {});
			return { ok: res.success, text: formatTaskResult(res) };
		} catch {
			return { ok: false, text: `Could not read ${commandTitle(command)}.` };
		}
	}

	const controller: TasksController = {
		snapshot: () => ({ tasks, results, loading, error }),
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		refresh,
		readTask,
		cancelTask,
		runTaskState,
		appTitle,
		commandTitle,
		taskStateOf,
	};

	const onVisibilityChange = () => {
		if (disposed) return;
		if (!isVisible()) {
			for (const entry of pollers.values()) {
				if (entry.handle !== undefined) {
					clearTimer(entry.handle);
					entry.handle = undefined;
				}
			}
		} else {
			for (const [id, entry] of pollers) schedulePoller(id, entry);
		}
	};
	shell.ownerDocument?.addEventListener('visibilitychange', onVisibilityChange);

	const unsub = kernel.subscribe((event) => {
		if (disposed) return;
		if (accessChanged(event)) {
			accessEpoch++;
			reads++;
			stopAllPollers();
			tasks = [];
			results.clear();
			seenRunning.clear();
			notified.clear();
			userCancelled.clear();
			error = null;
			shell.runningTasks = 0;
			emit();
			void refresh();
		} else if (touchesTasks(event)) {
			void refresh();
		}
	});

	const disposeNow = () => {
		if (disposed) return;
		disposed = true;
		stopAllPollers();
		unsub();
		shell.ownerDocument?.removeEventListener('visibilitychange', onVisibilityChange);
		listeners.clear();
		if (WATCHERS.get(shell)?.controller === controller) WATCHERS.delete(shell);
	};

	const active: ActiveWatcher = {
		kernel,
		controller,
		refs: 1,
		disposeNow,
	};
	WATCHERS.set(shell, active);

	void refresh();

	let released = false;
	return () => {
		if (released) return;
		released = true;
		active.refs--;
		if (active.refs <= 0) disposeNow();
	};
}
