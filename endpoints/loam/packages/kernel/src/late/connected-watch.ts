/**
 * @fileoverview When a page asks the connected apps what they hold (D263), and how it stays cheap:
 *
 * - once an app connects: the project the person is in, then each other project, one at a time, once a page, so the
 *   hub and the projects' pages are right after work done with Loam closed. What an app that dropped was not asked is
 *   asked when it connects again;
 * - when the person opens a project, or comes back to the window, unless it was asked in the last half minute;
 * - after one of the app's own calls that changes something, one that failed too, or a task of its that ends, once for
 *   several that come together, and at the latest two seconds after the first, or once the ask under way then has ended;
 * - after another person signs in: as when an app connects, for what they may open.
 *
 * One `document-sync` runs at a time, for one app in one project, and only for a project still open to the person then.
 * This only chooses when to ask, by what the page knows: `document-sync` itself decides by the store too (#6170).
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { AppsRuntime } from '../apps-runtime.js';
import type { DocumentSyncV1 } from '../documents/connected-sync.js';
import { sessionActor } from '../scope/middleware.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { CallOptions, KernelEvent } from '../types.js';

/** How long an app's answer for a project is taken as good, with nothing seen to change it. */
export const QUIET_MS = 30_000;
/** How long calls that come together are waited for, from the last of them, and from the first. */
export const SETTLE_MS = 400;
export const SETTLE_MAX_MS = 2_000;
/** The most projects asked about in turn once an app connects: those changed last. */
export const SWEEP_PROJECTS = 20;

export interface ConnectedWatchDeps {
	apps(): AppsRuntime;
	scope: ScopeRuntime;
	clock?: { now(): number } | undefined;
	disposed?(): boolean;
	/** The person signed in, or undefined. */
	person(): string | undefined;
	/** Whether they may open the project. */
	allows(project: string): boolean;
	run(
		iface: 'palette',
		name: string,
		input: unknown,
		options: CallOptions,
		fields: Record<string, never>
	): Promise<CommandResult<DocumentSyncV1>>;
}

export interface ConnectedWatch {
	heard(event: KernelEvent): void;
	/** Leaves no listener and no timer: the kernel is gone. */
	stop(): void;
}

/** An app, and the project it is asked about. */
interface Ask {
	instance: string;
	project: string;
}

/** Whether `instance` is a connected app that lists documents. */
function listsDocuments(apps: AppsRuntime, instance: string | undefined): boolean {
	return (
		instance !== undefined &&
		apps.mountedInstances().includes(instance) &&
		!!apps.mountedManifest?.(instance)?.ui?.documents?.some((type) => type.list)
	);
}

/** What the kernel gives of a page. */
export type PageWatchDeps = Omit<ConnectedWatchDeps, 'allows' | 'person'> & {
	auth: Parameters<typeof sessionActor>[0];
	viewState: { destroy(): Promise<void> | void };
	gated?: boolean | undefined;
	internals?: { replaying?: boolean } | undefined;
};

/** The watch of a page, for whoever is signed in there. A server has no person's page, and a replay asks nothing. */
export function pageWatch(deps: PageWatchDeps): ConnectedWatch {
	if (deps.gated || deps.internals?.replaying) return { heard() {}, stop() {} };
	const actor = () => sessionActor(deps.auth, deps.clock);
	const watch = connectedWatch({
		...deps,
		person: () => actor()?.id,
		allows: (project) =>
			deps.scope.allows(actor(), { workspace: deps.scope.workspace.id, project }),
	});
	// The kernel's `dispose` destroys the view state last: the page's listener and the timers go with it.
	const destroy = deps.viewState.destroy.bind(deps.viewState);
	deps.viewState.destroy = () => {
		watch.stop();
		return destroy();
	};
	// Gone while this was loading.
	if (deps.disposed?.()) watch.stop();
	return watch;
}

