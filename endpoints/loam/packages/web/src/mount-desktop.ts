/**
 * @fileoverview The desktop's mount transport, `DesktopMountTransport` (phase 6 specification, 10.4), in the
 * `mount` chunk. The page names an instance and nothing else: the Rust host holds the address, the bearer and
 * the command line, and carries one JSON-RPC message at a time over Loam's three IPC commands. The MCP
 * handshake is here, since the Rust side is a transport only. A rejection carries a code and the kernel's
 * words, never the host's.
 */

import type {
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountResourceSubscribeOptions,
	MountResourceSubscription,
	MountTransport,
} from '@lushly-dev/loam-kernel';
import { captureDesktopInvoke, type DesktopInvoke } from './desktop-ipc.js';
import { collectListedTools } from './mount-list-tools.js';
import { listedResources, listedTemplates, readContents } from './mount-resources.js';

/** The version the handshake offers; the server answers with the one it speaks. */
export const DESKTOP_PROTOCOL_VERSION = '2025-06-18';

/** Legacy MCP version offered on stdio fallback when resource subscriptions are enabled (Decision S1). */
export const DESKTOP_LEGACY_SUBSCRIBE_VERSION = '2025-11-25';

/**
 * MCP 2026-07-28, which an `approvals = "shell"` instance over `stdio` or `http` is opened in (phase 5 specification,
 * 7.2): the only era on which AFD accepts an approver's `_meta["dev.afd/approval"]`. Each request carries these keys, and
 * the connection opens with `server/discover`; a server that does not speak it is opened as before, with `initialize`.
 * Over `http` the Rust host reads the era from these keys and sends its headers (`MCP-Protocol-Version`, `Mcp-Method`,
 * `Mcp-Name`) with no session, as the era's stateless lane asks; the page sends no header itself.
 */
export const DESKTOP_MODERN_VERSION = '2026-07-28';
const MODERN_META = Object.freeze({
	'io.modelcontextprotocol/protocolVersion': DESKTOP_MODERN_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
});
const MODERN_TASKS_META = Object.freeze({
	'io.modelcontextprotocol/protocolVersion': DESKTOP_MODERN_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {
		extensions: { 'io.modelcontextprotocol/tasks': {} },
	},
	'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
});

export interface DesktopMountOptions {
	/** `modern` for an instance whose entry releases commands for a person (7.2), allows tasks (F8 §5.2), or renders views (#4861). */
	era?: 'modern';
	/** Whether this entry declares `approvals = "shell"` (F8 §5.2 era split, T-D4). */
	approvals?: boolean;
	/** Whether this entry declares `tasks = true` (F8 §5.2). */
	tasks?: boolean;
	/** Underlying desktop mount transport kind (`http` or `stdio`): legacy HTTP never subscribes (Decision S1). */
	transport?: 'http' | 'stdio';
	/**
	 * Boot-captured Tauri IPC invoker (`desktop-ipc.ts`), or `null` when absent at boot so globals are never
	 * re-read later; omitted (`undefined`) captures on construction for direct unit callers.
	 */
	invoke?: DesktopInvoke | null;
}

type Failure =
	| 'MOUNT_UNAUTHORIZED'
	| 'MOUNT_UNREACHABLE'
	| 'MOUNT_RESULT_INVALID'
	| 'MOUNT_KEYCHAIN_MISSING'
	| 'MOUNT_METHOD_REFUSED'
	| 'MOUNT_LIMIT'
	| 'REQUEST_TOO_LARGE'
	| 'MOUNT_TASK_REQUIRED'
	| 'MOUNT_TASK_UNKNOWN';

/** A refusal that says only its code. */
class MountRefusal extends Error {
	constructor(readonly code: Failure) {
		super(code);
		this.name = 'MountRefusal';
	}
}

