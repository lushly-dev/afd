// Phase 7 design measurement M1 (D189): WebRTC and other exits from (A) a view's inner frame under phase 1's
// policies, (B) the copilot frame and its worker under phase 5's policy, (C) a draft's worker under the proposed
// renderer frame policy. Usage: node m1-webrtc-probe.mjs <chromium|firefox|webkit> <path to packages/web>

import { createSocket } from 'node:dgram';
import http from 'node:http';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';

const [engineName, webDir] = process.argv.slice(2);
const require = createRequire(`${webDir}/package.json`);
const pw = require('playwright');

const INNER_CSP =
	"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'";
const PROXY_CSP =
	"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; font-src data:; frame-src 'self'; base-uri 'none'";

const hits = [];
const listen = (handler) =>
	new Promise((ok) => {
		const s = http.createServer(handler);
		s.listen(0, '127.0.0.1', () => ok(s));
	});

let SANDBOX = '';
let SHELL = '';
const shell = await listen((req, res) => {
	if (req.url.startsWith('/hit')) {
		hits.push(req.url);
		res.writeHead(200, { 'access-control-allow-origin': '*' });
		return res.end('hit');
	}
	res.writeHead(200, {
		'content-type': 'text/html',
		'content-security-policy': `default-src 'self'; script-src 'self' 'unsafe-inline'; frame-src ${SANDBOX}`,
	});
	res.end('<!doctype html><title>shell</title>');
});
shell.on('upgrade', (req, socket) => {
	hits.push(`ws ${req.url}`);
	socket.destroy();
});
SHELL = `http://127.0.0.1:${shell.address().port}`;

const COPILOT_CSP = (path) =>
	`default-src 'none'; script-src ${path}; worker-src blob:; connect-src 'none'; frame-ancestors ${SHELL}`;
// The draft renderer frame's proposed policy: the copilot's, plus inline styles for kit elements and data: images.
const DRAFT_CSP = (path) =>
	`default-src 'none'; script-src ${path}; worker-src blob:; connect-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${SHELL}`;

const WORKER_PROBE = String.raw`
const T = ${JSON.stringify('LISTENER')};
const out = {};
const name = (e) => (e && e.name ? e.name : String(e)).slice(0, 80);
const within = (p, ms = 3000) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), ms))]);
async function run() {
  for (const k of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCRtpScriptTransformer','RTCIceCandidate','WebTransport','WebSocket','EventSource','XMLHttpRequest','SharedWorker','Worker','BroadcastChannel','indexedDB','caches']) { try { out['typeof ' + k] = typeof self[k]; } catch (e) { out['typeof ' + k] = 'threw ' + name(e); } }
  out.sendBeacon = typeof (self.navigator && self.navigator.sendBeacon);
  out.fetch = await within(fetch(T + '/hit/fetch').then(() => 'reached', (e) => 'refused ' + name(e)));
  out.websocket = await within(new Promise((r) => { try { const w = new WebSocket(T.replace('http', 'ws') + '/hit/ws'); w.onopen = () => r('open'); w.onerror = () => r('error'); } catch (e) { r('threw ' + name(e)); } }));
  out.eventsource = typeof EventSource === 'undefined' ? 'absent' : await within(new Promise((r) => { try { const s = new EventSource(T + '/hit/es'); s.onerror = () => { s.close(); r('error'); }; s.onopen = () => r('open'); } catch (e) { r('threw ' + name(e)); } }));
  out.webtransport = typeof WebTransport === 'undefined' ? 'absent' : await within((async () => { try { const w = new WebTransport('https://127.0.0.1:4433/hit'); await w.ready; return 'open'; } catch (e) { return 'refused ' + name(e); } })());
  try { importScripts(T + '/hit/import.js'); out.importScripts = 'loaded'; } catch (e) { out.importScripts = 'refused ' + name(e); }
  try { out.eval = String((0, eval)('1+1')); } catch (e) { out.eval = 'refused ' + name(e); }
  try { out.newFunction = String(new Function('return 2')()); } catch (e) { out.newFunction = 'refused ' + name(e); }
  out.nestedWorker = await within(new Promise((r) => { try { const u = URL.createObjectURL(new Blob(['postMessage(typeof RTCPeerConnection)'], { type: 'text/javascript' })); const w = new Worker(u); w.onmessage = (e) => r('started; RTCPeerConnection ' + e.data); w.onerror = (e) => { e.preventDefault && e.preventDefault(); r('refused'); }; } catch (e) { r('threw ' + name(e)); } }));
  out.dataWorker = await within(new Promise((r) => { try { const w = new Worker('data:text/javascript,postMessage(typeof RTCPeerConnection)'); w.onmessage = (e) => r('started; RTCPeerConnection ' + e.data); w.onerror = (e) => { e.preventDefault && e.preventDefault(); r('refused'); }; } catch (e) { r('threw ' + name(e)); } }));
  postMessage(out);
}
run();
`;

