/**
 * @fileoverview A worker app's kernel side (phase 7 specification, 3.3, 3.4 and 4.7; D190 to D192): its commands named
 * without their domain, the broker's limits on what its workers log, and the view broker the chrome starts a renderer
 * frame with. Everything a worker posts is the author's and untrusted, so each message is read here, by shape alone.
 */

import { type CommandResult, failure } from '@lushly-dev/afd-core';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import type { LoamClientV1 } from '@lushly-dev/loam-sdk';
import { type KernelLimits, LIMIT_DEFAULTS, measureJson } from '../limits.js';
import type { WorkerViewBroker } from '../types.js';
import { visibleToApp } from './handler-frame.js';

/** Shell commands that act on the calling instance alone: an app, or a preview, may name only itself in them. */
export const SCOPED_TO_CALLER: ReadonlySet<string> = new Set([
	'app-selection-get',
	'app-selection-set',
	'app-route-set',
]);

/** The broker's limits on a worker's console (3.3): a line's length, lines a second, and the lines a preview keeps. */
export const WORKER_LOG_LIMITS = Object.freeze({
	lineLength: 2_000,
	perSecond: 20,
	kept: 200,
});

/** One kept line of a worker's console, as `app-draft-log-list` answers it (section 6). */
export interface WorkerLogEntryV1 {
	at: string;
	level: 'debug' | 'info' | 'warn' | 'error';
	text: string;
}

const LEVELS: ReadonlySet<string> = new Set(['debug', 'info', 'warn', 'error']);

/** Whether a manifest is a worker app's: `kind = "view"` with `[view] runtime = "worker"` (D221). */
export const isWorkerManifest = (manifest: ManifestV5 | undefined): boolean =>
	manifest?.plugin.kind === 'view' && manifest.view?.runtime === 'worker';

/**
 * A worker app's own names (4.7; the owner's decision of 2026-12-06): each command of its manifest without the domain
 * it carries, `item-add` for `groceries-item-add`. A name a worker gives is the app's own exactly when this map holds
 * it; any other is a shell command's, under the app's grants, even one that spells an own command in full.
 */
export function workerNames(manifest: ManifestV5): {
	/** The full name of a short one the manifest declares, else undefined. */
	own(short: string): string | undefined;
	/** The short name the handler worker serves a full one under. */
	short(full: string): string;
} {
	const domains = [...(manifest.plugin.domains ?? [manifest.plugin.id])].sort(
		(a, b) => b.length - a.length
	);
	const shortOf = (full: string): string => {
		const domain = domains.find((each) => full.startsWith(`${each}-`));
		return domain === undefined ? full : full.slice(domain.length + 1);
	};
	// One domain, its id, and every command under it (the manifest's rules): no two share a short name.
	const byShort = new Map<string, string>();
	for (const command of manifest.commands ?? []) byShort.set(shortOf(command.name), command.name);
	return {
		own: (short) => byShort.get(short),
		short: shortOf,
	};
}

/**
 * The broker's end of a worker's console (3.3), which enforces the limits whatever the SDK did, since author code can
 * post on the app port directly: a line over 2,000 characters is cut, past 20 in a second the rest are dropped and
 * counted, and only the last 200 are kept, while `keep` says so (a preview); otherwise nothing is kept.
 */
export function createWorkerLog(options: { now(): number; keep(): boolean }) {
	const entries: WorkerLogEntryV1[] = [];
	let second = Number.NaN;
	let inSecond = 0;
	let dropped = 0;
	return {
		/** One `{ log }` message's line, raw. Anything not shaped as one is ignored. */
		push(line: unknown): void {
			if (typeof line !== 'object' || line === null) return;
			const { level, text } = line as { level?: unknown; text?: unknown };
			if (typeof level !== 'string' || !LEVELS.has(level) || typeof text !== 'string') return;
			const at = options.now();
			const now = Math.floor(at / 1000);
			if (now !== second) {
				second = now;
				inSecond = 0;
			}
			if (++inSecond > WORKER_LOG_LIMITS.perSecond) {
				dropped += 1;
				return;
			}
			if (!options.keep()) return;
			entries.push({
				at: new Date(at).toISOString(),
				level: level as WorkerLogEntryV1['level'],
				text: text.slice(0, WORKER_LOG_LIMITS.lineLength),
			});
			if (entries.length > WORKER_LOG_LIMITS.kept)
				entries.splice(0, entries.length - WORKER_LOG_LIMITS.kept);
		},
		/** The kept lines, oldest first, after `since` when given. */
		list(since?: string): WorkerLogEntryV1[] {
			return entries
				.filter((entry) => since === undefined || entry.at > since)
				.map((entry) => ({ ...entry }));
		},
		/** Lines dropped over the rate, counted. */
		dropped: () => dropped,
		clear(): void {
			entries.length = 0;
		},
	};
}

export type WorkerLog = ReturnType<typeof createWorkerLog>;

/**
 * A worker view's broker (3.3), closed over one caller: a surface's frame call, which holds the surface's scope, routes
 * a name by the manifest (the port's worker rule) and refuses any other app's command.
 */
export function createWorkerViewBroker(options: {
	sandboxOrigin: string | null;
	call: LoamClientV1['call'];
	readResource(uri: string): Promise<string>;
	log: WorkerLog;
	manifest: ManifestV5;
	limits?: KernelLimits | undefined;
}): WorkerViewBroker {
	const names = workerNames(options.manifest);
	const refuse = (code: string, message: string, suggestion: string): Promise<CommandResult> =>
		Promise.resolve(failure({ code, message, suggestion, retryable: false }));
	return Object.freeze({
		sandboxOrigin: options.sandboxOrigin,
		code: (uri: string) => options.readResource(uri),
		call(
			name: unknown,
			input: unknown,
			callOptions?: { level?: unknown },
			message?: unknown
		): Promise<CommandResult> {
			const given = typeof name === 'string' ? name : String(name);
			// The whole message, as the frame sent it, within `messageBytes` before anything reads it (section 11).
			const bound = (options.limits?.values() ?? LIMIT_DEFAULTS).messageBytes;
			const measured = measureJson(message ?? { name: given, input }, bound);
			if (measured.over || measured.unserializable)
				return refuse(
					'INPUT_TOO_LARGE',
					`A view's message is over ${bound} bytes of JSON, or has no JSON form`,
					'Send less, as JSON values'
				);
			// An own command its manifest keeps from the app's view, as a view frame's broker refuses it.
			const own = names.own(given);
			if (own !== undefined && !visibleToApp(options.manifest, own))
				return refuse(
					'VIEW_CALL_REFUSED',
					`The command '${given}' is not visible to the app`,
					'Add `app` to its `tool_meta.ui.visibility`'
				);
			const level = callOptions?.level === 'workspace' ? { level: 'workspace' as const } : {};
			return options.call(given, input ?? {}, level);
		},
		log: (line: unknown) => options.log.push(line),
	});
}
