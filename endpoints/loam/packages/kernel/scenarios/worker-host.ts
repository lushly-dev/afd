/**
 * @fileoverview A worker app's handler worker for Loam's runner in Node (phase 7 specification, 3.4; step 6): the
 * handlers bundle run once in its own `node:vm` context, as a dedicated worker would run it, started with
 * `{ kind: 'loam.worker-handlers' }` and one app port, and reached through the chrome's own `PortChannel` and
 * `handlerFrameOver`, loaded from their source by path as `apps.ts` loads the CLI, so the kernel's gate on every message
 * is the one a page's worker meets. No DOM: the runner's kernel has no page.
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { FrameAdmit, HandlerFrame } from '../src/types.js';
import { LOAM } from './apps.js';

const load = <T>(path: string): Promise<T> => import(pathToFileURL(join(LOAM, path)).href);

type Started = (event: { data: unknown; ports: readonly MessagePort[] }) => void;

/** The worker's start message's kind (3.4), as the renderer frame posts it. */
const WORKER_HANDLERS_MESSAGE = 'loam.worker-handlers';

/** Start a handlers bundle as a handler worker, the kernel's gate and its console on the app port. */
export async function openNodeHandlerWorker(
	code: string,
	options: { admit?: FrameAdmit; onLog?(line: unknown): void }
): Promise<HandlerFrame> {
	const [{ PortChannel }, { handlerFrameOver }] = await Promise.all([
		load<{
			PortChannel: new (
				port: MessagePort,
				options?: { admit?: FrameAdmit; onLog?(line: unknown): void }
			) => unknown;
		}>('packages/chrome/src/view/port-channel.ts'),
		load<{ handlerFrameOver(channel: unknown, onClose?: () => void): HandlerFrame }>(
			'packages/chrome/src/view/handler-frame.ts'
		),
	]);
	let started: Started | undefined;
	const scope: Record<string, unknown> = {
		addEventListener: (type: string, listener: Started) => {
			if (type === 'message') started = listener;
		},
		removeEventListener: () => {
			started = undefined;
		},
		console: {},
		setTimeout,
		clearTimeout,
		queueMicrotask,
		structuredClone,
	};
	runInNewContext(code, scope);
	const app = new MessageChannel();
	const channel = new PortChannel(app.port1, {
		...(options.admit ? { admit: options.admit } : {}),
		...(options.onLog ? { onLog: options.onLog } : {}),
	});
	const frame = handlerFrameOver(channel, () => app.port2.close());
	started?.({ data: { kind: WORKER_HANDLERS_MESSAGE, code }, ports: [app.port2] });
	return frame;
}
