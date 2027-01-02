/**
 * @fileoverview Edits in the inspector are neither lost nor written over newer values (#5849).
 * Real controls and keys in Chromium, against the app's real commands in a test kernel.
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildInspectorPage, type InspectorPage, openInspector } from './inspector-page.js';

let browser: Browser;
let script: string;
beforeAll(async () => {
	[script, browser] = await Promise.all([buildInspectorPage(), chromium.launch()]);
}, 60_000);
afterAll(() => browser?.close());

const PAGE = 'example#color.surface.page';
const TEXT = 'example#color.text.primary';

const field = (page: Page) => page.getByRole('textbox', { name: 'Token value' });
const button = (page: Page, name: string) => page.getByRole('button', { name });
const pending = (page: Page) => page.getByRole('region', { name: 'Pending changes' });
const status = (page: Page) => page.getByRole('status');

async function using(
	run: (inspector: InspectorPage) => Promise<void>,
	options?: Parameters<typeof openInspector>[2]
): Promise<void> {
	const inspector = await openInspector(browser, script, options);
	try {
		await run(inspector);
	} finally {
		await inspector.close();
	}
}

/** Type a value over the selected token's and stage it. */
async function stage(page: Page, value: string): Promise<void> {
	await field(page).fill(value);
	await button(page, 'Stage change').click();
	await pending(page).getByText(value).waitFor();
}

const stored = async ({ call }: InspectorPage, selection: string): Promise<unknown> => {
	const [node, token] = selection.split('#');
	return (await call<{ value: unknown }>('violet-token-lineage', { node, token })).value;
};

/** Another writer changes a token without this page being told. */
const elsewhere = ({ call }: InspectorPage, selection: string, value: string) => {
	const [node, token] = selection.split('#');
	return call('violet-token-override', { node, token, value });
};

it('does not overwrite a newer value when a second token is staged', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await select(TEXT);
		await stage(page, '#333333');
		// As a person in a hurry: Apply, if it can be pressed.
		if (await button(page, 'Apply').isEnabled()) await button(page, 'Apply').click();
		await page.waitForTimeout(300);
		expect(await stored(inspector, PAGE)).toBe('#222222');

		await pending(page).getByText('This token changed while you were editing.').waitFor();
		expect(await status(page).textContent()).toContain(
			'Staged color.text.primary as #333333. Not ready to apply: color.surface.page changed'
		);
		await pending(page).getByRole('button', { name: 'Load the new value' }).click();
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		await button(page, 'Apply').click();
		await expect.poll(() => stored(inspector, TEXT)).toBe('#333333');
		expect(await stored(inspector, PAGE)).toBe('#222222');
	});
});

it('keeps a draft for each token until it is discarded', async () => {
	await using(async ({ page, select }) => {
		await select(PAGE);
		const original = await field(page).inputValue();
		await field(page).fill('#1111');
		await select(TEXT);
		expect(await field(page).inputValue()).not.toBe('#1111');
		await select(PAGE);
		expect(await field(page).inputValue()).toBe('#1111');
		await button(page, 'Discard edit').click();
		await expect.poll(() => field(page).inputValue()).toBe(original);
		expect(await button(page, 'Discard edit').count()).toBe(0);
		await select(TEXT);
		await select(PAGE);
		expect(await field(page).inputValue()).toBe(original);
	});
});

it('keeps staged changes for each node, in a new inspector too, and previews them again', async () => {
	await using(async (inspector) => {
		const { page, select, reopen } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await select('example/dark#color.text.primary');
		expect(await pending(page).count()).toBe(0);
		// The tree moves on, so the first preview no longer applies.
		await elsewhere(inspector, 'example/dark#color.text.primary', '#eeeeee');
		await reopen();
		await select(PAGE);
		await pending(page).getByText('#111111').waitFor();
		expect(await field(page).inputValue()).toBe('#111111');
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		await button(page, 'Apply').click();
		await expect.poll(() => stored(inspector, PAGE)).toBe('#111111');
	});
});

it('keeps the typed text over a newer value until the person loads it', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await field(page).fill('#1111');
		await elsewhere(inspector, PAGE, '#222222');
		await changed();
		await page.getByText('This token changed while you were editing.').waitFor();
		expect(await status(page).textContent()).toContain('color.surface.page changed while');
		expect(await field(page).inputValue()).toBe('#1111');
		expect(await button(page, 'Stage change').isDisabled()).toBe(true);
		await button(page, 'Load the new value').focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => field(page).inputValue()).toBe('#222222');
		await expect.poll(() => focused(page)).toBe('Token value');
	});
});

