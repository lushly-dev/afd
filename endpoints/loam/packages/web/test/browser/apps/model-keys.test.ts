/**
 * #6509 (app keys amendment) in Chromium: a person adds their own key in the host's window, chooses which app uses it, and
 * takes it away again. The host is the real one (`@lushly-dev/loam-deployment/keys`), with a store that is a map and a service
 * that is a stand-in here, so nothing reaches a real service or this computer's own password store.
 */
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createKeyHost,
	type KeyApp,
	type KeyHost,
	type SendRequest,
} from '@lushly-dev/loam-deployment/keys';
import type { Browser, Frame, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { packUmbel, untilInstance } from '../../mounted/support';
import { startViewServer, type ViewServer } from '../../mounted/view-server';
import {
	axe,
	type DeploymentSite,
	journal,
	kernelCall,
	launchEngine,
	openShell,
	type ShellPage,
	serveDeployment,
	setTheme,
	settle,
	surfacesIdle,
} from '../harness';

/** Longer than a press lasts in any browser. */
const PRESS_OVER_MS = 6_000;
const KEY = `AIzaCanary${randomBytes(12).toString('hex')}`;

/** A page with a button that asks for Keys at once, one that asks when the press is over, and one that saves a file first. */
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Pictures</title></head><body><main>
	<h1>Pictures</h1>
	<button data-after="0">Add a key</button>
	<button data-after="${PRESS_OVER_MS}">Later</button>
	<button data-after="0" data-save>Save and add</button>
</main><script>
	const waiting = new Map();
	let next = 1;
	window.said = [];
	const rpc = (method, params) => new Promise((resolve) => {
		const id = next++;
		waiting.set(id, resolve);
		parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
	});
	addEventListener('message', ({ source, data }) => {
		if (source !== parent) return;
		if (data?.method === 'ui/resource-teardown')
			parent.postMessage({ jsonrpc: '2.0', id: data.id, result: {} }, '*');
		waiting.get(data?.id)?.(data);
	});
	for (const button of document.querySelectorAll('button'))
		button.onclick = () => setTimeout(async () => {
			if ('save' in button.dataset) void rpc('ui/download-file', { contents: [{ type: 'resource', resource: {
				uri: 'file:///a.txt', mimeType: 'text/plain', text: 'a' } }] });
			// The name only the sandbox's own frame may send, and another that holds it.
			void rpc('ui/notifications/sandbox-open-keys', {});
			void rpc('dev.loam/notifications/sandbox-open-keys', {});
			const answer = await rpc('dev.loam/open-keys', {});
			window.said.push(answer);
			console.log('keys:' + JSON.stringify(answer));
		}, Number(button.dataset.after));
	rpc('ui/initialize', {
		protocolVersion: '2026-01-26', appInfo: { name: 'pictures', version: '0.1.0' }, appCapabilities: {},
	}).then(() => {
		parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
		window.ready = true;
	});
</script></body></html>`;

const APPS: KeyApp[] = [
	{
		instance: 'pictures',
		app: 'umbel',
		services: ['gemini'],
		use: 'make and change pictures',
		trusted: true,
		lent: true,
	},
	{
		instance: 'words',
		app: 'umbel',
		services: ['anthropic', 'gemini', 'openai'],
		use: 'draft text',
		trusted: false,
		lent: true,
	},
	{
		instance: 'afar',
		app: 'umbel',
		services: ['openai'],
		use: 'read pages aloud',
		trusted: true,
		lent: false,
	},
];

let browser: Browser;
let server: ViewServer;
let site: DeploymentSite;
let plain: DeploymentSite;
let service: Server;
let folder: string;
let loam: KeyHost;
let kept: Map<string, string>;
let locked: boolean;
/** What a change waits for before the host hears of it. */
let held: Promise<void> | undefined;
let run = 0;

const deployment = (keys: boolean, umbel: string) =>
	[
		'deployment_version = 5',
		'',
		'[host]',
		'kind = "static"',
		...(keys ? ['keys = true'] : []),
		'',
		...['pictures', 'words'].flatMap((instance) => [
			`[apps.${instance}]`,
			'app = "umbel"',
			`package = ${JSON.stringify(umbel)}`,
			'transport = "http"',
			`prefix = ${JSON.stringify(instance)}`,
			`url = ${JSON.stringify(server.url)}`,
			'audience = "person"',
			'views = true',
			...(instance === 'pictures' ? ['trusted = true'] : []),
			'',
		]),
	].join('\n');

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), 'loam-model-keys-'));
	service = createServer((req, res) => {
		// Any other key is refused, as each service does.
		const good = Object.values(req.headers).some((value) => String(value).includes(KEY));
		res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
		res.end('{}');
	});
	await new Promise<void>((done) => service.listen(0, '127.0.0.1', done));
	server = await startViewServer('pictures', { page: PAGE });
	const umbel = await packUmbel();
	site = await serveDeployment({
		sandbox: true,
		mounts: true,
		config: deployment(true, umbel),
		answers(req, res, origin) {
			const answer = () => loam.shell(req, res, { origin, base: '/' });
			if (!held || req.method !== 'DELETE') return answer();
			void held.then(answer);
			return true;
		},
	});
	plain = await serveDeployment({ sandbox: true, mounts: true, config: deployment(false, umbel) });
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await plain?.close();
	await server?.close();
	service?.close();
	if (folder) await rm(folder, { recursive: true, force: true });
});

/** A host with nothing written down yet, for what `kept` holds. */
const start = async () => {
	const { port } = service.address() as AddressInfo;
	loam = await createKeyHost({
		apps: APPS,
		name: 'loam-keys-test',
		file: join(folder, `keys-${++run}.json`),
		store: {
			title: 'The password store',
			read: async (_name, accounts) =>
				new Map(accounts.flatMap((id) => (kept.has(id) ? [[id, kept.get(id) as string]] : []))),
			write: async (_name, id, key) => void kept.set(id, key),
			async remove(_name, id) {
				if (locked) throw new Error('locked');
				kept.delete(id);
			},
		},
		send: ((options: { path: string; method: string; headers: Record<string, string> }) =>
			request({
				host: '127.0.0.1',
				port,
				path: options.path,
				method: options.method,
				headers: options.headers,
				agent: false,
			})) as unknown as SendRequest,
	});
};
beforeEach(async () => {
	kept = new Map();
	locked = false;
	held = undefined;
	await start();
});
afterEach(async () => {
	await loam.close();
});

const section = (page: Page) => page.locator('loam-main loam-settings-section loam-keys-section');
const row = (page: Page, title: string) =>
	section(page)
		.locator('li')
		.filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const app = (page: Page, instance: string) =>
	section(page)
		.locator('li')
		.filter({ has: page.locator(`#uses-${instance}-app`) });
const said = (page: Page) => section(page).locator('[role="status"]').textContent();

async function openKeys(): Promise<ShellPage> {
	const opened = await openShell(browser, site.origin);
	await untilInstance(opened.page, 'pictures', 'ready');
	await kernelCall(opened.page, 'section-open', { section: 'settings', target: 'loam.keys' });
	await settle(opened.page);
	await expect.poll(() => row(opened.page, 'Google Gemini').count()).toBe(1);
	return opened;
}

/** The person presses `button`, and types a key in the window that opens. */
async function addKey(page: Page, button: string, key = KEY): Promise<Page> {
	const [added] = await Promise.all([
		page.context().waitForEvent('page'),
		section(page).getByRole('button', { name: button }).click(),
	]);
	await added.getByLabel('Key', { exact: true }).fill(key);
	await added.getByRole('button', { name: 'Save key', exact: true }).click();
	return added;
}
/** Back in Loam's own window, as when the other one closes. */
const back = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

describe('#6509: a person’s own keys in Settings', () => {
	it('adds a key in a window of the host’s, and the trusted app that needs it uses it', async () => {
		const opened = await openKeys();
		const { page } = opened;
		const items = await page
			.locator(
				'loam-main loam-settings-section [role="treeitem"][data-group="shell"] [role="treeitem"]'
			)
			.allTextContents();
		expect(items.indexOf('Keys')).toBe(items.indexOf('Automations') + 1);
		for (const title of ['Anthropic', 'Google Gemini', 'OpenAI'])
			expect(await row(page, title).textContent()).toContain('Not added');
		expect(await app(page, 'pictures').textContent()).toContain('Needs a Google Gemini key.');
		expect(await app(page, 'words').textContent()).toContain(
			'Needs a key from Anthropic, Google Gemini, or OpenAI.'
		);
		expect(await section(page).locator('select').count()).toBe(0);

		const wrong = await addKey(page, 'Add key for Google Gemini', 'AIzaNotAKeyThatWorks');
		await expect.poll(() => wrong.locator('#said').textContent()).toContain('did not accept');
		expect(new URL(wrong.url()).origin).not.toBe(site.origin);
		expect(kept.size).toBe(0);
		expect(await row(page, 'Google Gemini').textContent()).toContain(
			'Finish in the window that opened.'
		);
		// The button that had the focus says so too, to whoever can't see the row.
		expect(
			await section(page).evaluate((element) => {
				const root = element.shadowRoot;
				const about = root?.activeElement?.getAttribute('aria-describedby') ?? '';
				return root?.getElementById(about)?.textContent;
			})
		).toContain('Allow pop-ups for Loam.');
		await Promise.all([
			// Once it is saved, that window closes by itself.
			wrong.waitForEvent('close'),
			(async () => {
				await wrong.getByLabel('Key', { exact: true }).fill(KEY);
				await wrong.getByRole('button', { name: 'Save key', exact: true }).click();
			})(),
		]);
		expect([...kept]).toEqual([['gemini', KEY]]);

		await back(page);
		await expect.poll(() => said(page)).toBe('The Google Gemini key is saved.');
		expect(await row(page, 'Google Gemini').textContent()).toMatch(/Saved .*20\d\d/);
		// The trusted app has it by itself, and the other when the person says so.
		expect(await app(page, 'pictures').locator('select').inputValue()).toBe('gemini');
		expect(await app(page, 'words').locator('select').inputValue()).toBe('');
		expect(await app(page, 'afar').textContent()).toContain('It runs outside Loam');
		await app(page, 'words').locator('select').selectOption({ label: 'Google Gemini' });
		await expect.poll(() => said(page)).toBe('Umbel (words) uses the Google Gemini key.');
		await app(page, 'pictures').locator('select').selectOption({ label: 'None' });
		await expect.poll(() => said(page)).toBe('Umbel (pictures) uses no key.');
		await page.reload();
		await expect.poll(() => app(page, 'words').locator('select').inputValue()).toBe('gemini');
		expect(await app(page, 'pictures').locator('select').inputValue()).toBe('');

		// The key is nowhere in Loam's page, nor in what Loam wrote down of the visit.
		expect(await page.content()).not.toContain(KEY);
		expect(JSON.stringify(await journal(page))).not.toContain(KEY);
		expect(
			await page.evaluate(async () => (await fetch('/api/keys', { cache: 'no-store' })).text())
		).not.toContain(KEY);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('asks before it removes a key, names the apps that stop, and says so when the key stays', async () => {
		kept.set('gemini', KEY);
		const opened = await openKeys();
		const { page } = opened;
		const gemini = row(page, 'Google Gemini');
		await gemini.getByRole('button', { name: 'Remove the Google Gemini key' }).click();
		expect(await gemini.textContent()).toContain(
			'Remove the Google Gemini key? Umbel (pictures) stops using it.'
		);
		// Whoever is typing removes nothing.
		await page.keyboard.press('Enter');
		await expect
			.poll(() => gemini.getByRole('button', { name: 'Replace the Google Gemini key' }).count())
			.toBe(1);
		expect(kept.size).toBe(1);

		locked = true;
		await gemini.getByRole('button', { name: 'Remove the Google Gemini key' }).click();
		await gemini.getByRole('button', { name: 'Remove key' }).click();
		await expect
			.poll(() => said(page))
			.toBe(
				'The password store did not remove the Google Gemini key. Unlock it if it is locked, and try again.'
			);
		expect(kept.size).toBe(1);
		locked = false;
		await gemini.getByRole('button', { name: 'Remove key' }).click();
		await expect.poll(() => said(page)).toBe('The Google Gemini key is removed.');
		expect(kept.size).toBe(0);
		expect(await gemini.textContent()).toContain('Not added');
		// The focus stays where the key was.
		expect(await section(page).evaluate((element) => element.shadowRoot?.activeElement?.id)).toBe(
			'add-gemini'
		);
		// The browser's own word on the one refusal.
		expect(opened.errors).toEqual([expect.stringContaining('503')]);
		await opened.context.close();
	});

	it('gives nothing to an app an owner does not trust, whenever they said so', async () => {
		kept.set('gemini', KEY);
		const opened = await openKeys();
		const { page } = opened;
		expect(await app(page, 'pictures').locator('select').inputValue()).toBe('gemini');
		await kernelCall(page, 'section-open', { section: 'settings', target: 'loam.autonomy' });
		const trust = page.locator('loam-main loam-autonomy-section #trust-pictures');
		await trust.uncheck();
		await expect
			.poll(() => page.locator('loam-main loam-autonomy-section .status').first().textContent())
			.toContain('It uses none of your keys.');
		await kernelCall(page, 'section-open', { section: 'settings', target: 'loam.keys' });
		await expect.poll(() => app(page, 'pictures').locator('select').inputValue()).toBe('');

		// A host that has nothing written down yet, whose first key comes after the owner's no.
		await loam.close();
		kept.clear();
		await start();
		await page.reload();
		await expect.poll(() => app(page, 'pictures').textContent()).toContain('Needs a Google');
		await addKey(page, 'Add key for Google Gemini');
		await expect.poll(() => kept.size).toBe(1);
		await back(page);
		await expect.poll(() => app(page, 'pictures').locator('select').count()).toBe(1);
		expect(await app(page, 'pictures').locator('select').inputValue()).toBe('');
		await opened.context.close();
	});

	it('takes back its own pick for an app an owner no longer trusts, and leaves a person’s choice', async () => {
		kept.set('gemini', KEY);
		const opened = await openKeys();
		const { page } = opened;
		const uses = () => app(page, 'pictures').locator('select').inputValue();
		expect(await uses()).toBe('gemini');
		// By a command, so no switch told the host.
		await kernelCall(page, 'workspace-app-set', { instance: 'pictures', trusted: false });
		await page.reload();
		await expect.poll(uses).toBe('');
		await app(page, 'pictures').locator('select').selectOption({ label: 'Google Gemini' });
		await expect.poll(() => said(page)).toBe('Umbel (pictures) uses the Google Gemini key.');
		await page.reload();
		await expect.poll(uses).toBe('gemini');
		await opened.context.close();
	});

	it('shows a removal that the host heard of after it had answered a later read', async () => {
		kept.set('gemini', KEY);
		const opened = await openKeys();
		const { page } = opened;
		const gemini = row(page, 'Google Gemini');
		await gemini.getByRole('button', { name: 'Remove the Google Gemini key' }).click();
		const heard = Promise.withResolvers<void>();
		held = heard.promise;
		const asked = page.waitForRequest((request) => request.method() === 'DELETE');
		await gemini.getByRole('button', { name: 'Remove key' }).click();
		await asked;
		const read = page.waitForResponse((response) => response.url().endsWith('/api/keys'));
		await back(page);
		await (await read).finished();
		heard.resolve();
		await expect.poll(() => said(page)).toBe('The Google Gemini key is removed.');
		await expect.poll(() => gemini.textContent()).toContain('Not added');
		await opened.context.close();
	});

	it('K8: a window that was left open gives its key to no other program at its port', async () => {
		const opened = await openKeys();
		const { page } = opened;
		const [added] = await Promise.all([
			page.context().waitForEvent('page'),
			section(page).getByRole('button', { name: 'Add key for Google Gemini' }).click(),
		]);
		await added.getByLabel('Key', { exact: true }).fill(KEY);
		await loam.close();
		const got: string[] = [];
		const other = createServer(async (req, res) => {
			let body = '';
			for await (const part of req) body += part;
			got.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`);
			res.end(req.url === '/mark' ? '0'.repeat(32) : '{"saved":true}');
		});
		other.listen(Number(new URL(added.url()).port), '127.0.0.1');
		await once(other, 'listening');
		try {
			await added.getByRole('button', { name: 'Save key', exact: true }).click();
			await expect
				.poll(() => added.locator('#said').textContent())
				.toBe('Loam has stopped or started again. Close this window and open it from Settings.');
			expect(got.map((each) => each.split(' ').slice(0, 2).join(' '))).toEqual(['GET /mark']);
			expect(got.join()).not.toContain(KEY);
		} finally {
			other.closeAllConnections();
			other.close();
		}
		await opened.context.close();
	});

	it('says when the host does not answer, and tries again', async () => {
		const opened = await openKeys();
		const { page } = opened;
		await page.route('**/api/keys', (route) => route.abort());
		await back(page);
		const error = section(page).getByRole('alert');
		await expect
			.poll(() => error.textContent())
			.toContain('The keys could not be read. Loam did not answer.');
		const focused = () =>
			section(page).evaluate((element) => element.shadowRoot?.activeElement?.id);
		await error.evaluate((element) => {
			(element as HTMLElement).dataset.first = '';
		});
		await section(page).getByRole('button', { name: 'Try again' }).press('Enter');
		await expect.poll(() => error.getAttribute('data-first')).toBeNull();
		expect(await focused()).toBe('keys-again');
		// The page is far shorter than the list of sections beside it, and its lines stay as close as elsewhere.
		const [gap, meant] = await section(page).evaluate((element) => {
			const column = element.closest('.section') as HTMLElement;
			const [title, about] = [column.querySelector('h2'), column.querySelector('p:not([hidden])')];
			const between =
				(about?.getBoundingClientRect().top ?? 0) - (title?.getBoundingClientRect().bottom ?? 0);
			return [between, Number.parseFloat(getComputedStyle(column).rowGap)];
		});
		expect(gap).toBeCloseTo(meant as number, 0);
		await page.unroute('**/api/keys');
		await page.keyboard.press('Enter');
		await expect.poll(() => row(page, 'Google Gemini').count()).toBe(1);
		expect(await focused()).toBe('add-anthropic');
		await opened.context.close();
	});

	it('passes axe in three themes, and so does the window for a key', async () => {
		kept.set('gemini', KEY);
		const { page, context } = await openKeys();
		await row(page, 'Google Gemini')
			.getByRole('button', { name: 'Remove the Google Gemini key' })
			.click();
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			expect(await axe(page), theme).toEqual([]);
		}
		const [added] = await Promise.all([
			context.waitForEvent('page'),
			section(page).getByRole('button', { name: 'Add key for OpenAI' }).click(),
		]);
		await added.getByLabel('Key', { exact: true }).waitFor();
		// The window's own policy lets no script in, so axe is evaluated by the browser's own tools.
		expect(await axe(added)).toEqual([]);
		await context.close();
	});
});

describe('#6509: an app’s page asks for Keys', () => {
	async function openView(origin: string) {
		const opened = await openShell(browser, origin);
		const { page } = opened;
		const heard: string[] = [];
		page.on('console', (line) => {
			if (line.text().startsWith('keys:')) heard.push(line.text().slice(5));
		});
		await untilInstance(page, 'pictures', 'ready');
		await kernelCall(page, 'shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'pictures',
				uri: 'ui://pictures/thread',
				scope: { workspace: 'personal' },
			},
		});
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
		const press = (label: string) =>
			inner.getByRole('button', { name: label, exact: true }).click();
		return { opened, page, press, heard };
	}

	it('opens them for a press, and refuses a page that asks by itself', async () => {
		const { opened, page, press, heard } = await openView(site.origin);
		await press('Later');
		await expect.poll(() => heard.length, { timeout: 20_000 }).toBe(1);
		expect(JSON.parse(heard[0] as string)).toMatchObject({
			error: { message: expect.stringContaining('just pressed something') },
		});
		expect(await section(page).count()).toBe(0);
		await press('Add a key');
		await expect.poll(() => row(page, 'Google Gemini').count()).toBe(1);
		await opened.context.close();
	});

	it('opens them also when the same press saved a file', async () => {
		const { opened, page, press, heard } = await openView(site.origin);
		await press('Save and add');
		await expect.poll(() => heard.length).toBe(1);
		expect(JSON.parse(heard[0] as string).error).toBeUndefined();
		await expect.poll(() => row(page, 'Google Gemini').count()).toBe(1);
		await opened.context.close();
	});

	it('is told that there is no such thing where the host keeps no keys', async () => {
		const { opened, page, press, heard } = await openView(plain.origin);
		await press('Add a key');
		await expect.poll(() => heard.length).toBe(1);
		expect(JSON.parse(heard[0] as string)).toMatchObject({ error: { code: -32601 } });
		await kernelCall(page, 'section-open', { section: 'settings', target: 'loam.keys' });
		await settle(page);
		const tree = page.locator('loam-main loam-settings-section [role="tree"]');
		await expect.poll(() => tree.textContent()).toContain('Automations');
		expect(await tree.textContent()).not.toContain('Keys');
		expect(await section(page).count()).toBe(0);
		await opened.context.close();
	});
});
