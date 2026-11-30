/**
 * @fileoverview The host's built-in copilot module (phase 5 specification, 10.2.3; step 17b): `POST <base>api/copilot/model`,
 * the hosted copilot's model access through the server's key, in 10.2.3's six steps, nothing read past a refusal.
 *
 * 1. `sessionPrincipal`: the same-origin JSON rule, the session from the database, `Loam-Person`, and a current member
 *    (`403 WORKSPACE_NOT_MEMBER`), so only the workspace's members spend its model capacity.
 * 2. The body, at most `copilot_body_bytes` (`413`), exactly `{ provider, body }` at nesting depth 32 or less (`400`).
 * 3. The provider among the deployment's real ones (`404 COPILOT_PROVIDER_UNKNOWN`), its key (`500 COPILOT_KEY_MISSING`),
 *    and the body against 4.2's allow-list (`400 MODEL_BODY_REFUSED`, the body never echoed).
 * 4. The person's concurrency and per-minute caps (`429 RATE_LIMITED`).
 * 5. The provider's fixed endpoint (or the server's own `openai-compatible` one), redirects refused, aborted when the
 *    browser goes, the module closes, the connection takes 30 s or the stream its deadline; a provider's refusal is
 *    `502 MODEL_REFUSED` with its status, anything else `502 MODEL_UNREACHABLE`, never its body.
 * 6. `200` server-sent events, the key redacted across chunk boundaries, at most `copilot_stream_bytes`, ended by a
 *    `loam-error` frame on a limit or a failure.
 *
 * Only `createLoamHost` constructs it, with the resolved keys: no caller's module ever sees a key.
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedModelBody, type ModelKind } from './copilot-body.js';
import { readBody } from './kernel-call.js';
import type { HostModule, HostServices, ModuleRouteHandler } from './module.js';
import { SESSION_REFUSALS } from './module.js';
import { deeperThan } from './relay/message.js';

/** One of the deployment's providers, as the server holds it: its key and endpoint are `loam.server.toml`'s. */
export interface CopilotProviderConfig {
	readonly id: string;
	readonly kind: ModelKind | 'test';
	readonly model: string;
	/** `[copilot.<id>] endpoint`, for `openai-compatible` alone. */
	readonly endpoint?: string;
	/** The resolved key, when the provider takes one. */
	readonly key?: string;
}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

/**
 * How long the provider has to answer with its headers. `models.rs`' `CONNECT_TIMEOUT` bounds the connection alone;
 * `fetch` shows no connect phase, so here it bounds the headers, which a local server that reads a long prompt first can
 * outlast (a deviation recorded in the step 17b record).
 */
export const HEADERS_TIMEOUT_MS = 30_000;

/** The response header naming the nonce of the host's own `loam-error` frame. */
export const STREAM_HEADER = 'loam-stream';

/** Tests only: each copilot module's person limits. */
const LIMITS = new WeakMap<HostModule, PersonLimits>();

/** Tests only: the person limits a copilot module holds. */
export function copilotLimitsOf(module: HostModule): PersonLimits | undefined {
	return LIMITS.get(module);
}

/** The text a key quoted in a stream becomes (10.2.3 step 6). */
export const KEY_REDACTED = '[REDACTED]';

/** Depth of the request's JSON past which it is refused (10.2.3 step 2). */
const DEPTH_MAX = 32;

const SUGGESTIONS: Readonly<Record<string, string>> = {
	REQUEST_NOT_SAME_ORIGIN: 'Call it from the shell, at its own origin',
	REQUEST_TOO_LARGE: 'Send a shorter conversation; the server takes at most `copilot_body_bytes`',
	REQUEST_INVALID: 'Send exactly { provider, body }, as the shell does',
	UNAUTHORIZED: 'Sign in again',
	AGENT_CANNOT_SIGN_IN: 'Sign in again as a person; an agent connects over MCP',
	SESSION_CHANGED: 'Run it again as the person now signed in',
	SERVER_UNAVAILABLE: 'Try again; the hosted server did not answer',
	WORKSPACE_NOT_MEMBER: 'Ask an owner to invite you; only members use the workspace’s copilot',
	COPILOT_PROVIDER_UNKNOWN: 'Start a new session; the provider is not in this deployment',
	COPILOT_KEY_MISSING: "Ask the deployer to set the provider's key in `loam.server.toml`",
	MODEL_BODY_REFUSED: 'None: the runtime sent a key Loam does not forward',
	RATE_LIMITED: 'Wait a moment, then try again',
	MODEL_UNREACHABLE: 'Try again; the model provider did not answer',
	MODEL_REFUSED: "Ask the deployer to check the provider's key and model",
	NOT_FOUND: 'None: the copilot serves `model` here',
};