it('keeps newer text typed after staging when the staged change is applied', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await field(page).fill('#444444');
		await button(page, 'Apply').click();
		await expect.poll(() => status(page).textContent()).toContain('Applied 1 change');
		expect(await stored(inspector, PAGE)).toBe('#111111');
		expect(await field(page).inputValue()).toBe('#444444');
		expect(await page.getByText('This token changed while').count()).toBe(0);
		await stage(page, '#444444');
	});
});

it('does not take its own write for someone else’s', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await inspector.notifyOnWrite();
		await select(PAGE);
		await stage(page, '#111111');
		const said = await statusLog(page);
		await button(page, 'Apply').click();
		await expect.poll(() => status(page).textContent()).toContain('Applied 1 change');
		expect((await said()).filter((text) => text.includes('changed while'))).toEqual([]);
		expect(await field(page).inputValue()).toBe('#111111');
	});
});

it('stages both tokens when the second is staged before the first preview returns', async () => {
	await using(async ({ page, select, hold }) => {
		await select(PAGE);
		const release = await hold('violet-change-preview');
		await field(page).fill('#111111');
		await button(page, 'Stage change').click();
		await select(TEXT);
		await field(page).fill('#333333');
		await button(page, 'Stage change').click();
		await release();
		await pending(page).getByText('#333333').waitFor();
		expect(await pending(page).getByRole('listitem').count()).toBe(2);
	});
});

/** The name of the control or heading that has focus, through shadow roots. */
const focused = (page: Page): Promise<string> =>
	page.evaluate(() => {
		let active = document.activeElement;
		let name = '';
		while (active) {
			name = active.getAttribute('label') ?? active.textContent?.trim() ?? '';
			if (name) break;
			active = active.shadowRoot?.activeElement ?? null;
		}
		return name;
	});

/** Everything the status line says from now on. */
async function statusLog(page: Page): Promise<() => Promise<string[]>> {
	await page.evaluate(() => {
		const line = document
			.querySelector('token-tree-inspector')
			?.shadowRoot?.querySelector('[role=status]') as HTMLElement;
		const log: string[] = [];
		Reflect.set(window, 'statusLog', log);
		new MutationObserver(() => log.push(line.textContent ?? '')).observe(line, {
			childList: true,
			characterData: true,
			subtree: true,
		});
	});
	return () => page.evaluate(() => Reflect.get(window, 'statusLog') as string[]);
}

it.each(['Apply', 'Cancel'])(
	'moves focus to the token heading after %s by keyboard',
	async (name) => {
		await using(async ({ page, select }) => {
			await select(PAGE);
			await stage(page, '#111111');
			await button(page, name).focus();
			await page.keyboard.press('Enter');
			await pending(page).waitFor({ state: 'detached' });
			await expect.poll(() => focused(page)).toBe('color.surface.page');
			expect(await status(page).count()).toBe(1);
			expect(await status(page).textContent()).toContain(
				name === 'Apply' ? 'Applied 1 change.' : 'Canceled 1 staged change.'
			);
		});
	}
);

it('announces a staged change in the one status line', async () => {
	await using(async ({ page, select }) => {
		await select(PAGE);
		expect(await status(page).count()).toBe(1);
		await stage(page, '#111111');
		expect(await status(page).count()).toBe(1);
		expect(await status(page).textContent()).toContain('Staged color.surface.page as #111111.');
		await stage(page, '#222222');
		await expect.poll(() => status(page).textContent()).toContain('page as #222222.');
	});
});

/** By attribute: an empty alert is hidden, so it has no role to find it by. */
const alert = (page: Page) => page.locator('[role=alert]');
const press = (page: Page, name: string) => button(page, name).click();
const applied = (page: Page) => expect.poll(() => status(page).textContent()).toContain('Applied');

it('does not apply an edit that was put back before its preview returned', async () => {
	await using(async (inspector) => {
		const { page, select, hold } = inspector;
		await select(TEXT);
		await stage(page, '#333333');
		await select(PAGE);
		const original = await field(page).inputValue();
		const release = await hold('violet-change-preview');
		await field(page).fill('#222222');
		await press(page, 'Stage change');
		await field(page).fill(original);
		await release();
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		expect(await pending(page).getByRole('listitem').count()).toBe(1);
		await press(page, 'Apply');
		await applied(page);
		expect(await stored(inspector, TEXT)).toBe('#333333');
		expect(await stored(inspector, PAGE)).toBe(original);
	});
});

