/**
 * @fileoverview The renderer frame's bootstrap (phase 7 specification, 3.2, 3.3 and 3.5): a classic script in an
 * opaque-origin frame (`sandbox="allow-scripts"` alone). It acts only on its parent's two messages. On
 * `loam.worker-view` it makes the tree port's `MessageChannel`, starts one dedicated worker from a `blob:` of the view
 * bundle, and transfers to it the tree port's other end and the app port, nothing else; on `loam.host-context` it
 * applies the context and forwards it on the tree port. One worker view per frame. It creates no peer connection,
 * evaluates no string, imports nothing at run time, and loads no author code as a script.
 */

import { applyHostContext } from './host-context.js';
import {
	HOST_CONTEXT_MESSAGE,
	type RendererHostContext,
	WORKER_VIEW_MESSAGE,
	type WorkerViewHandoff,
} from './protocol.js';
import { type Renderer, startRenderer } from './renderer.js';

let renderer: Renderer | undefined;

/**
 * The view's root, node `0` (4.1), in the frame's body. The bootstrap runs in `<head>`, so a start that arrives while
 * the parser waits on `kit.js` finds no body yet: the root then waits for it, and the tree builds into it meanwhile.
 */
function makeRoot(): Element {
	const root = document.createElement('main');
	if (document.body) document.body.append(root);
	else
		document.addEventListener('DOMContentLoaded', () => document.body.append(root), {
			once: true,
		});
	return root;
}

// A form never submits: the sandbox and `form-action 'none'` refuse it already (3.5), and this keeps the refusal quiet.
document.addEventListener('submit', (event) => event.preventDefault(), true);

window.addEventListener('message', (event) => {
	// Only the parent that made this frame: never a worker, a view or another window (3.5).
	if (event.source !== window.parent) return;
	const data = event.data as { kind?: unknown; code?: unknown; context?: unknown } | null;
	if (typeof data !== 'object' || data === null) return;
	const context = (
		typeof data.context === 'object' && data.context !== null ? data.context : {}
	) as RendererHostContext;
	if (data.kind === HOST_CONTEXT_MESSAGE) {
		if (event.ports.length !== 0) return;
		applyHostContext(document, context);
		renderer?.hostContext(context);
		return;
	}
	if (data.kind !== WORKER_VIEW_MESSAGE) return;
	const appPort = event.ports[0];
	if (renderer || typeof data.code !== 'string' || event.ports.length !== 1 || !appPort) return;
	applyHostContext(document, context);
	const tree = new MessageChannel();
	renderer = startRenderer(tree.port1, makeRoot(), {
		prefix: 't1-',
		hasFocus: () => document.hasFocus(),
	});
	const url = URL.createObjectURL(new Blob([data.code], { type: 'text/javascript' }));
	// The URL stays: the frame holds one worker for its life, and an engine may still be fetching it.
	const worker = new Worker(url);
	const handoff: WorkerViewHandoff = { kind: WORKER_VIEW_MESSAGE, context };
	worker.postMessage(handoff, [tree.port2, appPort]);
});
