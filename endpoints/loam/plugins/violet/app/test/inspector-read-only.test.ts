/**
 * @fileoverview Tokens the inspector cannot edit yet: what it shows instead of a field that
 * would be refused (#5849).
 */
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildInspectorPage, type InspectorPage, openInspector } from './inspector-page.js';

let browser: Browser;
let script: string;
beforeAll(async () => {
	[script, browser] = await Promise.all([buildInspectorPage(), chromium.launch()]);
}, 60_000);
afterAll(() => browser?.close());

/** What the Value section shows for a token, with what a person could still edit there. */
async function showingValue(
	tokens: Parameters<typeof openInspector>[2] & object,
	use: (inspector: InspectorPage) => Promise<void>
): Promise<void> {
	const inspector = await openInspector(browser, script, tokens);
	try {
		await inspector.select('example#sample');
		await use(inspector);
	} finally {
		await inspector.close();
	}
}

const SHADOW = {
	color: '{color.text.primary}',
	offsetX: '0px',
	offsetY: { value: 4, unit: 'px' },
	blur: '8px',
	spread: 0,
	inset: false,
};

it('shows a shadow stored in parts as read-only and says why', async () => {
	await showingValue(
		{ tokens: [{ token: 'sample', value: SHADOW, type: 'shadow' }] },
		async (view) => {
			const value = view.page.getByRole('region', { name: 'Value' });
			expect(await value.getByRole('term').allInnerTexts()).toEqual([
				'Color',
				'Offset X',
				'Offset Y',
				'Blur',
				'Spread',
				'Inset',
			]);
			expect(await value.getByRole('definition').allInnerTexts()).toEqual([
				'{color.text.primary}',
				'0px',
				'4px',
				'8px',
				'0',
				'false',
			]);
			expect(await value.textContent()).toContain(
				"Read-only here. This shadow is stored in parts, which can't be edited in the inspector yet."
			);
			const lineage = view.page.getByRole('region', { name: 'Lineage' });
			expect(await lineage.textContent()).toContain('Color {color.text.primary}, Offset X 0px');
			expect(await view.page.getByRole('textbox').count()).toBe(0);
			expect(await view.page.getByRole('button', { name: 'Stage change' }).count()).toBe(0);
		}
	);
});

it('lists each layer of a layered shadow', async () => {
	const tokens = [{ token: 'sample', value: [SHADOW, '{shadow.soft}'], type: 'shadow' }];
	tokens.unshift({ token: 'shadow.soft', value: [SHADOW], type: 'shadow' });
	await showingValue({ tokens }, async (view) => {
		const value = view.page.getByRole('region', { name: 'Value' });
		expect(await value.getByRole('heading').allInnerTexts()).toEqual([
			'Value',
			'Layer 1 of 2',
			'Layer 2 of 2',
		]);
		expect((await value.getByRole('term').allInnerTexts()).at(-1)).toBe('Alias');
		expect((await value.getByRole('definition').allInnerTexts()).at(-1)).toBe('{shadow.soft}');
		const lineage = view.page.getByRole('region', { name: 'Lineage' });
		expect(await lineage.textContent()).toContain('Inset false + {shadow.soft}');
		expect(await value.textContent()).toContain('This shadow has 2 layers');
	});
});

it.each([
	['border', { color: '#000000', width: '1px', style: 'solid' }, 'This border is stored in parts'],
	['typography', { fontFamily: 'Inter', fontSize: '16px' }, 'This text style is stored in parts'],
	['transition', { duration: '120ms', delay: '0ms' }, 'This transition is stored in parts'],
	['gradient', [{ color: '#000000', position: 0 }], 'This gradient is stored as color stops'],
	['cubicBezier', [0.2, 0, 0, 1], 'This value is stored as a list'],
	['color', { web: '#000000', ios: 'label' }, 'This token has a value for each platform'],
	['color', { ref: 'color.text.primary' }, 'This token points to another token by reference'],
	[undefined, { gap: '4px' }, 'This value is stored in parts'],
])('gives a %s token its own reason', async (type, value, reason) => {
	await showingValue({ tokens: [{ token: 'sample', value, type }] }, async (view) => {
		const section = await view.page.getByRole('region', { name: 'Value' }).textContent();
		expect(section).toContain(`Read-only here. ${reason}`);
		expect(await view.page.getByRole('textbox').count()).toBe(0);
	});
});

it.each([
	['a shadow stored as CSS text', '0px 4px 8px #00000033'],
	['an alias to a shadow stored in parts', '{shadow.parts}'],
])('keeps the text field for %s', async (_case, value) => {
	const tokens = [
		{ token: 'shadow.parts', value: SHADOW, type: 'shadow' },
		{ token: 'sample', value, type: 'shadow' },
	];
	await showingValue({ tokens }, async (view) => {
		expect(await view.page.getByRole('textbox', { name: 'Token value' }).inputValue()).toBe(value);
		expect(await view.page.getByRole('button', { name: 'Stage change' }).isEnabled()).toBe(true);
	});
});

it('shows a plain list once, as it is stored', async () => {
	const tokens = [{ token: 'sample', value: [0.2, 0, 0, 1], type: 'cubicBezier' }];
	await showingValue({ tokens }, async ({ page }) => {
		const value = page.getByRole('region', { name: 'Value' });
		expect(await value.getByRole('term').allInnerTexts()).toEqual(['Items']);
		const lineage = page.getByRole('region', { name: 'Lineage' });
		await lineage.getByText('0.2, 0, 0, 1', { exact: true }).waitFor();
	});
});

