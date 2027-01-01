/**
 * @fileoverview `webPorts`: how the kernel reaches a package from a page (phase 1 specification, 9.4).
 * `importNative` takes an absolute URL, since a relative one would resolve against this chunk, and
 * stays under `script-src 'self'`. A handler frame is the chrome's, in the view chunk, which only a call
 * of a view app's command loads; so is a worker app's handler worker (phase 7 specification, 3.4). A mounted transport is in the `mount` chunk, which loads only when a
 * deployment's mounted instance is discovered, after first paint (7.3).
 */

import type {
	FrameAdmit,
	HandlerFrame,
	KernelPorts,
	MountTransport,
} from '@lushly-dev/loam-kernel';
import { type DesktopInvoke, FILE_MAX_BYTES } from './desktop-ipc.js';

/** What the chrome's view chunk gives this port. */
export interface ViewChunk {
	openHandlerFrame(options: {
		document: Document;
		sandboxOrigin: string;
		title: string;
		html: string;
		admit?: FrameAdmit;
	}): HandlerFrame;
	/**
	 * A worker app's handler worker (phase 7 specification, 3.4): the renderer frame's `handlers.html`, from the chrome's
	 * `worker` chunk, which the view chunk loads only then.
	 */
	openHandlerWorker(options: {
		document: Document;
		sandboxOrigin: string;
		title: string;
		code: string;
		admit?: FrameAdmit;
		onLog?(line: unknown): void;
	}): Promise<HandlerFrame>;
}

/** What the `mount` chunk gives this port. */
export interface MountChunk {
	/** `relayed`: `loam-host` serves the deployment, so the route is its relay, whose refusal mark is read (#3837). */
	createMountTransport(url: string, relayed?: boolean, tasks?: boolean): MountTransport;
	/** The desktop's, over the Rust host by instance (phase 6 specification, 10.4; F8 §5.2). */
	createDesktopMountTransport(
		instance: string,
		options?: {
			era?: 'modern';
			approvals?: boolean;
			tasks?: boolean;
			transport?: 'http' | 'stdio';
		}
	): MountTransport;
}

/** The era on which AFD accepts an approver's `_meta` key (the kernel's `APPROVER_PROTOCOL`, held equal by a unit). */
export const RELAY_APPROVER_PROTOCOL = '2026-07-28';

/**
 * The hosted relay's lane for an `approvals = "shell"` instance (phase 5 specification, 7.2; phase 6, 8.1): on MCP
 * 2026-07-28 it says that it carries a person's approval. The lane's own word, for a deployment `loam-host` serves: of
 * what the instance answered it reads the era alone.
 */
const relayedApprovals = (transport: MountTransport): MountTransport => ({
	...transport,
	async connect(signal) {
		const connected = await transport.connect(signal);
		return connected.protocolVersion === RELAY_APPROVER_PROTOCOL
			? { ...connected, approvals: true }
			: connected;
	},
});

