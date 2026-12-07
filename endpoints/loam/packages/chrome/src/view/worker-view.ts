/**
 * @fileoverview A worker app's view in main (phase 7 specification, 3.2, 3.3 and 4.6): in a `loam-view-frame`, whose
 * loading and failed states it uses, the renderer frame instead of the view frame. It reads the view's bundle through
 * the surface's worker broker, starts the frame with 4.6's host context once it loads, and sends a later theme, token
 * or face change as `loam.host-context`. The frame tells the shell nothing of the tree, so the view is ready once
 * started. Its broker is the surface's, closed over the scope the view opened in, as a view frame's is (phase 2, 3.6).
 */

import { viewFonts } from './fonts.js';
import { type WorkerHostContext, WorkerView } from './renderer-frame.js';
import { readTokens } from './tokens.js';
import type { LoamViewFrame, ViewFrameFailure, ViewFrameOptions } from './view-frame.js';

/** No start by then, and the view fails, as a view frame's `VIEW_READY_TIMEOUT_MS`. */
export const WORKER_VIEW_READY_TIMEOUT_MS = 15_000;

/** Each element's running worker view, so a restart ends the one before it. */
const running = new WeakMap<LoamViewFrame, () => void>();

/** Starts a worker view in `frame`; the returned function ends it, and its frame and port, at once. */
export function startWorkerView(frame: LoamViewFrame, options: ViewFrameOptions): () => void {
	running.get(frame)?.();
	const document = frame.ownerDocument;
	let view: WorkerView | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let appearance: MutationObserver | undefined;
	let fonts = '';
	let stopped = false;
	const stop = (): void => {
		stopped = true;
		clearTimeout(timer);
		appearance?.disconnect();
		view?.close();
		if (running.get(frame) === stop) running.delete(frame);
	};
	const fail = (failure: ViewFrameFailure): void => {
		stop();
		frame.failure = failure;
		frame.state = 'failed';
		options.onSettled?.(true);
	};
	const context = (): WorkerHostContext => ({
		theme: options.theme(),
		'dev.loam/tokens': readTokens(document),
		...(fonts !== '' ? { styles: { css: { fonts } } } : {}),
	});
	running.set(frame, stop);
	void (async () => {
		const broker = options.worker;
		if (!broker) {
			fail({
				code: 'APP_WORKER_UNAVAILABLE',
				message: 'This app’s view runs in a worker, which this shell cannot start.',
				suggestion: 'Open it where worker apps are offered.',
			});
			return;
		}
		const { sandboxOrigin } = broker;
		if (!sandboxOrigin) {
			fail({
				code: 'VIEW_SANDBOX_ORIGIN_INVALID',
				message: 'A view app needs a sandbox on a second origin.',
				suggestion: 'Deploy `dist/sandbox/` on a second origin and set `[sandbox] origin`.',
			});
			return;
		}
		// Read beside the bundle: after the first view, the faces are already built.
		const faces = viewFonts(document);
		let code: string;
		try {
			code = await broker.code(options.resource);
		} catch (cause) {
			const { code: failed, message, suggestion } = (cause ?? {}) as Partial<ViewFrameFailure>;
			fail({
				code: failed ?? 'VIEW_RESOURCE_UNAVAILABLE',
				message: message ?? 'The view could not be read from the app.',
				suggestion: suggestion ?? 'Check the app, and open it again.',
			});
			return;
		}
		if (stopped || !frame.isConnected) return;
		const started = new WorkerView({
			document,
			broker,
			sandboxOrigin,
			title: options.heading,
			code,
			context: context(),
			onStarted: () => {
				clearTimeout(timer);
				frame.state = 'ready';
				options.onSettled?.(false);
			},
		});
		view = started;
		void faces.then((css) => {
			if (css === '' || stopped) return;
			fonts = css;
			started.hostContext(context());
		});
		// A change of theme or density reaches the frame as `loam.host-context` (4.6).
		appearance = new (document.defaultView ?? window).MutationObserver(() =>
			started.hostContext(context())
		);
		appearance.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['data-loam-theme', 'data-loam-density'],
		});
		timer = setTimeout(() => {
			fail({
				code: 'VIEW_READY_TIMEOUT',
				message: `${options.heading} did not start in time.`,
				suggestion: 'Reopen it, and check that the deployment serves `sandbox/renderer/`.',
			});
		}, WORKER_VIEW_READY_TIMEOUT_MS);
		frame.shadowRoot?.querySelector('.frame')?.append(started.frame);
	})();
	return stop;
}
