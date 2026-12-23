/**
 * @fileoverview `shell-open` and `canOpenInboxTarget` (phase 5 specification, 9.3), in the `late` chunk. `shell-open`
 * opens a {@link ResourceLinkV2} in main: it decides who may open what, then runs the shell's own handlers for it
 * (`scope-set`, `app-open`, `app-route-set`, `section-open`, `document-open`) inside its own call, so every check
 * those make still holds and the call is journaled once. A link is never a URL: no kind holds one.
 */

import type { CommandContext, CommandResult, JsonSchema } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-core';
import { defineCommandWithSchema, type ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DataAdapter } from '@lushly-dev/local-db';
import { z } from 'zod/mini';
import type { AppsRuntime, MountedSlotSubscriptionsV1 } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { LIMIT_DEFAULTS, measureJson } from '../limits.js';
import { type AccessActorV1, personKey } from '../scope/access.js';
import { canOpenInboxTarget } from '../scope/inbox-target.js';
import { canOpen } from '../scope/main-state.js';
import { projectNotFound, sessionActor } from '../scope/middleware.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { McpToolCallResult, MountedUiSlotV1, ResourceLinkV2, ViewBroker } from '../types.js';
import type { Bus } from './events.js';

/** A `ui://` URI: 1 to 256 characters, printable ASCII with no space or control character, and that scheme alone. */
const UI_URI = /^ui:\/\/[!-~]{1,251}$/;
const id = z.string().check(z.minLength(1), z.maxLength(128));
const scope = z.strictObject({ workspace: id, project: z.optional(id) });

const targetInput = z.discriminatedUnion('kind', [
	z.strictObject({
		kind: z.literal('document'),
		document: id,
		scope,
		anchor: z.optional(z.unknown()),
	}),
	z.strictObject({
		kind: z.literal('app'),
		instance: id,
		route: z.optional(z.string().check(z.maxLength(1024))),
		scope,
	}),
	z.strictObject({ kind: z.literal('project'), project: id, scope }),
	z.strictObject({
		kind: z.literal('section'),
		section: z.enum(['projects', 'documents', 'account', 'settings', 'inbox', 'builder']),
		path: z.optional(z.string().check(z.maxLength(1024))),
		target: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
		scope,
	}),
	z.strictObject({
		kind: z.literal('mounted-ui'),
		instance: id,
		uri: z
			.string()
			.check(
				z.regex(UI_URI, { message: 'Use a ui:// resource URI advertised by the mounted instance' })
			),
		scope,
	}),
	z.strictObject({ kind: z.literal('confirmation'), notification: id, scope }),
]);
const openInput = z.strictObject({ target: targetInput });

/** `openInput` as JSON Schema, written out so the late chunk holds no schema converter (`literals.test.ts` holds it equal). */
const ID_JSON: JsonSchema = { type: 'string', minLength: 1, maxLength: 128 };
const SCOPE_JSON: JsonSchema = {
	type: 'object',
	properties: { workspace: ID_JSON, project: ID_JSON },
	required: ['workspace'],
	additionalProperties: false,
};
const variant = (
	kind: string,
	properties: Record<string, unknown>,
	required: string[]
): Record<string, unknown> => ({
	type: 'object',
	properties: { kind: { type: 'string', const: kind }, ...properties, scope: SCOPE_JSON },
	required: ['kind', ...required, 'scope'],
	additionalProperties: false,
});
const OPEN_JSON = {
	type: 'object',
	properties: {
		target: {
			oneOf: [
				variant('document', { document: ID_JSON, anchor: {} }, ['document']),
				variant('app', { instance: ID_JSON, route: { type: 'string', maxLength: 1024 } }, [
					'instance',
				]),
				variant('project', { project: ID_JSON }, ['project']),
				variant(
					'section',
					{
						section: {
							type: 'string',
							enum: ['projects', 'documents', 'account', 'settings', 'inbox', 'builder'],
						},
						path: { type: 'string', maxLength: 1024 },
						target: { type: 'string', minLength: 1, maxLength: 256 },
					},
					['section']
				),
				variant(
					'mounted-ui',
					{ instance: ID_JSON, uri: { type: 'string', pattern: UI_URI.source } },
					['instance', 'uri']
				),
				variant('confirmation', { notification: ID_JSON }, ['notification']),
			],
		},
	},
	required: ['target'],
	additionalProperties: false,
} as unknown as JsonSchema;

