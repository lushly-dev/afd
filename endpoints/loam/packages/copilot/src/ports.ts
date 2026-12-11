/**
 * @fileoverview The ports' runtime halves (phase 5 specification, 3.2 and 4.2). Every message they send is one the
 * kernel's half defines; anything else is refused there. The model port's `fetch` keeps only a request's body:
 * its URL and headers, the placeholder key among them, never leave the runtime, and the trusted host builds the
 * request.
 */

import type {
	AgentPortV1,
	CommandResultLike,
	CopilotProviderV1,
	DelegationBeginResultV1,
	DelegationEndResultV1,
	EffectiveDelegationBudgetV1,
	ModelPortV1,
	PortLike,
	ToolDescriptorV1,
} from './types.js';

/** The agent port's runtime half: `call`, `listCommands`, `confirmation`, `unit`, and delegation control (3.2, 9.5). */
export class AgentPort implements AgentPortV1 {
	#next = 1;
	#closed?: { code: string; message: string };
	#signal?: AbortSignal;
	#onAbort?: () => void;
	readonly #pending = new Map<
		number,
		(reply: { result: unknown; ports?: readonly PortLike[] }) => void
	>();

	constructor(
		private readonly port: PortLike,
		signal?: AbortSignal
	) {
		port.onmessage = ({ data, ports }) => {
			const msg = (data ?? {}) as {
				id?: number;
				key?: string;
				result?: unknown;
				code?: string;
				message?: string;
			};
			if (msg.key === 'closed') {
				this.close(
					typeof msg.code === 'string' ? msg.code : 'COPILOT_STOPPED',
					typeof msg.message === 'string' ? msg.message : 'Port closed'
				);
				return;
			}
			if (typeof msg.id !== 'number') return;
			this.#pending.get(msg.id)?.({ result: msg.result, ...(ports ? { ports } : {}) });
			this.#pending.delete(msg.id);
		};
		if (signal) {
			this.#signal = signal;
			this.#onAbort = () => this.close('COPILOT_STOPPED', 'Aborted');
			if (signal.aborted) this.#onAbort();
			else signal.addEventListener('abort', this.#onAbort, { once: true });
		}
	}

	/** Settle all pending requests cleanly when the port or run tears down (9.5). */
	close(code = 'COPILOT_STOPPED', message = 'Port closed'): void {
		if (this.#closed) return;
		this.#closed = { code, message };
		if (this.#signal && this.#onAbort) {
			this.#signal.removeEventListener('abort', this.#onAbort);
			this.#onAbort = undefined;
		}
		const terminal = { result: { success: false, error: { code, message } } };
		for (const resolve of this.#pending.values()) resolve(terminal);
		this.#pending.clear();
	}

	#askWithPorts(
		message: Record<string, unknown>
	): Promise<{ result: unknown; ports?: readonly PortLike[] }> {
		if (this.#closed) {
			return Promise.resolve({ result: { success: false, error: this.#closed } });
		}
		const id = this.#next++;
		return new Promise((resolve) => {
			this.#pending.set(id, resolve);
			try {
				this.port.postMessage({ id, ...message });
			} catch {
				this.#pending.delete(id);
				resolve({
					result: {
						success: false,
						error: { code: 'COPILOT_STOPPED', message: 'Port is closed' },
					},
				});
			}
		});
	}

	async #ask(message: Record<string, unknown>): Promise<unknown> {
		return (await this.#askWithPorts(message)).result;
	}

	call(name: string, input: unknown): Promise<CommandResultLike> {
		return this.#ask({ key: 'call', name, input: input ?? {} }) as Promise<CommandResultLike>;
	}

	async listCommands(): Promise<ToolDescriptorV1[]> {
		const listed = await this.#ask({ key: 'listCommands' });
		return Array.isArray(listed) ? (listed as ToolDescriptorV1[]) : [];
	}

	confirmation(notification: string): Promise<CommandResultLike> {
		return this.#ask({ key: 'confirmation', notification }) as Promise<CommandResultLike>;
	}

	unit(unit: string, text: string): Promise<CommandResultLike> {
		return this.#ask({ key: 'unit', unit, text }) as Promise<CommandResultLike>;
	}

	async delegateBegin(request: {
		specialist: string;
		input: unknown;
		budget?: Partial<EffectiveDelegationBudgetV1>;
		agentMember?: string;
	}): Promise<DelegationBeginResultV1> {
		const message: Record<string, unknown> = {
			key: 'delegate-begin',
			specialist: request.specialist,
			input: request.input ?? {},
			...(request.budget !== undefined ? { budget: request.budget } : {}),
			...(request.agentMember !== undefined ? { agentMember: request.agentMember } : {}),
		};
		const { result, ports } = await this.#askWithPorts(message);
		const reply = (result ?? {}) as Record<string, unknown>;
		if (reply.ok !== true) {
			const error = (reply.error ?? {
				code: 'COPILOT_PORT_REFUSED',
				message: 'Delegation was refused',
			}) as { code: string; message?: string; suggestion?: string };
			return { ok: false, error };
		}
		const [agentPort, modelPort] = ports ?? [];
		if (!agentPort || !modelPort) {
			return {
				ok: false,
				error: {
					code: 'COPILOT_PORT_REFUSED',
					message: 'Child delegation ports were not transferred',
				},
			};
		}
		return {
			ok: true,
			delegation: String(reply.delegation ?? ''),
			budget: reply.budget as EffectiveDelegationBudgetV1,
			tools: Array.isArray(reply.tools) ? (reply.tools as ToolDescriptorV1[]) : [],
			instructions: String(reply.instructions ?? ''),
			...(typeof reply.guidance === 'string' ? { guidance: reply.guidance } : {}),
			...(Object.hasOwn(reply, 'input') ? { input: reply.input } : {}),
			agentPort,
			modelPort,
		};
	}

	async delegateEnd(request: {
		delegation: string;
		state: 'done' | 'limit' | 'stopped' | 'failed';
		output?: string;
		errorCode?: string;
	}): Promise<DelegationEndResultV1> {
		const message: Record<string, unknown> = {
			key: 'delegate-end',
			delegation: request.delegation,
			state: request.state,
			...(request.output !== undefined ? { output: request.output } : {}),
			...(request.errorCode !== undefined ? { errorCode: request.errorCode } : {}),
		};
		const reply = (await this.#ask(message)) as DelegationEndResultV1 | undefined;
		return (
			reply ?? {
				ok: false,
				error: { code: 'COPILOT_PORT_REFUSED', message: 'Delegation end was refused' },
			}
		);
	}

	/** Any message, for the tests that check the kernel's half refuses it. */
	raw(message: Record<string, unknown>): Promise<unknown> {
		return this.#ask(message);
	}
}

interface Sink {
	controller: ReadableStreamDefaultController<Uint8Array>;
}

interface OpenedStream {
	stream: string;
	readable: ReadableStream<Uint8Array>;
}

interface Answer {
	resolve(opened: OpenedStream): void;
	reject(error: Error): void;
}

/**
 * A streamed response whose body's reader does nothing on `releaseLock()`, which TanStack AI calls at the end of every
 * answer (#4432). WebKit before 2.55.1 (https://bugs.webkit.org/show_bug.cgi?id=330031) holds a lock there while its
 * JavaScript allocates; when that allocation starts a garbage collection, marking waits for the same lock and the
 * worker never runs again. If it was also compiling, its collection holds the JIT's process-wide lock, and the page
 * freezes at its own next collection. Nothing reads a body again once its reader ends, so its lock can stay held.
 * Remove this when every WebKit that Loam supports has the fix.
 */
function withoutReleaseLock(response: Response): Response {
	const body = response.body;
	if (!body) return response;
	const getReader = body.getReader.bind(body) as (
		...args: unknown[]
	) => ReadableStreamDefaultReader<Uint8Array>;
	// Set on this body alone: `Response.body` answers the same object each time.
	Object.defineProperty(body, 'getReader', {
		value: (...args: unknown[]) =>
			Object.defineProperty(getReader(...args), 'releaseLock', { value: () => undefined }),
	});
	return response;
}

/** The model port's runtime half: `send({ provider, body })` gives a stream id, and its chunks arrive by id. */
export class ModelPort implements ModelPortV1 {
	#next = 1;
	#closed?: { code: string; message: string };
	#signal?: AbortSignal;
	#onAbort?: () => void;
	readonly #answers = new Map<number, Answer>();
	readonly #streams = new Map<string, Sink>();
	readonly #status = new Map<string, (status: number) => void>();

	constructor(
		private readonly port: PortLike,
		signal?: AbortSignal
	) {
		port.onmessage = ({ data }) => {
			const message = (data ?? {}) as {
				id?: number;
				key?: string;
				stream?: string;
				chunk?: Uint8Array;
				status?: number;
				code?: string;
				message?: string;
				error?: { code?: string; message?: string };
			};
			if (message.key === 'closed') {
				this.close(
					typeof message.code === 'string' ? message.code : 'COPILOT_STOPPED',
					typeof message.message === 'string' ? message.message : 'Model port closed'
				);
				return;
			}
			if (typeof message.id === 'number') {
				const answer = this.#answers.get(message.id);
				this.#answers.delete(message.id);
				if (!answer) return;
				if (message.error || typeof message.stream !== 'string') {
					const error = new Error(message.error?.message ?? 'The model port refused the request');
					(error as Error & { code?: string }).code = message.error?.code ?? 'COPILOT_PORT_REFUSED';
					answer.reject(error);
				} else {
					const stream = message.stream;
					// Register the sink before resolving so chunks or `done` delivered before the next microtask
					// are buffered in the stream rather than dropped (#2811).
					const readable = new ReadableStream<Uint8Array>({
						start: (controller) => {
							this.#streams.set(stream, { controller });
						},
						cancel: () => {
							try {
								this.port.postMessage({ key: 'cancel', stream });
							} catch {}
							this.#streams.delete(stream);
						},
					});
					answer.resolve({ stream, readable });
				}
				return;
			}
			const sink = message.stream ? this.#streams.get(message.stream) : undefined;
			if (!sink || !message.stream) return;
			if (message.key === 'chunk' && message.chunk) {
				try {
					sink.controller.enqueue(message.chunk);
				} catch {}
			}
			if (message.key === 'done') {
				this.#streams.delete(message.stream);
				this.#status.get(message.stream)?.(message.status ?? 200);
				this.#status.delete(message.stream);
				if ((message.status ?? 200) >= 400) {
					const code = message.code ?? 'MODEL_REFUSED';
					try {
						sink.controller.enqueue(
							new TextEncoder().encode(
								`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: code, message: code } })}\n\n`
							)
						);
					} catch {}
				}
				try {
					sink.controller.close();
				} catch {}
			}
		};
		if (signal) {
			this.#signal = signal;
			this.#onAbort = () => this.close('COPILOT_STOPPED', 'Aborted');
			if (signal.aborted) this.#onAbort();
			else signal.addEventListener('abort', this.#onAbort, { once: true });
		}
	}

	/** Reject pending requests and close active streams cleanly when the port or run tears down (9.5). */
	close(code = 'COPILOT_STOPPED', message = 'Model port closed'): void {
		if (this.#closed) return;
		this.#closed = { code, message };
		if (this.#signal && this.#onAbort) {
			this.#signal.removeEventListener('abort', this.#onAbort);
			this.#onAbort = undefined;
		}
		for (const answer of this.#answers.values()) {
			const error = new Error(message);
			(error as Error & { code?: string }).code = code;
			answer.reject(error);
		}
		this.#answers.clear();
		const encodedError = new TextEncoder().encode(
			`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: code, message } })}\n\n`
		);
		for (const [stream, sink] of this.#streams) {
			this.#status.get(stream)?.(502);
			this.#status.delete(stream);
			try {
				sink.controller.enqueue(encodedError);
			} catch {}
			try {
				sink.controller.close();
			} catch {}
		}
		this.#streams.clear();
		this.#status.clear();
	}

	fetchFor(provider: CopilotProviderV1, options: { unit?: string } = {}): typeof fetch {
		return async (input, init) => {
			if (this.#closed) {
				const error = new Error(this.#closed.message);
				(error as Error & { code?: string }).code = this.#closed.code;
				throw error;
			}
			const signal = init?.signal ?? undefined;
			if (signal?.aborted) {
				throw new DOMException('Aborted', 'AbortError');
			}
			const request = new Request(input as RequestInfo, init);
			const body = JSON.parse(await request.text()) as Record<string, unknown>;
			const id = this.#next++;
			const { stream, readable } = await new Promise<OpenedStream>((resolve, reject) => {
				if (this.#closed) {
					const error = new Error(this.#closed.message);
					(error as Error & { code?: string }).code = this.#closed.code;
					reject(error);
					return;
				}
				const onPreAbort = () => {
					if (!this.#answers.delete(id)) return;
					reject(new DOMException('Aborted', 'AbortError'));
				};
				if (signal) {
					if (signal.aborted) {
						reject(new DOMException('Aborted', 'AbortError'));
						return;
					}
					signal.addEventListener('abort', onPreAbort, { once: true });
				}
				this.#answers.set(id, {
					resolve: (opened) => {
						signal?.removeEventListener('abort', onPreAbort);
						resolve(opened);
					},
					reject: (error) => {
						signal?.removeEventListener('abort', onPreAbort);
						reject(error);
					},
				});
				try {
					this.port.postMessage({
						id,
						key: 'send',
						provider: provider.id,
						body,
						...(options.unit !== undefined ? { unit: options.unit } : {}),
					});
				} catch {
					signal?.removeEventListener('abort', onPreAbort);
					this.#answers.delete(id);
					const error = new Error('Model port is closed');
					(error as Error & { code?: string }).code = 'COPILOT_STOPPED';
					reject(error);
				}
			});
			const abort = () => {
				const sink = this.#streams.get(stream);
				if (!sink) return;
				try {
					this.port.postMessage({ key: 'cancel', stream });
				} catch {}
				this.#streams.delete(stream);
				try {
					sink.controller.error(new DOMException('Aborted', 'AbortError'));
				} catch {}
			};
			if (signal?.aborted) abort();
			else signal?.addEventListener('abort', abort, { once: true });
			// The answer's status is the provider's, known before its first chunk only to the trusted host; a stream
			// that ends in an error carries an `error` event, which the provider adapter reads as a failure.
			return withoutReleaseLock(
				new Response(readable, {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				})
			);
		};
	}
}
