/**
 * @fileoverview The `HostModule` seam (phase 6 specification, 3.1 and 12, as phase 5's 10.2.1 refines it; step 17): a
 * module mounts its routes at the raw path `<base>api/<name>/*`, gets a `ModulePrincipal` only through
 * `sessionPrincipal`, and reaches the server kernel only through `callAs` with that principal. It never holds the kernel,
 * the provider or a database handle, and has no session logic of its own.
 *
 * - **Provenance.** A `ModulePrincipal` is frozen and minted only by this host's `sessionPrincipal`, which records it in a
 *   `WeakMap` private to the services object (the specification's `WeakSet`, holding each principal's session headers
 *   too): `callAs` refuses any object not in it, whatever its shape, so a module can never forge `{ person, role }`, nor
 *   reuse a principal another host minted.
 * - **The person, live.** `callAs` reads the person's session and membership again at each call, so a principal a module
 *   keeps runs nothing once the person signs out, and runs with their standing now, never the one it was minted with.
 * - **What it may run.** `callAs` runs only what `api/kernel/call` serves the person (`isServerCommandCall`) but phase 7's
 *   team commands (`TEAM_SERVER_COMMANDS`, its 10.1), in this server's workspace, on `interface: 'palette'` through
 *   phase 3's principal chain, journaled as the person.
 * - **Every answer** a module writes carries `Cache-Control: no-store`, the inert policy and `nosniff`, held against the
 *   module's own `setHeader`, `appendHeader`, `removeHeader` and `writeHead`, and no CORS header: through the response's
 *   API a module cannot set, replace or remove any of them. A module is the deployer's own code in the server's process,
 *   not a sandboxed one: the seam bounds what the host hands it, never what Node itself would let it do.
 *
 * This file is in `host.ts`'s static graph, so a `local` host's cold start holds none of the server kernel: the services
 * themselves are `module-services.ts`, which only `mcp.ts` loads.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServerCallAnswerV1 } from '@lushly-dev/loam-kernel';
import type { ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import type { HostFinding } from './errors.js';
import { INERT_POLICY } from './headers.js';

declare const MODULE_PRINCIPAL_BRAND: unique symbol;

/**
 * Opaque, host-minted principal (phase 6's 3.1). Cannot be structurally forged: `HostServices` tracks every minted
 * instance in a private `WeakMap` bound to the host and refuses any unminted object.
 */
export interface ModulePrincipal {
	readonly [MODULE_PRINCIPAL_BRAND]: true;
	readonly person: string;
	readonly role: 'owner' | 'admin' | 'member' | null;
	readonly label?: string;
	readonly digest: string;
}

/** Why `sessionPrincipal` minted none, in the order its checks run. */
export type SessionRefusalReason =
	| 'not_same_origin'
	| 'none'
	| 'agent'
	| 'unavailable'
	| 'person_missing'
	| 'session_changed';

export type SessionPrincipalResult =
	| { readonly ok: true; readonly principal: ModulePrincipal }
	| { readonly ok: false; readonly reason: SessionRefusalReason };

export interface HostServices {
	/**
	 * The request-origin and session gate (phase 6's 3.1, 6.2's first and third rows): `sameOriginJson`, the session read
	 * from the provider's database with the cookie cache off, a single `Loam-Person` matching it, and the person's live
	 * membership, then a fresh host-tracked `ModulePrincipal`. Nothing of the body is read.
	 */
	sessionPrincipal(incoming: IncomingMessage): Promise<SessionPrincipalResult>;
	/**
	 * Runs one command on the server kernel as the verified human `principal` (`interface: 'palette'`), minting and
	 * retiring a fresh kernel principal, stripping `dev.loam/seq`, and answering `{ result, generation }`. Rejects any
	 * `principal` this host's `sessionPrincipal` did not mint; never exposes the kernel or a database handle.
	 */
	callAs(
		principal: ModulePrincipal,
		command: string,
		input: unknown,
		scope: { workspace: string; project?: string }
	): Promise<ServerCallAnswerV1>;
	/** `origin` of `loam.server.toml`. */
	readonly origin: string;
	/** The deployment's `base_path`, with its trailing slash. */
	readonly base: string;
	/** The deployment's workspace, the server kernel's only one. */
	readonly workspace: string;
	/** `[limits]`, with every default filled in. */
	readonly limits: Readonly<ServerLimitsV1>;
}