/** The host's code, as the kernel knows it: anything it does not name is an instance not there. */
function refusalOf(cause: unknown): MountRefusal {
	if (cause instanceof MountRefusal) return cause;
	return new MountRefusal(
		cause === 'MOUNT_UNAUTHORIZED' ||
			cause === 'MOUNT_RESULT_INVALID' ||
			cause === 'MOUNT_KEYCHAIN_MISSING' ||
			cause === 'MOUNT_LIMIT' ||
			cause === 'REQUEST_TOO_LARGE'
			? cause
			: 'MOUNT_UNREACHABLE'
	);
}

/** `invoke`, which an abort leaves behind: the host's answer, if it comes, is dropped. */
async function call(
	invoke: DesktopInvoke | null,
	command: 'mount_open' | 'mount_send' | 'mount_close',
	args: Record<string, unknown>,
	signal?: AbortSignal
): Promise<unknown> {
	if (signal?.aborted || !invoke) throw new MountRefusal('MOUNT_UNREACHABLE');
	const answer = invoke(command, args);
	if (!signal) return answer;
	return new Promise((resolve, reject) => {
		const abort = () => reject(new MountRefusal('MOUNT_UNREACHABLE'));
		signal.addEventListener('abort', abort, { once: true });
		answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
	});
}

/** A JSON-RPC response to `id`, or a refusal. The server's words stay out of it. */
function resultOf(answer: unknown, id: number, method?: string, tasksExtension = false): unknown {
	const message = answer as {
		id?: unknown;
		result?: unknown;
		error?: { code?: unknown } | unknown;
	} | null;
	if (typeof message !== 'object' || message === null || message.id !== id)
		throw new MountRefusal('MOUNT_RESULT_INVALID');
	if (message.error !== undefined) {
		const code =
			typeof message.error === 'object' && message.error !== null
				? (message.error as { code?: unknown }).code
				: undefined;
		if (code === -32602 && (method === 'tasks/get' || method === 'tasks/cancel')) {
			throw new MountRefusal('MOUNT_TASK_UNKNOWN');
		}
		if (code === -32021 && method === 'tools/call' && !tasksExtension) {
			throw new MountRefusal('MOUNT_TASK_REQUIRED');
		}
		if (code === -32603 && method === 'subscriptions/listen') {
			throw new MountRefusal('MOUNT_LIMIT');
		}
		throw new MountRefusal('MOUNT_RESULT_INVALID');
	}
	if (!('result' in message)) throw new MountRefusal('MOUNT_RESULT_INVALID');
	return message.result;
}

