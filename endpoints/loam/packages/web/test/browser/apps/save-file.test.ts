/**
 * A native app's `context.files.save` in a browser (D275): a click gives the person a download of the app's bytes, a
 * slow read included, and a save nobody clicked for gives nothing. The desktop's half is `file_save`'s own tests and
 * Mail's in the desktop suite.
 */
import { cp, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	launchEngine,
	openApp,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';

/** Hello's package, with a main whose button saves a file it reads slowly, and that saves one by itself when told. */
const MODULE = `
import hello from './hello.js';
export default {
	...hello,
	async activate({ registry, files }) {
		registry.define('hello-main', class extends HTMLElement {
			connectedCallback() {
				if (this.shadowRoot) return;
				const button = document.createElement('button');
				button.textContent = 'Save';
				button.addEventListener('click', () => { this.saved = this.save(1500); });
				const title = document.createElement('h1');
				title.textContent = 'Hello';
				this.attachShadow({ mode: 'open' }).append(title, button);
			}
			save(wait) {
				return files.save({
					name: 'price list.csv',
					async read() {
						await new Promise((resolve) => setTimeout(resolve, wait));
						return new TextEncoder().encode('a,b\\r\\n1,2');
					},
				});
			}
		});
		registry.define('hello-sidebar', class extends HTMLElement {});
	},
};
`;

interface Main extends HTMLElement {
	saved?: Promise<unknown>;
	save(wait: number): Promise<unknown>;
}

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	const directory = join(await mkdtemp(join(tmpdir(), 'loam-save-file-')), 'package');
	await cp(await packApp('hello'), directory, { recursive: true });
	await rename(join(directory, 'dist/native.js'), join(directory, 'dist/hello.js'));
	await writeFile(join(directory, 'dist/native.js'), MODULE);
	site = await serveDeployment({
		config: deploymentFile(
			`${deploymentEntry('hello', directory)}\nconfig = { default_name = "friend" }`
		),
	});
	browser = await launchEngine();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe('a file an app gives the person', () => {
	it('is a download of its bytes after a click, and nothing without one', async () => {
		const { context, page } = await openShell(browser, site.origin);
		await openApp(page, 'hello');
		const main = page.locator('hello-main');

		// Playwright's own script counts as a click, so the page is told that there was none.
		const downloads: string[] = [];
		page.on('download', (each) => downloads.push(each.suggestedFilename()));
		const refused = await main.evaluate(async (element) => {
			Object.defineProperty(navigator, 'userActivation', {
				configurable: true,
				value: { isActive: false },
			});
			const answer = await (element as Main).save(0);
			delete (navigator as { userActivation?: unknown }).userActivation;
			return answer;
		});
		expect(refused).toMatchObject({ success: false, error: { code: 'FILE_SAVE_NOT_ASKED' } });
		expect(downloads).toEqual([]);

		const [download] = await Promise.all([
			page.waitForEvent('download'),
			main.getByRole('button', { name: 'Save' }).click(),
		]);
		expect(download.suggestedFilename()).toBe('price list.csv');
		expect(await readFile(await download.path(), 'utf8')).toBe('a,b\r\n1,2');
		expect(await main.evaluate((element) => (element as Main).saved)).toEqual({
			success: true,
			data: { saved: true },
		});
		await context.close();
	});
});
