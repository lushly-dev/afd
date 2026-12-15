/**
 * @fileoverview The `HostModule` seam's services (phase 5 specification, 10.2.1): `sessionPrincipal`, which mints each
 * `ModulePrincipal` into a `WeakMap` private to one host, and `callAs`, which refuses any principal not in it. Loaded with
 * the server kernel in a `provider` deployment only, as `kernel-call.ts` is.
 *
 * A principal is only as good as the session it was minted from: `callAs` reads that session again from the provider's
 * database (the headers it came with are held by the host, never by the principal) and the person's membership, so a
 * principal a module keeps runs nothing once the person signs out, and runs with their standing now. `callAs` checks and
 * dispatches its own copy of the command's input and scope, so nothing a module changes after the check reaches the
 * kernel.
 */

import type { IncomingMessage } from 'node:http';
import { failure } from '@lushly-dev/afd-core';
import { membershipOf } from '@lushly-dev/loam-identity';
import type { ServerCallAnswerV1 } from '@lushly-dev/loam-kernel';
import {
	AUTOMATION_SERVER_COMMANDS,
	isServerCommandCall,
	TEAM_SERVER_COMMANDS,
} from '@lushly-dev/loam-kernel/trust-records';
import type { ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import {
	type CopilotCall,
	type CopilotCallOptions,
	PERSON_HEADER,
	type PersonCall,
	sameOriginJson,
	sessionOf,
	single,
} from './kernel-call.js';
import { recordRequestActor } from './log.js';
import type { HostServices, ModulePrincipal, SessionPrincipalResult } from './module.js';
import type { HostProvider } from './provider.js';

/** The answers `callAs` gives itself, as `CommandResult` refusals a module passes on. */
const notServed = () =>
	failure({
		code: 'SERVER_COMMAND_NOT_SERVED',
		message: 'This command is not served here',
		suggestion: 'None: a module runs only what the shell may run on `api/kernel/call`',
	});
const foreignWorkspace = () =>
	failure({
		code: 'REQUEST_INVALID',
		message: "The scope names another workspace than this server's",
		suggestion: "Call it in the server's own workspace",
	});
const signedOut = () =>
	failure({
		code: 'UNAUTHORIZED',
		message: 'The session this principal was minted from has ended',
		suggestion: 'Sign in again',
	});
const invalid = (message: string) =>
	failure({
		code: 'REQUEST_INVALID',
		message,
		suggestion: 'Send exactly { workspace, project? } for this workspace, and a JSON input',
	});
const unavailable = () =>
	failure({
		code: 'SERVER_UNAVAILABLE',
		message: 'The sign-in provider did not answer',
		suggestion: 'Try again; the hosted server did not answer',
		retryable: true,
	});

/** What the services need of the server: never handed to a module. */
export interface HostServicesOptions {
	origin: string;
	base: string;
	limits: Readonly<ServerLimitsV1>;
	provider: HostProvider;
	/** Runs one command as a person through the kernel's principal chain: `runAsPerson` over the open server kernel. */
	run: PersonCall;
	/** Runs one command as the hosted copilot for a person: `runAsCopilot` over the open server kernel (10.2.4). */
	runCopilot?: CopilotCall;
	/** The only commands `callAsCopilot` runs: `COPILOT_SERVER_COMMANDS` (10.2.4 step 3). */
	copilotCommands?: ReadonlySet<string>;
}

/**
 * The services the host's own copilot module alone is given (10.2.4): `callAsCopilot` runs as
 * `{ kind: 'agent', id: 'copilot', onBehalfOf: person }` on `interface: 'agent'`. Never handed to a caller's module.
 */
export interface CopilotModuleServices extends HostServices {
	callAsCopilot(
		principal: ModulePrincipal,
		command: string,
		input: unknown,
		scope: { workspace: string; project?: string },
		options: CopilotCallOptions
	): Promise<ServerCallAnswerV1>;
}

/** The services and the host's own check of what they minted, which only the host's built-in modules are given. */
export interface MintedServices {
	readonly services: HostServices;
	/** Whether this host's `sessionPrincipal` minted `principal`: the `WeakMap`, never the object's shape. */
	minted(principal: unknown): principal is ModulePrincipal;
	/** Reads the person's live membership again, as `callAs` does, or `undefined` when the read failed. */
	standing(person: string): Promise<{ role: ModulePrincipal['role']; digest: string } | undefined>;
	/** The host's own copilot module's services: `services` with `callAsCopilot`, when the kernel can run one. */
	readonly copilot?: CopilotModuleServices;
}

/** Builds one host's services, with the `WeakMap` that every principal it mints is recorded in. */
export function createHostServices(options: HostServicesOptions): MintedServices {
	const { origin, provider, run } = options;
	const workspace = provider.workspace;
	// Each principal this host minted, with the session-bearing headers of the request it came from: the `WeakMap` is
	// the provenance, and the headers stay with the host.
	const issued = new WeakMap<object, Readonly<Record<string, string>>>();
	const minted = (principal: unknown): principal is ModulePrincipal =>
		typeof principal === 'object' && principal !== null && issued.has(principal);
	const standing = async (person: string) => {
		try {
			const adapter = (await provider.auth.$context).adapter as never;
			const row = await membershipOf(adapter, workspace, person);
			return { role: row?.role ?? null, digest: row?.digest ?? '' };
		} catch {
			return undefined;
		}
	};
	/**
	 * What `callAs` and `callAsCopilot` share: a principal this host minted, its own copies of the scope and the input,
	 * the command `allowed`, the session it was minted from read again, and the person's standing now.
	 */
	const verified = async (
		principal: ModulePrincipal,
		command: string,
		input: unknown,
		scope: { workspace: string; project?: string },
		allowed: (name: string, input: unknown) => boolean
	): Promise<
		| ServerCallAnswerV1
		| {
				who: Parameters<PersonCall>[0];
				name: string;
				input: unknown;
				scope: { workspace: string; project?: string };
		  }
	> => {
		const headers = minted(principal) ? issued.get(principal) : undefined;
		if (!headers)
			throw Object.assign(new TypeError('This principal was not minted by this host'), {
				code: 'UNAUTHORIZED',
			});
		// The host's own copies, read once: what is checked is what runs.
		const person = principal.person;
		const label = principal.label;
		const name = typeof command === 'string' ? command : '';
		const ownScope = scopeOf(scope);
		if (!ownScope)
			return { result: invalid('The scope is not { workspace, project? }'), generation: '' };
		if (ownScope.workspace !== workspace) return { result: foreignWorkspace(), generation: '' };
		const ownInput = jsonCopy(input);
		if (!ownInput.ok) return { result: invalid('The input is not JSON'), generation: '' };
		if (!allowed(name, ownInput.value)) return { result: notServed(), generation: '' };
		// The session the principal came from, read again from the database: a sign-out ends it.
		const session = await sessionOf(provider, { headers } as unknown as IncomingMessage);
		if (session === 'unavailable') return { result: unavailable(), generation: '' };
		if (session === 'none' || session === 'agent' || session.user.id !== person)
			return { result: signedOut(), generation: '' };
		// The person's standing now, never the one the principal was minted with.
		const live = await standing(person);
		if (!live) return { result: unavailable(), generation: '' };
		return {
			who: {
				person,
				role: live.role,
				digest: live.digest,
				...(label !== undefined ? { label } : {}),
			},
			name,
			input: ownInput.value,
			scope: ownScope,
		};
	};
	const services: HostServices = Object.freeze<HostServices>({
		origin,
		base: options.base,
		workspace,
		limits: Object.freeze({ ...options.limits }),
		async sessionPrincipal(incoming: IncomingMessage): Promise<SessionPrincipalResult> {
			if (!sameOriginJson(incoming, origin)) return { ok: false, reason: 'not_same_origin' };
			const read = await sessionOf(provider, incoming);
			if (read === 'unavailable' || read === 'none' || read === 'agent')
				return { ok: false, reason: read };
			const expected = single(incoming, PERSON_HEADER);
			if (typeof expected !== 'string' || expected === '')
				return { ok: false, reason: 'person_missing' };
			const person = read.user.id;
			if (expected !== person) return { ok: false, reason: 'session_changed' };
			const live = await standing(person);
			if (!live) return { ok: false, reason: 'unavailable' };
			const label = read.user.name;
			const principal = Object.freeze({
				person,
				role: live.role,
				digest: live.digest,
				...(typeof label === 'string' && label !== '' ? { label } : {}),
			}) as unknown as ModulePrincipal;
			issued.set(principal, sessionHeaders(incoming));
			recordRequestActor(incoming, 'human');
			return { ok: true, principal };
		},
		async callAs(principal, command, input, scope): Promise<ServerCallAnswerV1> {
			// Phase 7's team commands (its 10.1): a deployer's module acts for a person but never offers, approves,
			// declines, withdraws or reads a version's files for them; nor touches their automations (13.2).
			const checked = await verified(
				principal,
				command,
				input,
				scope,
				(name, value) =>
					isServerCommandCall(name, value) &&
					!(TEAM_SERVER_COMMANDS as readonly string[]).includes(name) &&
					// Phase 7's automations (its 13.2): an automation acts for its owner after the session, so a module
					// never makes, reads or runs one for a person, nor writes their events.
					!(AUTOMATION_SERVER_COMMANDS as readonly string[]).includes(name)
			);
			if ('result' in checked) return checked;
			return run(checked.who, checked.name, checked.input, checked.scope);
		},
	});
	const runCopilot = options.runCopilot;
	const copilotCommands = options.copilotCommands;
	const copilot: CopilotModuleServices | undefined =
		runCopilot && copilotCommands
			? Object.freeze<CopilotModuleServices>({
					...services,
					async callAsCopilot(principal, command, input, scope, call) {
						const checked = await verified(principal, command, input, scope, (name) =>
							copilotCommands.has(name)
						);
						if ('result' in checked) return checked;
						return runCopilot(checked.who, checked.name, checked.input, checked.scope, {
							copilotSession: call.copilotSession,
							...(call.taint ? { taint: { sources: [...call.taint.sources] } } : {}),
						});
					},
				})
			: undefined;
	return { services, minted, standing, ...(copilot ? { copilot } : {}) };
}

/** The request's string headers, as `sessionOf` reads them, copied: the session is read again from these. */
function sessionHeaders(incoming: IncomingMessage): Readonly<Record<string, string>> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(incoming.headers))
		if (typeof value === 'string') kept[name] = value;
	return Object.freeze(kept);
}

/** `api/kernel/call`'s scope rule (`requestOf`): exactly `{ workspace, project? }`, a non-empty project, as a copy. */
function scopeOf(scope: unknown): { workspace: string; project?: string } | undefined {
	if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return undefined;
	const { workspace, project, ...more } = { ...(scope as Record<string, unknown>) };
	if (Object.keys(more).length > 0 || typeof workspace !== 'string') return undefined;
	if (project !== undefined && (typeof project !== 'string' || project === '')) return undefined;
	return project === undefined ? { workspace } : { workspace, project };
}

/** The input as the transport would carry it: a JSON copy, so no getter or later change of the caller's reaches the kernel. */
function jsonCopy(input: unknown): { ok: true; value: unknown } | { ok: false } {
	try {
		const text = JSON.stringify(input);
		return text === undefined
			? { ok: true, value: undefined }
			: { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}
