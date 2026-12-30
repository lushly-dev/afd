/**
 * @fileoverview A slot that shows a mounted instance's page (phase 5 specification, 9.3, T32): its HTML, held here alone,
 * and the broker its requests cross. `shell-open` makes the one of main, and a connected app's document makes its tab's
 * own (D270), so a page may do the same in either. In the `late` chunk.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { AppsRuntime, MountedSlotSubscriptionsV1 } from '../apps-runtime.js';
import { LIMIT_DEFAULTS, measureJson } from '../limits.js';
import type { ScopeV1 } from '../scope/records.js';
import type { LinkedCall, McpToolCallResult, MountedUiSlotV1, ViewBroker } from '../types.js';
import type { Bus } from './events.js';
import type { PageSaveDeps } from './page-save.js';

/** A `ui://` URI: 1 to 256 characters, printable ASCII with no space or control character, and that scheme alone. */
export const UI_URI = /^ui:\/\/[!-~]{1,251}$/;

/** What a slot reads of the kernel. One that saves a page's file has the rest of what that needs (`page-save.ts`). */
export interface MountedSlotDeps extends Partial<PageSaveDeps> {
	apps: () => AppsRuntime;
	/** The kernel's limits, whose `messageBytes` gates the slot's frame, and its clock, for the slot's read window. */
	limits?: { values(): { messageBytes: number } } | undefined;
	clock?: { now(): number } | undefined;
}

/** Why a page may not ask its instance: at all, which ends its watches, or `only` that one thing. */
export interface SlotRefusalV1 {
	message: string;
	suggestion?: string | undefined;
	only?: true;
}

/** What a slot shows, and to whom. */
export interface MountedSlotAskV1 {
	instance: string;
	uri: string;
	scope: ScopeV1;
	html: string;
	origin: string | null;
	/** Whether the person it was opened for is still the one signed in: it answers nothing once they are not. */
	stayed(): boolean;
	/** Who that is, as a server that asks is told of them (#5639). */
	person(): string | undefined;
	/**
	 * Why the page may not ask its instance now, asked right before each call, read and watch; undefined where it may. A
	 * document's tab reads the store for it (D270). `tool` is what a call names. Left out, the slot asks nothing more than
	 * whether it is live.
	 */
	refusal?: ((tool?: unknown) => Promise<SlotRefusalV1 | undefined>) | undefined;
	/** Hears each host of the page ask for the call the page shows, while the slot is `live`. Left out, it shows none. */
	linked?: ((listener: (call: LinkedCall) => void, live: () => boolean) => () => void) | undefined;
}

export interface MountedSlot {
	readonly slot: MountedUiSlotV1;
	/** Ends the page's watches where its instance no longer takes them: it was switched off, or left the project. */
	recheck(): void;
	/** Revokes its broker, so a read the dropped frame still has in flight is never delivered (T32). */
	end(): void;
}