/** One module's routes: `subpath` is the raw path after `<base>api/<name>`, `''` or starting with `/`. */
export type ModuleRouteHandler = (
	incoming: IncomingMessage,
	outgoing: ServerResponse,
	subpath: string
) => void | Promise<void>;

export interface HostModule {
	/** A path segment under `<base>api/`: `^[a-z][a-z0-9-]{0,31}$`, never one the host answers itself. */
	readonly name: string;
	/** Called once, when the host opens; the handler then answers every request under `<base>api/<name>`. */
	register(services: HostServices): ModuleRouteHandler;
	/** Called when the host closes, before the server kernel drains and closes: end streams, release slots. */
	close?(): Promise<void>;
}

/** A module's name (10.2.1): the provider id's pattern. */
export const MODULE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The host's own `api/` segments, reserved whatever the deployment says: `copilot` even when `[copilot]` is off, so no
 * caller's module can ever answer `api/copilot/*` (T37).
 */
export const RESERVED_MODULE_NAMES: readonly string[] = Object.freeze([
	'kernel',
	'health',
	'copilot',
]);

/**
 * `HOST_MODULE_RESERVED` for each module whose name is out of pattern, reserved, the first segment of `identity.path`
 * under `api/` (`auth` for `api/auth`), or another module's (10.2.1, T37).
 */
export function moduleFindings(
	names: readonly unknown[],
	identityPath: string | undefined
): HostFinding[] {
	const reserved = new Set(RESERVED_MODULE_NAMES);
	const segments = identityPath?.toLowerCase().split('/') ?? [];
	if (segments[0] === 'api' && segments[1]) reserved.add(segments[1]);
	const seen = new Set<string>();
	const findings: HostFinding[] = [];
	names.forEach((name, index) => {
		const message =
			typeof name !== 'string' || !MODULE_NAME.test(name)
				? 'A module is named by one lowercase path segment: a letter, then letters, digits and `-`, at most 32.'
				: reserved.has(name)
					? `\`api/${name}\` is the host's own route, so no module may take it.`
					: seen.has(name)
						? `Two modules are named \`${name}\`.`
						: undefined;
		if (typeof name === 'string') seen.add(name);
		if (message === undefined) return;
		findings.push({
			code: 'HOST_MODULE_RESERVED',
			key: `modules[${index}].name`,
			message,
			suggestion:
				"Choose a unique lowercase module name that does not collide with the host's built-in `api/` routes.",
		});
	});
	return findings;
}

/** One `sessionPrincipal` refusal as a module answers it: AFD's `{ code, message, suggestion }`, with its status. */
export interface SessionRefusal {
	readonly status: number;
	readonly code: string;
	readonly message: string;
	readonly suggestion: string;
}

/** What each `sessionPrincipal` refusal answers on a module's route, as `api/kernel/call` answers the same checks. */
export const SESSION_REFUSALS: Readonly<Record<SessionRefusalReason, SessionRefusal>> =
	Object.freeze({
		not_same_origin: {
			status: 403,
			code: 'REQUEST_NOT_SAME_ORIGIN',
			message: 'Only the shell calls this route',
			suggestion: 'Call it from the shell, at its own origin',
		},
		unavailable: {
			status: 503,
			code: 'SERVER_UNAVAILABLE',
			message: 'The sign-in provider did not answer',
			suggestion: 'Try again; the hosted server did not answer',
		},
		none: {
			status: 401,
			code: 'UNAUTHORIZED',
			message: 'Authentication required',
			suggestion: 'Sign in again',
		},
		agent: {
			status: 401,
			code: 'AGENT_CANNOT_SIGN_IN',
			message: 'An agent never signs in as a person',
			suggestion: 'Sign in again as a person; an agent connects over MCP',
		},
		person_missing: {
			status: 400,
			code: 'REQUEST_INVALID',
			message: 'The call names no person it was made as',
			suggestion: 'Send `Loam-Person` with the person the shell is signed in as',
		},
		session_changed: {
			status: 409,
			code: 'SESSION_CHANGED',
			message: 'The person signed in changed before this call ran',
			suggestion: 'Run it again as the person now signed in',
		},
	});