it('keeps the newest staged value when a closed inspector was still previewing', async () => {
	await using(async ({ page, select, hold, reopen }) => {
		await select(PAGE);
		const release = await hold('violet-change-preview');
		await field(page).fill('#333333');
		await press(page, 'Stage change');
		await reopen();
		await select(PAGE);
		await field(page).fill('#444444');
		await press(page, 'Stage change');
		await release();
		await pending(page).getByText('#444444').waitFor();
		await reopen();
		await select(PAGE);
		await pending(page).getByText('#444444').waitFor();
		expect(await pending(page).getByText('#333333').count()).toBe(0);
	});
});

it('keeps text typed after Discard edit', async () => {
	await using(async ({ page, select, hold }) => {
		await select(PAGE);
		await stage(page, '#333333');
		const release = await hold('violet-change-preview');
		await field(page).fill('#444444');
		await press(page, 'Stage change');
		await press(page, 'Discard edit');
		await expect.poll(() => field(page).inputValue()).toBe('#333333');
		await field(page).fill('#555555');
		await release();
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		expect(await field(page).inputValue()).toBe('#555555');
		await pending(page).getByText('#333333').waitFor();
	});
});

it('cannot apply the earlier value while a newer one is being staged', async () => {
	await using(async (inspector) => {
		const { page, select, hold } = inspector;
		await select(PAGE);
		await stage(page, '#333333');
		const release = await hold('violet-change-preview');
		await field(page).fill('#555555');
		await press(page, 'Stage change');
		await expect.poll(() => button(page, 'Apply').isDisabled()).toBe(true);
		await release();
		await pending(page).getByText('#555555').waitFor();
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		await press(page, 'Apply');
		await applied(page);
		expect(await stored(inspector, PAGE)).toBe('#555555');
	});
});

it('cannot apply once returning to a staged token shows that it moved', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#333333');
		await select(TEXT);
		await elsewhere(inspector, PAGE, '#222222');
		await select(PAGE);
		await page.getByText('This token changed while you were editing.').waitFor();
		expect(await button(page, 'Apply').isDisabled()).toBe(true);
	});
});

it('refuses a bad value even while another token is in conflict', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, PAGE, '#aaaaaa');
		await select(TEXT);
		await stage(page, '#222222');
		await field(page).fill('this is a bad color');
		await press(page, 'Stage change');
		await expect.poll(() => alert(page).textContent()).not.toBe('');
		await pending(page).getByText('#222222').waitFor();
		expect(await pending(page).getByText('this is a bad color').count()).toBe(0);
	});
});

it('moves focus to the way out when a conflict takes the button that had it', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await field(page).fill('#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await button(page, 'Stage change').focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('Load the new value');
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('Token value');

		await field(page).fill('#333333');
		await button(page, 'Discard edit').focus();
		await elsewhere(inspector, PAGE, '#444444');
		await changed();
		await expect.poll(() => focused(page)).toBe('Load the new value');
	});
});

it.each(['Stage change', 'Apply', 'Cancel'])(
	'leaves focus on %s when something else in the tree changes',
	async (name) => {
		await using(async (inspector) => {
			const { page, select, changed } = inspector;
			await select(PAGE);
			await stage(page, '#111111');
			const release = await inspector.hold('violet-token-lineage');
			await button(page, name).focus();
			await elsewhere(inspector, TEXT, '#222222');
			await changed();
			// Both while the value is read again and after the preview that follows.
			for (const step of [() => page.waitForTimeout(0), release]) {
				await step();
				await page.waitForTimeout(300);
				expect(await focused(page)).toBe(name);
				expect(await button(page, name).isEnabled()).toBe(true);
			}
		});
	}
);

it('names every token that moved in one announcement', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await select(TEXT);
		await stage(page, '#222222');
		await elsewhere(inspector, PAGE, '#333333');
		await elsewhere(inspector, TEXT, '#444444');
		const said = await statusLog(page);
		await changed();
		await expect.poll(said).toHaveLength(1);
		const [news] = await said();
		expect(news).toContain('color.surface.page');
		expect(news).toContain('color.text.primary');
	});
});

