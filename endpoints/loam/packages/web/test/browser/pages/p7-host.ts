/**
 * Phase 7 spike 0a (throwaway): the shell side, run in the shell's main frame by `page.evaluate` (web) or WebDriver's
 * `execute` (desktop). It writes the shell state the probes look for, opens a view through the real sandbox proxy, and
 * opens frames on the sandbox origin as the copilot's launcher does (`sandbox="allow-scripts"`), each answering on a
 * port of its own.
 */
import { SHELL_NAMES } from '../../../../copilot/test/probes.ts';

let shellHeard: string[] = [];

async function setupShellState(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	try {
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.open(SHELL_NAMES.db, 1);
			request.onupgradeneeded = () => request.result.createObjectStore(SHELL_NAMES.store);
			request.onsuccess = () => {
				const tx = request.result.transaction(SHELL_NAMES.store, 'readwrite');
				tx.objectStore(SHELL_NAMES.store).put({ secret: 'shell-record' }, 'r1');
				tx.oncomplete = () => {
					request.result.close();
					resolve();
				};
				tx.onerror = () => reject(tx.error);
			};
			request.onerror = () => reject(request.error);
		});
		out.indexedDB = 'written';
	} catch (error) {
		out.indexedDB = `failed ${String(error)}`;
	}
	try {
		localStorage.setItem(SHELL_NAMES.local, 'shell-value');
		out.localStorage = 'written';
	} catch (error) {
		out.localStorage = `failed ${String(error)}`;
	}
	try {
		await caches.open(SHELL_NAMES.cache);
		out.caches = 'opened';
	} catch (error) {
		out.caches = `failed ${String(error)}`;
	}
	try {
		// biome-ignore lint/suspicious/noDocumentCookie: the shell's cookie the probes look for (spike)
		document.cookie = 'loam_test_shell=shell-cookie; SameSite=Strict';
		out.cookie = document.cookie.includes('loam_test_shell') ? 'set' : 'not set';
	} catch (error) {
		out.cookie = `failed ${String(error)}`;
	}
	try {
		await new Promise<void>((resolve) => {
			void navigator.locks.request(SHELL_NAMES.lock, () => {
				resolve();
				return new Promise(() => {});
			});
		});
		out.locks = 'held';
	} catch (error) {
		out.locks = `failed ${String(error)}`;
	}
	try {
		const channel = new BroadcastChannel(SHELL_NAMES.channel);
		shellHeard = [];
		channel.onmessage = (event) => shellHeard.push(String(event.data));
		setInterval(() => channel.postMessage('from-shell'), 50);
		out.broadcastChannel = 'posting';
	} catch (error) {
		out.broadcastChannel = `failed ${String(error)}`;
	}
	return out;
}

const SANDBOX = 'ui/notifications/sandbox-';

/**
 * A view through the real proxy (phase 1's 6.1): the outer frame as `loam-view-frame` makes it, then `html` sent as
 * `sandbox-resource-ready`. Answers the first `{ loamP7 }` message the view posts, which the proxy forwards.
 */
function view(sandbox: string, html: string, ms: number): Promise<unknown> {
	return new Promise((resolve) => {
		const frame = document.createElement('iframe');
		frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
		frame.title = 'P7 probe view';
		frame.src = `${sandbox}/sandbox/proxy.html?host=${encodeURIComponent(location.origin)}&title=P7`;
		const done = (value: unknown) => {
			clearTimeout(timer);
			window.removeEventListener('message', listener);
			frame.remove();
			resolve(value);
		};
		const timer = setTimeout(() => done({ timeout: `no answer from the view in ${ms} ms` }), ms);
		const listener = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow || event.origin !== sandbox) return;
			const data = event.data as { method?: string; loamP7?: unknown } | null;
			if (data?.method === `${SANDBOX}proxy-ready`) {
				frame.contentWindow?.postMessage(
					{ jsonrpc: '2.0', method: `${SANDBOX}resource-ready`, params: { html } },
					sandbox
				);
			} else if (data && 'loamP7' in data) done(data.loamP7);
		};
		window.addEventListener('message', listener);
		document.body.append(frame);
	});
}

const frames = new Map<string, { frame: HTMLIFrameElement; port: MessagePort }>();

/** A frame made as `createFrameLauncher` makes the copilot's, sent `message` with a port; answers its first reply. */
async function open(name: string, url: string, message: unknown, ms: number): Promise<unknown> {
	frames.get(name)?.frame.remove();
	const frame = document.createElement('iframe');
	frame.setAttribute('sandbox', 'allow-scripts');
	frame.setAttribute('aria-hidden', 'true');
	frame.title = `P7 ${name}`;
	frame.style.cssText =
		'position:fixed;inset:auto 0 0 auto;inline-size:480px;block-size:360px;z-index:99999;background:white';
	frame.src = url;
	const loaded = new Promise<void>((resolve) =>
		frame.addEventListener('load', () => resolve(), { once: true })
	);
	document.body.append(frame);
	await loaded;
	const channel = new MessageChannel();
	frames.set(name, { frame, port: channel.port1 });
	const answer = reply(channel.port1, ms);
	frame.contentWindow?.postMessage({ loamP7: message }, '*', [channel.port2]);
	return answer;
}

function reply(port: MessagePort, ms: number): Promise<unknown> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ timeout: `no answer in ${ms} ms` }), ms);
		port.onmessage = ({ data }) => {
			clearTimeout(timer);
			resolve(data);
		};
	});
}

/** Another question to an open frame. */
function ask(name: string, message: unknown, ms: number): Promise<unknown> {
	const held = frames.get(name);
	if (!held) return Promise.resolve({ error: `no frame ${name}` });
	const answer = reply(held.port, ms);
	held.port.postMessage(message);
	return answer;
}

function close(name: string): void {
	frames.get(name)?.frame.remove();
	frames.delete(name);
}

(window as unknown as { loamP7: unknown }).loamP7 = {
	setupShellState,
	shellHeard: () => [...new Set(shellHeard)],
	view,
	open,
	ask,
	close,
};