/** How long `close()` waits for one module's `close()` before it goes on: `mcp.ts`' `DRAIN_MS`. */
export const MODULE_CLOSE_MS = 10_000;

/** The headers every module answer carries, which a module can neither set nor replace (10.2.1). */
const HELD: Readonly<Record<string, string>> = Object.freeze({
	'cache-control': 'no-store',
	'content-security-policy': INERT_POLICY,
	'x-content-type-options': 'nosniff',
});

/** A header the host holds for itself on a module's answer: one of `HELD`, or any CORS header, which none carries. */
function held(name: unknown): boolean {
	const lower = String(name).toLowerCase();
	return Object.hasOwn(HELD, lower) || lower.startsWith('access-control-');
}

/** `writeHead`'s headers without any held one, as an object or a flat list, the shapes Node takes. */
function withoutHeld(headers: unknown): unknown {
	if (Array.isArray(headers)) {
		const kept: unknown[] = [];
		for (let index = 0; index < headers.length; index += 2)
			if (!held(headers[index])) kept.push(headers[index], headers[index + 1]);
		return kept;
	}
	if (headers && typeof headers === 'object')
		return Object.fromEntries(Object.entries(headers).filter(([name]) => !held(name)));
	return headers;
}

/**
 * Sets `no-store`, the inert policy and `nosniff` on `outgoing` before the module runs, and holds them, with every CORS
 * header, against the module's own `setHeader`, `appendHeader`, `removeHeader` and `writeHead` (`setHeaders` goes
 * through `setHeader`).
 */
export function holdModuleHeaders(outgoing: ServerResponse): void {
	for (const [name, value] of Object.entries(HELD)) outgoing.setHeader(name, value);
	const removeHeader = outgoing.removeHeader.bind(outgoing);
	outgoing.removeHeader = ((name: string) => {
		if (!held(name)) removeHeader(name);
	}) as ServerResponse['removeHeader'];
	const setHeader = outgoing.setHeader.bind(outgoing);
	outgoing.setHeader = ((name: string, value: number | string | readonly string[]) =>
		held(name) ? outgoing : setHeader(name, value)) as ServerResponse['setHeader'];
	const appendHeader = outgoing.appendHeader.bind(outgoing);
	outgoing.appendHeader = ((name: string, value: string | readonly string[]) =>
		held(name) ? outgoing : appendHeader(name, value)) as ServerResponse['appendHeader'];
	const writeHead = outgoing.writeHead.bind(outgoing) as (...args: unknown[]) => ServerResponse;
	outgoing.writeHead = ((status: number, ...rest: unknown[]) => {
		const last = rest.length - 1;
		if (last >= 0 && typeof rest[last] !== 'string') rest[last] = withoutHeld(rest[last]);
		return writeHead(status, ...rest);
	}) as ServerResponse['writeHead'];
}

/** `api/<name><subpath>` split at its first segment: the module's name and the raw rest, `''` or from a `/`. */
export function splitModulePath(rest: string): { name: string; subpath: string } {
	const after = rest.slice('api/'.length);
	const slash = after.indexOf('/');
	return slash === -1
		? { name: after, subpath: '' }
		: { name: after.slice(0, slash), subpath: after.slice(slash) };
}