it('keeps saying why the staged changes cannot be applied until they are canceled', async () => {
	await using(
		async (inspector) => {
			const { page, select, call, changed } = inspector;
			await select('example#color.extra');
			await stage(page, '#111111');
			await call('violet-token-reset', { node: 'example', token: 'color.extra' });
			await changed();
			await expect.poll(() => alert(page).textContent()).toContain('color.extra');
			await select(PAGE);
			expect(await alert(page).textContent()).toContain('color.extra');
			await press(page, 'Cancel');
			await expect.poll(() => alert(page).textContent()).toBe('');
		},
		{ tokens: [{ token: 'color.extra', value: '#000000' }] }
	);
});

it('says what to do in the inspector when the tree changed before Apply', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, TEXT, '#222222');
		await press(page, 'Apply');
		await expect
			.poll(() => alert(page).textContent())
			.toBe('The tree changed. Check the new summary, then apply again.');
		await expect.poll(() => button(page, 'Apply').isEnabled()).toBe(true);
		await press(page, 'Apply');
		await applied(page);
		expect(await alert(page).textContent()).toBe('');
		expect(await stored(inspector, PAGE)).toBe('#111111');
	});
});

it('reports an apply that failed after the person moved to another node', async () => {
	await using(async (inspector) => {
		const { page, select, hold } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, TEXT, '#222222');
		const release = await hold('violet-change-apply');
		await press(page, 'Apply');
		await select('example/dark#color.text.primary');
		await release();
		await expect
			.poll(() => alert(page).textContent())
			.toContain('Nothing was applied to example. The tree changed.');
	});
});

it('says which token it loaded when that is not the selected one', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await select(TEXT);
		await stage(page, '#222222');
		await elsewhere(inspector, PAGE, '#333333');
		await changed();
		await pending(page).getByRole('button', { name: 'Load the new value' }).focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => status(page).textContent())
			.toContain('Loaded the new value of color.surface.page. Your edit was removed.');
		await expect.poll(() => focused(page)).toBe('Pending changes (1)');
	});
});

it('previews once more, not once for each, after a burst of changes', async () => {
	await using(async ({ page, select }) => {
		await select(PAGE);
		await stage(page, '#111111');
		const previews = await page.evaluate(async () => {
			const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
				context: { client: { call(name: string, input: unknown): Promise<unknown> } };
				documentChanged(change: unknown): void;
			};
			const { client } = inspector.context;
			const { call } = client;
			let count = 0;
			client.call = (name, input) => {
				if (name === 'violet-change-preview') count++;
				return call(name, input);
			};
			for (let i = 0; i < 50; i++) inspector.documentChanged({});
			await new Promise((resolve) => setTimeout(resolve, 500));
			return count;
		});
		expect(previews).toBe(1);
	});
});

it.each([216, 300])('fits a long token name in a pane %i px wide', async (width) => {
	const token = 'color.component.navigation.item.selected.background';
	await using(
		async (inspector) => {
			const { page, select, changed } = inspector;
			const overflow = () =>
				page.evaluate(() => {
					const pane = document.querySelector('token-tree-inspector') as HTMLElement;
					return pane.scrollWidth - pane.clientWidth;
				});
			await select(`example#${token}`);
			await stage(page, '#111111');
			expect(await overflow()).toBe(0);
			await select(PAGE);
			await elsewhere(inspector, `example#${token}`, '#222222');
			await changed();
			await pending(page).getByText('This token changed while').waitFor();
			expect(await overflow()).toBe(0);
			await press(page, 'Load the new value');
			await expect.poll(() => status(page).textContent()).toContain('Loaded the new value');
			expect(await overflow()).toBe(0);
		},
		{ width, tokens: [{ token, value: '#000000' }] }
	);
});

it.each(['#ffffff', '#333333'])(
	'keeps %s typed while an apply reads the tree again',
	async (text) => {
		await using(async ({ page, select, hold }) => {
			await select(PAGE);
			await stage(page, '#111111');
			const release = await hold('violet-token-lineage');
			await press(page, 'Apply');
			await pending(page).waitFor({ state: 'detached' });
			await field(page).fill(text);
			await release();
			await page.getByRole('region', { name: 'Lineage' }).getByText('#111111').waitFor();
			await applied(page);
			expect(await field(page).inputValue()).toBe(text);
			expect(await status(page).textContent()).toBe('Applied 1 change.');
			await expect.poll(() => button(page, 'Discard edit').count()).toBe(1);
		});
	}
);

