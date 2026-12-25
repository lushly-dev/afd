/**
 * @fileoverview What an app's page is told of agents' calls of its commands while it shows (#5635). Apart from
 * `surface-calls.ts`, which the account section loads too and has no use for this.
 */

import type { ActivityV1, LoamKernel } from '@lushly-dev/loam-kernel';
import type { ActivityHintV1 } from '@lushly-dev/loam-sdk';
import { deliver } from './surface-calls.js';

/** A page an agent's calls are told to: one app's, in one scope. */
interface ActivityPage {
	instance: string;
	scope: { workspace: string; project?: string };
}

/**
 * What an app's page is told of a call (#5635), or undefined for one it does not hear: another app's, another project's,
 * and one that waits for the person or was stopped, which never reached the app and is the shell's to show.
 */
export function activityHint(
	message: ActivityV1,
	{ instance, scope }: ActivityPage
): ActivityHintV1 | undefined {
	const { state, agent, call, command, document, item } = message;
	const project = message.scope?.project;
	if (message.instance !== instance || state === 'asked' || state === 'refused') return undefined;
	if (project !== undefined && project !== scope.project) return undefined;
	return {
		call,
		state,
		command,
		agent: agent.kind,
		...(agent.kind === 'outside' && agent.client !== undefined ? { client: agent.client } : {}),
		...(document !== undefined ? { document } : {}),
		...(item !== undefined ? { item } : {}),
	};
}

/**
 * Tell an app's page, while it shows, how agents' calls of its commands go (#5635), a view's as `dev.loam/activity`.
 * Answers what ends it.
 */
export function followActivity(
	kernel: Pick<LoamKernel, 'activity' | 'appsReady'>,
	page: ActivityPage,
	surfaces: () => Iterable<unknown>
): () => void {
	let ended = false;
	let stop: (() => void) | undefined;
	/** The calls the page was told of that have not ended. */
	const open = new Set<string>();
	void (async () => {
		await kernel.appsReady;
		if (ended) return;
		stop = await kernel.activity?.subscribe((message) => {
			if (ended) return;
			const { call, state } = message;
			// One that began and then went to wait for the person has left the page, whose every start has its end.
			const left = (state === 'asked' || state === 'refused') && open.has(call);
			const hint = activityHint(left ? { ...message, state: 'stopped' } : message, page);
			if (!hint) return;
			if (hint.state === 'started' || hint.state === 'working') open.add(call);
			else open.delete(call);
			deliver(surfaces(), 'activityChanged', hint);
		});
		if (ended) stop?.();
	})().catch((cause: unknown) => {
		(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
	});
	return () => {
		ended = true;
		stop?.();
	};
}
