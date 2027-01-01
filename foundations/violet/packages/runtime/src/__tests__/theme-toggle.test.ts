import { afterEach, describe, expect, it, vi } from 'vitest';
import { VioletRuntime } from '../client.js';
import { ThemeManager } from '../theme.js';

const tokens = (value: string) => ({ tokens: [{ id: 'color.page', value }] });

async function manager(http = false) {
	const runtime = new VioletRuntime(
		http
			? { nodeId: 'light', apiUrl: 'https://themes.example', cacheEnabled: false }
			: { nodeId: 'light', source: tokens('white') },
	);
	await runtime.load();
	const themes = new ThemeManager(runtime, {
		themes: [
			{ nodeId: 'light', name: 'Light', source: http ? undefined : tokens('white') },
			{ nodeId: 'dark', name: 'Dark', source: http ? undefined : tokens('black') },
			{ nodeId: 'missing', name: 'Missing source' },
		],
		defaultTheme: 'light',
		storageKey: 'theme-toggle',
		transitionDuration: 20,
	});
	return { runtime, themes };
}

describe('two toggles', () => {
	it('end on the first theme when the second waits for the first', async () => {
		const { runtime, themes } = await manager();
		await themes.toggle('light', 'dark');
		await themes.toggle('light', 'dark');
		expect(runtime.getCurrentNodeId()).toBe('light');
	});

	it('end on the first theme when the second comes during the transition', async () => {
		const { runtime, themes } = await manager();
		const changes: string[] = [];
		themes.onChange(({ nodeId }) => changes.push(nodeId));
		await Promise.all([themes.toggle('light', 'dark'), themes.toggle('light', 'dark')]);
		expect(runtime.getCurrentNodeId(), 'the second toggle did nothing').toBe('light');
		expect(changes).toEqual(['light']);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.documentElement.removeAttribute('style');
	localStorage.removeItem('theme-toggle');
});

it.each(['apply', 'switch'] as const)(
	'a refused %s leaves the pending switch in effect',
	async (method) => {
		const { runtime, themes } = await manager();
		await themes.apply('light');
		const changes: string[] = [];
		themes.onChange(({ nodeId }) => changes.push(nodeId));
		const state = () => ({
			page: document.documentElement.style.getPropertyValue('--color-page'),
			runtime: runtime.getCurrentNodeId(),
			current: themes.getCurrentTheme()?.nodeId,
			saved: themes.getSavedTheme(),
			changes,
		});

		const dark = themes.switch('dark');
		await expect(themes[method]('missing')).rejects.toThrow(/needs a source/);
		await dark;
		expect.soft(state()).toEqual({
			page: 'black',
			runtime: 'dark',
			current: 'dark',
			saved: 'dark',
			changes: ['dark'],
		});

		await themes.switch('light');
		expect(state()).toEqual({
			page: 'white',
			runtime: 'light',
			current: 'light',
			saved: 'light',
			changes: ['dark', 'light'],
		});
	},
);

it('reapplies the selected theme when the runtime has moved to another node', async () => {
	const { runtime, themes } = await manager();
	await themes.apply('light');
	await runtime.switchNode('dark', tokens('black'));
	await themes.switch('light');
	expect(runtime.getCurrentNodeId()).toBe('light');
});

it.each(['preloaded', 'HTTP'])(
	'apply wins over a pending switch with %s tokens',
	async (source) => {
		if (source === 'HTTP') {
			vi.stubGlobal('fetch', async (url: string) => {
				const data = tokens(url.endsWith('/light/tokens') ? 'white' : 'black');
				return Response.json({ success: true, data });
			});
		}
		const { runtime, themes } = await manager(source === 'HTTP');
		await themes.apply('light');
		const changes: string[] = [];
		themes.onChange(({ nodeId }) => changes.push(nodeId));
		// A named switch emits theme:change even when HTTP timing keeps Light current.
		const switches: string[] = [];
		runtime.on('theme:change', ({ nodeId }) => switches.push(nodeId));

		await Promise.all([themes.switch('dark'), themes.apply('light')]);

		expect.soft(document.documentElement.style.getPropertyValue('--color-page')).toBe('white');
		expect.soft(runtime.getCurrentNodeId()).toBe('light');
		expect.soft(themes.getCurrentTheme()?.nodeId).toBe('light');
		expect.soft(themes.getSavedTheme()).toBe('light');
		expect(changes).toEqual(['light']);
		expect(switches.at(-1)).toBe('light');
	},
);
