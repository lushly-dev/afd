/**
 * #6471 (phase 5 specification, 9.3's amendment) in Chromium: a mounted app's page, in its two frames on the sandbox
 * origin, saves a file for the person. A press in a trusted app's page saves at once, and every other request asks first.
 * The page acts by itself here, by its own buttons and timers, since Playwright's `evaluate` counts as the person's press
 * for five seconds and nothing else tells a press from a script.
 */
import { readFile } from 'node:fs/promises';
import type { Browser, Download, Frame, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packUmbel, untilInstance } from '../../mounted/support';
import { startViewServer, type ViewServer } from '../../mounted/view-server';
import {
	type DeploymentSite,
	journal,
	kernelCall,
	launchEngine,
	openShell,
	type ShellPage,
	serveDeployment,
	surfacesIdle,
} from '../harness';

/** Longer than a press lasts in any browser. */
const PRESS_OVER_MS = 6_000;
/** Every byte there is, thrice, so nothing on the way reads them as text. */
const BYTES = Uint8Array.from({ length: 768 }, (_, at) => at % 256);

const file = (uri: string, mimeType: string, held: object) => ({
	contents: [{ type: 'resource', resource: { uri, mimeType, ...held } }],
});
const NAMED =
	'<html xmlns="http&colon;//www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>';
const FILES = {
	icon: file('file:///export/My%20icon.png', 'image/png', {
		blob: Buffer.from(BYTES).toString('base64'),
	}),
	text: file('notes.md', 'text/markdown', { text: '# Größe\n' }),
	program: file('setup.exe', 'application/octet-stream', { blob: 'TVo=' }),
	link: { contents: [{ type: 'resource_link', uri: 'https://example.com/a.png', name: 'a.png' }] },
	// With these document types a browser reads `&colon;` as a colon, so each is a page whose script it runs.
	xhtml: file('a.xml', 'application/xml', {
		text: `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">${NAMED}`,
	}),
	maths: file('b.xml', 'application/xml', {
		text: `<!DOCTYPE math PUBLIC "-//W3C//DTD MathML 2.0//EN" "http://www.w3.org/Math/DTD/mathml2/mathml2.dtd">${NAMED}`,
	}),
	unknown: file('c.zzz', 'text/plain', { text: '<!-- a --><script>alert(1)</script>' }),
	late: file('late.png', 'image/png', { blob: 'AAAA' }),
};

/**
 * The page. `run` sends one of {@link FILES}, `large` or a forged request, now for a button and after `data-after` for one
 * that only starts a timer. What it was answered is in `window.said`, in order.
 */
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Pictures</title></head><body><main>
	<h1>Pictures</h1>
	<button data-run="icon">Download</button>
	<button data-run="icon" data-after="${PRESS_OVER_MS}">Later</button>
	<button data-run="icon icon">Twice</button>
	<button data-run="icon icon" data-turn>In turn</button>
	<button data-run="text">Notes</button>
	<button data-run="program">Program</button>
	<button data-run="link">Link</button>
	<button data-run="xhtml maths unknown" data-turn>Code</button>
	<button data-run="large">Large</button>
	<button data-run="desktop">Desktop limit</button>
	<button data-run="forged" data-after="${PRESS_OVER_MS}">Forge</button>
	<button data-run="none">Nothing</button>
	<button data-run="cover">Cover</button>
