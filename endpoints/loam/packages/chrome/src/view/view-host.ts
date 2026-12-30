/**
 * @fileoverview The protocol a sandboxed view speaks (phase 1 specification, 6.2, pinned to MCP Apps
 * 2026-01-26): what it may ask, what it is told and when. The checks on what it asks are the kernel's, in
 * the port's `view` broker; everything from a view is untrusted (D54).
 */

import type { ViewBroker } from '@lushly-dev/loam-kernel';
import type { ActivityHintV1, DocumentRefV1, EventHintV1 } from '@lushly-dev/loam-sdk';
import type { ProxyChannel } from './channel.js';

const PROTOCOL_VERSION = '2026-01-26';

const TOOL_INPUT = 'ui/notifications/tool-input';
const TOOL_RESULT = 'ui/notifications/tool-result';
const HOST_CONTEXT_CHANGED = 'ui/notifications/host-context-changed';

export interface ViewHostContext {
	theme: 'light' | 'dark';
	platform: 'web';
	displayMode: 'inline';
	containerDimensions: { width: number; height: number };
	'dev.loam/tokens': Record<string, string>;
	'dev.loam/selection'?: string | null;
	/** The level the selection was made at, the surface's scope and the app's route (phase 2, 7.4 and 7.6). */
	'dev.loam/selectionLevel'?: 'workspace' | 'project';
	'dev.loam/scope'?: { workspace: string; project?: string };
	'dev.loam/route'?: string;
	/** A document's editor or embed: the document it renders (documents specification, 5.6). */
	'dev.loam/document'?: DocumentRefV1;
	/** The app's own settings sections that changed, by full id (phase 4 specification, 3.8). */
	'dev.loam/settingsChanged'?: string[];
	/**
	 * Phase 5's 9.2: a wakeup for an app with the `events` grant. A mounted view's names the kind alone, with no cursor:
	 * it reads no event (9.3's amendment for #4861).
	 */
	'dev.loam/eventsChanged'?: EventHintV1 | Pick<EventHintV1, 'kinds'>;
	/** How an agent's call of one of this app's commands goes (#5635), a mounted view's too. */
	'dev.loam/activity'?: ActivityHintV1;
	/**
	 * MCP Apps' host styles: only `css.fonts`, the shell's `@font-face` rules with each file inline (6.2). Phase 1
	 * still omits `variables`, which MCP Apps closes to its own names; the tokens are `dev.loam/tokens`.
	 */
	styles?: { css: { fonts: string } };
}

export interface ViewHostOptions {
	channel: ProxyChannel;
	broker: ViewBroker;
	instance: string;
	/** The kernel's interface version, as `hostInfo.version`. */
	hostVersion: string;
	/** The resource now rendered. */
	resource: string;
	/** `ui.surfaces.main.command`, which runs when the view opens. */
	command?: string | undefined;
	/** A mounted server's view (phase 5's 9.3): what it logs stays out of the page's console. */
	quiet?: boolean | undefined;
	context(): ViewHostContext;
	onInitialized(): void;
	/** A document's editor: `dev.loam/editor-dirty` and `dev.loam/editor-selection` (5.6). Absent, both are ignored. */
	onEditor?(method: 'dirty' | 'selection' | 'save', params: unknown): void;
}

/** How long a view has to answer `dev.loam/editor-save` before the save fails (documents specification, 5.6). */
export const VIEW_SAVE_MS = 10_000;

/** What phase 5 serves: the capabilities do not offer it, and a view that asks is told so. */
const PHASE_5_METHODS = /^ui\/(open-link|message|update-model-context)$/;

