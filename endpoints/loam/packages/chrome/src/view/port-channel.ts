/**
 * @fileoverview A worker's app port as a channel (phase 7 specification, 3.4), in the `worker` chunk: `RpcChannel`'s
 * JSON-RPC, with its gate, over the near end of a `MessageChannel`, never over a window.
 */

import type { FrameAdmit } from '@lushly-dev/loam-kernel';
import { RpcChannel, type RpcMessage } from './channel.js';

/**
 * A worker's app port (phase 7 specification, 3.4): JSON-RPC on the near end of a `MessageChannel` whose far end the
 * worker holds. A message shaped `{ log }`, the worker's console (3.3), is no JSON-RPC: its line goes to `onLog` as it
 * came, and the kernel cuts and counts it. No window message is ever read.
 */
export class PortChannel extends RpcChannel {
	readonly #port: MessagePort;

	constructor(
		port: MessagePort,
		options: { admit?: FrameAdmit; onLog?(line: unknown): void } = {}
	) {
		super(options.admit);
		this.#port = port;
		const { onLog } = options;
		port.onmessage = ({ data }: MessageEvent) => {
			if (typeof data === 'object' && data !== null && !('jsonrpc' in data) && 'log' in data)
				onLog?.((data as { log: unknown }).log);
			else this.receive(data);
		};
	}

	protected send(message: RpcMessage, transfer?: Transferable[]): void {
		if (transfer) this.#port.postMessage(message, transfer);
		else this.#port.postMessage(message);
	}

	protected dispose(): void {
		this.#port.onmessage = null;
		this.#port.close();
	}
}
