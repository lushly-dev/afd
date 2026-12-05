/**
 * Phase 7 spike 0a (throwaway): the candidate outside-view frame (D189), `frame.js` on `/sandbox/outside/` under the
 * candidate header policy. First-party: the remote-DOM renderer and the kit's elements. It takes the author's code
 * from its parent, starts one `blob:` worker whose script is `importScripts(<path>/remote.js)` and then that code,
 * renders the worker's operations, and answers its parent's questions on the port it sent first.
 */
import { kitDefined } from '../spike/kit';
import type { RefusedMessage } from '../spike/remote/protocol';
import { createRenderer } from '../spike/remote/renderer';

const base = new URL(
	'.',
	(document.currentScript as HTMLScriptElement | null)?.src ?? location.href
).href;
const violations: string[] = [];
document.addEventListener('securitypolicyviolation', (event) =>
	violations.push(
		`${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile ?? ''}`.slice(0, 200)
	)
);

let worker: Worker | undefined;
let probe: unknown;
let ids: Record<string, number> = {};
const refusedAll: RefusedMessage['refused'] = [];
const events: string[] = [];
let batches = 0;
let renderMs = 0;

function summary() {
	const mount = document.querySelector('main') as HTMLElement;
	const tags: Record<string, number> = {};
	for (const element of mount.querySelectorAll('*'))
		tags[element.localName] = (tags[element.localName] ?? 0) + 1;
	const button = mount.querySelector('violet-button') as HTMLElement | null;
	const inner = button?.shadowRoot?.querySelector('button');
	return {
		tags,
		text: (mount.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
		// Whether the kit's own styles applied: the shadow root exists, has adopted sheets, and its button is painted
		// from a theme token, not the user agent's default.
		buttonShadow: Boolean(button?.shadowRoot),
		adoptedSheets: button?.shadowRoot?.adoptedStyleSheets?.length ?? -1,
		shadowStyleElements: button?.shadowRoot?.querySelectorAll('style').length ?? -1,
		buttonBackground: inner ? getComputedStyle(inner).backgroundColor : '(no inner button)',
		buttonFont: inner ? getComputedStyle(inner).fontFamily.slice(0, 80) : '',
		themeToken:
			getComputedStyle(document.documentElement)
				.getPropertyValue('--violet-color-surface-card')
				.trim() || '(unset)',
		refused: refusedAll.slice(0, 40),
		refusedCount: refusedAll.length,
		events,
		batches,
		renderMs: Math.round(renderMs * 10) / 10,
		violations: [...new Set(violations)],
		hostileInDom: mount.querySelectorAll('script,iframe,a,img,object,embed,form,link,style').length,
		onAttributes: [...mount.querySelectorAll('*')].filter((element) =>
			[...element.attributes].some(
				(attribute) =>
					attribute.name.startsWith('on') ||
					attribute.name === 'style' ||
					attribute.name === 'href' ||
					attribute.name === 'src'
			)
		).length,
	};
}

function start(code: string, control: MessagePort) {
	const mount = document.querySelector('main') as HTMLElement;
	const url = URL.createObjectURL(
		new Blob([`importScripts(${JSON.stringify(new URL('remote.js', base).href)});\n${code}`], {
			type: 'text/javascript',
		})
	);
	try {
		worker = new Worker(url);
	} catch (error) {
		control.postMessage({ key: 'started', started: `threw ${String(error)}` });
		return;
	}
	const renderer = createRenderer(mount, (message) => {
		events.push(
			`${message.event.type}${message.event.value !== undefined ? `=${message.event.value}` : ''}`
		);
		worker?.postMessage(message);
	});
	worker.onerror = (event) => {
		control.postMessage({ key: 'started', started: `error ${event.message}` });
	};
	worker.onmessage = ({ data }) => {
		if (data && Array.isArray(data.ops)) {
			const began = performance.now();
			const refused = renderer.apply(data.ops);
			renderMs += performance.now() - began;
			batches += 1;
			if (refused.length > 0) {
				refusedAll.push(...refused);
				worker?.postMessage({ refused });
			}
		} else if (data && 'probe' in data) probe = data.probe;
		else if (data && 'ready' in data) {
			ids = data.ids ?? {};
			control.postMessage({ key: 'started', started: 'yes', ids });
		}
	};
	(window as unknown as { loamP7Renderer: unknown }).loamP7Renderer = renderer;
}

let control: MessagePort | undefined;
window.addEventListener('message', (event) => {
	if (event.source !== window.parent || control || event.ports.length !== 1) return;
	const message = (event.data as { loamP7?: { code: string } } | null)?.loamP7;
	const port = event.ports[0];
	if (!message || !port) return;
	control = port;
	port.onmessage = async ({ data }) => {
		const { key } = data as { key: string; id?: number; value?: string };
		const renderer = (window as unknown as { loamP7Renderer?: ReturnType<typeof createRenderer> })
			.loamP7Renderer;
		if (key === 'summary') port.postMessage(summary());
		else if (key === 'probe') {
			const began = performance.now();
			while (probe === undefined && performance.now() - began < 90_000)
				await new Promise((resolve) => setTimeout(resolve, 100));
			port.postMessage(probe ?? { timeout: 'no probe from the worker' });
		} else if (key === 'click') {
			const target = renderer?.element(data.id) as HTMLElement | undefined;
			target?.click();
			await new Promise((resolve) => setTimeout(resolve, 300));
			port.postMessage(summary());
		} else if (key === 'type') {
			const target = renderer?.element(data.id) as (HTMLElement & { value: string }) | undefined;
			if (target) {
				target.value = data.value ?? '';
				target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			port.postMessage(summary());
		}
	};
	void kitDefined.then(() => start(message.code, port));
});
