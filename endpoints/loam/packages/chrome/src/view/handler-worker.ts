/**
 * @fileoverview A worker app's handler worker in a page (phase 7 specification, 3.4; D192): a hidden renderer frame,
 * `<sandbox origin>/sandbox/renderer/handlers.html` under `sandbox="allow-scripts"` alone, sent the version's handlers
 * bundle with one port, the app port, once it loads. Over that port the worker speaks phase 1's 6.3 protocol, each
 * call on its own port (D201), and its console as `{ log }` lines. The kernel reaches it through the same
 * `HandlerFrame` as D61's frame, and decides everything: this only carries messages. No window message is read, and
 * a frame that never loads, or a worker that never says it is ready, is the kernel's to time out.
 */

import type { FrameAdmit, HandlerFrame } from '@lushly-dev/loam-kernel';
import { handlerFrameOver } from './handler-frame.js';
import { PortChannel } from './port-channel.js';
import { rendererFrame, WORKER_HANDLERS_MESSAGE } from './renderer-frame.js';

export interface HandlerWorkerOptions {
	document: Document;
	sandboxOrigin: string;
	title: string;
	/** The version's handlers bundle, as text: the worker's own script. */
	code: string;
	/** The kernel's gate on every JSON-RPC message the worker sends, on the app port and on each call's port. */
	admit?: FrameAdmit;
	/** Each `{ log }` line the worker posts on the app port, as it came: the kernel cuts, counts and keeps it (3.3). */
	onLog?(line: unknown): void;
}

export function openHandlerWorker(options: HandlerWorkerOptions): HandlerFrame {
	const { document, sandboxOrigin, title, code, admit, onLog } = options;
	const frame = rendererFrame(document, sandboxOrigin, 'handlers.html', title);
	frame.hidden = true;
	frame.setAttribute('aria-hidden', 'true');
	frame.setAttribute('tabindex', '-1');
	const app = new MessageChannel();
	const channel = new PortChannel(app.port1, {
		...(admit ? { admit } : {}),
		...(onLog ? { onLog } : {}),
	});
	let sent = false;
	frame.addEventListener(
		'load',
		() => {
			if (sent) return;
			sent = true;
			// The frame's origin is opaque, so no origin names it; only its own parent's message is read there (3.5).
			frame.contentWindow?.postMessage({ kind: WORKER_HANDLERS_MESSAGE, code }, '*', [app.port2]);
		},
		{ once: true }
	);
	const handlers = handlerFrameOver(channel, () => {
		frame.remove();
		if (!sent) app.port2.close();
		sent = true;
	});
	document.body.append(frame);
	return handlers;
}
