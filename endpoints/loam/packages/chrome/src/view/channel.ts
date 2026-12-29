/**
 * @fileoverview The shell's end of a sandbox proxy (phase 1 specification, 6.1 and 6.3): the outer iframe,
 * the check on every message, and JSON-RPC over it. A view and a handler frame each speak through one.
 * Whatever arrives is untrusted, so only a message from this frame's window, from the sandbox's origin,
 * of the shape JSON-RPC says, is read at all. A worker app's handler worker speaks the same JSON-RPC over
 * its app port instead (`port-channel.ts`, phase 7 specification, 3.4).
 */

import type { FrameAdmit, FrameRefusal } from '@lushly-dev/loam-kernel';

/** What the outer iframe may do: a child frame takes only flags its parent has. */
export const PROXY_SANDBOX = 'allow-scripts allow-same-origin allow-forms';

const PROXY_READY = 'ui/notifications/sandbox-proxy-ready';
const RESOURCE_READY = 'ui/notifications/sandbox-resource-ready';

export interface ChannelOptions {
	document: Document;
	sandboxOrigin: string;
	/** The app's title: the iframe's name, and the proxy's document title. */
	title: string;
	/** The HTML the proxy renders once it is ready. */
	html: string;
	/**
	 * The kernel's gate on every message the frame sends, called before anything reads it (phase 4 specification, section
	 * 11's `messageBytes`): a refused request is answered with the refusal, a refused reply fails the request it answers,
	 * and a refused notification is dropped.
	 */
	admit?: FrameAdmit | undefined;
}

export type RequestHandler = (method: string, params: unknown) => Promise<unknown>;
export type NotificationHandler = (method: string, params: unknown) => void;

interface RpcError {
	code: number;
	message: string;
	data?: unknown;
}

export interface RpcMessage {
	jsonrpc: '2.0';
	id?: unknown;
	method?: unknown;
	params?: unknown;
	result?: unknown;
	error?: RpcError;
}

/** A JSON-RPC error answered to the shell's own request. */
export class ChannelError extends Error {
	readonly code: number;

	constructor(error: RpcError) {
		super(typeof error?.message === 'string' ? error.message : 'The frame refused the request');
		this.name = 'ChannelError';
		this.code = error?.code;
	}
}

/** The channel closed, or the caller's signal aborted, before an answer came. */
export class ChannelClosed extends Error {
	constructor(message = 'The frame is gone') {
		super(message);
		this.name = 'ChannelClosed';
	}
}

const isId = (id: unknown): id is number | string =>
	typeof id === 'number' || typeof id === 'string';

function refusalError(refused: FrameRefusal): RpcError {
	return {
		code: refused.rpcCode,
		message: refused.message,
		data: {
			code: refused.code,
			suggestion: refused.suggestion,
			...(refused.details ? { details: refused.details } : {}),
		},
	};
}

/**
 * A refusal the kernel coded goes back with its JSON-RPC code, and `data: { code, suggestion }`, which is
 * what the SDK reads (9.5, 11.2). Anything else is the shell's own failure, whose text a view has no
 * need of: it goes to the page's console.
 */
export function rpcErrorOf(cause: unknown): RpcError {
	const { code, message, suggestion, details } = (cause ?? {}) as {
		code?: unknown;
		message?: unknown;
		suggestion?: unknown;
		details?: { rpcCode?: unknown } & Record<string, unknown>;
	};
	if (typeof code !== 'string' || typeof message !== 'string') {
		reportError(cause);
		return { code: -32603, message: 'The shell could not answer this request' };
	}
	const { rpcCode, ...rest } = details ?? {};
	return {
		code: typeof rpcCode === 'number' ? rpcCode : -32603,
		message,
		// The refusal's details cross the frame too, as `QUOTA_EXCEEDED`'s `{ kind, limit, used }` (section 11).
		data: {
			code,
			...(typeof suggestion === 'string' ? { suggestion } : {}),
			...(Object.keys(rest).length > 0 ? { details: rest } : {}),
		},
	};
}

type Outgoing = Omit<RpcMessage, 'jsonrpc'>;

/**
 * JSON-RPC to one frame or worker over a shared channel, with per-call `MessagePort`s beside it (#860). Every message
 * that arrives passes the kernel's `admit` before anything reads it. A subclass says how a message is posted on the
 * shared channel and what else closing it ends; it feeds what arrives there to `receive`.
 */
export abstract class RpcChannel {
	readonly #admit: FrameAdmit | undefined;
	readonly #pending = new Map<
		number,
		{ resolve(value: unknown): void; reject(error: Error): void }
	>();
	readonly #ports = new Set<MessagePort>();
	#nextId = 1;
	#closed = false;
	onRequest: RequestHandler = (method) =>
		Promise.reject({ code: 'VIEW_CALL_REFUSED', message: `No method ${method}` });
	onNotification: NotificationHandler = () => {};

	constructor(admit?: FrameAdmit) {
		this.#admit = admit;
	}

	/** Posts one whole message on the shared channel. Never called once the channel is closed. */
	protected abstract send(message: RpcMessage, transfer?: Transferable[]): void;

	/** What else closing ends: the frame, the port. */
	protected abstract dispose(): void;

	/** A method on the shared channel the channel answers itself, before `onRequest` or `onNotification`. */
	protected intercept(_method: string): boolean {
		return false;
	}

	/** A message that arrived on the shared channel, as it came. */
	protected receive(data: unknown): void {
		this.#dispatch(data, (message) => this.post(message));
	}

