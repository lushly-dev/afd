/**
 * The page `loam-content-frame` shows HTML in (D256), served on `sandbox.origin` as the proxy is: HTML an app was
 * given by someone else, such as a mail message. That HTML runs no script, sends no request, goes nowhere and
 * reaches no other page. An inner frame without `allow-scripts`, under a policy of its own, holds the first three
 * alone. What a policy does not cover (a link, a `base`, a browser's early look-up of a link's host) is taken out here
 * before the HTML joins the frame's page.
 *
 * The shell posts `{ kind: 'loam.content', title, html }` with a port, and is answered `{ height }` on it.
 */
(() => {
	const PAGE =
		"<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">" +
		// A page as its sender expects one, light whatever the shell's theme: its own styles come after and win.
		'<style>html{color-scheme:light;background:#fff;color:#1f1f1f;font:14px/1.5 system-ui,sans-serif}body{margin:0;padding:12px;overflow-wrap:break-word}img{max-width:100%;height:auto}a{color:#0b57d0;text-decoration:underline}</style>';
	/** What loads, runs, moves the page or changes how its addresses are read. */
	const LEFT_OUT =
		'applet,audio,base,embed,frame,frameset,iframe,link,math,meta,object,portal,script,source,svg,template,track,video';
	/** What loads or leaves, and `name`, by which an image takes the place of a property of its document. */
	const REMOVED = new Set([
		'action',
		'autofocus',
		'background',
		'formaction',
		'href',
		'name',
		'ping',
		'poster',
		'srcset',
		'target',
	]);

	const host = new URLSearchParams(location.search).get('host');
	if (!host || window.parent === window) return;

	let inner = null;
	/** The inner frame, once the content is in it: an empty one has no height to tell. */
	let filled = null;
	let port = null;
	let width = 0;

	/** The HTML's own page, never shown and running nothing, with what could act taken out. */
	function cleaned(html) {
		const page = new DOMParser().parseFromString(html, 'text/html');
		// Methods as the browser has them: the HTML can name an image, or a form's field, after one.
		const all = (selector) => Document.prototype.querySelectorAll.call(page, selector);
		const { getAttributeNames, removeAttribute } = Element.prototype;
		for (const element of all(LEFT_OUT)) element.remove();
		for (const element of all('*')) {
			// Where a link goes can be read, though it goes nowhere: its own words may name another place.
			const goes = element.localName === 'a' ? element.getAttribute('href') : null;
			for (const name of getAttributeNames.call(element)) {
				const kept =
					name === 'src'
						? element.localName === 'img' && /^data:image\//i.test(element.getAttribute(name))
						: !name.startsWith('on') && !name.includes(':') && !REMOVED.has(name);
				if (!kept) removeAttribute.call(element, name);
			}
			if (goes) element.setAttribute('title', goes);
		}
		return page;
	}

	/** Moves `page` into the frame's own: its elements themselves, so nothing is read as HTML a second time. */
	function fill(into, page) {
		// A page of frames has no body once they are out.
		// Each as it was read: `setAttribute` refuses some names that HTML can give one.
		for (const part of ['documentElement', 'body'])
			for (const attribute of page[part]?.attributes ?? [])
				into[part].setAttributeNode(attribute.cloneNode());
		into.head.append(...page.head.childNodes);
		into.body.append(...(page.body?.childNodes ?? []));
	}

	/** Tells the shell how tall the content is, read with no height of the frame's own to stretch it. */
	function measure() {
		const root = filled?.contentDocument?.documentElement;
		if (!root) return;
		width = window.innerWidth;
		inner.style.blockSize = '0';
		let height = Math.max(root.scrollHeight, root.getBoundingClientRect().height);
		// Content wider than the frame scrolls sideways, and its scroll bar takes some of the height.
		inner.style.blockSize = `${height}px`;
		height += Math.max(0, height - root.clientHeight);
		inner.style.blockSize = '';
		port.postMessage({ height: Math.ceil(height) });
	}

	function show(title, html) {
		inner?.remove();
		const frame = document.createElement('iframe');
		inner = frame;
		filled = null;
		// The same origin as this page, so it can be filled and measured; it runs nothing itself.
		frame.setAttribute('sandbox', 'allow-same-origin');
		frame.title = title;
		frame.addEventListener(
			'load',
			() => {
				if (inner !== frame) return;
				fill(frame.contentDocument, cleaned(html));
				filled = frame;
				measure();
				// An image has no size until it is read, and a frame that runs nothing says nothing when it is.
				for (const image of frame.contentDocument.images)
					image.decode().then(
						() => inner === frame && measure(),
						() => {}
					);
			},
			{ once: true }
		);
		frame.srcdoc = PAGE;
		document.body.append(frame);
	}

	// Only a change of width changes how tall the content is; the shell sets the height from the answer.
	window.addEventListener('resize', () => {
		if (window.innerWidth !== width) measure();
	});
	window.addEventListener('message', (event) => {
		if (event.source !== window.parent || event.origin !== host) return;
		if (event.data?.kind !== 'loam.content' || typeof event.data.html !== 'string') return;
		if (!event.ports[0]) return;
		port?.close();
		port = event.ports[0];
		show(String(event.data.title ?? ''), event.data.html);
	});
})();