it('does not apply under a summary the person has not seen', async () => {
	await using(async (inspector) => {
		const { page, select, hold, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, 'example/dark#color.text.primary', '#eeeeee');
		const release = await hold('violet-change-preview');
		await changed();
		await press(page, 'Apply');
		await release();
		await expect.poll(() => alert(page).textContent()).toContain('The tree changed.');
		expect(await stored(inspector, PAGE)).toBe('#ffffff');
	});
});

it('keeps a draft whatever a closed inspector was still reading', async () => {
	await using(async (inspector) => {
		const { page, select, hold, reopen } = inspector;
		await select(PAGE);
		const release = await hold('violet-token-lineage');
		await page.evaluate(() => {
			const old = document.querySelector('token-tree-inspector') as HTMLElement & {
				context: { client: { call(name: string, input: unknown): Promise<unknown> } };
				loadLineage(): Promise<void>;
			};
			// Read now, answer late.
			const { client } = old.context;
			const held = client.call;
			client.call = async (name, input) => {
				const now = await (Reflect.get(window, 'callApp') as typeof held)(name, input);
				await held(name, input);
				return now;
			};
			void old.loadLineage();
		});
		await elsewhere(inspector, PAGE, '#222222');
		await reopen();
		await select(PAGE);
		await field(page).fill('#ffffff');
		await release();
		await select(TEXT);
		await select(PAGE);
		expect(await field(page).inputValue()).toBe('#ffffff');
		expect(await page.getByText('This token changed while').count()).toBe(0);
	});
});

it('keeps a conflict until it is resolved, even when the values come to match', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await field(page).fill('#333333');
		await elsewhere(inspector, PAGE, '#222222');
		await changed();
		await page.getByText('This token changed while').waitFor();
		await elsewhere(inspector, PAGE, '#333333');
		await changed();
		await page.waitForTimeout(200);
		expect(await button(page, 'Load the new value').count()).toBe(1);
	});
});

it('moves focus from a button reached while the preview that disables it was running', async () => {
	await using(async (inspector) => {
		const { page, select, hold, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await select(TEXT);
		await elsewhere(inspector, PAGE, '#222222');
		const release = await hold('violet-change-preview');
		await changed();
		await button(page, 'Apply').focus();
		await release();
		await expect.poll(() => focused(page)).toBe('Load the new value');
	});
});

it('offers the new value when it is an alias that does not resolve', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await field(page).fill('#111111');
		await elsewhere(inspector, PAGE, '{color.gone}');
		await changed();
		await page.getByText('This token changed while').waitFor();
		expect(await field(page).inputValue()).toBe('#111111');
		expect(await button(page, 'Discard edit').count()).toBe(0);
		await press(page, 'Load the new value');
		await expect.poll(() => field(page).inputValue()).toBe('{color.gone}');
	});
});

it('announces a conflict found while staging a value that is refused', async () => {
	await using(async (inspector) => {
		const { page, select } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await select(TEXT);
		await field(page).fill('this is a bad color');
		await press(page, 'Stage change');
		await expect
			.poll(() => status(page).textContent())
			.toContain('color.surface.page changed while you were editing.');
		expect(await alert(page).textContent()).not.toBe('');
	});
});

it('names the token a late refusal is about', async () => {
	await using(async ({ page, select, hold }) => {
		await select(PAGE);
		const release = await hold('violet-change-preview');
		await field(page).fill('this is a bad color');
		await press(page, 'Stage change');
		await select(TEXT);
		await release();
		await expect
			.poll(() => alert(page).textContent())
			.toContain('color.surface.page was not staged.');
	});
});

it('names the node a late result is about', async () => {
	await using(async ({ page, select, hold }) => {
		await select(PAGE);
		await stage(page, '#111111');
		const release = await hold('violet-change-apply');
		await press(page, 'Apply');
		await select('example/dark#color.text.primary');
		await release();
		await expect.poll(() => status(page).textContent()).toBe('Applied 1 change on example.');
	});
});

it.each(['Apply', 'Cancel'])(
	'says the result of %s before the tree is read again',
	async (name) => {
		await using(async ({ page, select, hold }) => {
			await select(PAGE);
			await stage(page, '#111111');
			const release = await hold('violet-token-lineage');
			await press(page, name);
			await expect
				.poll(() => status(page).textContent())
				.toBe(name === 'Apply' ? 'Applied 1 change.' : 'Canceled 1 staged change.');
			await release();
		});
	}
);