</main><script>
	const FILES = ${JSON.stringify(FILES).replaceAll('<', '\\u003c')};
	const waiting = new Map();
	let next = 1;
	window.said = [];
	const rpc = (method, params) => new Promise((resolve) => {
		const id = next++;
		waiting.set(id, resolve);
		parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
	});
	const run = async (what) => {
		if (what === 'none') return;
		if (what === 'cover') {
			// From now on a press anywhere in the page downloads.
			const all = document.body.appendChild(document.createElement('div'));
			all.style = 'position: fixed; inset: 0';
			all.onclick = () => run('text');
			return;
		}
		if (what === 'large' || what === 'desktop') FILES[what] = { contents: [{ type: 'resource', resource: {
			uri: 'film.wav', mimeType: 'audio/wav', blob: 'A'.repeat(what === 'large' ? 134_000_000 : 89_478_488) } }] };
		if (what === 'forged') {
			// The name only the sandbox's own frame may send, others that hold it, and a press only the person may make.
			for (const method of [
				'ui/notifications/sandbox-download-file',
				'ui/downloadnotifications/sandbox--file',
				'ui/download-filenotifications/sandbox-',
				'ui/ui/notifications/sandbox-download-file',
				'uui/notifications/sandbox-i/download-file',
			]) void rpc(method, FILES.icon);
			document.querySelector('[data-run=text]').click();
			return;
		}
		const answer = await rpc('ui/download-file', FILES[what]);
		window.said.push(answer);
		// Heard by the test even once the page is gone.
		if (what === 'late') console.log('late:' + JSON.stringify(answer));
	};
	addEventListener('message', ({ source, data }) => {
		if (source !== parent) return;
		if (data?.method === 'ui/resource-teardown') {
			void run('late');
			setTimeout(() => parent.postMessage({ jsonrpc: '2.0', id: data.id, result: {} }, '*'), 200);
		}
		waiting.get(data?.id)?.(data);
	});
	for (const button of document.querySelectorAll('button'))
		button.onclick = () => setTimeout(
			async () => {
				for (const what of button.dataset.run.split(' ')) {
					const done = run(what);
					if ('turn' in button.dataset) await done;
				}
			},
			Number(button.dataset.after ?? 0)
		);
	rpc('ui/initialize', {
		protocolVersion: '2026-01-26', appInfo: { name: 'pictures', version: '0.1.0' }, appCapabilities: {},
	}).then(({ result }) => {
		window.offered = result.hostCapabilities;
		parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
		window.ready = true;
	});
