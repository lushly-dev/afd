/**
 * @fileoverview A person's approval over the relay (phase 5 specification, 7.2, as #3571 amended it; phase 6, 8.1 steps
 * 11 to 13 and 15). A server that names the deployment's bearer an approver answers a held call with a token that runs
 * it. **The token never leaves this process**: the page is given a handle in its place, 32 random bytes that say nothing,
 * and the relay puts the token back on the one retry that names the handle. A handle is good once, for at most
 * {@link HOLD_MS}, and only for the same person, instance, command, scope and input. In memory only: after a restart no
 * handle is known, and the person confirms again.
 */

import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson, HOLD_MS, type ScopeV1 } from '@lushly-dev/loam-kernel/mounted';

/** At most this many approvals held for one person; the oldest goes first. */
export const APPROVALS_PER_PERSON = 16;

/** A handle's shape: 32 bytes in base64url. */
export const APPROVAL_HANDLE = /^[A-Za-z0-9_-]{43}$/;

/** What one approval is for: the call the person was asked about, as the relay decided it. */
export interface ApprovedCall {
	person: string;
	instance: string;
	/** The command's name at its server. */
	command: string;
	/** The input the relay forwards, the space pinned. */
	input: unknown;
	scope?: ScopeV1 | undefined;
	claimedCaller?: string | undefined;
	agentRequest?: true | undefined;
	workspaceFolder?: string | undefined;
}

interface Held {
	token: string;
	call: string;
	expires: number;
}

/** One call as a digest, so a held approval keeps nothing of its input. */
const digestOf = (call: ApprovedCall): string =>
	createHash('sha256')
		.update(
			canonicalJson([
				call.instance,
				call.command,
				call.scope ? [call.scope.workspace, call.scope.project ?? null] : null,
				call.claimedCaller ?? null,
				call.agentRequest === true,
				call.workspaceFolder ?? null,
				call.input ?? null,
			])
		)
		.digest('base64url');

export interface Approvals {
	/** Keeps `token` for `call` and returns the handle the page is given for it. */
	hold(call: ApprovedCall, token: string): string;
	/** The token `handle` stands for, once, or none: unknown, expired, another person's or another call's. */
	take(call: ApprovedCall, handle: string): string | undefined;
	clear(): void;
}

export function createApprovals(clock: () => number = Date.now): Approvals {
	const people = new Map<string, Map<string, Held>>();

	/** Drops every expired approval, so a token outlives its minute only until the next one is held or taken. */
	function sweep(now: number): void {
		for (const [person, held] of people) {
			for (const [handle, { expires }] of held) if (expires <= now) held.delete(handle);
			if (held.size === 0) people.delete(person);
		}
	}

	return {
		hold(call, token) {
			const now = clock();
			sweep(now);
			const held = people.get(call.person) ?? new Map<string, Held>();
			people.set(call.person, held);
			while (held.size >= APPROVALS_PER_PERSON) {
				const oldest = held.keys().next().value as string;
				held.delete(oldest);
			}
			const handle = randomBytes(32).toString('base64url');
			held.set(handle, { token, call: digestOf(call), expires: now + HOLD_MS });
			return handle;
		},
		take(call, handle) {
			sweep(clock());
			const held = people.get(call.person);
			const found = held?.get(handle);
			if (!held || !found) return undefined;
			// Spent by being named, whatever the call: a handle tried on another call is not left to try again.
			held.delete(handle);
			if (held.size === 0) people.delete(call.person);
			return found.call === digestOf(call) ? found.token : undefined;
		},
		clear: () => people.clear(),
	};
}
