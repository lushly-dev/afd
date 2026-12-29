/**
 * `loam-content-frame` (D267; Mail's A-T12): a native app shows HTML someone else wrote. It runs nothing, requests
 * nothing, goes nowhere and reaches nothing outside its frame, and it is as tall as its content.
 */
import { cp, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	launchEngine,
	openApp,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';

/** Hello's package, with a main that is one content frame and records what the frame says. */
const MODULE = `
import hello from './hello.js';
class Main extends HTMLElement {
	connectedCallback() {
		if (this.shadowRoot) return;
		const frame = document.createElement('loam-content-frame');
		frame.heading = 'A message';
		this.said = [];
		for (const type of ['loam-content-ready', 'loam-content-unavailable'])
			frame.addEventListener(type, () => this.said.push(type));
		const title = document.createElement('h1');
		title.textContent = 'Hello';
		this.attachShadow({ mode: 'open' }).append(title, frame);
	}
}
export default {
	...hello,
	async activate({ kit, registry }) {
		await kit.define(['loam-content-frame']);
		registry.define('hello-main', Main);
		registry.define('hello-sidebar', class extends HTMLElement {});
	},
};
`;

/** A 1 by 1 PNG, drawn 300 pixels tall. */
const IMAGE =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Every way a message has to act that a browser would let it try, each to `evil`, a server of the stranger's. */
const hostile = (evil: string) => `<html><head>
	<base href="${evil}/">
	<meta http-equiv="refresh" content="0; url=${evil}/refreshed">
	<link rel="stylesheet" href="${evil}/sheet.css">
	<link rel="dns-prefetch" href="${evil}"><link rel="preconnect" href="${evil}">
	<style>
		@import url(${evil}/imported.css);
		@font-face { font-family: evil; src: url(${evil}/font.woff2); }
		p { color: rgb(1, 2, 3); font-family: evil; background: url(${evil}/background.png); }
	</style>
	<script>parent.ran = true; top.postMessage('ran', '*')</script></head>
	<body bgcolor="#112233" onload="parent.ran = true" background="${evil}/body.png">
	<p id="words">Hello from a stranger</p>
	<a id="link" href="${evil}/clicked" target="_top" ping="${evil}/ping">A link</a>
	<a id="script" href="javascript:parent.ran = true">Another</a>
	<svg><a href="${evil}/svg"><animate attributeName="href" to="${evil}/animated"/><text>x</text></a></svg>
	<img src="${evil}/pixel.gif" srcset="${evil}/pixel2.gif 2x" onerror="parent.ran = true" alt="A picture">
	<img id="own" src="${IMAGE}" style="width: 300px">
	<iframe src="${evil}/frame"></iframe><object data="${evil}/object"></object>
	<video poster="${evil}/poster.png"><source src="${evil}/movie.mp4"></video>
	<form action="${evil}/posted" target="_top"><button id="send">Send</button></form>
	</body></html>`;

let browser: Browser;
let site: DeploymentSite;
let bare: DeploymentSite;
/** The stranger's server: what reached it, a connection made early included. */
const reached: string[] = [];
const stranger = createServer((request, response) => {
	reached.push(request.url ?? '');
	response.setHeader('access-control-allow-origin', '*').end();
}).on('connection', () => reached.push('a connection'));
let evil = '';

beforeAll(async () => {
	await new Promise<void>((resolve) => stranger.listen(0, '127.0.0.1', resolve));
	evil = `http://127.0.0.1:${(stranger.address() as AddressInfo).port}`;
	const directory = join(await mkdtemp(join(tmpdir(), 'loam-content-frame-')), 'package');
	await cp(await packApp('hello'), directory, { recursive: true });
	await rename(join(directory, 'dist/native.js'), join(directory, 'dist/hello.js'));
	await writeFile(join(directory, 'dist/native.js'), MODULE);
	const config = deploymentFile(
		`${deploymentEntry('hello', directory)}\nconfig = { default_name = "friend" }`
	);
	site = await serveDeployment({ config, sandbox: true });
	bare = await serveDeployment({ config });
	browser = await launchEngine();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
	await bare?.close();
	stranger.close();
});

const show = (page: Page, html: string) =>
	page.locator('loam-content-frame').evaluate((frame, html) => {
		(frame as unknown as { html: string }).html = html;
	}, html);
const said = (page: Page) =>
	page.locator('hello-main').evaluate((main) => (main as unknown as { said: string[] }).said);
/** The frame the content itself is in, inside the sandbox's own page. */
const content = (page: Page) =>
	page.frameLocator('loam-content-frame iframe').frameLocator('iframe');
const heightOf = (page: Page) =>
	page.locator('loam-content-frame').evaluate((frame) => frame.getBoundingClientRect().height);

describe('A-T12: HTML someone else wrote is shown, and does nothing', () => {
	it('runs nothing, requests nothing and goes nowhere', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		const pages: string[] = [];
		opened.context.on('page', (another) => pages.push(another.url()));
		await openApp(page, 'hello');
		await show(page, hostile(evil));
		await expect.poll(() => said(page)).toEqual(['loam-content-ready']);

		// Shown as its sender laid it out: its words, its styles, its page's colour and its own picture.
		const words = content(page).locator('#words');
		expect(await words.textContent()).toBe('Hello from a stranger');
		expect(await words.evaluate((element) => getComputedStyle(element).color)).toBe('rgb(1, 2, 3)');
		expect(
			await content(page)
				.locator('body')
				.evaluate((body) => getComputedStyle(body).backgroundColor)
		).toBe('rgb(17, 34, 51)');
		const own = content(page).locator('#own');
		await expect
			.poll(() => own.evaluate((image) => (image as HTMLImageElement).naturalWidth))
			.toBe(1);

		// A link says where it goes, and a press on it, or on a form's button, does nothing.
		const link = content(page).locator('#link');
		expect(await link.getAttribute('title')).toBe(`${evil}/clicked`);
		expect(await link.getAttribute('href')).toBeNull();
		const before = page.url();
		await link.click();
		await link.click({ modifiers: ['ControlOrMeta'] });
		await content(page).locator('#script').click();
		await content(page).locator('#send').click();
		// Long enough for the `refresh` of no seconds, and for a request a press began, to have been made.
		await page.waitForTimeout(1_000);
		expect(page.url()).toBe(before);
		expect(await words.textContent()).toBe('Hello from a stranger');
		expect(pages).toEqual([]);
		expect(reached).toEqual([]);
		expect(site.sandbox?.log.map(({ path }) => path.split('?')[0])).toEqual([
			'/sandbox/content.html',
			'/sandbox/content.js',
		]);

		// The stranger's server does answer: the same page shown with no frame reaches it. It stays on its page,
		// since an engine may follow its `refresh` before it asks for a picture.
		const open = await opened.context.newPage();
		await open.setContent(hostile(evil).replace(/<meta [^>]+>/, ''));
		await expect.poll(() => reached).toContain('/pixel.gif');
		await open.close();

		// Nothing of it ran, and nothing it could have reached was changed.
		const outer = page.frames().find((frame) => frame.url().includes('/sandbox/content.html'));
		expect(await outer?.evaluate(() => 'ran' in window)).toBe(false);
		expect(
			await content(page)
				.locator('script, iframe, object, svg, base, link, meta[http-equiv=refresh]')
				.count()
		).toBe(0);
		// The page around it can neither read the shell nor be read by it.
		expect(
			await outer?.evaluate(() => {
				try {
					return String(window.parent.document);
				} catch {
					return 'refused';
				}
			})
		).toBe('refused');
		await opened.context.close();
	});

	it('is as tall as its content, and is shown again when it changes', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		await show(page, '<div style="height: 700px">Tall</div>');
		await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(700);
		expect(await heightOf(page)).toBeLessThan(760);
		// A picture counts once it is read, and a narrower frame is as tall as its words then need.
		await show(page, `<img src="${IMAGE}" style="width: 300px">`);
		await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(300);
		await show(page, `<p>${'words and more words '.repeat(60)}</p>`);
		await expect.poll(() => heightOf(page)).toBeLessThan(300);
		const wide = await heightOf(page);
		await page.locator('loam-content-frame').evaluate((frame) => {
			frame.style.inlineSize = '200px';
		});
		await expect.poll(() => heightOf(page)).toBeGreaterThan(wide * 1.5);
		// Content that sizes itself by the frame cannot make it grow without end.
		await show(page, '<div style="height: calc(100vh + 50px)">Growing</div>');
		await expect.poll(() => content(page).locator('div').textContent()).toBe('Growing');
		await page.waitForTimeout(300);
		expect(await heightOf(page)).toBeLessThan(300);
		await show(page, '<div style="height: 90000px">Endless</div>');
		await expect.poll(() => heightOf(page)).toBe(20_000);

		const before = (await said(page)).length;
		await show(page, '<p>Short</p>');
		await expect.poll(async () => (await said(page)).slice(before)).toEqual(['loam-content-ready']);
		await page.locator('loam-content-frame iframe').waitFor({ state: 'visible' });
		expect(await content(page).locator('p').textContent()).toBe('Short');
		// Run axe directly rather than inside `expect.poll`: the cross-origin sandbox iframe does not run axe, so
		// axe-core's 500 ms `pingWaitTime` plus Firefox evaluation under load exceeds Vitest's 1 s poll default (#6492).
		expect(await axe(page)).toEqual([]);
		expect(await page.locator('loam-content-frame iframe').getAttribute('title')).toBe('A message');
		await opened.context.close();
	});

	it("shows content whose names or tags stand in for the page's own", async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		const names = ['querySelectorAll', 'documentElement', 'head', 'body', 'images'];
		await show(page, `${names.map((name) => `<img name="${name}">`).join('')}<p>Named</p>`);
		await expect.poll(() => content(page).locator('p').textContent()).toBe('Named');
		await expect.poll(() => heightOf(page)).toBeGreaterThan(20);
		// The page's own direction, and a form that answers to a property's name.
		await show(
			page,
			'<html dir="rtl"><form><select name="attributes"></select></form><p>Right</p>'
		);
		await expect.poll(() => content(page).locator('p').textContent()).toBe('Right');
		expect(
			await content(page)
				.locator('p')
				.evaluate((words) => getComputedStyle(words).direction)
		).toBe('rtl');
		// A page of frames has no body.
		const before = (await said(page)).length;
		await show(page, '<html><frameset><frame></frameset></html>');
		await expect.poll(async () => (await said(page)).slice(before)).toEqual(['loam-content-ready']);
		await opened.context.close();
	});

	it('takes no room once its content is taken away', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		await show(page, '<div style="height: 700px">Tall</div>');
		await expect.poll(() => heightOf(page)).toBeGreaterThanOrEqual(700);
		await show(page, '');
		expect(await heightOf(page)).toBe(0);
		await opened.context.close();
	});

	it('shows a page with an attribute that only HTML can name', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		await show(page, '<html ="odd"><p>Hello</p></html>');
		await expect.poll(() => said(page)).toEqual(['loam-content-ready']);
		expect(await content(page).locator('p').textContent()).toBe('Hello');
		await opened.context.close();
	});

	it('says it cannot show the content where the deployment has no sandbox', async () => {
		const opened = await openShell(browser, bare.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		await show(page, '<p>Short</p>');
		await expect.poll(() => said(page)).toEqual(['loam-content-unavailable']);
		expect(await page.locator('loam-content-frame iframe').count()).toBe(0);
		await opened.context.close();
	});
});
