/**
 * @fileoverview Shell task polling helper (Mail F8, spec §6.6; T-K4): reads a running task via `task-get` every
 * `max(pollIntervalMs, 2 s)`, doubles on each read that changed nothing up to 30 s, resets on any change, pauses while
 * the page/window is hidden, and stops at any finished or unreadable state.
 */

export const TASK_POLL_FLOOR_MS = 2_000;
export const TASK_POLL_CEILING_MS = 30_000;

export type TaskPollState =
	| 'starting'
	| 'working'
	| 'input_required'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'unreadable';

export interface TaskPollSnapshot {
	state: TaskPollState;
	statusMessage?: string;
	pollIntervalMs?: number;
	cancelRequested?: boolean;
}

export interface TaskPollerOptions {
	/** Initial `pollIntervalMs` from the task record, if any. */
	pollIntervalMs?: number;
	/** Read the task once (typically calling `task-get`). Returns the latest snapshot, or `'unreadable'` to stop. */
	read(): Promise<TaskPollSnapshot | 'unreadable'>;
	/** Whether the page/window is currently visible. Defaults to `() => true`. */
	isVisible?(): boolean;
	/** Injectable timer hooks so unit tests run deterministically with fake timers. */
	setTimer?(fn: () => void, ms: number): unknown;
	clearTimer?(handle: unknown): void;
}

export interface TaskPoller {
	/** Start polling (no-op if already running or stopped). */
	start(): void;
	/** Notify the poller that page/window visibility changed. */
	setVisible(visible: boolean): void;
	/** Stop polling permanently. */
	stop(): void;
	/** Current backoff interval in ms, for diagnostics and unit tests. */
	currentDelayMs(): number;
	/** Whether the poller is still active (not stopped / not terminal). */
	active(): boolean;
}

const isRunningState = (state: TaskPollState): boolean =>
	state === 'starting' || state === 'working' || state === 'input_required';

const baseIntervalOf = (pollIntervalMs: number | undefined): number =>
	Math.max(
		typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
			? pollIntervalMs
			: TASK_POLL_FLOOR_MS,
		TASK_POLL_FLOOR_MS
	);

/**
 * Create a poller for one running task (spec §6.6).
 */
export function createTaskPoller(options: TaskPollerOptions): TaskPoller {
	const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer =
		options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	let visible = options.isVisible ? options.isVisible() : true;
	let baseMs = baseIntervalOf(options.pollIntervalMs);
	let delayMs = baseMs;
	let stopped = false;
	let started = false;
	let inFlight = false;
	let handle: unknown;
	let lastSignature: string | undefined;

	const cancelPending = () => {
		if (handle !== undefined) {
			clearTimer(handle);
			handle = undefined;
		}
	};

	const schedule = () => {
		if (stopped || !started || !visible || inFlight || handle !== undefined) return;
		handle = setTimer(() => {
			handle = undefined;
			void tick();
		}, delayMs);
	};

	async function tick(): Promise<void> {
		if (stopped || !visible || inFlight) return;
		inFlight = true;
		try {
			const snap = await options.read();
			if (stopped) return;
			if (snap === 'unreadable' || !isRunningState(snap.state)) {
				stopped = true;
				cancelPending();
				return;
			}
			const nextBase = baseIntervalOf(snap.pollIntervalMs ?? baseMs);
			const sig = `${snap.state}\0${snap.statusMessage ?? ''}\0${snap.cancelRequested === true ? '1' : '0'}`;
			baseMs = nextBase;
			if (lastSignature === undefined || sig !== lastSignature) {
				lastSignature = sig;
				delayMs = nextBase;
			} else {
				delayMs = Math.max(nextBase, Math.min(delayMs * 2, TASK_POLL_CEILING_MS));
			}
		} catch {
			// Transient read failure (e.g. network hiccup): back off up to ceiling without dropping the poller.
			if (!stopped) delayMs = Math.max(baseMs, Math.min(delayMs * 2, TASK_POLL_CEILING_MS));
		} finally {
			inFlight = false;
			if (!stopped && visible) schedule();
		}
	}

	return {
		start() {
			if (stopped || started) return;
			started = true;
			if (options.isVisible) visible = options.isVisible();
			schedule();
		},
		setVisible(next: boolean) {
			if (stopped || visible === next) return;
			visible = next;
			if (!visible) {
				cancelPending();
			} else if (started) {
				schedule();
			}
		},
		stop() {
			stopped = true;
			cancelPending();
		},
		currentDelayMs: () => delayMs,
		active: () => !stopped,
	};
}
