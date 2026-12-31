import { afterEach, describe, expect, it } from 'vitest';
import { VioletRuntime } from '../client.js';
import { ThemeManager } from '../theme.js';

const tokens = (value: string) => ({ tokens: [{ id: 'color.page', value }] });

async function manager() {
	const runtime = new VioletRuntime({ nodeId: 'light', source: tokens('white') });
	await runtime.load();
	const themes = new ThemeManager(runtime, {
		themes: [
			{ nodeId: 'light', name: 'Light', source: tokens('white') },
			{ nodeId: 'dark', name: 'Dark', source: tokens('black') },
		],
		defaultTheme: 'light',
		transitionDuration: 20,
	});
	return { runtime, themes };
}

describe('two toggles', () => {
	afterEach(() => document.documentElement.removeAttribute('style'));

	it('end on the first theme when the second waits for the first', async () => {
		const { runtime, themes } = await manager();
		await themes.toggle('light', 'dark');
		await themes.toggle('light', 'dark');
		expect(runtime.getCurrentNodeId()).toBe('light');
	});

	it('end on the first theme when the second comes during the transition', async () => {
		const { runtime, themes } = await manager();
		await Promise.all([themes.toggle('light', 'dark'), themes.toggle('light', 'dark')]);
		expect(runtime.getCurrentNodeId(), 'the second toggle did nothing').toBe('light');
	});
});
