// Phase 7 design measurement M3 (D189): the 11 Violet kit elements of KIT_ELEMENT_NAMES_V1, built and driven from a
// draft's worker through the prototype renderer, under the renderer frame's policy (specification 3.2, no style-src).
// Build first: `pnpm -F "@lushly-dev/violet-elements..." build`; copy renderer/ to
// endpoints/loam/packages/chrome/.p7m/ (so its imports resolve), run `../node_modules/.bin/vite build --config
// vite.config.mjs` there, and bundle author.ts with esbuild (`--bundle --format=iife --outfile=out/author.js`).
// Usage: node m3-kit-e2e.mjs <chromium|firefox|webkit> <path to packages/web> <path to that out/ directory>

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';

const [engineName, webDir, outDir] = process.argv.slice(2);
const pw = createRequire(`${webDir}/package.json`)('playwright');
const hits = [];
const listen = (h) =>
	new Promise((ok) => {
		const s = http.createServer(h);
		s.listen(0, '127.0.0.1', () => ok(s));
	});
let SANDBOX = '';
const shell = await listen((req, res) => {
	if (req.url !== '/') {
		hits.push(req.url);
		res.writeHead(404);
		return res.end();
	}
	res.writeHead(200, {
		'content-type': 'text/html',
		'content-security-policy': `frame-src ${SANDBOX}`,
	});
	res.end('<!doctype html><title>shell</title>');
});
const SHELL = `http://127.0.0.1:${shell.address().port}`;
const sandbox = await listen((req, res) => {
	const p = new URL(req.url, 'http://x').pathname;
	const dir = `${SANDBOX}/sandbox/draft/`;
	if (p === '/sandbox/draft/index.html') {
		res.writeHead(200, {
			'content-type': 'text/html',
			'content-security-policy': `default-src 'none'; script-src ${dir}; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${SHELL}`,
		});
		return res.end(
			`<!doctype html><title>draft</title><script type="module" src="${dir}frame.js"></script><body></body>`
		);
	}
	if (p.startsWith('/sandbox/draft/')) {
		try {
			const body = readFileSync(`${outDir}/${p.slice(15)}`);
			res.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' });
			return res.end(body);
		} catch {}
	}
	res.writeHead(404);
	res.end();
});
SANDBOX = `http://localhost:${sandbox.address().port}`;
const browser = await pw[engineName].launch();
const page = await (await browser.newContext()).newPage();
const csp = [];
page.on('pageerror', (e) => console.error('PAGEERR', e.message));
page.on('console', (m) => {
	console.error('CONSOLE', m.text().slice(0, 200));
	if (/Content.Security|Refused/i.test(m.text())) csp.push(m.text().slice(0, 200));
});
await page.goto(`${SHELL}/`);
await page.evaluate((src) => {
	const f = document.createElement('iframe');
	f.setAttribute('sandbox', 'allow-scripts');
	f.src = src;
	f.id = 'draft';
	f.style.cssText = 'width:600px;height:900px';
	document.body.append(f);
}, `${SANDBOX}/sandbox/draft/index.html`);
const frame = await (async () => {
	for (let i = 0; i < 100; i++) {
		const f = page.frames().find((x) => x.url().includes('/sandbox/draft/'));
		if (f) {
			await f.waitForLoadState();
			return f;
		}
		await new Promise((d) => setTimeout(d, 100));
	}
})();
await new Promise((d) => setTimeout(d, 500));
const code = readFileSync(`${outDir}/author.js`, 'utf8');
await page.evaluate((code) => {
	const { port2 } = new MessageChannel();
	document.getElementById('draft').contentWindow.postMessage({ code }, '*', [port2]);
}, code);
await frame.waitForSelector('violet-button[data-part=button]', { timeout: 15000 });
const defined = await frame.evaluate(() =>
	[
		'violet-badge',
		'violet-button',
		'violet-checkbox',
		'violet-divider',
		'violet-empty-state',
		'violet-icon',
		'violet-option',
		'violet-select',
		'violet-switch',
		'violet-text-area',
		'violet-text-field',
	].map((t) => [
		t,
		!!customElements.get(t),
		document.querySelectorAll(t).length,
		!!document.querySelector(t)?.shadowRoot,
	])
);
const present = await frame.evaluate(() => ({
	script: document.querySelectorAll('main script').length,
	iframe: document.querySelectorAll('iframe').length,
	img: document.querySelectorAll('img').length,
	a: document.querySelectorAll('a').length,
	onclick: document.querySelector('violet-button')?.getAttribute('onclick'),
	style: document.querySelector('violet-text-field')?.getAttribute('style'),
}));
const tf = frame.locator('violet-text-field[data-part=name]');
await tf.click();
await page.keyboard.type('Ada');
await frame.locator('violet-text-area[data-part=notes]').click();
await page.keyboard.type('Hi');
await frame.locator('violet-checkbox[data-part=box]').click();
await frame.locator('violet-switch[data-part=switch]').click();
await frame.locator('violet-button[data-part=button]').click();
await frame.locator('violet-select[data-part=select]').click();
await new Promise((d) => setTimeout(d, 300));
await frame
	.locator('violet-option[value=b]')
	.click({ timeout: 3000 })
	.catch((e) => console.error('option click', e.message.slice(0, 120)));
await new Promise((d) => setTimeout(d, 800));
const result = await frame.evaluate(() => window.result);
console.log(
	JSON.stringify(
		{
			engine: engineName,
			version: browser.version(),
			defined,
			present,
			seen: result?.seen,
			refusals: result?.refusals?.map((r) => `${r[1]} ${r[2].slice(0, 40)}`),
			csp,
			hits,
		},
		null,
		1
	)
);
await page.screenshot({ path: `${outDir}/../shot-${engineName}.png` });
await browser.close();
shell.close();
sandbox.close();
