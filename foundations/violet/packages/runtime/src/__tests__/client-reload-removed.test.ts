import { afterEach, describe, expect, it, vi } from 'vitest';
import { VioletRuntime } from '../client.js';

const served = (...ids: string[]) =>
	new Response(
		JSON.stringify({
			success: true,
			data: {
				nodeId: 'brand',
				tokens: ids.map((id) => ({ id, value: 'red', resolvedAt: 'brand' })),
			},
		}),
	);

/** Load a node twice; the second time the service no longer has `color.accent`. */
async function reloaded(use: 'inline' | 'sheet'): Promise<string> {
	const answers = [served('color.page', 'color.accent'), served('color.page')];
	vi.stubGlobal('fetch', async () => answers.shift());
	const runtime = new VioletRuntime({ nodeId: 'brand', cacheEnabled: false });
	const sheet = use === 'sheet' ? runtime.adopt(document) : undefined;
	await runtime.load();
	await runtime.load();
	const style = sheet ? (sheet.cssRules[0] as CSSStyleRule).style : document.documentElement.style;
	return style.getPropertyValue('--color-accent');
}

describe('a token the service no longer has', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		document.adoptedStyleSheets = [];
		document.documentElement.removeAttribute('style');
	});

	it('leaves an adopted sheet on the next load', async () => {
		expect(await reloaded('sheet')).toBe('');
	});

	it('leaves the page on the next load', async () => {
		expect(await reloaded('inline'), 'the removed token still styles the page').toBe('');
	});

	it('restores prior inline values and preserves page edits when tokens disappear', async () => {
		const style = document.documentElement.style;
		style.setProperty('--color-page', 'navy', 'important');
		const answers = [served('color.page', 'color.accent'), served()];
		vi.stubGlobal('fetch', async () => answers.shift());
		const runtime = new VioletRuntime({ nodeId: 'brand', cacheEnabled: false });
		await runtime.load();
		expect(style.getPropertyValue('--color-page')).toBe('red');
		style.setProperty('--color-accent', 'gold');

		await runtime.load();

		expect(style.getPropertyValue('--color-page')).toBe('navy');
		expect(style.getPropertyPriority('--color-page')).toBe('important');
		expect(style.getPropertyValue('--color-accent')).toBe('gold');
	});
});