</script></body></html>`;

let browser: Browser;
let servers: ViewServer[] = [];
let site: DeploymentSite;

beforeAll(async () => {
	servers = [
		await startViewServer('known', { page: PAGE }),
		await startViewServer('stranger', { page: PAGE }),
	];
	const umbelPackage = await packUmbel();
	site = await serveDeployment({
		sandbox: true,
		mounts: true,
		config: [
			'deployment_version = 5',
			'',
			...['known', 'stranger'].flatMap((instance, at) => [
				`[apps.${instance}]`,
				'app = "umbel"',
				`package = ${JSON.stringify(umbelPackage)}`,
				'transport = "http"',
				`prefix = ${JSON.stringify(instance)}`,
				`url = ${JSON.stringify(servers[at]?.url)}`,
				'audience = "person"',
				'views = true',
				...(instance === 'known' ? ['trusted = true'] : []),
				'',
			]),
		].join('\n'),
	});
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	for (const server of servers) await server.close();
});

interface Said {
	result?: unknown;
	error?: { code: number; message: string; data?: { code?: string; suggestion?: string } };
}

/** The page of `instance` in main, with every file the browser saves. */
async function openView(instance: string, desktop?: 'save' | 'cancel' | 'full' | 'error') {
	const context = desktop ? await browser.newContext() : undefined;
	// Keep the HTTP mount and IndexedDB. Only the shell gets the desktop bridge.
	await context?.addInitScript((answer) => {
		if (window !== top) return;
		const saves: unknown[] = [];
		Object.assign(window, {
			saves,
			__TAURI_INTERNALS__: {
				async invoke(command: string, bytes: Uint8Array, options: { headers: object }) {
					if (command === 'store_open') throw 'Command store_open not found';
					if (command !== 'file_save') return null;
					const shell = document.querySelector('loam-shell') as unknown as {
						journal: { read(): Promise<{ command: string; result: { data: unknown } }[]> };
					};
					const record = (await shell.journal.read()).findLast(
						(entry) => entry.command === 'page-save-settle'
					);
					saves.push({
						headers: options.headers,
						bytes: [...bytes],
						recorded: record?.result.data,
					});
					if (answer === 'full') throw 'FILE_SAVE_FAILED';
					if (answer === 'error') throw new Error('EIO /private/folder/file.png');
					return answer === 'save';
				},
			},
		});
	}, desktop);
	const opened: ShellPage = await openShell(browser, site.origin, {}, context);
	const { page } = opened;
	const downloads: Download[] = [];
	page.on('download', (download) => void downloads.push(download));
	await untilInstance(page, instance, 'ready');
	const answer = (await kernelCall(page, 'shell-open', {
		target: {
			kind: 'mounted-ui',
			instance,
			uri: `ui://${instance}/thread`,
			scope: { workspace: 'personal' },
		},
	})) as { success: boolean };
	expect(answer.success, JSON.stringify(answer)).toBe(true);
	await surfacesIdle(page);
	const element = await page
		.locator('loam-main loam-view-frame[data-mounted-ui] iframe')
		.elementHandle();
	const outer = (await element?.contentFrame()) as Frame;
	await expect.poll(() => outer.childFrames().length).toBe(1);
	const inner = outer.childFrames()[0] as Frame;
	await expect
		.poll(() => inner.evaluate(() => (window as { ready?: boolean }).ready === true))
		.toBe(true);
	/** The person's press: a real one, by the mouse. */
	const press = (label: string) => inner.getByRole('button', { name: label, exact: true }).click();
	const said = (count: number): Promise<Said[]> =>
		expect
			.poll(() => inner.evaluate(() => (window as unknown as { said: unknown[] }).said.length), {
				timeout: 30_000,
			})
			.toBe(count)
			.then(() => inner.evaluate(() => (window as unknown as { said: Said[] }).said));
	return { opened, page, inner, outer, downloads, press, said };
}

/** Loam's own question, in its one modal. */
const question = (page: Page) =>
	page.locator('loam-modal dialog[open]').filter({ hasText: 'Save this file?' });
const bytesOf = async (download: Download | undefined) =>
	new Uint8Array(await readFile((await download?.path()) as string));
const records = async (page: Page) =>
	(await journal(page))
		.filter(({ command }) => command === 'page-save-settle')
		.map(({ input }) => input);

const windows = (page: Page) =>
	page.evaluate(() => (window as unknown as { saves: unknown[] }).saves);

