/**
 * @fileoverview A view app's handler frame in a page (phase 1 specification, 6.3; D61): a hidden proxy and
 * inner iframe, which the kernel reaches through `HandlerFrame`. The kernel decides everything: this
 * only carries messages.
 */

import type { FrameAdmit, HandlerFrame } from '@lushly-dev/loam-kernel';
import { ChannelError, ProxyChannel } from './channel.js';

type HandlerResult = Awaited<ReturnType<HandlerFrame['call']>>;

export interface HandlerFrameOptions {
	document: Document;
	sandboxOrigin: string;
	title: string;
	html: string;
	/** The kernel's gate on every message the frame sends (phase 4 specification, section 11). */
	admit?: FrameAdmit;
}

export function openHandlerFrame(options: HandlerFrameOptions): HandlerFrame {
	const channel = new ProxyChannel(options);
	const { frame } = channel;
	frame.hidden = true;
	frame.setAttribute('aria-hidden', 'true');
	frame.setAttribute('tabindex', '-1');
	let announce!: (names: string[]) => void;
	let abandon!: (cause: Error) => void;
	const ready = new Promise<string[]>((resolve, reject) => {
		announce = resolve;
		abandon = reject;
	});
	// The kernel may close a frame it stopped waiting for.
	ready.catch(() => {});
	channel.onNotification = (method, params) => {
		if (method !== 'dev.loam/handlers-ready') return;
		const { sdk, commands } = (params ?? {}) as { sdk?: unknown; commands?: unknown };
		// Another version's frame serves nothing this kernel can call, which the kernel reports.
		announce(sdk === 1 && Array.isArray(commands) ? commands : []);
	};
	options.document.body.append(frame);
	return {
		ready,
		async call(request, signal, onRequest) {
			const { port1, port2 } = new MessageChannel();
			const stopPort = channel.servePort(port1, onRequest);
			try {
				return (await channel.request('dev.loam/handler-call', request, signal, [
					port2,
				])) as HandlerResult;
			} catch (cause) {
				// A frame's answer that is no result, whatever it says: the kernel reports it, without its text.
				if (cause instanceof ChannelError) return undefined as unknown as HandlerResult;
				throw cause;
			} finally {
				stopPort();
				port2.close();
			}
		},
		onRequest(handler) {
			channel.onRequest = handler;
		},
		close() {
			abandon(new Error('The handler frame was closed'));
			channel.close();
		},
	};
}
