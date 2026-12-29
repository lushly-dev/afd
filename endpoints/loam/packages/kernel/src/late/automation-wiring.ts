/**
 * Phase 7's step 16 (its 13.2): the automations' parts wired to `late/`'s, as `copilot-wiring.ts` wires the copilot's.
 * `late/` imports this module dynamically, so it and the automations' commands are a chunk of their own. Its executor
 * runs the shell's person's automations as `automation:<id>`, on the agent interface, through the kernel's `runNow`.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import {
	type AutomationDeps,
	type AutomationParts,
	createAutomationParts,
} from '../automations/automation-commands.js';
import { LOCAL_ACTOR } from '../scope/access.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { LateCommandDeps } from './types.js';

/** What `late/` gives the automations of its own parts: the builder's, the trust wiring's, the copilot's and notices'. */
export type AutomationWiringRefs = Pick<
	AutomationDeps,
	'person' | 'humanOnly' | 'artifactOf' | 'trust' | 'sanitizeCode'
> & {
	shellNotice(
		context: CommandContext,
		person: string,
		fields: Parameters<NonNullable<AutomationDeps['notice']>>[1]
	): Promise<unknown>;
};

/**
 * Whose installed versions load and whose automations run (phase 7's 10, 13.2): `local` when no one is signed in to a
 * local workspace, as a call's person is keyed (3.1), no one in a provider's shell until someone is, and on the server.
 */
export function personOrLocalOf(deps: LateCommandDeps, shellPerson: () => string | undefined) {
	return () =>
		deps.gated
			? undefined
			: (shellPerson() ?? (deps.identity?.mode === 'provider' ? undefined : LOCAL_ACTOR));
}

/**
 * A person's or an owner's command, or an app's that only a person may run (#6402), which no agent, automation, menu or
 * notice calls.
 */
export function humanOnlyOf(
	human: readonly string[],
	owner: readonly string[],
	apps: LateCommandDeps['apps']
) {
	return (name: string) =>
		human.includes(name) || owner.includes(name) || !!apps().owners.get(name)?.peopleOnly;
}

/** The automations' parts and where an app's publishes go once the trust wiring is known. */
export type WiredAutomationParts = AutomationParts & {
	/**
	 * Each app's publishes go through the automations (13.2): to the store on the local and desktop lanes, to the
	 * server on the hosted lane (step 16); on the server's kernel, and a page with neither, nowhere.
	 */
	publishThrough(served: boolean): void;
};

/** The automations, run by the shell's person's executor as `automation:<id>` (13.2). */
export function automationPartsOf(
	deps: LateCommandDeps,
	refs: AutomationWiringRefs
): WiredAutomationParts {
	const now = () => deps.clock?.now() ?? Date.now();
	const parts = createAutomationParts({
		...refs,
		store: deps.store,
		workspace: deps.scope.workspace.id,
		kit: DOCUMENT_KIT,
		apps: deps.apps,
		allows: (actor, scope) => deps.scope.allows(actor, scope),
		now,
		disposed: () => deps.disposed?.() === true,
		replaying: () => deps.internals?.replaying === true,
		recordedResult: (traceId) => deps.internals?.recordedResult?.(traceId),
		run: async (name, input, actor, scope) =>
			deps.runNow?.('agent', name, input, { actor, scope }) ??
			DOCUMENT_KIT.kernelFailure(
				'LATE_COMMANDS_UNAVAILABLE',
				'This kernel runs no automation',
				'Reload Loam'
			),
		// The owner's notice, from no call: the shell writes it as theirs, at the kernel's time.
		notice: (person, fields) =>
			refs.shellNotice(
				{ actor: { kind: 'human', id: person }, clock: { now } } as unknown as CommandContext,
				person,
				fields
			),
	});
	return {
		...parts,
		publishThrough(served) {
			if (!deps.gated && served) deps.scope.appendEvents = parts.append;
		},
	};
}