export function openSlot(
	deps: MountedSlotDeps,
	mounts: Bus['mounts'],
	asked: MountedSlotAskV1
): MountedSlot {
	const { instance, uri, scope: at, html, origin, stayed } = asked;
	let open = true;
	const live = () => open && stayed();
	/** What the page asked to be told, each ended with the slot. */
	const told = new Set<() => void>();
	/** Listeners attached to this live slot alone (for coalesced `'mount-notified'` wakeups). */
	const slotListeners = new Set<
		(hint: { kinds: Array<'mount-mutated' | 'mount-notified'> }) => void
	>();
	let slotSubs: MountedSlotSubscriptionsV1 | undefined;
	/** Loaded once, so requests keep their order: a second load may be ready before the first. */
	let asks: Promise<typeof import('./page-save.js')> | undefined;
	/** What the page may ask for as the person presses something in it. */
	const ask =
		(what: 'savePage' | 'openKeys'): NonNullable<ViewBroker['downloadFile']> =>
		(params, pressed, seen) => {
			asks ??= import('./page-save.js');
			return asks.then((made) =>
				made[what](deps as PageSaveDeps, { instance, live, seen, ends: told }, params, pressed)
			);
		};
	const pruneSlotSubs = () => {
		if (slotSubs && slotSubs.recheck?.() === false) {
			slotSubs = undefined;
		}
	};
	const subscriptions = (): MountedSlotSubscriptionsV1 | undefined => {
		if (!live()) return undefined;
		pruneSlotSubs();
		if (slotSubs) return slotSubs;
		const created = deps.apps().mountedSubscriptions?.(instance, at, {
			live,
			// The slot's own person: `live`, just asked, ends with their session.
			person: asked.person(),
			onNotify() {
				if (!live()) return;
				for (const listener of [...slotListeners]) {
					try {
						listener({ kinds: ['mount-notified'] });
					} catch (cause) {
						(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
					}
				}
			},
		});
		if (!created || 'success' in created) return undefined;
		slotSubs = created;
		return slotSubs;
	};
	const endWatches = () => {
		slotSubs?.dispose();
		slotSubs = undefined;
	};
	const slot: MountedUiSlotV1 = {
		instance,
		uri,
		scope: { ...at },
		source: { read: async () => ({ html }) },
		view: slotBroker(
			origin,
			{
				view: (of) => deps.apps().mountedView?.(instance, of, at),
				asset: (of) => deps.apps().mountedAsset?.(instance, of, at),
				call(params) {
					const running = deps.apps().mountedCall?.(instance, params, at);
					// Left running when this view closed, it answers no one: the view opened since reads again.
					running?.then(
						({ isError }) => {
							if (!live() && !isError) mounts.changed(instance, at);
						},
						() => {}
					);
					return running;
				},
				subscribe: (uri) => subscriptions()?.subscribe(uri),
				unsubscribe: (uri) => subscriptions()?.unsubscribe(uri),
				save: deps.apps().download && ask('savePage'),
				keys: deps.apps().modelKeys && ask('openKeys'),
			},
			deps.limits,
			() => (deps.clock ?? Date).now(),
			live,
			async (tool) => {
				const why = await asked.refusal?.(tool);
				if (why && !why.only) endWatches();
				return why;
			},
			asked.linked
		),
		onChange(listener) {
			if (!open) return;
			slotListeners.add(listener);
			told.add(
				mounts.watch(instance, at, () => {
					if (live()) listener({ kinds: ['mount-mutated'] });
				})
			);
		},
	};
	return {
		slot,
		recheck: pruneSlotSubs,
		end() {
			open = false;
			slotListeners.clear();
			endWatches();
			for (const stop of told) stop();
		},
	};
}

/** How many views a mounted view's broker reads in {@link SLOT_READ_WINDOW_MS}. */
export const SLOT_READS = 10;
/** How many of its instance's images it reads in the same window (9.3's amendment for #4859), counted apart. */
export const SLOT_ASSET_READS = 60;
/** The window {@link SLOT_READS} counts in, by the kernel's clock: each read lists and fetches again, up to 2 MiB. */
export const SLOT_READ_WINDOW_MS = 10_000;
/** The reads of either kind in flight at once, as a view app's (phase 4's section 11). */
const SLOT_IN_FLIGHT = 4;
/** The calls in flight at once (9.3's amendment for #4860): each may run for its whole minute. */
export const SLOT_CALLS_IN_FLIGHT = 8;
/** The largest `tools/call` message: 8 MiB of files as base64, with room for the rest of the call. */
export const SLOT_CALL_BYTES = 12 * 1024 * 1024;
/** How many calls over `messageBytes`, so with a file, a slot makes in {@link SLOT_READ_WINDOW_MS}. */
export const SLOT_LARGE_CALLS = 10;
/** How many `resources/subscribe` and `resources/unsubscribe` requests a slot makes in {@link SLOT_READ_WINDOW_MS} (#4861). */
export const SLOT_SUBSCRIPTIONS = 30;

/** A `ui:` URI of any case, which the slot reads only as a listed view, never as an image. */
const UI_SCHEME = /^ui:/i;

/**
 * A slot's broker (9.3, T32). It answers a `tools/call` of its own instance alone, through `mountedCall`,
 * as the person's own call (9.3's amendment for #4860): no other instance's tool, and no shell command. It reads a
 * `ui://` view its instance lists, through `mountedView`'s checks and bounds, and any other URI as one of its instance's
 * images, through `mountedAsset`'s template and bounds (9.3's amendment for #4859), a few at a time. `limits`
 * and `clock` are the kernel's, as a view app's guard reads them.
 */
function slotBroker(
	sandboxOrigin: string | null,
	read: {
		view: (uri: string) => Promise<CommandResult> | undefined;
		asset: (uri: string) => Promise<CommandResult> | undefined;
		call: (params: unknown) => Promise<McpToolCallResult> | undefined;
		subscribe: (uri: string) => Promise<void> | undefined;
		unsubscribe: (uri: string) => Promise<void> | undefined;
		save: ViewBroker['downloadFile'];
		keys: ViewBroker['openKeys'];
	},
	limits: MountedSlotDeps['limits'],
	clock: () => number,
	/** False once the slot drops this broker, or its person left: it then starts nothing, and delivers nothing in flight. */
	live: () => boolean,
	refusal: NonNullable<MountedSlotAskV1['refusal']>,
	linked: MountedSlotAskV1['linked']
): ViewBroker {
	const refused = (message: string, suggestion: string, code = 'VIEW_CALL_REFUSED') => ({
		code,
		message,
		suggestion,
		details: { rpcCode: -32602 },
	});
	let reading = 0;
	let calling = 0;
	/** Each kind's window, by when it opened and what it counted, so a view cannot loop on them. */
	const windowOf = (limit: number, what: string) => ({ limit, what, opened: 0, count: 0 });
	const windows = {
		view: windowOf(SLOT_READS, `reads at most ${SLOT_READS} views`),
		asset: windowOf(SLOT_ASSET_READS, `reads at most ${SLOT_ASSET_READS} images`),
		large: windowOf(SLOT_LARGE_CALLS, `sends at most ${SLOT_LARGE_CALLS} files`),
		subscription: windowOf(
			SLOT_SUBSCRIPTIONS,
			`changes at most ${SLOT_SUBSCRIPTIONS} resource watches`
		),
	};
	/** Count one in `kind`'s window; over its limit, the refusal that says when to try again. */
	const counted = (kind: keyof typeof windows) => {
		const window = windows[kind];
		const now = clock();
		if (now - window.opened >= SLOT_READ_WINDOW_MS) {
			window.opened = now;
			window.count = 0;
		}
		if (++window.count <= window.limit) return undefined;
		return {
			code: 'RATE_LIMITED',
			message: `A mounted view ${window.what} in ${SLOT_READ_WINDOW_MS / 1000} seconds`,
			suggestion: 'Wait, then try again',
			details: { limit: window.limit, retryAfterMs: window.opened + SLOT_READ_WINDOW_MS - now },
		};
	};
	const gone = () =>
		refused('This mounted view was closed', 'Open the view again', 'VIEW_RESOURCE_UNAVAILABLE');
	/** Let through what may be asked of the instance now, with nothing left to wait for. */
	const allowed = async (tool?: unknown) => {
		const why = await refusal(tool);
		if (!live()) throw gone();
		if (why)
			throw refused(
				why.message,
				why.suggestion ?? 'Open the view again',
				'VIEW_RESOURCE_UNAVAILABLE'
			);
	};
	/** Done when `running` is, unless the slot closed meanwhile: a dropped view hears only that it was closed. */
	const settled = async (running: Promise<void>): Promise<Record<string, never>> => {
		try {
			await running;
		} catch (refusal) {
			throw live() ? refusal : gone();
		}
		if (!live()) throw gone();
		return {};
	};
	/** A view's HTML, or why the view is refused: one refusal for any view it may not read (9.3). */
	const viewOf = async (uri: string) => {
		const html = UI_URI.test(uri)
			? ((await read.view(uri))?.data as { html?: unknown } | undefined)?.html
			: undefined;
		if (typeof html !== 'string')
			throw refused(
				'A mounted view reads only the ui:// views its instance lists',
				'Read one it lists, a few at a time'
			);
		return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html }] };
	};
	/** An image's blob, or the asset read's own refusal, which says why (9.3's amendment). */
	const assetOf = async (uri: string) => {
		const result = (await read.asset(uri)) as
			| CommandResult<{ mimeType: string; blob: string }>
			| undefined;
		if (!result?.success || !result.data)
			throw refused(
				result?.error?.message ?? 'This shell reads no image of a mounted instance',
				result?.error?.suggestion ?? 'Draw what the view itself holds',
				result?.error?.code ?? 'VIEW_RESOURCE_UNAVAILABLE'
			);
		const { mimeType, blob } = result.data;
		return { contents: [{ uri, mimeType, blob }] };
	};
	return {
		sandboxOrigin,
		downloadFile: read.save,
		openKeys: read.keys,
		// The gate on every message the frame sends, as a view app's guard's (phase 4's section 11).
		admit(message) {
			const { method } = (message ?? {}) as { method?: unknown };
			// A file to save has a limit of its own, and is never written out as JSON to be measured (`page-save.ts`).
			if (
				read.save &&
				(method === 'ui/download-file' || method === 'ui/notifications/sandbox-download-file')
			)
				return undefined;
			// The owner's `loam.limits.messageBytes`, read live, as `createLimitGuard` reads it.
			const limit = (limits?.values() ?? LIMIT_DEFAULTS).messageBytes;
			if (!measureJson(message, limit).over) return undefined;
			// A `tools/call` may be larger, for the file it carries; its other arguments keep `inputBytes` (9.3's amendment).
			const call = method === 'tools/call';
			if (call && !measureJson(message, SLOT_CALL_BYTES).over) {
				const many = counted('large');
				return many && { ...many, rpcCode: -32602 };
			}
			return {
				code: 'INPUT_TOO_LARGE',
				rpcCode: -32602,
				message: `A message over ${call ? SLOT_CALL_BYTES : limit} bytes of JSON was dropped`,
				suggestion: call
					? 'Send a smaller file'
					: 'Send less, or ask an owner to raise loam.limits.messageBytes',
				details: { limit: call ? SLOT_CALL_BYTES : limit },
			};
		},
		async toolsCall(params) {
			if (!live()) throw gone();
			if (calling >= SLOT_CALLS_IN_FLIGHT)
				throw refused(
					`A mounted view makes at most ${SLOT_CALLS_IN_FLIGHT} calls at a time`,
					'Wait for a call to end, then call again'
				);
			calling++;
			let answer: McpToolCallResult | undefined;
			try {
				await allowed((params as { name?: unknown } | null)?.name);
				answer = await read.call(params);
			} catch (refusal) {
				throw live() ? refusal : gone();
			} finally {
				calling--;
			}
			// The call ran, and its result is its person's: a dropped view is not told it.
			if (!live()) throw gone();
			if (!answer)
				throw refused('This shell runs no mounted view’s calls', 'Open its instance as an app');
			return answer;
		},
		async runBound() {
			throw refused('A mounted view has no bound command', 'Call its instance’s own tools');
		},
		onLinkedCall: (_uri, listener) => (live() && linked?.(listener, live)) || (() => {}),
		async resourcesRead(params) {
			const uri = (params as { uri?: unknown } | null)?.uri;
			if (typeof uri !== 'string')
				throw refused(
					'A mounted view reads a resource by its URI',
					'Read a ui:// view its instance lists, or an image by a template it advertises'
				);
			if (!live()) throw gone();
			// A `ui:` URI is a view, listed or refused as one; anything else is an image by a template.
			const kind = UI_SCHEME.test(uri) ? 'view' : 'asset';
			if (reading >= SLOT_IN_FLIGHT)
				throw refused(
					`A mounted view reads at most ${SLOT_IN_FLIGHT} resources at a time`,
					'Wait for a read to end, then read again'
				);
			const many = counted(kind);
			if (many) throw { ...many, details: { ...many.details, rpcCode: -32602 } };
			reading++;
			let answer: Awaited<ReturnType<ViewBroker['resourcesRead']>>;
			try {
				await allowed();
				answer = await (kind === 'view' ? viewOf(uri) : assetOf(uri));
			} catch (refusal) {
				// A dropped view hears only that it was closed, never why its read was refused.
				throw live() ? refusal : gone();
			} finally {
				reading--;
			}
			if (!live()) throw gone();
			return answer;
		},
		async resourcesSubscribe(params) {
			const uri = (params as { uri?: unknown } | null)?.uri;
			if (typeof uri !== 'string')
				throw refused(
					'A mounted view subscribes to a resource by its URI',
					'Pass { uri } naming a non-skill:// resource URI of this instance'
				);
			if (!live()) throw gone();
			const many = counted('subscription');
			if (many) throw { ...many, details: { ...many.details, rpcCode: -32602 } };
			await allowed();
			const running = read.subscribe(uri);
			if (!running)
				throw refused(
					'This mounted instance does not serve resource subscriptions',
					'Enable resourceSubscriptions on the mounted server',
					'VIEW_RESOURCE_UNAVAILABLE'
				);
			return settled(running);
		},
		async resourcesUnsubscribe(params) {
			const uri = (params as { uri?: unknown } | null)?.uri;
			if (typeof uri !== 'string')
				throw refused(
					'A mounted view unsubscribes from a resource by its URI',
					'Pass { uri } naming the subscribed resource URI'
				);
			if (!live()) throw gone();
			const many = counted('subscription');
			if (many) throw { ...many, details: { ...many.details, rpcCode: -32602 } };
			const running = read.unsubscribe(uri);
			return running ? settled(running) : {};
		},
	};
}