function answer(outgoing: ServerResponse, status: number, body: Record<string, unknown>): void {
	if (outgoing.headersSent) return void outgoing.destroy();
	const text = `${JSON.stringify(body)}\n`;
	outgoing.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(text),
		...(status === 413 ? { connection: 'close' } : {}),
	});
	outgoing.end(text);
}

function refuse(
	outgoing: ServerResponse,
	status: number,
	code: string,
	message: string,
	extra: Record<string, unknown> = {}
): void {
	answer(outgoing, status, {
		code,
		message,
		suggestion: SUGGESTIONS[code] ?? 'Try again',
		...extra,
		...(status === 429 || status === 503 ? { retryable: true } : {}),
	});
}

/** Step 2's shape: exactly `{ provider, body }`, `provider` a non-empty string of at most 64, `body` an object. */
export function modelRequestOf(
	text: string
): { provider: string; body: Record<string, unknown> } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
	if (deeperThan(parsed, DEPTH_MAX)) return undefined;
	const { provider, body, ...rest } = parsed as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return undefined;
	if (typeof provider !== 'string' || provider === '' || provider.length > 64) return undefined;
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
	return { provider, body: body as Record<string, unknown> };
}

/** The provider's URL and headers (10.2.3 step 3): built from the kind alone, never from the request. */
export function upstreamRequest(provider: CopilotProviderConfig): {
	url: string;
	headers: Record<string, string>;
} {
	const headers: Record<string, string> = {
		'content-type': 'application/json',
		accept: 'text/event-stream',
	};
	if (provider.kind === 'anthropic') {
		headers['x-api-key'] = provider.key ?? '';
		headers['anthropic-version'] = ANTHROPIC_VERSION;
		return { url: ANTHROPIC_URL, headers };
	}
	if (provider.key !== undefined) headers.authorization = `Bearer ${provider.key}`;
	if (provider.kind === 'openai') return { url: OPENAI_URL, headers };
	return { url: `${withoutTrailingSlashes(provider.endpoint ?? '')}/chat/completions`, headers };
}

/** `text` without its trailing `/`s, in one pass from the end (never a backtracking pattern). */
export function withoutTrailingSlashes(text: string): string {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end -= 1;
	return text.slice(0, end);
}

/**
 * A stream's text with the key removed, as `models.rs`' `Redactor`: the key as written and as JSON may escape it, the
 * last `longest - 1` characters held back so no key is split across what is written and what comes next, and each clean
 * piece written one step late, so the last write is never the tail alone.
 */
export class KeyRedactor {
	private readonly forms: string[];
	private held = '';
	private ready = '';

	constructor(key: string | undefined) {
		const forms = new Set<string>();
		if (key) {
			// A key is `keyShaped` (the check refuses any other): `/` as is or escaped, and `<`, `>` and `&` as they are or
			// as `\u` escapes in either case, the forms the common JSON encoders write. JSON may `\u`-escape any character,
			// which matching the wire cannot follow: content-level redaction is #3440.
			const slashed = key.replaceAll('/', '\\/');
			const unicode = (text: string, upper: boolean) =>
				text
					.replaceAll('<', upper ? '\\u003C' : '\\u003c')
					.replaceAll('>', upper ? '\\u003E' : '\\u003e')
					.replaceAll('&', '\\u0026');
			for (const base of [key, slashed])
				for (const form of [base, unicode(base, false), unicode(base, true)]) forms.add(form);
		}
		// The longest first, so a shorter form inside a longer one is not cut first.
		this.forms = [...forms].sort((a, b) => b.length - a.length);
	}