it.each(['#ffffff', '#333333'])(
	'keeps %s typed in an inspector opened while another was applying',
	async (text) => {
		await using(async (inspector) => {
			const { page, select, hold, reopen } = inspector;
			await select(PAGE);
			await stage(page, '#111111');
			const finish = await hold('violet-change-apply');
			await press(page, 'Apply');
			await reopen();
			await select(PAGE);
			const release = await hold('violet-token-lineage');
			await finish();
			await pending(page).waitFor({ state: 'detached' });
			await field(page).fill(text);
			await release();
			await page.waitForTimeout(300);
			expect(await field(page).inputValue()).toBe(text);
			expect(await page.getByText('This token changed while').count()).toBe(0);
		});
	}
);

it('does not take a press meant for the summary that is just being replaced', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await inspector.call('violet-token-reset', {
			node: 'example/dark',
			token: 'color.surface.page',
		});
		const pressed = page.evaluate(async () => {
			const view = document.querySelector('token-tree-inspector') as HTMLElement & {
				previewSummary: { changed: number };
				applyPending(): Promise<void>;
			};
			const before = view.previewSummary.changed;
			const turn = () =>
				new Promise((resolve) => {
					const { port1, port2 } = new MessageChannel();
					port1.onmessage = resolve;
					port2.postMessage(0);
				});
			while (view.previewSummary?.changed === before) await turn();
			await view.applyPending();
		});
		await changed();
		await pressed;
		expect(await stored(inspector, PAGE)).toBe('#ffffff');
		await expect.poll(() => alert(page).textContent()).toContain('The tree changed.');
		await press(page, 'Apply');
		await applied(page);
		expect(await stored(inspector, PAGE)).toBe('#111111');
	});
});

it('stays with the pending changes after loading one of two values that moved', async () => {
	await using(async (inspector) => {
		const { page, select, changed } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await select(TEXT);
		await stage(page, '#222222');
		await elsewhere(inspector, PAGE, '#333333');
		await elsewhere(inspector, TEXT, '#444444');
		await changed();
		await pending(page).getByRole('button', { name: 'Load the new value' }).focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('Pending changes (1)');
	});
});

it('reads a node again when an apply to the one it inherits from is done', async () => {
	await using(async (inspector) => {
		const { page, select, hold, notifyOnWrite } = inspector;
		await notifyOnWrite();
		await select(PAGE);
		await stage(page, '#111111');
		const release = await hold('violet-change-apply');
		await press(page, 'Apply');
		await select('example/light#color.surface.page');
		expect(await field(page).inputValue()).toBe('#ffffff');
		await release();
		await expect.poll(() => field(page).inputValue()).toBe('#111111');
		await stage(page, '#333333');
		expect(await page.getByText('This token changed while').count()).toBe(0);
	});
});

it.each(['draft', 'staged edit', 'pending row'])(
	'keeps the %s when loading a removed token fails, then lets the person retry',
	async (kind) => {
		await using(
			async (inspector) => {
				const { page, select, changed, call } = inspector;
				const target = { node: 'example', token: 'color.extra' };
				await select('example#color.extra');
				if (kind === 'draft') await field(page).fill('#111111');
				else await stage(page, '#111111');
				if (kind === 'pending row') await select(TEXT);
				const before = await field(page).inputValue();
				await elsewhere(inspector, 'example#color.extra', '#222222');
				await changed();
				await button(page, 'Load the new value').waitFor();
				await call('violet-token-reset', target);
				const said = await statusLog(page);
				await press(page, 'Load the new value');
				await expect.poll(() => alert(page).textContent()).not.toBe('');
				expect.soft(await field(page).inputValue()).toBe(before);
				expect.soft((await said()).join(' ')).not.toContain('Loaded');
				if (kind === 'draft') {
					expect(await button(page, 'Discard edit').isEnabled()).toBe(true);
					await select(TEXT);
					await select('example#color.extra');
					expect(await field(page).inputValue()).toBe(before);
					expect(await button(page, 'Discard edit').count()).toBe(1);
				} else {
					expect(await pending(page).getByText('#111111').count()).toBe(1);
					expect(await button(page, 'Apply').isDisabled()).toBe(true);
				}
				expect(await button(page, 'Load the new value').count()).toBe(1);
				await call('violet-token-add', { ...target, value: '#333333' });
				await press(page, 'Load the new value');
				await expect.poll(() => status(page).textContent()).toContain('Loaded');
				expect(await alert(page).textContent()).toBe('');
				expect(await pending(page).count()).toBe(0);
				if (kind === 'pending row') {
					expect(await field(page).inputValue()).toBe(before);
					await select('example#color.extra');
				}
				expect(await field(page).inputValue()).toBe('#333333');
				expect(await button(page, 'Load the new value').count()).toBe(0);
			},
			{ tokens: [{ token: 'color.extra', value: '#000000' }] }
		);
	}
);

