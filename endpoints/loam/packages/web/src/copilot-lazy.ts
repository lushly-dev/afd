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

/** Where a panel's subscription is made: the loaded host, or the end of a turn whose load failed. */
type PanelSource = {
	subscribe(session: string, listener: (event: PanelEventV1) => void): (() => void) | undefined;
};

/** `load` makes the real host, once, when it is first needed; a load that failed is tried again by the next need (#5706). */
export function lazyCopilot(
	projection: CopilotProjectionV1,
	load: () => Promise<CopilotHostV1>
): LazyCopilot {
	let loading: Promise<CopilotHostV1> | undefined;
	/** This person's open panels: each makes its subscription on what it is given. */
	const panels = new Set<(source: PanelSource) => void>();
	/** A failed load is reported once, by `host`. */
	const reported = () => {};
	const host = () => {
		if (!loading) {
			loading = load();
			loading.catch((error: unknown) => {
				loading = undefined;
				reportError(error);
			});
			// The panels whose load failed are subscribed by this one, before any turn starts on it.
			for (const attach of panels) loading.then(attach, reported);
		}
		return loading;
	};
	const expected = new Map<string, string>();
	const runner: CopilotRunnerV1 = {
		start(run) {
			host().then(
				(loaded) => {
					// Stopped while the chunk loaded (the person's stop, or a change of person): nothing to start.
					if (!run.signal.aborted) loaded.start(run);
				},
				() => {
					// Stopped meanwhile: its end is recorded, and its panel is not told that it failed.
					if (run.signal.aborted) return;
					// It never ran, so an earlier part of the turn keeps its reply and its usage.
					run.settle({ state: 'failed', failure: { code: 'RUN_ERROR' } });
					// There is no host to tell the turn's own panel, so it hears of the failure here (#5855).
					for (const attach of panels)
						attach({
							subscribe(threadId, listener) {
								if (threadId === run.session.id)
									listener({
										runId: run.runId,
										event: {
											type: 'RUN_ERROR',
											runId: run.runId,
											threadId,
											message: 'RUN_ERROR',
										},
									});
								return undefined;
							},
						});
				}
			);
		},
		// Phase 7's grading request (13.3): the same host, loaded as a turn loads it.
		pick: (request) => host().then((loaded) => loaded.pick(request)),
		reset() {
			expected.clear();
			// They were the previous person's, those of a load still to end among them.
			panels.clear();
			// Nothing has run if nothing loaded: there is no frame to remove.
			loading?.then((loaded) => loaded.reset(), reported);
		},
	};
	return {
		options: {
			...(projection as Pick<CopilotOptionsV1, 'providers' | 'default'>),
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
				const attach = (source: PanelSource) => {
					// Closed, or another person's, by the time it loaded: it hears nothing.
					if (panels.has(attach)) off = source.subscribe(session, listener);
				};
				// Before it is one of `panels`, which a load that starts here would subscribe a second time.
				host().then(attach, reported);
				panels.add(attach);
				return () => {
					panels.delete(attach);
					off?.();
				};
			},
			expectRun(session, runId) {
				expected.set(session, runId);
			},
		},
	};
}