	private clean(text: string): string {
		return this.forms.reduce((out, form) => out.replaceAll(form, KEY_REDACTED), text);
	}

	/** What may be written now. */
	take(text: string): string {
		this.held += text;
		if (this.forms.length === 0) {
			const out = this.held;
			this.held = '';
			return out;
		}
		const longest = this.forms[0]?.length ?? 0;
		const clean = this.clean(this.held);
		let keep = Math.max(0, clean.length - (longest - 1));
		// Never split a surrogate pair.
		if (keep > 0 && keep < clean.length) {
			const code = clean.charCodeAt(keep - 1);
			if (code >= 0xd800 && code <= 0xdbff) keep -= 1;
		}
		this.held = clean.slice(keep);
		if (keep === 0) return '';
		const out = this.ready;
		this.ready = clean.slice(0, keep);
		return out;
	}

	/** The rest: the last clean piece and the tail, as one. */
	finish(text = ''): string {
		this.held += text;
		const tail = this.clean(this.held);
		const out = this.ready + tail;
		this.held = '';
		this.ready = '';
		return out;
	}
}

/** A per-person sliding minute and count of streams in flight (10.2.3 step 4). */
export class PersonLimits {
	private readonly windows = new Map<string, number[]>();
	private readonly active = new Map<string, number>();

	/** Takes a slot for `person`, or answers false when either cap is reached; the caller releases it. */
	take(person: string, now: number, perMinute: number, concurrent: number): boolean {
		const since = now - 60_000;
		const recent = (this.windows.get(person) ?? []).filter((at) => at > since);
		const running = this.active.get(person) ?? 0;
		if (recent.length >= perMinute || running >= concurrent) {
			this.keep(person, recent, now);
			return false;
		}
		recent.push(now);
		this.keep(person, recent, now);
		this.active.set(person, running + 1);
		return true;
	}

	release(person: string): void {
		const running = (this.active.get(person) ?? 1) - 1;
		if (running <= 0) this.active.delete(person);
		else this.active.set(person, running);
	}

	/** People the host is holding a window or a slot for: none once their minute has passed and nothing runs. */
	get size(): number {
		return new Set([...this.windows.keys(), ...this.active.keys()]).size;
	}

	/** A window with no request left in its minute is dropped, so the map holds only people active this minute. */
	private keep(person: string, recent: number[], now: number): void {
		if (recent.length === 0) this.windows.delete(person);
		else this.windows.set(person, recent);
		// Every other person's window that has fully passed goes too, so nobody's entry outlives their minute.
		const since = now - 60_000;
		for (const [other, times] of this.windows)
			if (other !== person && (times.at(-1) ?? 0) <= since) this.windows.delete(other);
	}
}

/**
 * The host's own last frame on a stream it ended (10.2.3 step 6): `id` is the response's `Loam-Stream` nonce, which no
 * provider can know, so no provider's event can pass for it. A blank line first, so it starts an event however the
 * provider's last chunk ended.
 */
const errorFrame = (code: string, nonce: string) =>
	`\n\nevent: loam-error\nid: ${nonce}\ndata: ${JSON.stringify({ code })}\n\n`;

/** How long a stream the host ended (its deadline, its close) may take to reach a browser that stopped reading. */
const GRACE_MS = 5_000;

/**
 * Resolves once the response has gone: written out, or closed. Once `signal` is aborted (the stream's deadline, the
 * module's close) a browser that is not reading is given `GRACE_MS`, then the response is destroyed, so nothing it
 * does holds the person's slot past the deadline.
 */
function gone(outgoing: ServerResponse, signal: AbortSignal): Promise<void> {
	if (outgoing.writableFinished || outgoing.destroyed) return Promise.resolve();
	return new Promise((done) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', grace);
			outgoing.off('finish', finish);
			outgoing.off('close', finish);
			done();
		};
		const grace = () => {
			timer = setTimeout(() => outgoing.destroy(), GRACE_MS);
		};
		outgoing.once('finish', finish);
		outgoing.once('close', finish);
		if (signal.aborted) grace();
		else signal.addEventListener('abort', grace, { once: true });
	});
}

