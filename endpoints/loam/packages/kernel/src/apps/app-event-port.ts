/**
 * @fileoverview What the `apps` chunk holds of app events (phase 7 specification, 13.2; D230): the publisher's shape,
 * the lane's rule, a call's commit and a preview's refusal. The checks and the append are `app-events.ts`, loaded on an
 * instance's first publish, so an app that never publishes costs first load nothing of them (14.13).
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import type { DataAdapter } from '@lushly-dev/local-db';
import { LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import type { AppRecord } from './operations.js';

/** A call's publishes: each checked as it is made, then written by {@link AppEventCallV1.commit} on success. */
export interface AppEventCallV1 {
	/** Check and hold one event; rejects with the refusal as a {@link LoamKernelError}. */
	publish(event: unknown, payload: unknown): Promise<{ id: string }>;
	/** Write the held events, once, when the call succeeded. */
	commit(): Promise<void>;
}

/** An instance's publisher. */
export interface AppEventsV1 {
	call(context: CommandContext, mutation: boolean): AppEventCallV1;
}

/** The rates (13.2): each instance's publishes in a second, each person's in a minute. */
export interface AppEventRatesV1 {
	charge(
		instance: string,
		person: string,
		at: number,
		workspace?: string
	): boolean | Promise<boolean>;
}

export interface LazyAppEventsOptionsV1 {
	record: Pick<AppRecord, 'instance' | 'app' | 'source'>;
	manifest: ManifestV5;
	/** An installed artifact's id and the version that runs (13.2), so revocation and provenance can find its events. */
	artifact?: { artifact: string; version: number };
	/** Whether this lane keeps the stream: the local and desktop lanes, and a hosted lane through its server (step 16). */
	local: boolean;
	/** The apps runtime's rates, made with the module on its first publish and shared by every instance. */
	rates: { current?: AppEventRatesV1 };
	/** The kernel's store, which `app-event-append` writes. */
	store: DataAdapter;
	/** `late/`'s write of a call's events (13.2's step 16), to the store or the hosted server; absent, the store's. */
	append?: ((append: import('./app-events.js').AppEventAppendV1) => Promise<void>) | undefined;
}

/**
 * Whether this lane keeps the app event stream (13.2), by the bus's own rule (`busLocal`): the desktop and a static page
 * do, a hosted lane does not before step 16, and a signed-in page whose host is not known counts as hosted.
 */
export function appEventsLocal(hostKind: string | undefined, signedIn: boolean): boolean {
	if (hostKind === 'hosted') return false;
	return !signedIn || hostKind === 'desktop' || hostKind === 'static';
}

/**
 * An instance's publisher, whose checks and append load with `app-events.ts` on its first publish. A load that fails is
 * forgotten, so the next publish tries again, and refuses as `APP_RUNTIME_UNAVAILABLE` with a suggestion meanwhile.
 */
export function lazyAppEvents(options: LazyAppEventsOptionsV1): AppEventsV1 {
	let loaded: Promise<import('./app-events.js').AppEventsInnerV1> | undefined;
	const load = () => {
		loaded ??= import('./app-events.js').then(
			(module) => {
				options.rates.current ??= module.createAppEventRates(options.store);
				return module.createAppEvents({
					record: options.record,
					manifest: options.manifest,
					...(options.artifact ? { artifact: options.artifact } : {}),
					local: options.local,
					rates: options.rates.current,
					append: options.append ?? ((append) => module.appendAppEvents(options.store, append)),
				});
			},
			(cause: unknown) => {
				loaded = undefined;
				(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
				throw new LoamKernelError({
					code: 'APP_RUNTIME_UNAVAILABLE',
					message: 'The app event publisher could not load',
					suggestion: 'Publish again; if it keeps failing, reload the page',
					retryable: true,
				});
			}
		);
		return loaded;
	};
	return {
		call(context, mutation) {
			// One inner call per handler call, made once however many publishes start before the module has loaded, so
			// publishes made together are held together; `commit` waits for it, so a publish begun before it is held first.
			let held: Promise<ReturnType<import('./app-events.js').AppEventsInnerV1['call']>> | undefined;
			const inner = () => {
				held ??= load().then(
					(events) => events.call(context, mutation),
					(cause: unknown) => {
						held = undefined;
						throw cause;
					}
				);
				return held;
			};
			return {
				publish: async (event, payload) => (await inner()).publish(event, payload),
				commit: async () => {
					const call = await held?.catch(() => undefined);
					await call?.commit();
				},
			};
		},
	};
}

/** The publisher of an app with no stream to publish to: a preview's (D214) refuses each publish. */
export function refusedAppEvents(
	code: LoamKernelErrorCode,
	message: string,
	suggestion: string
): AppEventsV1 {
	return {
		call: () => ({
			publish: () => Promise.reject(new LoamKernelError({ code, message, suggestion })),
			commit: () => Promise.resolve(),
		}),
	};
}

/**
 * A succeeded call's events (13.2). The call's own effect is already written, so a store that fails here loses the
 * events rather than answering a failure for a call that took effect; the page's console says so.
 */
export async function commitEvents(
	published: Pick<AppEventCallV1, 'commit'> | undefined
): Promise<void> {
	try {
		await published?.commit();
	} catch (cause) {
		(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
	}
}
