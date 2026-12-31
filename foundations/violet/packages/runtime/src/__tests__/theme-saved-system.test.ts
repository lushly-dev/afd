import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VioletRuntime } from '../client.js';
import { ThemeManager } from '../theme.js';

const KEY = 'preferred-theme';
const tokens = (value: string) => ({ tokens: [{ id: 'color.page', value }] });

/** A page on a dark system: it loads the light tokens, then follows the system. */
async function shownOnDarkSystem(saved: string | null): Promise<string> {
	if (saved) localStorage.setItem(KEY, saved);
	const runtime = new VioletRuntime({ nodeId: 'light', source: tokens('white') });
	await runtime.load();
	const themes = new ThemeManager(runtime, {
		themes: [
			{ nodeId: 'light', name: 'Light', source: tokens('white') },
			{ nodeId: 'dark', name: 'Dark', source: tokens('black') },
		],
		defaultTheme: 'light',
		storageKey: KEY,
		transitionDuration: 0,
	});
	const stop = themes.useSystemPreference('light', 'dark');
	await new Promise((resolve) => setTimeout(resolve, 20));
	stop();
	return runtime.getCurrentNodeId();
}

describe('following a dark system', () => {
	beforeEach(() => {
		vi.stubGlobal('matchMedia', (query: string) => ({
			matches: query.includes('dark'),
			addEventListener() {},
			removeEventListener() {},
		}));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		localStorage.clear();
		document.documentElement.removeAttribute('style');
	});

	it('shows dark on the first visit', async () => {
		expect(await shownOnDarkSystem(null)).toBe('dark');
	});

	it('shows dark when dark was saved by an earlier visit', async () => {
		expect(await shownOnDarkSystem('dark'), 'the light tokens stay on the page').toBe('dark');
	});
});