	/** The kernel's gate first, then JSON-RPC dispatch. With `handler`, scoped to a per-call port (requests only). */
	#dispatch(data: unknown, send: (message: Outgoing) => void, handler?: RequestHandler): void {
		const m = data as RpcMessage | null | undefined;
		const refused = this.#admit?.(data);
		if (refused) {
			if (typeof m?.method === 'string') {
				if (isId(m.id)) send({ id: m.id, error: refusalError(refused) });
			} else if (!handler) {
				this.#settle(m?.id, new ChannelError(refusalError(refused)));
			}
			return;
		}
		if (typeof m !== 'object' || m?.jsonrpc !== '2.0') return;
		if (typeof m.method === 'string') {
			if (!handler && this.intercept(m.method)) return;
			if (isId(m.id)) void this.#answer(m.id, m.method, m.params, handler ?? this.onRequest, send);
			else if (!handler) this.onNotification(m.method, m.params);
			return;
		}
		if (!handler) this.#settle(m.id, m.error ? new ChannelError(m.error) : undefined, m.result);
	}

	#settle(id: unknown, error?: Error, result?: unknown): void {
		const waiting = typeof id === 'number' ? this.#pending.get(id) : undefined;
		if (!waiting) return;
		this.#pending.delete(id as number);
		if (error) waiting.reject(error);
		else waiting.resolve(result);
	}

	async #answer(
		id: number | string,
		method: string,
		params: unknown,
		handler: RequestHandler,
		send: (message: Outgoing) => void
	): Promise<void> {
		try {
			send({ id, result: await handler(method, params) });
		} catch (cause) {
			send({ id, error: rpcErrorOf(cause) });
		}
	}

	protected post(message: Outgoing, transfer?: Transferable[]): void {
		if (this.#closed) return;
		this.send({ jsonrpc: '2.0', ...message }, transfer);
	}

	/** Answer JSON-RPC requests on a per-call `MessagePort` transferred to the frame (#860). */
	servePort(port: MessagePort, onRequest?: RequestHandler): () => void {
		if (this.#closed) {
			port.close();
			return () => {};
		}
		const handler: RequestHandler =
			onRequest ?? ((method, params) => this.onRequest(method, params));
		const send = (message: Outgoing) => {
			if (this.#ports.has(port)) port.postMessage({ jsonrpc: '2.0', ...message });
		};
		port.onmessage = ({ data }) => {
			if (this.#ports.has(port)) this.#dispatch(data, send, handler);
		};
		this.#ports.add(port);
		return () => {
			if (!this.#ports.delete(port)) return;
			port.onmessage = null;
			port.close();
		};
	}

	request(
		method: string,
		params: unknown,
		signal?: AbortSignal,
		transfer?: Transferable[]
	): Promise<unknown> {
		if (this.#closed) return Promise.reject(new ChannelClosed());
		if (signal?.aborted) return Promise.reject(new ChannelClosed('The call was aborted'));
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const onAbort = (): void => {
				this.#pending.delete(id);
				reject(new ChannelClosed('The call was aborted'));
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			this.#pending.set(id, {
				resolve(value) {
					signal?.removeEventListener('abort', onAbort);
					resolve(value);
				},
				reject(error) {
					signal?.removeEventListener('abort', onAbort);
					reject(error);
				},
			});
			this.post({ id, method, params }, transfer);
		});
	}

	notify(method: string, params: unknown): void {
		this.post({ method, params });
	}

	/** Stop listening, end what the channel holds, and fail whatever was waiting. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const port of this.#ports) {
			port.onmessage = null;
			port.close();
		}
		this.#ports.clear();
		this.dispose();
		for (const waiting of this.#pending.values()) waiting.reject(new ChannelClosed());
		this.#pending.clear();
	}
}

/** A sandbox proxy's channel: the outer iframe on the sandbox origin, read only from that frame's window. */
export class ProxyChannel extends RpcChannel {
	readonly frame: HTMLIFrameElement;
	readonly #view: Window;
	readonly #sandboxOrigin: string;
	readonly #html: string;
	#sentHtml = false;

	constructor({ document, sandboxOrigin, title, html, admit }: ChannelOptions) {
		super(admit);
		this.#view = document.defaultView ?? window;
		this.#sandboxOrigin = sandboxOrigin;
		this.#html = html;
		const frame = document.createElement('iframe');
		// Before `src`, so the document it loads has these flags from its first byte.
		frame.setAttribute('sandbox', PROXY_SANDBOX);
		frame.setAttribute('referrerpolicy', 'no-referrer');
		frame.title = title;
		const url = new URL('/sandbox/proxy.html', sandboxOrigin);
		url.searchParams.set('host', this.#view.location.origin);
		url.searchParams.set('title', title);
		frame.src = url.href;
		this.frame = frame;
		this.#view.addEventListener('message', this.#onMessage);
	}

	#onMessage = (event: MessageEvent): void => {
		if (event.source !== this.frame.contentWindow || event.origin !== this.#sandboxOrigin) return;
		this.receive(event.data);
	};

	protected override intercept(method: string): boolean {
		if (method !== PROXY_READY) return false;
		if (!this.#sentHtml) {
			this.#sentHtml = true;
			this.post({ method: RESOURCE_READY, params: { html: this.#html } });
		}
		return true;
	}

	protected send(message: RpcMessage, transfer?: Transferable[]): void {
		const target = this.frame.contentWindow;
		if (transfer) target?.postMessage(message, this.#sandboxOrigin, transfer);
		else target?.postMessage(message, this.#sandboxOrigin);
	}

	protected dispose(): void {
		this.#view.removeEventListener('message', this.#onMessage);
		this.frame.remove();
	}
}