describe('#6544: saving a mounted page’s file on the desktop', () => {
	it('hands the trusted press and exact bytes to the system window', async () => {
		const { opened, page, inner, downloads, press, said } = await openView('known', 'save');
		expect(
			await inner.evaluate(() => (window as unknown as { offered: object }).offered)
		).toMatchObject({ downloadFile: {} });
		await press('Download');
		expect((await said(1))[0]?.result).toEqual({});
		expect(await windows(page)).toEqual([
			{
				headers: { 'Loam-File-Name': 'My%20icon.png', 'Loam-File-App': 'known' },
				bytes: [...BYTES],
				recorded: { requested: true },
			},
		]);
		expect(await inner.evaluate(() => '__TAURI_INTERNALS__' in window)).toBe(false);
		expect(downloads).toEqual([]);
		expect(await question(page).count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('asks before a scripted click, a forged press or a second file gets a window', async () => {
		const { opened, page, press, said } = await openView('known', 'save');
		await press('Forge');
		await question(page).waitFor({ timeout: 20_000 });
		expect(await windows(page)).toEqual([]);
		expect(await question(page).textContent()).toContain('notes.md');
		await question(page).getByRole('button', { name: 'Save' }).click();
		await said(1);
		expect(await records(page)).toMatchObject([{ asked: true, name: 'notes.md' }]);
		await page.waitForTimeout(PRESS_OVER_MS);
		await press('In turn');
		await question(page).waitFor({ timeout: 20_000 });
		expect(await windows(page)).toHaveLength(2);
		await question(page).getByRole('button', { name: 'Cancel' }).click();
		expect((await said(3))[2]).toMatchObject({ error: { code: -32000 } });
		expect(await windows(page)).toHaveLength(2);
		await opened.context.close();
	});

	it('asks first for an untrusted app and reports system cancellation and failures without paths', async () => {
		for (const outcome of ['cancel', 'full', 'error'] as const) {
			const { opened, page, press, said } = await openView('stranger', outcome);
			await press('Download');
			await question(page).waitFor();
			expect(await windows(page)).toEqual([]);
			await question(page).getByRole('button', { name: 'Save' }).click();
			const [reply] = await said(1);
			expect(reply).toMatchObject({ error: { code: -32000, message: expect.any(String) } });
			expect(reply?.result).toBeUndefined();
			expect(JSON.stringify(reply)).not.toMatch(/private|EIO|file.png|FILE_SAVE_FAILED/);
			expect(await windows(page)).toMatchObject([{ recorded: { requested: true } }]);
			await opened.context.close();
		}
	});

	it('does not open the system window for a page hidden while Loam asks', async () => {
		const { opened, page, press, said } = await openView('stranger', 'save');
		await press('Download');
		await question(page).waitFor();
		await page
			.locator('loam-main loam-view-frame[data-mounted-ui]')
			.evaluate((view) => view.toggleAttribute('hidden', true));
		await question(page).getByRole('button', { name: 'Save' }).click();
		expect(await said(1)).toMatchObject([{ error: { code: -32000 } }]);
		expect(await windows(page)).toEqual([]);
		await opened.context.close();
	});

	it('refuses a file between the desktop and browser limits before asking', async () => {
		const { opened, page, press, said } = await openView('stranger', 'save');
		await press('Desktop limit');
		expect(await said(1)).toMatchObject([
			{ error: { code: -32000, message: expect.stringContaining('64 MiB') } },
		]);
		expect(await windows(page)).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(await question(page).count()).toBe(0);
		await opened.context.close();
	});
});

describe('#6471: a mounted app’s page saves a file in Chromium', () => {
	it('saves at once, byte for byte, when the person presses a button in a trusted app’s page', async () => {
		const { opened, page, inner, outer, downloads, press, said } = await openView('known');
		expect(
			await inner.evaluate(() => (window as unknown as { offered: object }).offered)
		).toMatchObject({ downloadFile: {} });
		await press('Download');
		await expect.poll(() => downloads.length).toBe(1);
		expect(await said(1)).toMatchObject([{ result: {} }]);
		expect(downloads[0]?.suggestedFilename()).toBe('My icon.png');
		expect(await bytesOf(downloads[0])).toEqual(BYTES);
		expect(await question(page).count()).toBe(0);
		// The frames may do no more than before: neither downloads anything itself.
		for (const [frame, flags] of [
			[
				page.locator('loam-main loam-view-frame iframe'),
				'allow-scripts allow-same-origin allow-forms',
			],
			[outer.locator('iframe'), 'allow-scripts allow-forms'],
		] as const)
			expect(await frame.getAttribute('sandbox')).toBe(flags);
		expect(await records(page)).toEqual([
			{ instance: 'known', name: 'My icon.png', mimeType: 'image/png', bytes: 768, asked: false },
		]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('asks when a trusted app’s page saves with no press, and Cancel saves nothing', async () => {
		const { opened, page, downloads, press, said } = await openView('known');
		await press('Later');
		await question(page).waitFor({ timeout: 20_000 });
		expect(await question(page).textContent()).toContain('(768\u00a0bytes) on this device.');
		// Whoever is typing says yes to nothing.
		expect(
			await page.evaluate(() => {
				let at: Element | null = document.activeElement;
				while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
				return at?.textContent?.trim();
			})
		).toBe('Cancel');
		await question(page).getByRole('button', { name: 'Cancel' }).click();
		expect(await said(1)).toMatchObject([
			{ error: { code: -32000, message: 'The person did not save the file' } },
		]);
		await page.waitForTimeout(300);
		expect(downloads).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('asks for an app nobody trusts, even after a press, and Save saves it', async () => {
		const { opened, page, downloads, press, said } = await openView('stranger');
		await press('Notes');
		await question(page).waitFor({ timeout: 20_000 });
		expect(await question(page).textContent()).toContain('notes.md');
		expect(downloads).toEqual([]);
		await question(page).getByRole('button', { name: 'Save' }).click();
		expect(await said(1)).toMatchObject([{ result: {} }]);
		await expect.poll(() => downloads.length).toBe(1);
		expect(downloads[0]?.suggestedFilename()).toBe('notes.md');
		expect(Buffer.from(await bytesOf(downloads[0])).toString('utf8')).toBe('# Größe\n');
		expect(await records(page)).toMatchObject([{ instance: 'stranger', asked: true }]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('gives one press one file, and one question at a time', async () => {
		const known = await openView('known');
		await known.press('Twice');
		// The first is saved; the second either comes while Loam is busy, or asks.
		await expect.poll(() => known.downloads.length).toBe(1);
		await known.page.waitForTimeout(500);
		expect(known.downloads).toHaveLength(1);
		// Even one after the other: the press was good for the first.
		await known.page.waitForTimeout(PRESS_OVER_MS);
		if (await question(known.page).count())
			await question(known.page).getByRole('button', { name: 'Cancel' }).click();
		await known.press('In turn');
		await question(known.page).waitFor({ timeout: 20_000 });
		expect(known.downloads).toHaveLength(2);
		await known.opened.context.close();

		const { opened, page, downloads, press, said } = await openView('stranger');
		await press('Twice');
		await question(page).waitFor({ timeout: 20_000 });
		expect(await said(1)).toMatchObject([{ error: { data: { code: 'RATE_LIMITED' } } }]);
		expect(await question(page).count()).toBe(1);
		expect(downloads).toEqual([]);
		await opened.context.close();
	});

	it('takes no press from the page’s own code, nor the sandbox’s own word', async () => {
		const { opened, page, downloads, press, said } = await openView('known');
		await press('Forge');
		// The forged request goes nowhere. The scripted click sends an ordinary one, which asks.
		await question(page).waitFor({ timeout: 20_000 });
		expect(await question(page).textContent()).toContain('notes.md');
		expect(downloads).toEqual([]);
		await question(page).getByRole('button', { name: 'Cancel' }).click();
		await said(1);
		expect(downloads).toEqual([]);
		await opened.context.close();
	});

	it('refuses a program, a link and a file over the limit, and says why', async () => {
		const { opened, page, downloads, press, said } = await openView('known');
		await press('Program');
		await said(1);
		await press('Link');
		await said(2);
		await press('Large');
		expect(await said(3)).toMatchObject([
			{
				error: {
					code: -32000,
					message:
						'Loam does not save “setup.exe”, since a computer runs such a file when it is opened',
					data: {
						suggestion: 'Save it in another format, or put it in a zip file and save that',
					},
				},
			},
			{ error: { message: 'Loam fetches nothing for a page, and this file is a link' } },
			{ error: { message: 'The file is over 100 MB, the most Loam saves' } },
		]);
		expect(await question(page).count()).toBe(0);
		expect(downloads).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('refuses files that a browser would run once they are opened', async () => {
		const { opened, page, downloads, press, said } = await openView('known');
		await press('Code');
		const unread = (name: string) => ({
			error: {
				message: `Loam does not save “${name}”, since it is not XML that Loam can read, so it may hold code`,
			},
		});
		expect(await said(3)).toMatchObject([
			unread('a.xml'),
			unread('b.xml'),
			{ error: { message: expect.stringContaining('“c.zzz”, since it begins as a page does') } },
		]);
		expect(await question(page).count()).toBe(0);
		expect(downloads).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('takes a second click for the page to be no answer to the question that opened under it', async () => {
		const { opened, page, inner, downloads, press, said } = await openView('stranger');
		await press('Cover');
		// It comes with a timer, and a click at a place on the screen waits for nothing.
		await inner.locator('body > div').waitFor();
		const save = question(page).getByRole('button', { name: 'Save' });
		// Where Save comes up. This one is saved.
		await page.mouse.click(640, 400);
		await save.waitFor({ timeout: 20_000 });
		const box = (await save.boundingBox()) as {
			x: number;
			y: number;
			width: number;
			height: number;
		};
		const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
		await save.click();
		await said(1);
		await expect.poll(() => downloads.length).toBe(1);
		// Gone, or the next click lands on it as it closes.
		await expect.poll(() => question(page).count()).toBe(0);

		// A double click there: the first is the page's, and the second lands on Save.
		await page.mouse.click(x, y);
		await save.waitFor({ timeout: 20_000 });
		await page.mouse.click(x, y, { clickCount: 2 });
		// Each press too early starts the time again, for as long as someone goes on.
		for (let more = 0; more < 4; more++) {
			await page.waitForTimeout(200);
			await page.mouse.click(x, y);
		}
		await page.waitForTimeout(200);
		expect(await question(page).count()).toBe(1);
		expect(downloads).toHaveLength(1);
		await said(1);
		// The focus stays on Cancel meanwhile.
		expect(await question(page).locator('button:focus').textContent()).toBe('Cancel');
		// A key answers at once, and what is pressed after half a second is an answer.
		await page.waitForTimeout(600);
		await page.mouse.click(x, y);
		await said(2);
		await expect.poll(() => downloads.length).toBe(2);
		await expect.poll(() => question(page).count()).toBe(0);
		await page.mouse.click(x, y);
		await save.waitFor({ timeout: 20_000 });
		await page.keyboard.press('Enter');
		expect((await said(3))[2]).toMatchObject({
			error: { message: 'The person did not save the file' },
		});
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('neither saves nor asks for a page that is out of sight, as one behind another tab is', async () => {
		const { opened, page, downloads, press, said } = await openView('known');
		await press('Later');
		// As a document's tab hides its page, which goes on.
		await page
			.locator('loam-main loam-view-frame[data-mounted-ui]')
			.evaluate((view) => view.toggleAttribute('hidden', true));
		expect(await said(1)).toMatchObject([
			{
				error: {
					message: 'Loam saves a file only for a page that the person can see',
					data: { suggestion: 'Keep the file, and save it when the page is shown again' },
				},
			},
		]);
		expect(await question(page).count()).toBe(0);
		expect(downloads).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('saves for a key pressed in the page, which the shell’s focus and Tab go into and out of', async () => {
		const { opened, page, inner, downloads, said } = await openView('known');
		const view = page.locator('loam-main loam-view-frame[data-mounted-ui]');
		await view.evaluate((element) => (element as HTMLElement).focus());
		await expect.poll(() => inner.evaluate(() => document.hasFocus())).toBe(true);
		await page.waitForTimeout(PRESS_OVER_MS);
		await page.keyboard.press('Tab');
		await page.keyboard.press('Enter');
		await expect.poll(() => downloads.length).toBe(1);
		expect(await said(1)).toMatchObject([{ result: {} }]);
		expect(await question(page).count()).toBe(0);
		// Back from the page's first button, and out of it.
		await page.keyboard.press('Shift+Tab');
		await page.keyboard.press('Shift+Tab');
		await expect
			.poll(() => view.evaluate((element) => element.shadowRoot?.activeElement?.tagName ?? 'none'))
			.toBe('none');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('takes a press in one app’s page for no press in another’s beside it', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		const sandbox = site.sandbox?.origin;
		// The two frames of Loam's own, side by side, with a host that writes down what each passes on.
		const view = `<!doctype html><button>Press</button><input><script>
			onmessage = () => parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/download-file' }, '*');
		</script>`;
		await page.goto(`${site.origin}/deployment.json`);
		await page.setContent(`<!doctype html><title>Two</title><iframe></iframe><iframe></iframe><script>
			window.heard = [[], []];
			const both = [...document.querySelectorAll('iframe')];
			addEventListener('message', ({ source, data }) => {
				if (data.method === 'ui/notifications/sandbox-proxy-ready')
					source.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready',
						params: { html: ${JSON.stringify(view).replaceAll('</', '<\\/')} } }, '*');
				else heard[both.findIndex((frame) => frame.contentWindow === source)].push(data.method);
			});
			for (const frame of both) {
				frame.sandbox = 'allow-scripts allow-same-origin allow-forms';
				frame.src = '${sandbox}/sandbox/proxy.html?title=a&host=' + encodeURIComponent(origin);
			}
		</script>`);
		const inners = () => page.frames().filter((frame) => frame.parentFrame()?.parentFrame());
		await expect.poll(() => inners().length).toBe(2);
		await inners()[0]?.getByRole('button').click();
		const ask = () =>
			page.evaluate(() => {
				for (const frame of document.querySelectorAll('iframe'))
					frame.contentWindow?.postMessage({ jsonrpc: '2.0', method: 'x' }, '*');
			});
		await ask();
		const heard = () => page.evaluate(() => (window as unknown as { heard: string[][] }).heard);
		await expect.poll(async () => (await heard()).flat().length).toBe(2);
		const vouched = 'ui/notifications/sandbox-download-file';
		// In the order of the page, whichever of them loaded first.
		expect((await heard()).flat().sort()).toEqual(['ui/download-file', vouched]);
		// And by a key, with the focus on the second's outer frame, as the shell gives it.
		await page.waitForTimeout(PRESS_OVER_MS);
		await page.evaluate(() => document.querySelectorAll('iframe')[1]?.focus());
		await page.keyboard.press('a');
		await ask();
		await expect.poll(async () => (await heard()).flat().length).toBe(4);
		expect((await heard())[0]?.[1]).toBe('ui/download-file');
		expect((await heard())[1]?.[1]).toBe(vouched);
		await context.close();
	});

	it('saves nothing for a trusted app’s page that is closing, though the person has just pressed in it', async () => {
		const { opened, page, downloads, press } = await openView('known');
		const heard: string[] = [];
		page.on('console', (line) => {
			if (line.text().startsWith('late:')) heard.push(line.text());
		});
		await press('Nothing');
		await kernelCall(page, 'shell-open', {
			target: { kind: 'section', section: 'inbox', scope: { workspace: 'personal' } },
		});
		await expect.poll(() => heard.length).toBe(1);
		expect(heard[0]).toContain('This page is closing, so nothing was saved');
		await expect.poll(() => page.locator('loam-view-frame[data-mounted-ui]').count()).toBe(0);
		expect(await question(page).count()).toBe(0);
		expect(downloads).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('takes the question away with its page', async () => {
		const { opened, page, downloads, press } = await openView('stranger');
		await press('Download');
		await question(page).waitFor({ timeout: 20_000 });
		await kernelCall(page, 'shell-open', {
			target: { kind: 'section', section: 'inbox', scope: { workspace: 'personal' } },
		});
		await expect.poll(() => question(page).count()).toBe(0);
		await expect.poll(() => page.locator('loam-view-frame[data-mounted-ui]').count()).toBe(0);
		await page.waitForTimeout(500);
		expect(await question(page).count()).toBe(0);
		expect(downloads).toEqual([]);
		expect(await records(page)).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});