/** What a broker may leave out, by the method that asks for it. */
const OPTIONAL = new Map([
	['resources/subscribe', 'resourcesSubscribe'],
	['resources/unsubscribe', 'resourcesUnsubscribe'],
	// The answer to the view's own question (phase 4 specification, 6.4); the broker refuses another's.
	['dev.loam/overlay-result', 'overlayResult'],
	['ui/download-file', 'downloadFile'],
	// The person's keys (app keys amendment, 9): the view's name for it, and the proxy's once the person has pressed.
	['dev.loam/open-keys', 'openKeys'],
	['ui/open-keys', 'openKeys'],
] as const);

/** What would show over the next app, from a view already on its way out. */
const OVERLAY_COMMANDS = /^(toast-show|(modal|popover|dialog|prompt)-open)$/;

const refusal = (rpcCode: number, message: string, suggestion: string) => ({
	code: 'VIEW_CALL_REFUSED',
	message,
	suggestion,
	details: { rpcCode },
});

function logged(data: unknown): string {
	try {
		return String(typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 512);
	} catch {
		return 'A message that cannot be read';
	}
}

export class ViewHost {
	readonly #options: ViewHostOptions;
	readonly #pushes: Array<[string, unknown]> = [];
	#changed: Partial<ViewHostContext> = {};
	#bound: AbortController | undefined;
	#stopLinked: (() => void) | undefined;
	#initialized = false;
	#leaving = false;

