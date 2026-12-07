/**
 * @fileoverview The handler frame's script (phase 7 specification, 3.4, D192): a classic script in a hidden frame with
 * the renderer frame's element and policy (3.2), served from the renderer's path as `handlers.html`. It acts only on
 * its parent's `loam.worker-handlers`, which carries the version's handlers bundle and transfers one port, the app
 * port: it starts one dedicated worker from a `blob:` of the bundle and transfers the app port to it, nothing else.
 * One handler worker per frame. It holds no tree, no kit and no renderer, creates no peer connection, evaluates no
 * string, imports nothing at run time, and loads no author code as a script.
 */

import { WORKER_HANDLERS_MESSAGE, type WorkerHandlersHandoff } from './protocol.js';

let started = false;

window.addEventListener('message', (event) => {
	// Only the parent that made this frame: never a worker, a view or another window (3.5).
	if (event.source !== window.parent || started) return;
	const data = event.data as { kind?: unknown; code?: unknown } | null;
	if (typeof data !== 'object' || data === null || data.kind !== WORKER_HANDLERS_MESSAGE) return;
	const appPort = event.ports[0];
	if (typeof data.code !== 'string' || event.ports.length !== 1 || !appPort) return;
	started = true;
	const url = URL.createObjectURL(new Blob([data.code], { type: 'text/javascript' }));
	// The URL stays: the frame holds one worker for its life, and an engine may still be fetching it.
	let worker: Worker;
	try {
		worker = new Worker(url);
	} catch {
		// No worker here (3.6): said on the app port, so the kernel refuses the app rather than waiting it out.
		appPort.postMessage({ jsonrpc: '2.0', method: 'dev.loam/worker-unavailable' });
		return;
	}
	const handoff: WorkerHandlersHandoff = { kind: WORKER_HANDLERS_MESSAGE };
	worker.postMessage(handoff, [appPort]);
});
