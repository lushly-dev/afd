/**
 * @fileoverview Structured request and operational logging (phase 6 specification, section 9 and 8.4):
 * one JSON line per request on stdout — time, method, bounded route pattern (never the raw path, which
 * can carry a restricted slug), status, ms, and for an authenticated request the actor's kind only.
 * No token, cookie, session id, person id, or query string is ever logged.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export type LoggedActorKind = 'human' | 'agent' | 'service';

export interface RequestLogEntry {
	readonly time: string;
	readonly method: string;
	readonly route: string;
	readonly status: number;
	readonly ms: number;
	readonly actor?: LoggedActorKind;
}

export type HostLogWriter = (line: string) => void;

const ACTOR_KINDS = new WeakMap<IncomingMessage, LoggedActorKind>();

/** Records the authenticated actor's kind for the active request's log line (never its id or token). */
export function recordRequestActor(incoming: IncomingMessage, kind: LoggedActorKind): void {
	ACTOR_KINDS.set(incoming, kind);
}

/** Reads the recorded actor kind for an incoming request, if any route authenticated it. */
export function requestActorKind(incoming: IncomingMessage): LoggedActorKind | undefined {
	return ACTOR_KINDS.get(incoming);
}

/** Strips query and fragment so route classification never inspects query parameters. */
function pathnameOf(rawUrl: string | undefined): string {
	const target = rawUrl ?? '/';
	const end = target.search(/[?#]/);
	return end === -1 ? target : target.slice(0, end);
}

export interface RouteClassifierOptions {
	readonly base: string;
	readonly providerPath?: string;
	readonly sandboxAuthority?: string;
}

/**
 * Maps an incoming request to a bounded route pattern so restricted project slugs, mount instance names,
 * module subpaths, or arbitrary URLs never appear in logs (section 9).
 */
export function classifyRoute(
	incoming: Pick<IncomingMessage, 'url' | 'headers'>,
	options: RouteClassifierOptions,
	misdirected = false
): string {
	if (misdirected) return '<misdirected>';
	const authority = (incoming.headers.host ?? '').toLowerCase();
	const path = pathnameOf(incoming.url);
	if (options.sandboxAuthority && authority === options.sandboxAuthority) {
		return path.startsWith('/sandbox/') ? '/sandbox/*' : '<sandbox-other>';
	}
	if (path.startsWith('/.well-known/oauth-protected-resource')) {
		return '/.well-known/oauth-protected-resource';
	}
	if (path.startsWith('/.well-known/oauth-authorization-server')) {
		return '/.well-known/oauth-authorization-server';
	}
	if (path === '/.well-known/ai-catalog.json') {
		return '/.well-known/ai-catalog.json';
	}
	const { base, providerPath } = options;
	if (!path.startsWith(base)) return '<other>';
	if (providerPath && (path === providerPath || path.startsWith(`${providerPath}/`))) {
		return `${providerPath}/*`;
	}
	const rest = path.slice(base.length);
	if (rest === 'api/health') return `${base}api/health`;
	if (rest === 'api/kernel/call') return `${base}api/kernel/call`;
	if (rest === 'mcp') return `${base}mcp`;
	if (rest.startsWith('mcp/')) return `${base}mcp/*`;
	if (rest.startsWith('mounts/')) return `${base}mounts/:instance/mcp`;
	if (rest.startsWith('api/')) return `${base}api/:module/*`;
	return `${base}*`;
}

/**
 * Emits one JSON line for a completed request (section 9). When `aborted` is true (the response socket emitted
 * `close` before `finish`, e.g. client disconnect or forced shutdown drain close), records status `499`.
 */
export function logRequest(
	write: HostLogWriter,
	incoming: IncomingMessage,
	outgoing: ServerResponse,
	route: string,
	startedAt: number,
	aborted = false
): void {
	const actor = requestActorKind(incoming);
	const status = aborted ? 499 : outgoing.statusCode;
	const entry: RequestLogEntry = {
		time: new Date().toISOString(),
		method: incoming.method ?? 'UNKNOWN',
		route,
		status,
		ms: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
		...(actor ? { actor } : {}),
	};
	write(`${JSON.stringify(entry)}\n`);
}

/** Emits one JSON line for a non-request operational event or metric (e.g. relay pre-session refusal, TLS reload). */
export function logHostEvent(
	write: HostLogWriter,
	event: string,
	fields: Readonly<Record<string, string | number | boolean>> = {}
): void {
	write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
}