async function ok(url: string, signal?: AbortSignal): Promise<Response> {
	const response = await fetch(url, signal ? { signal } : undefined);
	if (!response.ok) throw new Error(`${url} answered ${response.status}`);
	return response;
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function readBoundedBytes(
	response: Response,
	maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
	const len = Number(response.headers.get('content-length'));
	if (Number.isFinite(len) && len > maxBytes) {
		await response.body?.cancel();
		throw new Error(`Response exceeds ${maxBytes} bytes`);
	}
	if (!response.body) {
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength > maxBytes) {
			throw new Error(`Response exceeds ${maxBytes} bytes`);
		}
		return bytes;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	// The reader keeps its lock, as nothing reads the body again: WebKit before 2.55.1 can hang in `releaseLock()` (#4432).
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error(`Response exceeds ${maxBytes} bytes`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(new ArrayBuffer(total));
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** `base` is the deployment's root, absolute, which every relative URL a port receives resolves against. */
export function webPorts(
	document: Document,
	base: string,
	sandboxOrigin: string | null,
	loadView: () => Promise<ViewChunk>,
	loadMount: () => Promise<MountChunk>,
	desktop = false,
	/** `loam-host` serves this deployment, so its mounts are the relay's, which carries an approval (phase 5, 7.2). */
	relayed = false,
	/** The desktop's IPC, which asks the person where a file goes (D275); null in a browser, which downloads it. */
	invoke: DesktopInvoke | null = null,
	/** The host keeps the person's own keys, and answers the page about them (`host.keys`, #6509). */
	keys = false
): KernelPorts {
	return {
		baseUrl: base,
		fetchJson: async (url) => (await ok(url)).json(),
		fetchBytes: async (url, options) => {
			const response = await ok(url, options?.signal);
			return options?.maxBytes !== undefined
				? readBoundedBytes(response, options.maxBytes)
				: new Uint8Array(await response.arrayBuffer());
		},
		fetchText: async (url, options) => {
			const response = await ok(url, options?.signal);
			return options?.maxBytes !== undefined
				? STRICT_UTF8.decode(await readBoundedBytes(response, options.maxBytes))
				: response.text();
		},
		async importNative(url) {
			const module = (await import(/* @vite-ignore */ url)) as {
				default: Awaited<ReturnType<KernelPorts['importNative']>>;
			};
			return module.default;
		},
		async openHandlerFrame(instance, html, admit) {
			if (!sandboxOrigin) throw new Error('This deployment has no sandbox origin');
			const { openHandlerFrame } = await loadView();
			return openHandlerFrame({
				document,
				sandboxOrigin,
				title: `${instance} handlers`,
				html,
				...(admit ? { admit } : {}),
			});
		},
		async openHandlerWorker(instance, code, { admit, onLog } = {}) {
			if (!sandboxOrigin) throw new Error('This deployment has no sandbox origin');
			const { openHandlerWorker } = await loadView();
			return openHandlerWorker({
				document,
				sandboxOrigin,
				title: `${instance} handlers`,
				code,
				...(admit ? { admit } : {}),
				...(onLog ? { onLog } : {}),
			});
		},
		async mountTransport(entry, url) {
			const chunk = await loadMount();
			const approvals = (entry as { approvals?: unknown }).approvals === 'shell';
			const tasks = (entry as { tasks?: unknown }).tasks === true;
			const views = (entry as { views?: unknown }).views === true;
			if (!desktop) {
				const transport = chunk.createMountTransport(url, relayed, tasks);
				return relayed && approvals ? relayedApprovals(transport) : transport;
			}
			const transportKind = entry.transport === 'stdio' ? ('stdio' as const) : ('http' as const);
			return chunk.createDesktopMountTransport(
				entry.instance,
				// Era split (F8 §5.2, T-D4; #4861 Step 2a): `approvals = "shell"`, `tasks = true`, and
				// `views = true` open MCP 2026-07-28 first (falling back to legacy `initialize`), while
				// only `approvals = "shell"` claims `approvals: true`.
				views
					? { era: 'modern', approvals, tasks, transport: transportKind }
					: approvals || tasks
						? { era: 'modern', approvals, tasks }
						: {}
			);
		},
		download: invoke
			? {
					maxBytes: FILE_MAX_BYTES,
					hidden: () => document.hidden,
					async save(name, file, instance, recheck) {
						const prepared = await Promise.all([
							import('./save-file.js'),
							file.arrayBuffer(),
						]).catch(() => undefined);
						if (!prepared)
							return {
								success: false,
								error: {
									code: 'FILE_SAVE_UNAVAILABLE',
									message: 'Loam could not prepare the file',
									suggestion: 'Try saving the file again',
								},
							};
						const [module, buffer] = prepared;
						recheck();
						return module.saveOnDesktop(invoke, name, new Uint8Array(buffer), instance);
					},
				}
			: async (name, file) => (await import('./save-file.js')).download(document, name, file),
		modelKeys: keys
			? async () => (await import('./model-keys.js')).modelKeys(base, window)
			: undefined,
		saveFile(file) {
			// Read at once: the click is over by the time the chunk has loaded.
			const clicked = navigator.userActivation?.isActive === true;
			return import('./save-file.js').then(
				(m) => m.saveFile(file, clicked, invoke, document),
				() => ({
					success: false,
					error: {
						code: 'FILE_SAVE_UNAVAILABLE',
						message: 'Loam could not load what saves a file',
						suggestion: 'Ask the person to reload Loam, then save the file again',
					},
				})
			);
		},
	};
}
