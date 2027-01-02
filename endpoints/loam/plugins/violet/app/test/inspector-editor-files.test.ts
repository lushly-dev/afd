import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildInspectorPage, openInspector } from './inspector-page.js';

let browser: Browser;
let script: string;
beforeAll(async () => {
	[script, browser] = await Promise.all([buildInspectorPage(), chromium.launch()]);
}, 60_000);
afterAll(() => browser?.close());

async function withEditor(run: (page: Page) => Promise<void>) {
	const inspector = await openInspector(browser, script, { width: 900 });
	const { page } = inspector;
	try {
		await page.evaluate(() => {
			const view = document.querySelector('token-tree-inspector') as HTMLElement & {
				document: unknown;
				context: unknown;
			};
			view.replaceWith(
				Object.assign(document.createElement('token-tree-editor'), {
					document: view.document,
					context: view.context,
				})
			);
		});
		await page.waitForFunction(() => {
			const editor = document.querySelector('token-tree-editor') as HTMLElement & {
				loading: boolean;
			};
			return editor.loading === false;
		});
		await run(page);
	} finally {
		await inspector.close();
	}
}

const tokenFile = {
	name: 'tokens.json',
	mimeType: 'application/json',
	buffer: Buffer.from('{}'),
};

async function press(page: Page, action: string) {
	const button = page.getByRole('button', { name: `${action} files` });
	if (action === 'Export') return button.click();
	const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
	await picker.setFiles(tokenFile);
}

async function intercept(page: Page, action: string) {
	await page.evaluate((command) => {
		const editor = document.querySelector('token-tree-editor') as HTMLElement & {
			context: { client: { call(name: string, input: unknown): Promise<unknown> } };
		};
		const { client } = editor.context;
		const { call } = client;
		client.call = (name, input) =>
			name === command ? Reflect.get(window, 'pendingFile')() : call(name, input);
	}, `violet-tree-${action.toLowerCase()}`);
}

it.each(['Import', 'Export'])('blocks another %s while the first is pending', async (action) => {
	await withEditor(async (page) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		let calls = 0;
		await page.exposeFunction('pendingFile', async () => {
			calls++;
			await promise;
			return { success: false, error: { message: 'File unavailable' } };
		});
		await intercept(page, action);
		await press(page, action);
		await expect.poll(() => calls).toBe(1);
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		);
		const button = page.getByRole('button', { name: `${action} files` });
		const disabled = await button.isDisabled();
		const other = action === 'Import' ? 'Export files' : 'Import files';
		const otherDisabled = await page.getByRole('button', { name: other }).isDisabled();
		// A second event can reach the handler before the disabled state renders.
		const picker = page.getByLabel('Import token files');
		const pickerDisabled = await picker.isDisabled();
		if (action === 'Import') await picker.setInputFiles(tokenFile);
		else await button.dispatchEvent('click');
		resolve();
		await page.getByText('File unavailable').waitFor();
		expect(calls).toBe(1);
		expect(disabled).toBe(true);
		expect(otherDisabled).toBe(true);
		expect(pickerDisabled).toBe(true);
		expect(await button.isEnabled()).toBe(true);
	});
});

it.each(['Import', 'Export'])('clears earlier success when %s fails', async (action) => {
	await withEditor(async (page) => {
		await press(page, 'Export');
		await page.getByText(/Exported .*file/).waitFor();
		await page.exposeFunction('pendingFile', () => ({
			success: false,
			error: { message: 'File unavailable' },
		}));
		await intercept(page, action);
		await press(page, action);
		await page.getByText('File unavailable').waitFor();
		expect(await page.locator('.status-banner').textContent()).toBe('');
	});
});
