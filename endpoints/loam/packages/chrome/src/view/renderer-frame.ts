/**
 * @fileoverview The shell's side of the renderer frame (phase 7 specification, 3.2 to 3.4, D191): the element, the
 * parent's messages, and a worker view's app port. The frame's own side is `@lushly-dev/loam-renderer`, which the
 * chrome does not import: its three message kinds are written out here, as `renderer/src/protocol.ts` names them.
 * The frame is `sandbox="allow-scripts"` alone, so its origin is opaque: the shell posts to it with `'*'` and never
 * reads a window message from it. Everything on the app port is the author's, untrusted: it reaches the kernel's
 * broker as it came, and the kernel decides.
 */

import type { WorkerViewBroker } from '@lushly-dev/loam-kernel';
import type { CommandResult } from '@lushly-dev/loam-sdk';

/** The renderer frame's only flag: no `allow-same-origin`, no forms, popups or navigation (3.2). */
export const RENDERER_SANDBOX = 'allow-scripts';
/** The parent's start of a worker view, with one port, the app port (3.3). */
export const WORKER_VIEW_MESSAGE = 'loam.worker-view';
/** The parent's later host context (3.3, 4.6). */
export const HOST_CONTEXT_MESSAGE = 'loam.host-context';
/** The parent's start of a handler worker in `handlers.html`, with one port, the app port (3.4). */
export const WORKER_HANDLERS_MESSAGE = 'loam.worker-handlers';

/** 4.6's host context: the theme, `dev.loam/tokens` and the shell's faces as `data:` URLs. */
export interface WorkerHostContext {
	theme: 'light' | 'dark';
	'dev.loam/tokens': Record<string, string>;
	styles?: { css: { fonts: string } };
}

/** A renderer frame's page on the sandbox origin, its flags set before `src`. */
export function rendererFrame(
	document: Document,
	sandboxOrigin: string,
	page: 'index.html' | 'handlers.html',
	title: string
): HTMLIFrameElement {
	const frame = document.createElement('iframe');
	// Before `src`, so the document it loads has the flag from its first byte.
	frame.setAttribute('sandbox', RENDERER_SANDBOX);
	frame.setAttribute('referrerpolicy', 'no-referrer');
	frame.title = title;
	frame.src = new URL(`/sandbox/renderer/${page}`, sandboxOrigin).href;
	return frame;
}

export interface WorkerViewOptions {
	document: Document;
	broker: WorkerViewBroker;
	sandboxOrigin: string;
	title: string;
	/** The version's view bundle, as text. */
	code: string;
	context: WorkerHostContext;
	/** The frame loaded and was sent its start. */
	onStarted?(): void;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/** A call the shell could not answer, so the worker never waits on it. */
function unanswered(cause: unknown): CommandResult {
	const { code, message, suggestion } = (cause ?? {}) as Record<string, unknown>;
	if (typeof code === 'string' && typeof message === 'string')
		return {
			success: false,
			error: { code, message, ...(typeof suggestion === 'string' ? { suggestion } : {}) },
		} as CommandResult;
	reportError(cause);
	return {
		success: false,
		error: {
			code: 'INTERNAL_ERROR',
			message: 'The shell could not answer this call',
			suggestion: 'Try again; this is not the view’s fault.',
		},
	} as CommandResult;
}

/**
 * One worker view (3.3): the renderer frame, sent `loam.worker-view` with the app port once it loads, and later host
 * contexts. On the app port, `{ id, call }` goes to the broker's `call` and is answered `{ id, result }`, `{ log }` goes
 * to its `log`, and anything else is ignored.
 */
export class WorkerView {
	readonly frame: HTMLIFrameElement;
	readonly #broker: WorkerViewBroker;
	readonly #port: MessagePort;
	readonly #far: MessagePort;
	#context: WorkerHostContext;
	#started = false;
	#closed = false;

	constructor({
		document,
		broker,
		sandboxOrigin,
		title,
		code,
		context,
		onStarted,
	}: WorkerViewOptions) {
		this.#broker = broker;
		this.#context = context;
		const frame = rendererFrame(document, sandboxOrigin, 'index.html', title);
		const app = new MessageChannel();
		this.#port = app.port1;
		this.#far = app.port2;
		app.port1.onmessage = ({ data }: MessageEvent) => this.#receive(data);
		frame.addEventListener(
			'load',
			() => {
				if (this.#closed || this.#started) return;
				this.#started = true;
				frame.contentWindow?.postMessage(
					{ kind: WORKER_VIEW_MESSAGE, code, context: this.#context },
					'*',
					[app.port2]
				);
				onStarted?.();
			},
			{ once: true }
		);
		this.frame = frame;
	}

	/** A change of theme, tokens or faces; before the start, the start carries the latest. */
	hostContext(context: WorkerHostContext): void {
		this.#context = context;
		if (!this.#started || this.#closed) return;
		this.frame.contentWindow?.postMessage({ kind: HOST_CONTEXT_MESSAGE, context }, '*');
	}

	#receive(data: unknown): void {
		if (this.#closed || !isObject(data)) return;
		if ('log' in data) {
			this.#broker.log(data.log);
			return;
		}
		const { id, call } = data;
		if (typeof id !== 'number' || !isObject(call)) return;
		const options = call.level !== undefined ? { level: call.level } : {};
		void this.#broker
			.call(call.name, call.input, options, data)
			.catch(unanswered)
			.then((result) => {
				if (this.#closed) return;
				try {
					this.#port.postMessage({ id, result });
				} catch (cause) {
					reportError(cause);
				}
			});
	}

	/** Removes the frame, which ends its worker, and closes the app port. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#port.onmessage = null;
		this.#port.close();
		// Never sent, so still the shell's.
		if (!this.#started) this.#far.close();
		this.frame.remove();
	}
}
