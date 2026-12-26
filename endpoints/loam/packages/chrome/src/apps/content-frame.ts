/**
 * @fileoverview `loam-content-frame` (D256; Mail's N1): a kit element that shows HTML an app was given by someone
 * else, such as a mail message. It runs no script, sends no request, goes nowhere and reaches nothing outside its
 * frame. The HTML is shown by `sandbox/content.html` on the sandbox's origin, which says how tall it is.
 *
 * Lazy-chunk rule (`loam-design`): imports nothing first paint holds beyond FAST's `attr`, `css`, `html` and
 * `observable`.
 */

import { attr, css, FASTElement, html, observable } from '@lushly-dev/fast-element';

/** With no answer by then, the frame says it cannot show the content. */
export const CONTENT_READY_TIMEOUT_MS = 10_000;
/** The tallest the frame grows, in pixels. Longer content scrolls inside it. */
export const CONTENT_MAX_HEIGHT = 20_000;

/** The deployment's sandbox origin, which the kit gives when it loads this module. */
let sandboxOrigin: string | null = null;
export function useSandbox(origin: string | null): void {
	sandboxOrigin = origin;
}

const template = html<LoamContentFrame>`<div
	class="frame"
	?data-ready="${(x) => x.ready}"
></div>`;

const styles = css`
	:host {
		display: block;
	}
	:host([hidden]) {
		display: none;
	}
	/* Laid out but not seen until its height is known, so a message never flashes at the wrong size. */
	.frame:not([data-ready]) {
		block-size: var(--violet-space-layout-page);
		visibility: hidden;
	}
	iframe {
		display: block;
		inline-size: 100%;
		block-size: 100%;
		border: 0;
	}
`;

export class LoamContentFrame extends FASTElement {
	/** What the content is, which names the frame. */
	declare heading: string;
	/** The HTML to show. Another value shows that instead. */
	declare html: string;
	/** Whether the content is on screen. */
	declare ready: boolean;
	#frame: HTMLIFrameElement | null = null;
	#port: MessagePort | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor() {
		super();
		this.heading = '';
		this.html = '';
		this.ready = false;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#show();
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		this.#clear();
	}

	htmlChanged(): void {
		if (this.isConnected && this.$fastController.isConnected) this.#show();
	}

	headingChanged(): void {
		if (this.#frame) this.#frame.title = this.heading;
	}

	#clear(): void {
		clearTimeout(this.#timer);
		this.#port?.close();
		this.#frame?.remove();
		this.#port = null;
		this.#frame = null;
		this.ready = false;
	}

	/** Nothing can be shown: the app shows what it has instead, such as the message's text. */
	#unavailable(): void {
		this.#clear();
		this.$emit('loam-content-unavailable', undefined, { bubbles: false });
	}

	#show(): void {
		this.#clear();
		const holder = this.shadowRoot?.querySelector<HTMLElement>('.frame');
		const origin = sandboxOrigin;
		if (!holder) return;
		if (!this.html) {
			holder.style.blockSize = '0';
			return;
		}
		if (!origin) {
			// After the caller's own listeners are on, whatever order it made the element in.
			this.#timer = setTimeout(() => this.#unavailable());
			return;
		}
		const frame = document.createElement('iframe');
		// Before `src`, so the document it loads has these flags from its first byte. The content's own frame, inside,
		// may run nothing.
		frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
		frame.setAttribute('referrerpolicy', 'no-referrer');
		frame.title = this.heading;
		const url = new URL('/sandbox/content.html', origin);
		url.searchParams.set('host', location.origin);
		frame.src = url.href;
		frame.addEventListener('load', () => {
			if (this.#frame !== frame) return;
			const { port1, port2 } = new MessageChannel();
			this.#port?.close();
			this.#port = port1;
			port1.onmessage = ({ data }: MessageEvent<{ height?: unknown } | null>) => {
				const height = data?.height;
				if (this.#frame !== frame || typeof height !== 'number' || !Number.isFinite(height)) return;
				clearTimeout(this.#timer);
				holder.style.blockSize = `${Math.min(Math.max(Math.ceil(height), 0), CONTENT_MAX_HEIGHT)}px`;
				if (this.ready) return;
				this.ready = true;
				this.$emit('loam-content-ready', undefined, { bubbles: false });
			};
			// Delivered only to the sandbox's origin, so an error page in its place learns nothing.
			// The heading goes with it, never in the address, which a server may log.
			const content = { kind: 'loam.content', title: this.heading, html: this.html };
			frame.contentWindow?.postMessage(content, origin, [port2]);
		});
		this.#frame = frame;
		this.#timer = setTimeout(() => this.#unavailable(), CONTENT_READY_TIMEOUT_MS);
		holder.append(frame);
	}
}
attr(LoamContentFrame.prototype, 'heading');
observable(LoamContentFrame.prototype, 'html');
observable(LoamContentFrame.prototype, 'ready');

export const contentFrameDefinition = { name: 'loam-content-frame', template, styles } as const;

/** Defined once, globally, where the kit finds its definition for an app's registry (phase 1, 5.4). */
export const defined: Promise<unknown> = customElements.get(contentFrameDefinition.name)
	? Promise.resolve()
	: Promise.resolve(LoamContentFrame.define(contentFrameDefinition));
