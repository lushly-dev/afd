/**
 * @fileoverview `webPorts`: how the kernel reaches a package from a page (phase 1 specification, 9.4).
 * `importNative` takes an absolute URL, since a relative one would resolve against this chunk, and
 * stays under `script-src 'self'`. A handler frame is the chrome's, in the view chunk, which only a call
 * of a view app's command loads. A mounted transport is in the `mount` chunk, which loads only when a
 * deployment's mounted instance is discovered, after first paint (7.3).
 */

import type {
	FrameAdmit,
	HandlerFrame,
	KernelPorts,
	MountTransport,
} from '@lushly-dev/loam-kernel';

/** What the chrome's view chunk gives this port. */
export interface ViewChunk {
	openHandlerFrame(options: {
		document: Document;
		sandboxOrigin: string;
		title: string;
		html: string;
		admit?: FrameAdmit;
	}): HandlerFrame;
}

/** What the `mount` chunk gives this port. */
export interface MountChunk {
	createMountTransport(url: string): MountTransport;
	/** The desktop's, over the Rust host by instance (phase 6 specification, 10.4). */
	createDesktopMountTransport(instance: string, options?: { era?: 'modern' }): MountTransport;
}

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
	try {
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
	} finally {
		reader.releaseLock();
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
	desktop = false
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
		async mountTransport(entry, url) {
			const chunk = await loadMount();
			return desktop
				? chunk.createDesktopMountTransport(
						entry.instance,
						// The era that carries a person's approval, for an instance that releases commands, over `stdio` or `http`: the
						// Rust host sends the era's headers on `http` (phase 5, 7.2; #2137).
						(entry as { approvals?: unknown }).approvals === 'shell' ? { era: 'modern' } : {}
					)
				: chunk.createMountTransport(url);
		},
	};
}