export function connectedWatch(deps: ConnectedWatchDeps): ConnectedWatch {
	const { scope } = deps;
	const now = () => deps.clock?.now() ?? Date.now();
	const keyOf = (instance: string, project: string) => JSON.stringify([instance, project]);
	/** When each app was last asked about a project. */
	const asked = new Map<string, number>();
	/** What an app is still to be asked: kept until it is, since it may drop before its turn, or during it. */
	const owed = new Map<string, Ask>();
	/** The apps that connected since the ask under way began. */
	const joined = new Set<string>();
	/** The apps whose other projects this page has chosen to ask about. */
	const swept = new Set<string>();
	/** The timers of the calls waited for, each with when the first of them ended. */
	const settling = new Map<string, { timer: ReturnType<typeof setTimeout>; since: number }>();
	const queue: Ask[] = [];
	let busy = false;
	let stopped = false;
	let person = deps.person();

	const holders = () =>
		deps
			.apps()
			.mountedInstances()
			.filter((instance) => listsDocuments(deps.apps(), instance));

	async function drain(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			for (let next = queue.shift(); next; next = queue.shift()) {
				if (over()) return;
				// The project may have closed, or the app stopped, since it was put here.
				if (!open(next.instance, next.project)) continue;
				const key = keyOf(next.instance, next.project);
				const who = deps.person();
				asked.set(key, now());
				owed.delete(key);
				// It covers what its timer waits for too.
				clearTimeout(settling.get(key)?.timer);
				settling.delete(key);
				joined.clear();
				// Its failure is said where the app is shown, and leaves what is listed as it was.
				const { data, error } = await deps.run('palette', 'document-sync', next, {}, {});
				// Asked for somebody who has left, or for a page that has gone: nothing is owed to them.
				if (stopped || who !== deps.person() || who !== person) continue;
				const refused = error ?? data?.types.find((type) => type.error)?.error;
				// It dropped before it answered, or its answer was not used: it is asked once it connects, or soon where it has
				// since.
				if (refused) owed.set(key, next);
				// Another window's newer documents were left as they are, so the app is asked how they stand now. One that
				// waits its turn already is that ask: as it starts, it takes this timer away.
				if ((refused && joined.has(next.instance)) || data?.types.some((type) => type.skipped))
					settle(next.instance, next.project);
			}
		} catch (cause) {
			(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
		} finally {
			busy = false;
		}
	}

	const appOf = (instance: string) =>
		deps
			.apps()
			.summaries()
			.find((each) => each.instance === instance);
	const ready = (instance: string) => appOf(instance)?.state === 'ready';

	/** Whether `instance` opens in `project`, and the person may ask about it now. */
	function opens(instance: string, project: string): boolean {
		const app = appOf(instance);
		return (
			app !== undefined &&
			scope.projects.get(project)?.status === 'active' &&
			deps.allows(project) &&
			scope.opensIn(instance, app.scopeLevels, project)
		);
	}

	/** That, and it runs: one that cannot be reached is asked once it connects. */
	const open = (instance: string, project: string) => ready(instance) && opens(instance, project);

	/** Ask `instance` about `project`: at once, or `last` of what waits; `again` whenever it was asked before. */
	function ask(
		instance: string,
		project: string,
		{ again = false, last = false }: { again?: boolean; last?: boolean } = {}
	): void {
		if (
			!open(instance, project) ||
			(!again && now() - (asked.get(keyOf(instance, project)) ?? -QUIET_MS) < QUIET_MS)
		)
			return;
		const waiting = queue.findIndex(
			(each) => each.instance === instance && each.project === project
		);
		if (waiting >= 0) {
			if (last) return;
			queue.splice(waiting, 1);
		}
		queue[last ? 'push' : 'unshift']({ instance, project });
		void drain();
	}

	/** Ask once the calls that come together have ended. */
	function settle(instance: string, project: string): void {
		const key = keyOf(instance, project);
		const waiting = settling.get(key);
		clearTimeout(waiting?.timer);
		const since = waiting?.since ?? now();
		const timer = setTimeout(
			() => {
				settling.delete(key);
				if (over()) return;
				owed.set(key, { instance, project });
				ask(instance, project, { again: true });
			},
			Math.max(0, Math.min(SETTLE_MS, since + SETTLE_MAX_MS - now()))
		);
		(timer as { unref?(): void }).unref?.();
		settling.set(key, { timer, since });
	}

	function forget(): void {
		for (const { timer } of settling.values()) clearTimeout(timer);
		settling.clear();
		queue.length = 0;
		owed.clear();
	}

	function stop(): void {
		stopped = true;
		forget();
		page.removeEventListener?.('focus', focused);
	}

	/** Whether the kernel has gone, and nothing here is left to run. */
	function over(): boolean {
		if (!deps.disposed?.()) return false;
		stop();
		return true;
	}

	function here(options?: { again?: boolean }): void {
		const { project } = scope.active();
		if (project !== undefined) for (const instance of holders()) ask(instance, project, options);
	}

	function connected(instance: string): void {
		joined.add(instance);
		const active = scope.active().project;
		if (active !== undefined) {
			owed.set(keyOf(instance, active), { instance, project: active });
			ask(instance, active, { again: true });
		}
		if (!swept.has(instance)) {
			swept.add(instance);
			const others = scope.projects
				.all()
				.filter((project) => project.id !== active && opens(instance, project.id))
				.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
				.slice(0, SWEEP_PROJECTS);
			for (const { id } of others) owed.set(keyOf(instance, id), { instance, project: id });
		}
		for (const each of [...owed.values()])
			if (each.instance === instance) ask(instance, each.project, { again: true, last: true });
	}

	// Back from a terminal or another app, where the work may have been done.
	const page = globalThis as {
		addEventListener?(name: 'focus', listener: () => void): void;
		removeEventListener?(name: 'focus', listener: () => void): void;
	};
	function focused(): void {
		if (!over()) here();
	}
	page.addEventListener?.('focus', focused);

	return {
		stop,
		heard(event) {
			const { command, success, mutation, instance, scope: at } = event;
			const { scopeChanged, personChanged, actorChanged } = event;
			if (over()) return;
			// A `local` deployment's sign-in or sign-out says only that it succeeded.
			if (personChanged || (/^auth-/.test(command) && !actorChanged && person !== deps.person())) {
				person = deps.person();
				// Another person's projects, and another person's rights at the app.
				forget();
				asked.clear();
				swept.clear();
				for (const holder of holders()) connected(holder);
				return;
			}
			if (command === 'app-instance-refresh') {
				if (success && instance !== undefined && listsDocuments(deps.apps(), instance))
					connected(instance);
				return;
			}
			if (success && scopeChanged) here();
			if (
				// One that failed too: the app may have done it, and its answer never come (D271).
				// A task that ends is said by the kernel's own call, about the task's app and its project.
				(mutation || command === 'task-settle') &&
				instance !== undefined &&
				at?.project !== undefined &&
				listsDocuments(deps.apps(), instance)
			)
				settle(instance, at.project);
		},
	};
}