it('still lists the parts of a shadow whose alias does not resolve', async () => {
	const value = { ...SHADOW, color: '{color.gone}' };
	await showingValue({ tokens: [{ token: 'sample', value, type: 'shadow' }] }, async ({ page }) => {
		await page.getByRole('alert').getByText('color.gone').waitFor();
		const section = page.getByRole('region', { name: 'Value' });
		expect((await section.getByRole('definition').allInnerTexts())[0]).toBe('{color.gone}');
		expect(await section.textContent()).toContain('This shadow is stored in parts');
		expect(await page.getByRole('textbox').count()).toBe(0);
	});
});

it('does not show one token’s parts under the next one’s name while it loads', async () => {
	const tokens = [{ token: 'sample', value: SHADOW, type: 'shadow' }];
	await showingValue({ tokens }, async ({ page }) => {
		const shown = await page.evaluate(async () => {
			const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
				context: { client: { call(name: string, input: unknown): Promise<unknown> } };
				selection: string;
				selectionChanged(): void;
			};
			inspector.context.client.call = () => new Promise(() => {});
			inspector.selection = 'example#color.surface.page';
			inspector.selectionChanged();
			await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
			return inspector.shadowRoot?.textContent ?? '';
		});
		expect(shown).toContain('color.surface.page');
		expect(shown).not.toContain('Offset X');
		const stage = page.getByRole('button', { name: 'Stage change' });
		expect(await stage.isDisabled()).toBe(true);
	});
});

/** Select a token whose lineage is read only once `release` is called. */
const selectSlowly = ({ page }: InspectorPage, selection: string) =>
	page.evaluate((next) => {
		const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
			context: { client: { call(name: string, input: unknown): Promise<unknown> } };
			selection: string;
			selectionChanged(): void;
		};
		const { client } = inspector.context;
		const { call } = client;
		const released = new Promise((resolve) => Reflect.set(window, 'release', resolve));
		client.call = async (name, input) => {
			await released;
			return call(name, input);
		};
		inspector.selection = next;
		inspector.selectionChanged();
	}, selection);
const release = ({ page }: InspectorPage) => page.evaluate(() => Reflect.get(window, 'release')());

it('moves focus from the field to the parts that replace it, and back', async () => {
	const tokens = [{ token: 'sample', value: SHADOW, type: 'shadow' }];
	await showingValue({ tokens }, async (view) => {
		const { page, select } = view;
		const role = () =>
			page.evaluate(() => {
				const active = document.querySelector('token-tree-inspector')?.shadowRoot?.activeElement;
				return active?.getAttribute('role') ?? active?.localName;
			});
		await page.getByRole('group', { name: 'Value parts' }).focus();
		await select('example#color.surface.page');
		await expect.poll(role).toBe('violet-text-field');
		await selectSlowly(view, 'example#sample');
		await page.getByRole('textbox', { name: 'Token value' }).focus();
		await release(view);
		await page.getByRole('group', { name: 'Value parts' }).waitFor();
		await expect.poll(role).toBe('group');
	});
});

it('does not show one token’s error over the next one while it loads', async () => {
	const value = { ...SHADOW, color: '{color.gone}' };
	await showingValue({ tokens: [{ token: 'sample', value, type: 'shadow' }] }, async (view) => {
		const alert = view.page.locator('[role=alert]');
		await expect.poll(() => alert.textContent()).toContain('color.gone');
		await selectSlowly(view, 'example#color.surface.page');
		await expect.poll(() => alert.textContent()).toBe('');
	});
});

it('describes the parts with the reason they are read-only', async () => {
	const tokens = [{ token: 'sample', value: SHADOW, type: 'shadow' }];
	await showingValue({ tokens }, async ({ page }) => {
		await expect
			.poll(() =>
				page.evaluate(() => {
					const root = document.querySelector('token-tree-inspector')?.shadowRoot;
					const id = root?.querySelector('[role=group]')?.getAttribute('aria-describedby');
					return id ? root?.getElementById(id)?.textContent : null;
				})
			)
			.toContain('Read-only here.');
	});
});

it('lets a keyboard scroll parts that do not fit', async () => {
	const tokens = [{ token: 'sample', value: [SHADOW, SHADOW], type: 'shadow' }];
	await showingValue({ tokens }, async ({ page }) => {
		await page.setViewportSize({ width: 300, height: 200 });
		await page.addStyleTag({ content: 'html, body { block-size: 100% }' });
		await page.keyboard.press('Tab');
		await page.keyboard.press('End');
		await page.waitForFunction(
			() => (document.querySelector('token-tree-inspector')?.scrollTop ?? 0) > 0
		);
	});
});

it.each([240, 272, 520])('fits a pane %i px wide', async (width) => {
	const long = { ...SHADOW, color: '{color.component.navigation.item.selected.background}' };
	const tokens = [
		{ token: 'color.component.navigation.item.selected.background', value: '#123456' },
		{ token: 'sample', value: long, type: 'shadow' },
	];
	const broken = { ...SHADOW, color: '{color.component.navigation.item.missing.background}' };
	tokens.push({ token: 'broken', value: broken, type: 'shadow' });
	await showingValue({ tokens, width }, async ({ page, select }) => {
		const overflow = () =>
			page.evaluate(() => {
				const inspector = document.querySelector('token-tree-inspector') as HTMLElement;
				return inspector.scrollWidth - inspector.clientWidth;
			});
		expect(await overflow()).toBe(0);
		await select('example#broken');
		await page.getByRole('alert').getByText('missing.background').waitFor();
		expect(await overflow()).toBe(0);
	});
});
