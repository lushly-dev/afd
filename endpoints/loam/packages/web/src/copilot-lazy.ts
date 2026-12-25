/**
 * @fileoverview The copilot a deployment names, given to the kernel and the shell at boot without loading it (phase 5
 * specification, 2: "the copilot is never in first paint"). The kernel gets the providers and a runner, the panel a
 * host, and the `copilot` chunk, with the frame's launcher, the model transport and the ports' trusted halves, loads
 * the first time a turn starts or the panel subscribes. The run id the panel's `ChatClient` chose is held here,
 * synchronously, so the kernel's `copilot-message-send` reads it whether or not the chunk has loaded.
 */

import type {
	CopilotHostV1,
	CopilotOptionsV1,
	CopilotProviderV1,
	CopilotRunnerV1,
	PanelEventV1,
} from '@lushly-dev/loam-kernel/copilot';
import type { CopilotProjectionV1 } from '@lushly-dev/loam-manifest';

/** The panel's side of the host: what the shell gives `loam-copilot-panel`. */
export interface CopilotPanelHost {
	subscribe(session: string, listener: (event: PanelEventV1) => void): () => void;
	expectRun(session: string, runId: string): void;
}

export interface LazyCopilot {
	/** The kernel's `copilot` option: the providers, never a key or an endpoint, and the runner. */
	options: CopilotOptionsV1;
	/** The panel's host. */
	panel: CopilotPanelHost;
}

/** `load` makes the real host, once, when it is first needed; a load that failed is tried again by the next need (#5706). */
export function lazyCopilot(
	projection: CopilotProjectionV1,
	load: () => Promise<CopilotHostV1>
): LazyCopilot {
	let loading: Promise<CopilotHostV1> | undefined;
	/** The panel's subscriptions whose load failed: the load that succeeds makes them, before any turn starts on it. */
	const missed = new Set<(loaded: CopilotHostV1) => void>();
	const host = () => {
		loading ??= load().then(
			(loaded) => {
				for (const attach of missed) attach(loaded);
				missed.clear();
				return loaded;
			},
			(error: unknown) => {
				loading = undefined;
				throw error;
			}
		);
		return loading;
	};
	const expected = new Map<string, string>();
	const runner: CopilotRunnerV1 = {
		start(run) {
			void host().then(
				(loaded) => {
					// Stopped while the chunk loaded (the person's stop, or a change of person): nothing to start.
					if (!run.signal.aborted) loaded.start(run);
				},
				(error: unknown) => {
					reportError(error);
					run.settle({
						state: 'failed',
						reply: '',
						usage: { inputTokens: 0, outputTokens: 0 },
						failure: { code: 'RUN_ERROR' },
					});
				}
			);
		},
		// Phase 7's grading request (13.3): the same host, loaded as a turn loads it.
		pick: (request) => host().then((loaded) => loaded.pick(request)),
		reset() {
			expected.clear();
			// The subscriptions so far were the previous person's, those of a load still to fail among them.
			const forget = () => missed.clear();
			forget();
			// Nothing has run if nothing loaded: there is no frame to remove.
			void loading?.then((loaded) => loaded.reset(), forget);
		},
	};
	return {
		options: {
			providers: projection.providers as CopilotProviderV1[],
			default: projection.default,
			runner,
			takeRunId(session) {
				const runId = expected.get(session);
				expected.delete(session);
				return runId;
			},
		},
		panel: {
			subscribe(session, listener) {
				let off: (() => void) | undefined;
				let cancelled = false;
				const attach = (loaded: CopilotHostV1) => {
					if (!cancelled) off = loaded.subscribe(session, listener);
				};
				void host().then(attach, (error: unknown) => {
					missed.add(attach);
					reportError(error);
				});
				return () => {
					cancelled = true;
					off?.();
				};
			},
			expectRun(session, runId) {
				expected.set(session, runId);
			},
		},
	};
}