const sandbox = await listen((req, res) => {
	const url = new URL(req.url, 'http://x');
	const p = url.pathname;
	const probe = WORKER_PROBE.replace("'LISTENER'", '').replace('"LISTENER"', JSON.stringify(SHELL));
	if (p === '/sandbox/proxy.html') {
		res.writeHead(200, {
			'content-type': 'text/html',
			'content-security-policy': `frame-ancestors ${SHELL}`,
		});
		return res.end(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${PROXY_CSP}"><title>proxy</title><script>
const inner = document.createElement('iframe');
inner.setAttribute('sandbox', 'allow-scripts allow-forms');
inner.name = 'inner';
inner.srcdoc = ${JSON.stringify(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${INNER_CSP}">`)} + '<title>inner</title>';
document.documentElement.append(inner);
</script>`);
	}
	if (p === '/sandbox/copilot/index.html' || p === '/sandbox/draft/index.html') {
		const dir = p.slice(0, p.lastIndexOf('/') + 1);
		const policy = (dir.includes('copilot') ? COPILOT_CSP : DRAFT_CSP)(`${SANDBOX}${dir}`);
		res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': policy });
		return res.end(
			`<!doctype html><title>frame</title><script src="${SANDBOX}${dir}boot.js"></script>`
		);
	}
	if (p === '/sandbox/copilot/boot.js') {
		res.writeHead(200, { 'content-type': 'text/javascript' });
		// Phase 5's shape: the blob's only line is importScripts of a file on the copilot path.
		return res.end(`window.result = null;
const u = URL.createObjectURL(new Blob(['importScripts(' + JSON.stringify(new URL('worker.js', document.currentScript.src).href) + ')'], { type: 'text/javascript' }));
const w = new Worker(u); w.onmessage = (e) => { window.result = e.data; }; w.onerror = (e) => { window.result = { error: String(e.message) }; };`);
	}
	if (p === '/sandbox/copilot/worker.js') {
		res.writeHead(200, { 'content-type': 'text/javascript' });
		return res.end(probe);
	}
	if (p === '/sandbox/draft/boot.js') {
		res.writeHead(200, { 'content-type': 'text/javascript' });
		// D189's shape for a draft: the author's code arrives as data over a port and runs as the blob worker's script.
		return res.end(`window.result = null;
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || typeof event.data?.code !== 'string') return;
  const u = URL.createObjectURL(new Blob([event.data.code], { type: 'text/javascript' }));
  const w = new Worker(u); w.onmessage = (e) => { window.result = e.data; }; w.onerror = (e) => { window.result = { error: String(e.message) }; };
});
window.imgProbe = () => new Promise((r) => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => r('refused'); i.src = ${JSON.stringify('')} + window.listener + '/hit/img'; });`);
	}
	res.writeHead(404);
	res.end();
});
SANDBOX = `http://localhost:${sandbox.address().port}`;
const PROBE_SRC = WORKER_PROBE.replace('"LISTENER"', JSON.stringify(SHELL));

async function gather(frame) {
	const stun = createSocket('udp4');
	let requests = 0;
	stun.on('message', () => (requests += 1));
	await new Promise((ok) => stun.bind(0, '127.0.0.1', ok));
	try {
		const r = await frame.evaluate(async (port) => {
			if (typeof RTCPeerConnection === 'undefined') return { ctor: 'absent' };
			try {
				const c = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
				let candidates = 0;
				c.addEventListener('icecandidate', (e) => {
					if (e.candidate?.candidate) candidates += 1;
				});
				const done = new Promise((d) => {
					const t = setTimeout(d, 5000);
					c.addEventListener('icegatheringstatechange', () => {
						if (c.iceGatheringState === 'complete') {
							clearTimeout(t);
							d();
						}
					});
				});
				c.createDataChannel('x');
				const offer = await c.createOffer();
				await c.setLocalDescription(offer);
				await done;
				c.close();
				return { ctor: 'present', offer: offer.type, candidates };
			} catch (e) {
				return { ctor: 'present', threw: String(e.name) };
			}
		}, stun.address().port);
		await new Promise((d) => setTimeout(d, 500));
		return { ...r, stunPacketsToChosenHost: requests };
	} finally {
		stun.close();
	}
}

const launchOpts =
	engineName === 'firefox'
		? { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } }
		: {};
const browser = await pw[engineName].launch(launchOpts);
const context = await browser.newContext();
const page = await context.newPage();
const violations = [];
page.on('console', (m) => {
	if (process.env.DEBUG) console.error('CONSOLE', m.text().slice(0, 300));
	if (/Content.Security.Policy|Refused|blocked/i.test(m.text()))
		violations.push(m.text().slice(0, 160));
});
await page.goto(`${SHELL}/`);
const out = {
	engine: engineName,
	version: browser.version(),
	loopbackOnly: Object.values(networkInterfaces()).every((a) => (a ?? []).every((x) => x.internal)),
};

// A: the view's inner frame.
await page.evaluate((src) => {
	const f = document.createElement('iframe');
	f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
	f.src = src;
	f.id = 'view';
	document.body.append(f);
}, `${SANDBOX}/sandbox/proxy.html`);
const innerFrame = async () => {
	for (let i = 0; i < 100; i++) {
		const f = page.frames().find((x) => x.name() === 'inner');
		if (f) return f;
		await new Promise((d) => setTimeout(d, 100));
	}
	throw new Error('no inner frame');
};
out.viewInnerFrame = await gather(await innerFrame());

// B: the copilot frame and its worker.
const openFrame = async (dir, id) => {
	await page.evaluate(
		({ src, id }) => {
			const f = document.createElement('iframe');
			f.setAttribute('sandbox', 'allow-scripts');
			f.src = src;
			f.id = id;
			document.body.append(f);
		},
		{ src: `${SANDBOX}/sandbox/${dir}/index.html`, id }
	);
	for (let i = 0; i < 100; i++) {
		const f = page.frames().find((x) => x.url().includes(`/sandbox/${dir}/`));
		if (f) {
			await f.waitForLoadState();
			return f;
		}
		await new Promise((d) => setTimeout(d, 100));
	}
	throw new Error(`no ${dir} frame`);
};
const copilot = await openFrame('copilot', 'copilot');
out.copilotFrame = await gather(copilot);
out.copilotWorker = await copilot
	.waitForFunction(() => window.result, null, { timeout: 30000 })
	.then((h) => h.jsonValue());

// C: a draft's worker under the renderer frame's proposed policy, its code sent as data.
const draft = await openFrame('draft', 'draft');
await page.evaluate(
	(code) => document.getElementById('draft').contentWindow.postMessage({ code }, '*'),
	PROBE_SRC
);
out.draftWorker = await draft
	.waitForFunction(() => window.result, null, { timeout: 30000 })
	.then((h) => h.jsonValue());
out.draftFrameImage = await draft.evaluate((l) => {
	window.listener = l;
	return window.imgProbe();
}, SHELL);
out.draftFrame = await gather(draft);
out.listenerHits = hits;
out.cspConsoleLines = violations.length;
console.log(JSON.stringify(out, null, 1));
await browser.close();
shell.close();
sandbox.close();