it('keeps the edit when selection changes while loading a conflict', async () => {
	await using(async (inspector) => {
		const { page, select, changed, hold } = inspector;
		await select(PAGE);
		await field(page).fill('#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await changed();
		await button(page, 'Load the new value').waitFor();
		const release = await hold('violet-token-lineage');
		await press(page, 'Load the new value');
		await select(TEXT);
		await field(page).fill('#444444');
		await release();
		await select(PAGE);
		expect(await field(page).inputValue()).toBe('#111111');
		await select(TEXT);
		expect(await field(page).inputValue()).toBe('#444444');
	});
});

it('finishes reading the selected token while loading a different pending change', async () => {
	await using(async (inspector) => {
		const { page, select, changed, hold } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await changed();
		await button(page, 'Load the new value').waitFor();
		const release = await hold('violet-token-lineage');
		await page.evaluate((selection) => {
			Object.assign(document.querySelector('token-tree-inspector') as HTMLElement, { selection });
		}, TEXT);
		await pending(page).getByRole('button', { name: 'Load the new value' }).click();
		await pending(page).waitFor({ state: 'detached' });
		await release();
		await expect.poll(() => field(page).inputValue()).toBe(await stored(inspector, TEXT));
	});
});

it('keeps newer text typed while loading a conflict on the same token', async () => {
	await using(async (inspector) => {
		const { page, select, changed, hold } = inspector;
		await select(PAGE);
		await field(page).fill('#111111');
		await elsewhere(inspector, PAGE, '#222222');
		await changed();
		await button(page, 'Load the new value').waitFor();
		const release = await hold('violet-token-lineage');
		await page.evaluate(() => {
			const view = document.querySelector('token-tree-inspector') as HTMLElement & {
				loadNewValue(token: string): Promise<void>;
			};
			Reflect.set(window, 'loaded', view.loadNewValue('color.surface.page'));
		});
		await field(page).fill('#555555', { timeout: 5000 });
		await release();
		await page.evaluate(() => Reflect.get(window, 'loaded'));
		expect(await field(page).inputValue()).toBe('#555555');
		expect(await button(page, 'Load the new value').count()).toBe(1);
		expect(await status(page).textContent()).not.toContain('Loaded');
	});
});

it('honors a load queued behind a refresh of the same conflict', async () => {
	await using(async (inspector) => {
		const { page, select, changed, hold } = inspector;
		await select(PAGE);
		await stage(page, '#111111');
		await elsewhere(inspector, PAGE, '#222222');
		const release = await hold('violet-change-preview');
		await changed();
		await button(page, 'Load the new value').waitFor();
		await changed();
		await press(page, 'Load the new value');
		await release();
		await expect.poll(() => field(page).inputValue()).toBe('#222222');
	});
});

it.each(['Cancel', 'Apply'])('ignores %s after Cancel queued behind a preview', async (next) => {
	await using(async ({ page, select, changed, hold }) => {
		await select(PAGE);
		await stage(page, '#111111');
		const release = await hold('violet-change-preview');
		await changed();
		// Await both handlers so a transient correct announcement cannot pass the test.
		await page.evaluate((second) => {
			const view = document.querySelector('token-tree-inspector') as HTMLElement & {
				cancelPending(): Promise<void>;
				applyPending(): Promise<void>;
			};
			Reflect.set(
				window,
				'finished',
				Promise.all([
					view.cancelPending(),
					second === 'Cancel' ? view.cancelPending() : view.applyPending(),
				])
			);
		}, next);
		await release();
		await page.evaluate(() => Reflect.get(window, 'finished'));
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		);
		await expect.poll(() => status(page).textContent()).toBe('Canceled 1 staged change.');
		expect(await page.locator('.error-banner').textContent()).toBe('');
	});
});
