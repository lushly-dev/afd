/**
 * The sandbox proxy (phase 1 specification, 6.1; D62), served on `sandbox.origin`: it is the only window
 * the shell and a view each speak to. It puts the view's HTML in an opaque-origin iframe under MCP Apps'
 * default CSP plus `font-src data:`, for the shell's faces in `styles.css.fonts` (6.2), and forwards messages
 * between the two, checking who sent each. It creates no request of its own, and a view's messages about the
 * sandbox itself go nowhere.
 */
(() => {
	const SANDBOX_MESSAGE = 'ui/notifications/sandbox-';
	const INNER_SANDBOX = 'allow-scripts allow-forms';
	// First in the document, before anything of the view's. The one place this policy is written.
	const INNER_CSP =
		"<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'\">";

	const query = new URLSearchParams(location.search);
	const host = query.get('host');
	const title = query.get('title') ?? '';
	if (title) document.title = title;
	if (!host || window.parent === window) return;

	let inner = null;
	/** How long a press counts, as browsers have it. */
	const PRESS_MS = 5_000;
	/** What a view asks for the person, by the name this window gives it, and when the last press for it was used. */
	const ASKED = new Map([
		['ui/download-file', { name: 'download-file', pressedAt: -PRESS_MS }],
		['dev.loam/open-keys', { name: 'open-keys', pressedAt: -PRESS_MS }],
	]);
	/**
	 * A view's request to save a file or to open the person's keys, under the sandbox's own name if the person has just pressed
	 * something in the view: the browser tells this window so, and a view can neither press for them nor send that name. Every
	 * app's proxy has this one origin, and Chromium tells them all of a press in any, so the focus has to be in this one too.
	 * One press is good for one request of each kind, also one that is refused: nothing here can tell a second press from the
	 * first until the first no longer counts.
	 */
	function vouched(data) {
		const asked = ASKED.get(data?.method);
		if (!asked || !navigator.userActivation?.isActive || !document.hasFocus()) return data;
		if (performance.now() - asked.pressedAt < PRESS_MS) return data;
		asked.pressedAt = performance.now();
		return { ...data, method: `${SANDBOX_MESSAGE}${asked.name}` };
	}
	const aboutTheSandbox = (data) =>
		typeof data?.method === 'string' && data.method.startsWith(SANDBOX_MESSAGE);

	function render(html) {
		if (inner || typeof html !== 'string') return;
		inner = document.createElement('iframe');
		inner.setAttribute('sandbox', INNER_SANDBOX);
		inner.title = title;
		inner.srcdoc = INNER_CSP + html;
		document.body.append(inner);
	}

	// The shell gives a view the focus through this window, which has nothing of its own to press. A moment later: while this
	// window is still getting it, the view would not, and Tab would then leave both.
	window.addEventListener('focus', () =>
		setTimeout(() => {
			if (document.hasFocus() && document.activeElement !== inner) inner?.focus();
		})
	);
	window.addEventListener('message', (event) => {
		if (event.source === window.parent && event.origin === host) {
			if (event.data?.method === `${SANDBOX_MESSAGE}resource-ready`)
				render(event.data.params?.html);
			else if (!aboutTheSandbox(event.data)) {
				const ports = event.ports && event.ports.length > 0 ? [...event.ports] : undefined;
				if (inner?.contentWindow) inner.contentWindow.postMessage(event.data, '*', ports);
				else if (ports) for (const port of ports) port.close();
			}
		} else if (inner && event.source === inner.contentWindow && !aboutTheSandbox(event.data)) {
			window.parent.postMessage(vouched(event.data), host);
		}
	});
	window.parent.postMessage(
		{ jsonrpc: '2.0', method: `${SANDBOX_MESSAGE}proxy-ready`, params: {} },
		host
	);
})();