/** Waits for `drain` after a write the socket did not take at once, for the response to close, or for `signal`. */
function drained(outgoing: ServerResponse, signal: AbortSignal): Promise<void> {
	if (outgoing.destroyed || signal.aborted) return Promise.resolve();
	return new Promise((done) => {
		const finish = () => {
			outgoing.off('drain', finish);
			outgoing.off('close', finish);
			signal.removeEventListener('abort', finish);
			done();
		};
		outgoing.once('drain', finish);
		outgoing.once('close', finish);
		signal.addEventListener('abort', finish, { once: true });
	});
}

export interface CopilotModuleOptions {
	providers: readonly CopilotProviderConfig[];
	/** Tests only: the clock the rate limit reads. */
	now?: () => number;
	/** Tests only: how long the provider has to answer with its headers. */
	headersTimeoutMs?: number;
}

/** The built-in copilot module: `api/copilot/model` (17b); `api/copilot/call` arrives in 17c and is 404 until then. */
export function createCopilotModule(options: CopilotModuleOptions): HostModule {
	const providers = new Map(
		options.providers
			.filter(({ kind }) => kind !== 'test')
			.map((provider) => [provider.id, provider])
	);
	const now = options.now ?? Date.now;
	const headersTimeoutMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
	const limits = new PersonLimits();
	const streams = new Set<AbortController>();
	let closing = false;

	const model = async (
		services: HostServices,
		incoming: IncomingMessage,
		outgoing: ServerResponse
	): Promise<void> => {
		// 1. The origin, the session, the person and their membership, before anything of the body is read.
		const read = await services.sessionPrincipal(incoming);
		if (!read.ok) {
			const refusal = SESSION_REFUSALS[read.reason];
			return refuse(outgoing, refusal.status, refusal.code, refusal.message);
		}
		const { principal } = read;
		if (principal.role === null)
			return refuse(
				outgoing,
				403,
				'WORKSPACE_NOT_MEMBER',
				'You are not a member of this workspace'
			);
		// 2. The body and its envelope.
		const raw = await readBody(incoming, services.limits.copilot_body_bytes);
		if (raw === undefined)
			return refuse(outgoing, 413, 'REQUEST_TOO_LARGE', 'The request is over the body limit');
		const request = modelRequestOf(raw.toString('utf8'));
		if (!request)
			return refuse(outgoing, 400, 'REQUEST_INVALID', 'The request is not a model call');
		// 3. The provider, its key, and the body's allow-list.
		const provider = providers.get(request.provider);
		if (!provider)
			return refuse(
				outgoing,
				404,
				'COPILOT_PROVIDER_UNKNOWN',
				'The provider is not in this deployment'
			);
		if ((provider.kind === 'anthropic' || provider.kind === 'openai') && !provider.key)
			return refuse(outgoing, 500, 'COPILOT_KEY_MISSING', "The provider's key is not set");
		const body = checkedModelBody(provider.kind as ModelKind, provider.model, request.body);
		if (!body)
			return refuse(
				outgoing,
				400,
				'MODEL_BODY_REFUSED',
				'The body holds something Loam does not forward'
			);
		// The module may have closed, or the browser gone, while the session and the body were read: nothing starts.
		if (closing)
			return refuse(outgoing, 503, 'SERVER_UNAVAILABLE', 'The hosted server is stopping');
		if (outgoing.destroyed) return;
		// 4. The person's caps.
		const person = principal.person;
		if (
			!limits.take(
				person,
				now(),
				services.limits.copilot_requests_per_minute,
				services.limits.copilot_concurrency_per_person
			)
		)
			return refuse(outgoing, 429, 'RATE_LIMITED', 'Too many model requests for now');
		const controller = new AbortController();
		streams.add(controller);
		/** Why the request was aborted: the stream's deadline is its own code, as the desktop's is. */
		let reason: 'deadline' | 'gone' | 'headers' | 'closing' | undefined;
		const abort = (why: NonNullable<typeof reason>) => {
			reason ??= why;
			controller.abort();
		};
		// The browser's going (a closed response before it finished): its POST body is read already, so `incoming`'s
		// own close says nothing.
		const onClose = () => {
			if (!outgoing.writableFinished) abort('gone');
		};
		outgoing.on('close', onClose);
		const deadline = setTimeout(() => abort('deadline'), services.limits.copilot_stream_ms);
		const headersDue = setTimeout(() => abort('headers'), headersTimeoutMs);
		try {
			// Gone before the listener was added: nothing is sent upstream.
			if (outgoing.destroyed) return;
			// 5. The provider, from its kind alone; a redirect is never followed (T10).
			const { url, headers } = upstreamRequest(provider);
			let response: Response;
			try {
				response = await fetch(url, {
					method: 'POST',
					headers,
					body: JSON.stringify(body),
					redirect: 'manual',
					signal: controller.signal,
				});
			} catch {
				return refuse(outgoing, 502, 'MODEL_UNREACHABLE', 'The model provider did not answer');
			} finally {
				clearTimeout(headersDue);
			}
			const status = response.status;
			if (status < 200 || status > 299) {
				await response.body?.cancel().catch(() => {});
				if (status >= 400 && status <= 499)
					return refuse(outgoing, 502, 'MODEL_REFUSED', 'The model provider refused the request', {
						upstreamStatus: status,
					});
				return refuse(outgoing, 502, 'MODEL_UNREACHABLE', 'The model provider did not answer');
			}
			// 6. The stream, the key redacted, its bytes counted, the browser's pace kept.
			const nonce = randomBytes(12).toString('hex');
			outgoing.writeHead(200, {
				'content-type': 'text/event-stream; charset=utf-8',
				'x-accel-buffering': 'no',
				[STREAM_HEADER]: nonce,
			});
			// The status reaches the browser at once, before any text the redactor holds back.
			outgoing.flushHeaders();
			const redactor = new KeyRedactor(provider.key);
			const decoder = new TextDecoder('utf-8');
			let total = 0;
			const max = services.limits.copilot_stream_bytes;
			const reader = response.body?.getReader();
			let ended: string | undefined;
			try {
				while (reader) {
					const { done, value } = await reader.read();
					if (done) break;
					total += value.byteLength;
					if (total > max) {
						ended = 'MODEL_STREAM_LIMIT';
						break;
					}
					const text = redactor.take(decoder.decode(value, { stream: true }));
					if (text && !outgoing.write(text)) await drained(outgoing, controller.signal);
					if (outgoing.destroyed) break;
					if (controller.signal.aborted) {
						ended = reason === 'deadline' ? 'MODEL_STREAM_LIMIT' : 'MODEL_UNREACHABLE';
						break;
					}
				}
			} catch {
				ended = reason === 'deadline' ? 'MODEL_STREAM_LIMIT' : 'MODEL_UNREACHABLE';
			}
			if (ended || outgoing.destroyed) {
				// Not awaited: nothing after it needs the cancel to finish, and `finally` aborts the request in any case.
				void reader?.cancel().catch(() => {});
				if (ended && !outgoing.destroyed) outgoing.end(errorFrame(ended, nonce));
			} else outgoing.end(redactor.finish(decoder.decode()));
			// The slot is the person's until the browser has the whole answer, or has gone.
			await gone(outgoing, controller.signal);
		} finally {
			clearTimeout(deadline);
			clearTimeout(headersDue);
			outgoing.off('close', onClose);
			// Whatever ended the request, nothing more is read from the provider.
			controller.abort();
			streams.delete(controller);
			limits.release(person);
		}
	};

	const module: HostModule = {
		name: 'copilot',
		register(services: HostServices): ModuleRouteHandler {
			return async (incoming, outgoing, subpath) => {
				if (closing)
					return refuse(outgoing, 503, 'SERVER_UNAVAILABLE', 'The hosted server is stopping');
				if (subpath === '/model') return model(services, incoming, outgoing);
				refuse(outgoing, 404, 'NOT_FOUND', 'Not Found');
			};
		},
		async close() {
			closing = true;
			for (const controller of streams) controller.abort();
		},
	};
	LIMITS.set(module, limits);
	return module;
}