export function createDesktopMountTransport(
	instance: string,
	options: DesktopMountOptions = {}
): MountTransport {
	const invoke = options.invoke !== undefined ? options.invoke : captureDesktopInvoke();
	let handle: number | undefined;
	let id = 0;
	/** Whether the connection is on the modern era: its keys go on every request's `_meta`, the kernel's beside them. */
	let modern = false;
	let resourcesSubscribe = false;
	let closedByClose = false;

	interface SubscriptionEntry {
		readonly kind: 'modern' | 'legacy';
		readonly subscriptionId?: number;
		ready: boolean;
		uris: Set<string>;
		bufferedUpdates: Set<string>;
		bufferedClose?: { graceful: boolean };
		onUpdate(uri: string): void;
		onClose(info: { graceful: boolean }): void;
	}
	const subscriptions = new Set<SubscriptionEntry>();
	let domListenerAttached = false;

	const onMountDomEvent = (event: Event) => {
		const detail = (event as CustomEvent<{ handle?: unknown; message?: unknown }>).detail;
		if (!detail || detail.handle !== handle) return;
		const message = detail.message as {
			method?: unknown;
			params?: Record<string, unknown>;
		} | null;
		if (!message || typeof message !== 'object' || typeof message.method !== 'string') return;
		const params =
			typeof message.params === 'object' && message.params !== null ? message.params : undefined;

		if (message.method === 'notifications/resources/updated') {
			const uri = params?.uri;
			if (typeof uri !== 'string') return;
			const meta =
				typeof params?._meta === 'object' && params._meta !== null
					? (params._meta as Record<string, unknown>)
					: undefined;
			const subId = meta?.['io.modelcontextprotocol/subscriptionId'];
			for (const entry of [...subscriptions]) {
				if (entry.kind === 'modern') {
					// RS2: modern updates MUST carry the exact listen request ID.
					if (subId !== entry.subscriptionId) continue;
				}
				if (!entry.uris.has(uri)) continue;
				if (!entry.ready) entry.bufferedUpdates.add(uri);
				else entry.onUpdate(uri);
			}
			return;
		}

		if (message.method === 'dev.loam/subscriptionClosed') {
			const subId = params?.subscriptionId;
			const graceful = params?.graceful === true;
			for (const entry of [...subscriptions]) {
				if (entry.kind !== 'modern' || entry.subscriptionId !== subId) continue;
				subscriptions.delete(entry);
				syncDomListener();
				if (!entry.ready) entry.bufferedClose = { graceful };
				else entry.onClose({ graceful });
			}
			return;
		}

		if (message.method === 'dev.loam/mountClosed') {
			// Stdio child exited: close the dead handle in Rust (freeing its HANDLES_PER_INSTANCE slot)
			// so a subsequent reconnect can reopen and renegotiate without leaking handles.
			const deadHandle = handle;
			handle = undefined;
			resourcesSubscribe = false;
			const current = [...subscriptions];
			subscriptions.clear();
			syncDomListener();
			if (deadHandle !== undefined && invoke) {
				void invoke('mount_close', { handle: deadHandle }).catch(() => {});
			}
			for (const entry of current) {
				if (!entry.ready) entry.bufferedClose = { graceful: false };
				else entry.onClose({ graceful: false });
			}
		}
	};

	function syncDomListener(): void {
		const target = globalThis as {
			addEventListener?: (type: string, listener: EventListener) => void;
			removeEventListener?: (type: string, listener: EventListener) => void;
		};
		if (subscriptions.size > 0 && !domListenerAttached) {
			target.addEventListener?.('loam:mount', onMountDomEvent);
			domListenerAttached = true;
		} else if (subscriptions.size === 0 && domListenerAttached) {
			target.removeEventListener?.('loam:mount', onMountDomEvent);
			domListenerAttached = false;
		}
	}

	async function request(
		method: string,
		given: Record<string, unknown>,
		signal?: AbortSignal,
		tasksExtension = false,
		explicitId?: number
	): Promise<unknown> {
		if (handle === undefined) throw new MountRefusal('MOUNT_UNREACHABLE');
		const sent = explicitId ?? ++id;
		const modernMeta = tasksExtension ? MODERN_TASKS_META : MODERN_META;
		const params = modern
			? { ...given, _meta: { ...((given._meta as object | undefined) ?? {}), ...modernMeta } }
			: given;
		try {
			const answer = await call(
				invoke,
				'mount_send',
				{ handle, message: { jsonrpc: '2.0', id: sent, method, params } },
				signal
			);
			return resultOf(answer, sent, method, tasksExtension);
		} catch (cause) {
			throw refusalOf(cause);
		}
	}

	const transport: MountTransport = {
		async connect(signal?: AbortSignal) {
			if (signal?.aborted || !invoke) throw new MountRefusal('MOUNT_UNREACHABLE');
			closedByClose = false;
			let aborted = false;
			const opening = invoke('mount_open', { instance });
			try {
				const opened = await new Promise<unknown>((resolve, reject) => {
					const abort = () => {
						aborted = true;
						reject(new MountRefusal('MOUNT_UNREACHABLE'));
					};
					signal?.addEventListener('abort', abort, { once: true });
					opening.then(
						(value) => {
							signal?.removeEventListener('abort', abort);
							// If the caller aborted before `mount_open` settled (e.g. a keychain prompt),
							// close the late handle so Rust's `HANDLES_PER_INSTANCE` slots are never leaked.
							if (aborted) {
								if (typeof value === 'number' && Number.isSafeInteger(value)) {
									void invoke('mount_close', { handle: value }).catch(() => {});
								}
							} else {
								resolve(value);
							}
						},
						(error) => {
							signal?.removeEventListener('abort', abort);
							reject(error);
						}
					);
				});
				if (typeof opened !== 'number' || !Number.isSafeInteger(opened))
					throw new MountRefusal('MOUNT_UNREACHABLE');
				handle = opened;
			} catch (cause) {
				throw refusalOf(cause);
			}
			resourcesSubscribe = false;
			if (options.era === 'modern' || options.approvals === true || options.tasks === true) {
				modern = true;
				const discovered = (await request('server/discover', {}, signal).catch(() => null)) as {
					supportedVersions?: unknown;
					capabilities?: { resources?: { subscribe?: unknown } };
				} | null;
				const versions = discovered?.supportedVersions;
				// Era split (F8 §5.2, T-D4): claim `approvals: true` only when approvals are enabled, never for a tasks-only entry.
				const claimsApprovals =
					options.approvals !== undefined ? options.approvals : options.tasks !== true;
				if (Array.isArray(versions) && versions.includes(DESKTOP_MODERN_VERSION)) {
					resourcesSubscribe = discovered?.capabilities?.resources?.subscribe === true;
					return {
						protocolVersion: DESKTOP_MODERN_VERSION,
						...(claimsApprovals ? { approvals: true as const } : {}),
						...(resourcesSubscribe ? { resourcesSubscribe: true as const } : {}),
					};
				}
				// Not spoken: the 2025 handshake on the same connection, and the kernel releases nothing (7.2).
				modern = false;
			}
			const offeredLegacyVersion =
				options.transport === 'stdio' && options.era === 'modern'
					? DESKTOP_LEGACY_SUBSCRIBE_VERSION
					: DESKTOP_PROTOCOL_VERSION;
			const result = (await request(
				'initialize',
				{
					protocolVersion: offeredLegacyVersion,
					capabilities: {},
					clientInfo: { name: 'loam', version: '1' },
				},
				signal
			)) as {
				protocolVersion?: unknown;
				capabilities?: { resources?: { subscribe?: unknown } };
			} | null;
			const protocolVersion = result?.protocolVersion;
			// A server that negotiated no version did not finish a handshake: what answered is not an MCP server.
			if (typeof protocolVersion !== 'string') throw new MountRefusal('MOUNT_UNREACHABLE');
			try {
				await call(
					invoke,
					'mount_send',
					{ handle, message: { jsonrpc: '2.0', method: 'notifications/initialized' } },
					signal
				);
			} catch (cause) {
				throw refusalOf(cause);
			}
			// Decision S1: on legacy, only stateful stdio negotiated on 2025-11-25 supports resource subscriptions.
			resourcesSubscribe =
				options.transport === 'stdio' &&
				protocolVersion === DESKTOP_LEGACY_SUBSCRIBE_VERSION &&
				result?.capabilities?.resources?.subscribe === true;
			return {
				protocolVersion,
				...(resourcesSubscribe ? { resourcesSubscribe: true as const } : {}),
			};
		},
		listTools(signal) {
			return collectListedTools(
				(cursor) =>
					request('tools/list', cursor !== undefined ? { cursor } : {}, signal) as Promise<{
						tools?: unknown;
						nextCursor?: unknown;
					} | null>,
				signal
			);
		},
		/** A command's call carries the kernel's `_meta`, its scope, which the host forwards untouched (10.4). */
		async callTool(name, args, signal, meta) {
			return (await request(
				'tools/call',
				{ name, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) },
				signal
			)) as McpToolCallResult;
		},
		/** `MountTransportV4` (F8 §5.1, §5.2): MCP Tasks creating call, declaring the Tasks extension on this request alone. */
		async callToolAsTask(name, args, signal, meta) {
			const raw = await request(
				'tools/call',
				{ name, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) },
				signal,
				true
			);
			if (
				typeof raw === 'object' &&
				raw !== null &&
				(raw as { resultType?: unknown }).resultType === 'task'
			) {
				return { task: raw as McpTaskInfo };
			}
			return { result: raw as McpToolCallResult };
		},
		async getTask(taskId, signal) {
			return (await request('tasks/get', { taskId }, signal, true)) as McpTaskState;
		},
		async cancelTask(taskId, signal) {
			const raw = await request('tasks/cancel', { taskId }, signal, true);
			return typeof raw === 'object' && raw !== null ? (raw as Partial<McpTaskState>) : {};
		},
		/**
		 * `MountTransportV3` (phase 5 specification, 9.3): the server's resources, for `shell-open`'s mounted view, which the
		 * kernel bounds; a lane that refuses them (the hosted relay's) refuses the view.
		 */
		async listResources(signal) {
			return listedResources(await request('resources/list', {}, signal));
		},
		/** The templates a mounted view reads its instance's images by (9.3's amendment for #4859), which the kernel bounds. */
		async listResourceTemplates(signal) {
			return listedTemplates(await request('resources/templates/list', {}, signal));
		},
		/** A view's `text`, or an image's base64 `blob`; the Rust host reads this answer up to its `RESOURCE_RESPONSE_MAX`. */
		async readResource(uri, signal) {
			return readContents(await request('resources/read', { uri }, signal));
		},
		async subscribeResources(
			uris: readonly string[],
			subOptions: MountResourceSubscribeOptions
		): Promise<MountResourceSubscription> {
			if (subOptions.signal?.aborted) throw new MountRefusal('MOUNT_UNREACHABLE');
			// After a stdio process exit (`dev.loam/mountClosed`), reopen and renegotiate on reconnect.
			if (handle === undefined && !closedByClose && invoke) {
				await transport.connect(subOptions.signal);
			}
			if (!resourcesSubscribe || handle === undefined) {
				throw new MountRefusal('MOUNT_METHOD_REFUSED');
			}
			const activeHandle = handle;

			if (modern) {
				const sentId = ++id;
				const entry: SubscriptionEntry = {
					kind: 'modern',
					subscriptionId: sentId,
					ready: false,
					uris: new Set(uris),
					bufferedUpdates: new Set(),
					onUpdate: subOptions.onUpdate,
					onClose: subOptions.onClose,
				};
				subscriptions.add(entry);
				syncDomListener();

				let raw: unknown;
				try {
					raw = await request(
						'subscriptions/listen',
						{
							notifications: { resourceSubscriptions: [...uris] },
							...(subOptions.meta ? { _meta: subOptions.meta } : {}),
						},
						subOptions.signal,
						false,
						sentId
					);
				} catch (cause) {
					subscriptions.delete(entry);
					syncDomListener();
					if (subOptions.signal?.aborted) {
						void call(invoke, 'mount_send', {
							handle: activeHandle,
							message: {
								jsonrpc: '2.0',
								method: 'notifications/cancelled',
								params: { requestId: sentId },
							},
						}).catch(() => {});
					}
					throw cause;
				}
				const ackObj = (
					raw as {
						acknowledged?: { notifications?: { resourceSubscriptions?: unknown } };
					} | null
				)?.acknowledged;
				const acknowledged = Array.isArray(ackObj?.notifications?.resourceSubscriptions)
					? ackObj.notifications.resourceSubscriptions.filter(
							(item): item is string => typeof item === 'string'
						)
					: [];
				if (acknowledged.length === 0) {
					subscriptions.delete(entry);
					syncDomListener();
					void call(invoke, 'mount_send', {
						handle: activeHandle,
						message: {
							jsonrpc: '2.0',
							method: 'notifications/cancelled',
							params: { requestId: sentId },
						},
					}).catch(() => {});
					throw new MountRefusal('MOUNT_RESULT_INVALID');
				}
				entry.uris = new Set(acknowledged);
				entry.ready = true;
				for (const bufferedUri of entry.bufferedUpdates) {
					if (entry.uris.has(bufferedUri)) entry.onUpdate(bufferedUri);
				}
				entry.bufferedUpdates.clear();
				const closedBeforeReady = entry.bufferedClose;
				if (closedBeforeReady) {
					subscriptions.delete(entry);
					syncDomListener();
					entry.onClose(closedBeforeReady);
				}
				let closedByCaller = false;
				return {
					acknowledged,
					async close() {
						if (closedByCaller) return;
						closedByCaller = true;
						subscriptions.delete(entry);
						syncDomListener();
						if (handle === activeHandle) {
							await call(invoke, 'mount_send', {
								handle: activeHandle,
								message: {
									jsonrpc: '2.0',
									method: 'notifications/cancelled',
									params: { requestId: sentId },
								},
							}).catch(() => {});
						}
					},
				};
			}

			// Legacy 2025-11-25 stdio: subscribe per URI and unsubscribe on close.
			const entry: SubscriptionEntry = {
				kind: 'legacy',
				ready: false,
				uris: new Set(uris),
				bufferedUpdates: new Set(),
				onUpdate: subOptions.onUpdate,
				onClose: subOptions.onClose,
			};
			subscriptions.add(entry);
			syncDomListener();

			const unsubscribeOnHandle = (uri: string) =>
				call(invoke, 'mount_send', {
					handle: activeHandle,
					message: {
						jsonrpc: '2.0',
						id: ++id,
						method: 'resources/unsubscribe',
						params: { uri },
					},
				}).catch(() => {});

			const acknowledged: string[] = [];
			let inFlightUri: string | undefined;
			try {
				for (const uri of uris) {
					inFlightUri = uri;
					try {
						await request(
							'resources/subscribe',
							{ uri, ...(subOptions.meta ? { _meta: subOptions.meta } : {}) },
							subOptions.signal
						);
						acknowledged.push(uri);
						inFlightUri = undefined;
					} catch (cause) {
						const refusal = refusalOf(cause);
						if (refusal.code === 'MOUNT_RESULT_INVALID') {
							// Server refused this URI (e.g. -32602 unauthorized); omit from acknowledged.
							inFlightUri = undefined;
							continue;
						}
						throw refusal;
					}
				}
			} catch (cause) {
				subscriptions.delete(entry);
				syncDomListener();
				for (const uri of acknowledged) {
					void unsubscribeOnHandle(uri);
				}
				if (inFlightUri !== undefined && subOptions.signal?.aborted) {
					void unsubscribeOnHandle(inFlightUri);
				}
				throw cause;
			}
			if (acknowledged.length === 0) {
				subscriptions.delete(entry);
				syncDomListener();
				throw new MountRefusal('MOUNT_RESULT_INVALID');
			}
			entry.uris = new Set(acknowledged);
			entry.ready = true;
			for (const bufferedUri of entry.bufferedUpdates) {
				if (entry.uris.has(bufferedUri)) entry.onUpdate(bufferedUri);
			}
			entry.bufferedUpdates.clear();
			const closedBeforeReady = entry.bufferedClose;
			if (closedBeforeReady) {
				subscriptions.delete(entry);
				syncDomListener();
				entry.onClose(closedBeforeReady);
			}
			let closedByCaller = false;
			return {
				acknowledged,
				async close() {
					if (closedByCaller) return;
					closedByCaller = true;
					subscriptions.delete(entry);
					syncDomListener();
					if (handle === activeHandle) {
						await Promise.allSettled(acknowledged.map((uri) => unsubscribeOnHandle(uri)));
					}
				},
			};
		},
		async close() {
			closedByClose = true;
			const held = handle;
			handle = undefined;
			resourcesSubscribe = false;
			const dropped = [...subscriptions];
			subscriptions.clear();
			syncDomListener();
			for (const entry of dropped) {
				if (!entry.ready) entry.bufferedClose = { graceful: false };
				else entry.onClose({ graceful: false });
			}
			if (held === undefined) return;
			await call(invoke, 'mount_close', { handle: held }).catch(() => {});
		},
	};
	return transport;
}