	constructor(options: ViewHostOptions) {
		this.#options = options;
		const { channel, broker, resource, command } = options;
		channel.onRequest = (method, params) => this.#request(method, params);
		channel.onNotification = (method, params) => this.#notification(method, params);
		this.#stopLinked = broker.onLinkedCall(resource, ({ input, result, signal }) => {
			// The bound call answers below, and is one call whatever links it.
			if (signal !== undefined && signal === this.#bound?.signal) return;
			this.#push(TOOL_INPUT, { arguments: input });
			this.#push(TOOL_RESULT, result);
		});
		if (command !== undefined) this.#runBound(command);
	}

	get initialized(): boolean {
		return this.#initialized;
	}

	#runBound(command: string): void {
		const bound = new AbortController();
		this.#bound = bound;
		this.#push(TOOL_INPUT, { arguments: {} });
		this.#options.broker
			.runBound(command, bound.signal)
			.then((result) => {
				if (bound.signal.aborted) return;
				this.#bound = undefined;
				this.#push(TOOL_RESULT, result);
			})
			.catch(reportError);
	}

	/** The host sends nothing to a view before `initialized`: what comes earlier waits, in order. */
	#push(method: string, params: unknown): void {
		if (this.#initialized) this.#options.channel.notify(method, params);
		else this.#pushes.push([method, params]);
	}

	/** Tell the view what changed; before `initialized`, what changed since it asked. */
	changeContext(changed: Partial<ViewHostContext>): void {
		if (this.#initialized) {
			this.#options.channel.notify(HOST_CONTEXT_CHANGED, changed);
		} else {
			this.#changed = { ...this.#changed, ...changed };
		}
	}

	async #request(method: string, params: unknown): Promise<unknown> {
		const { broker, hostVersion, context } = this.#options;
		// Loam alone says who is calling (#5639): refused for every request, whatever its broker reads of it.
		const meta = Object((params as { _meta?: unknown } | null | undefined)?._meta);
		if ('dev.loam/account' in meta || 'dev.loam/callingApp' in meta)
			throw refusal(
				-32602,
				'Loam alone says which account and app a request is from',
				'Leave dev.loam/account and dev.loam/callingApp out of `_meta`'
			);
		switch (method) {
			case 'ui/initialize':
				this.#changed = {};
				return {
					protocolVersion: PROTOCOL_VERSION,
					hostInfo: { name: 'loam', version: hostVersion },
					hostCapabilities: {
						serverTools: {},
						serverResources: {},
						logging: {},
						sandbox: {},
						...(broker.downloadFile && { downloadFile: {} }),
					},
					hostContext: context(),
				};
			case 'tools/call':
				// A view may save its state in teardown (MCP Apps), and it may not speak over the next app.
				if (
					this.#leaving &&
					OVERLAY_COMMANDS.test((params as { name: string } | null)?.name as string)
				) {
					throw refusal(-32600, 'This view is closing', 'Show this before the view is closed');
				}
				return broker.toolsCall(params);
			case 'resources/read':
				return broker.resourcesRead(params);
			case 'ping':
				return {};
			case 'ui/request-display-mode':
				return { mode: 'inline' };
			default: {
				// `ui/notifications/sandbox-download-file` is the proxy's name for `ui/download-file` when the person has just
				// pressed something in the view. A view can send no name that starts so, and any other is left as it is.
				const plain = method.replace(/^ui\/notifications\/sandbox-/, 'ui/') as 'ui/download-file';
				const optional = broker[OPTIONAL.get(plain) as 'downloadFile'];
				if (optional)
					return optional(params, plain !== method, () =>
						// A document's page stays open, and unseen, behind another tab, and while it starts.
						this.#options.channel.frame.checkVisibility({ visibilityProperty: true })
					);
				if (PHASE_5_METHODS.test(method)) {
					throw refusal(-32601, `The shell does not answer ${method} yet`, 'Leave it out');
				}
			}
		}
		throw refusal(-32601, 'Method not found', 'Use a method of the MCP Apps profile');
	}

	#notification(method: string, params: unknown): void {
		const { channel, instance, onInitialized, onEditor } = this.#options;
		const editor = /^dev\.loam\/editor-(dirty|selection|save-request)$/.exec(method)?.[1];
		if (editor) {
			// Only after `initialized`, and only from a document's editor, which `onEditor` is given to.
			if (this.#initialized && !this.#leaving)
				onEditor?.(editor === 'save-request' ? 'save' : (editor as 'dirty' | 'selection'), params);
			return;
		}
		if (method === 'notifications/message') {
			const { level, data } = (params ?? {}) as { level?: unknown; data?: unknown };
			if (level === 'error' && !this.#options.quiet)
				reportError(new Error(`The view of ${instance}: ${logged(data)}`));
			return;
		}
		if (method !== 'ui/notifications/initialized' || this.#initialized) return;
		this.#initialized = true;
		onInitialized();
		if (Object.keys(this.#changed).length > 0) {
			channel.notify(HOST_CONTEXT_CHANGED, this.#changed);
			this.#changed = {};
		}
		for (const [name, pushed] of this.#pushes.splice(0)) channel.notify(name, pushed);
	}

	/**
	 * A document's editor's `save()` (documents specification, 5.6): `dev.loam/editor-save`, answered when the
	 * view has saved; its error, or no answer in 10 seconds, rejects, and the tab stays unsaved.
	 */
	async save(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.#options.channel.request('dev.loam/editor-save', {}),
				new Promise((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								Object.assign(new Error('The view did not answer its save in 10 seconds'), {
									code: 'VIEW_SAVE_TIMEOUT',
									suggestion: 'Try again; the changes stay in the editor until they are saved.',
								})
							),
						VIEW_SAVE_MS
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Another call changed the document: `dev.loam/document-changed`, after `initialized` (5.7). */
	documentChanged(change: unknown): void {
		this.#push('dev.loam/document-changed', change);
	}

	/** On a switch away from a view that has sent `initialized`: at most `ms`, and the frame goes after. */
	async teardown(ms: number): Promise<void> {
		const { channel } = this.#options;
		this.#leaving = true;
		if (this.#bound) channel.notify('ui/notifications/tool-cancelled', { reason: 'app-switch' });
		this.#stopRunning();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			channel.request('ui/resource-teardown', {}).catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
		clearTimeout(timer);
	}

	#stopRunning(): void {
		this.#bound?.abort();
		this.#bound = undefined;
		this.#stopLinked?.();
		this.#stopLinked = undefined;
	}

	dispose(): void {
		this.#stopRunning();
	}
}