/** What `shell-open` reads of `late/`'s deps. */
export interface ShellOpenDeps {
	store: DataAdapter;
	scope: ScopeRuntime;
	apps: () => AppsRuntime;
	state: { activeApp(): string | null };
	/** The kernel's limits, whose `messageBytes` gates the slot's frame, and its clock, for the slot's read window. */
	limits?: { values(): { messageBytes: number } };
	clock?: { now(): number };
	/** The session, whose person the slot is bound to (T32). Absent only in a test: no one signs in or out. */
	auth?: Parameters<typeof sessionActor>[0];
	/** A replay's: a `shell-open` entry's result, which answers a `mounted-ui` open's `mountedView` (9.3). */
	internals?: { recordedResult?(traceId: string | undefined): CommandResult | undefined };
}

/** A registered command, whose handler `shell-open` runs inside its own call. */
type Held = { handler?: unknown } | undefined;

export { canOpenInboxTarget };

/** `shell-open`, and what tells it that main has moved since. */
export interface ShellOpenParts {
	command: ZodCommandDefinition;
	/**
	 * After each call `late/`'s `settle` sees: one other than `shell-open` whose `mainChanged` or `scopeChanged` note says
	 * it moved main or the scope replaced the mounted-ui slot's view, so opening that view again changes main (9.3).
	 */
	settled(
		name: string,
		seen: { mainChanged?: unknown; scopeChanged?: unknown; actorChanged?: unknown } | undefined,
		traceId?: string
	): void;
}

export function createShellOpen(
	given: ShellOpenDeps,
	editorOwner: () => Promise<string | null>,
	commandOf: (name: string) => Held,
	mounts: Bus['mounts']
): ShellOpenParts {
	const deps = {
		...given,
		activeApp: () => given.state.activeApp(),
		editorOwner,
	};
	const run = async (name: string, input: unknown, context: CommandContext) => {
		const handler = commandOf(name)?.handler as
			| ((input: unknown, context: CommandContext) => Promise<CommandResult>)
			| undefined;
		if (!handler)
			return kernelFailure(
				'LATE_COMMANDS_UNAVAILABLE',
				`'${name}' is not loaded`,
				'Reload to try again'
			) as CommandResult<never>;
		return handler(input, context);
	};
	/**
	 * The mounted view the slot shows, by instance and URI, transient: a reload shows none (9.3). Another call that moves
	 * main or the scope replaces it (`settled`).
	 */
	let shownView: string | undefined;
	/** The slot's view, by the call that opened it; its HTML is held here alone, never answered or journaled (9.3). */
	let slot: MountedUiSlotV1 | undefined;
	/** Revokes the slot's broker, so a read the dropped frame still has in flight is never delivered (T32). */
	let revokeSlot: (() => void) | undefined;
	/** Re-checks active slot subscriptions when instance enablement or scope eligibility may have changed (T32). */
	let checkSlot: (() => void) | undefined;
	const personNow = () => deps.auth && personKey(sessionActor(deps.auth, deps.clock));
	/** Empty the slot, revoking its broker. */
	const clearSlot = () => {
		revokeSlot?.();
		revokeSlot = undefined;
		checkSlot = undefined;
		slot = undefined;
	};
	/** What main shows, to tell whether the open changed anything. */
	const where = () =>
		JSON.stringify([deps.scope.active(), deps.activeApp(), deps.scope.workspace.id]);

	/** Replace the slot's view: the page drops its frame, by `traceId`'s note, and the next open of it changes main. */
	const drop = (traceId: string | undefined) => {
		shownView = undefined;
		if (slot) deps.scope.note(traceId, { mountedUi: null });
		clearSlot();
	};

	/** Move to the target's scope first, when it is another, through `scope-set` (its own checks and undo). */
	const into = async (target: ScopeV1, context: CommandContext, app?: string | null) => {
		const active = deps.scope.active();
		if (active.project === target.project && app === undefined) return undefined;
		const moved = await run(
			'scope-set',
			{ project: target.project ?? null, ...(app !== undefined ? { app } : {}) },
			context
		);
		return moved.success ? undefined : moved;
	};

	const command = defineCommandWithSchema<
		typeof openInput,
		{ opened: ResourceLinkV2; changed: boolean }
	>({
		name: 'shell-open',
		title: 'Open in the shell',
		description:
			'Open a document, an app, a project, a section, a confirmation or a mounted ui:// view in main, within what you may enter. Never a URL',
		category: 'navigation',
		mutation: true,
		executionTime: 'instant',
		input: openInput,
		jsonSchema: OPEN_JSON,
		async handler(input, context) {
			const at = where();
			const result = await open(input.target as ResourceLinkV2, context);
			// Main moved, by `into()`'s `scope-set`, and then the open failed: the slot's view belongs to where it left (9.3).
			if (!result.success && where() !== at) drop(context.traceId);
			return result;
		},
	}) as unknown as ZodCommandDefinition;

	/** `shell-open`'s work, inside its call: who may open what, then the shell's own handler for it. */
	async function open(
		target: ResourceLinkV2,
		context: CommandContext
	): Promise<CommandResult<{ opened: ResourceLinkV2; changed: boolean }>> {
		const call = context as CommandContext & KernelFieldContext;
		const caller = call.caller;
		// T31: only the active app, or the active document's editor, may move main.
		if (
			caller !== undefined &&
			caller !== deps.activeApp() &&
			caller !== (await deps.editorOwner())
		)
			return kernelFailure(
				'SHELL_OPEN_NOT_ACTIVE',
				'This app is not the one the person is using',
				'Only the active app or active document editor may call shell-open'
			);
		if (target.scope.workspace !== deps.scope.workspace.id)
			return kernelFailure(
				'SCOPE_MISMATCH',
				'That target is in another workspace',
				'Open targets in the active workspace'
			);
		const project = target.kind === 'project' ? target.project : target.scope.project;
		if (caller !== undefined) {
			const apps = deps.apps();
			const levels: readonly string[] = apps.port(caller).manifest.app?.scope_levels ?? [
				'workspace',
			];
			if (project !== undefined && !levels.includes('project'))
				return kernelFailure(
					'SCOPE_NOT_GRANTED',
					'This app opens nothing in a project',
					'Open a workspace-level target'
				);
			if (
				project !== undefined &&
				(canOpen(apps, deps.scope, caller, project) !== undefined ||
					!deps.scope.allows(call.actor as AccessActorV1, { ...target.scope, project }))
			)
				return projectNotFound();
		} else if (
			project !== undefined &&
			(deps.scope.project(project) === undefined ||
				!deps.scope.allows(call.actor as AccessActorV1, { ...target.scope, project }))
		)
			return projectNotFound();
		const before = where();
		let opened: CommandResult;
		/** A replay's answer for a `mounted-ui` open, which holds no HTML and so makes no slot. */
		let recorded: CommandResult | undefined;
		/** Whether the person who asked for a mounted view is still the one signed in. */
		let stayed = () => true;
		switch (target.kind) {
			case 'document': {
				opened = await run('document-open', { document: target.document }, context);
				break;
			}
			case 'app': {
				const moved = await into(target.scope, context);
				if (moved) return moved as CommandResult<never>;
				opened = await run('app-open', { instance: target.instance }, context);
				if (opened.success && target.route)
					opened = await run(
						'app-route-set',
						{ instance: target.instance, path: target.route },
						context
					);
				break;
			}
			case 'project': {
				if (target.scope.project !== undefined && target.scope.project !== target.project)
					return kernelFailure(
						'SCOPE_MISMATCH',
						'The project and its scope name two projects',
						'Give the project once, or the same in both'
					);
				const moved = await into({ ...target.scope, project: target.project }, context);
				if (moved) return moved as CommandResult<never>;
				opened = await run('section-open', { section: 'projects' }, context);
				break;
			}
			case 'section': {
				if (target.section === 'inbox' && target.path) {
					const refused = await canOpenInboxTarget(deps, target.path, context, {
						requireConfirmation: false,
						scope: target.scope,
					});
					if (refused) return refused;
				}
				const moved = await into(target.scope, context);
				if (moved) return moved as CommandResult<never>;
				// A settings target is a place, not a value. An app opens only its own sections' places and the shell's
				// (`loam.*`), looked up as the shell does, since it reads no value; every other target, and one that does not
				// exist, gets one refusal, so no app lists another's sections or keys.
				const { caller: _caller, ...uncalled } = call;
				const plugin =
					caller === undefined ? undefined : deps.apps().port(caller).manifest.plugin.id;
				if (
					plugin !== undefined &&
					target.target !== undefined &&
					!target.target.startsWith(`${plugin}.`) &&
					!target.target.startsWith('loam.') &&
					!target.target.startsWith('copilot.')
				)
					return noSuchSetting();
				opened = await run(
					'section-open',
					{
						section: target.section,
						...(target.path !== undefined ? { path: target.path } : {}),
						...(target.target !== undefined ? { target: target.target } : {}),
					},
					target.target !== undefined ? (uncalled as CommandContext) : context
				);
				if (plugin !== undefined && !opened.success && opened.error?.code === 'SETTING_NOT_FOUND')
					return noSuchSetting();
				break;
			}
			case 'confirmation': {
				const refused = await canOpenInboxTarget(deps, target.notification, context, {
					requireConfirmation: true,
					scope: target.scope,
				});
				if (refused) return refused;
				const moved = await into(target.scope, context);
				if (moved) return moved as CommandResult<never>;
				opened = await run(
					'section-open',
					{ section: 'inbox', path: target.notification },
					context
				);
				break;
			}
			case 'mounted-ui': {
				// A replay runs the open again, its move into the target's scope included, and answers the whole of
				// `mountedView` (the opt-in, the sandbox origin, the projects and the fetch) from the entry's result, so a
				// replay never contacts a mounted server (9.3, as the step 10 record amends it).
				recorded = deps.internals?.recordedResult?.(context.traceId);
				const view = deps.apps().mountedView;
				// The slot is the person's who asked: once another is signed in, or none, it answers nothing, from that moment
				// and not from when `settled` drops it (#4893). Read before the fetch, which may outlast their session.
				const opener = personNow();
				stayed = () => personNow() === opener;
				const left = () =>
					!recorded && !stayed()
						? (kernelFailure(
								'SESSION_CHANGED',
								'Who is signed in changed before the view opened',
								'Open the view again'
							) as CommandResult<never>)
						: undefined;
				opened = recorded
					? recorded.success
						? success({})
						: recorded
					: view
						? await view(target.instance, target.uri, target.scope)
						: kernelFailure(
								'VIEW_RESOURCE_UNAVAILABLE',
								'This shell serves no mounted view yet',
								'Open the instance with kind app'
							);
				// Into the target's scope, as every other kind moves, once the view is known to open (9.3).
				if (opened.success) {
					const moved = left() ?? (await into(target.scope, context)) ?? left();
					if (moved) return moved as CommandResult<never>;
				}
				break;
			}
		}
		if (!opened.success) return opened as CommandResult<never>;
		// The mounted-ui slot's view, held transiently (9.3): the same view already open changes nothing; anything else
		// shown in main replaces it.
		// The view is the instance's URI in its scope: the same one in another project is another open.
		const view =
			target.kind === 'mounted-ui'
				? JSON.stringify([target.instance, target.uri, target.scope.project ?? null])
				: undefined;
		// The same view, still in the slot; or, in a replay, answered from the record as the live open was.
		const sameView =
			view !== undefined && view === shownView && (slot !== undefined || recorded !== undefined);
		shownView = view;
		// A replay has no page and no HTML: its view was answered from the record.
		const { html, origin } = (opened.data ?? {}) as { html?: unknown; origin?: string };
		if (target.kind === 'mounted-ui' && typeof html === 'string') {
			if (!sameView) {
				const { instance, scope: at } = target;
				clearSlot();
				let open = true;
				const live = () => open && stayed();
				/** What the page asked to be told, each ended with the slot. */
				const told = new Set<() => void>();
				/** Listeners attached to this live slot alone (for coalesced `'mount-notified'` wakeups). */
				const slotListeners = new Set<
					(hint: { kinds: Array<'mount-mutated' | 'mount-notified'> }) => void
				>();
				let slotSubs: MountedSlotSubscriptionsV1 | undefined;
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
						person: personNow(),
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
				checkSlot = pruneSlotSubs;
				revokeSlot = () => {
					open = false;
					slotListeners.clear();
					slotSubs?.dispose();
					slotSubs = undefined;
					for (const stop of told) stop();
				};
				slot = {
					instance,
					uri: target.uri,
					scope: { ...at },
					source: { read: async () => ({ html }) },
					view: slotBroker(
						origin ?? null,
						{
							view: (uri) => deps.apps().mountedView?.(instance, uri, at),
							asset: (uri) => deps.apps().mountedAsset?.(instance, uri, at),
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
						},
						deps.limits,
						() => (deps.clock ?? Date).now(),
						live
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
				deps.scope.note(context.traceId, { mountedUi: slot });
			}
		} else if (slot) {
			clearSlot();
			deps.scope.note(context.traceId, { mountedUi: null });
		}
		return success({
			opened: structuredClone(target),
			changed:
				where() !== before || (target.kind === 'mounted-ui' ? !sameView : openedChanged(opened)),
		});
	}
	return {
		command,
		settled(name, seen, traceId) {
			// Its own move is the open itself, which `shownView` already holds. A change of person drops it whatever main
			// does, since the view and its broker were the last person's (T32): `actorChanged`, and in `local` mode, which
			// notes none, any sign-in or sign-out, even one refused.
			if (
				seen?.actorChanged ||
				name === 'auth-sign-in' ||
				name === 'auth-sign-out' ||
				(name !== 'shell-open' && (seen?.mainChanged || seen?.scopeChanged))
			)
				drop(traceId);
			else checkSlot?.();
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
 * The mounted-ui slot's broker (9.3, T32). It answers a `tools/call` of its own instance alone, through `mountedCall`,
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
	},
	limits: ShellOpenDeps['limits'],
	clock: () => number,
	/** False once the slot drops this broker, or its person left: it then starts nothing, and delivers nothing in flight. */
	live: () => boolean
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
	const windows = {
		view: { limit: SLOT_READS, what: `reads at most ${SLOT_READS} views`, opened: 0, count: 0 },
		asset: {
			limit: SLOT_ASSET_READS,
			what: `reads at most ${SLOT_ASSET_READS} images`,
			opened: 0,
			count: 0,
		},
		large: {
			limit: SLOT_LARGE_CALLS,
			what: `sends at most ${SLOT_LARGE_CALLS} files`,
			opened: 0,
			count: 0,
		},
		subscription: {
			limit: SLOT_SUBSCRIPTIONS,
			what: `changes at most ${SLOT_SUBSCRIPTIONS} resource watches`,
			opened: 0,
			count: 0,
		},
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
		// The gate on every message the frame sends, as a view app's guard's (phase 4's section 11).
		admit(message) {
			// The owner's `loam.limits.messageBytes`, read live, as `createLimitGuard` reads it.
			const limit = (limits?.values() ?? LIMIT_DEFAULTS).messageBytes;
			if (!measureJson(message, limit).over) return undefined;
			// A `tools/call` may be larger, for the file it carries; its other arguments keep `inputBytes` (9.3's amendment).
			const call = (message as { method?: unknown } | null)?.method === 'tools/call';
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
		onLinkedCall: () => () => {},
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
			const running = read.subscribe(uri);
			if (!running)
				throw refused(
					'This mounted instance does not serve resource subscriptions',
					'Enable resourceSubscriptions on the mounted server',
					'VIEW_RESOURCE_UNAVAILABLE'
				);
			try {
				await running;
			} catch (refusal) {
				throw live() ? refusal : gone();
			}
			if (!live()) throw gone();
			return {};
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
			if (!running) return {};
			try {
				await running;
			} catch (refusal) {
				throw live() ? refusal : gone();
			}
			if (!live()) throw gone();
			return {};
		},
	};
}

/** An app's settings target it may not open, or that does not exist: one refusal for both (9.3). */
const noSuchSetting = () =>
	kernelFailure(
		'SETTING_NOT_FOUND',
		'There is no such setting to open',
		"Open one of this app's own settings sections, or a shell section under loam."
	);

/** Whether the handler that opened it changed main: a section or tab it opened that was not already open. */
const openedChanged = (result: CommandResult): boolean => {
	const data = result.data as
		| { previous?: unknown; section?: unknown; opened?: unknown }
		| undefined;
	if (data === undefined) return false;
	if ('section' in data && 'previous' in data) return data.section !== data.previous;
	if ('opened' in data) return data.opened !== false;
	return true;
};
