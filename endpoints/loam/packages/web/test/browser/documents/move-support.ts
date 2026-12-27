/** @fileoverview What the suites that move a document by hand share: its dialog, its menus and its toasts (D265). */

import type { Browser, Page } from 'playwright';
import { expect } from 'vitest';
import { focused, kernelCall, openShell, surfacesIdle } from '../harness';

export const POLL = { timeout: 15_000 };

export const call = async <T>(page: Page, name: string, input: object = {}): Promise<T> => {
	const answer = (await kernelCall(page, name, input)) as { success: boolean; data: T };
	expect(answer.success, `${name}: ${JSON.stringify(answer)}`).toBe(true);
	return answer.data;
};
export const placeOf = async (page: Page, document: string) =>
	(await call<{ scope: { project?: string } }>(page, 'document-get', { document })).scope.project;
export const dialog = (page: Page) => page.locator('loam-move-document dialog');
export const field = (page: Page) => dialog(page).locator('input');
export const offered = (page: Page) => dialog(page).locator('violet-option').allTextContents();
/** The project Move would move it to, or none. */
export const chosen = (page: Page) =>
	dialog(page)
		.locator('violet-listbox')
		.evaluate((list) => (list as unknown as { value: string }).value);
export const refusal = (page: Page) => dialog(page).locator('[role="alert"]').textContent();
export const toast = (page: Page, words: string) => page.locator('loam-toast', { hasText: words });
export const undoOf = (page: Page, words: string) =>
	toast(page, words).getByRole('button', { name: 'Undo' });
export const row = (page: Page, document: string) =>
	page.locator(`loam-documents-sidebar loam-tree violet-tree-item[data-id="recent:${document}"]`);
export const tab = (page: Page) =>
	page.locator('loam-editor-group button.tab[aria-selected="true"]');
export const role = (page: Page) => focused(page).then((at) => at.role);

/** Go down the open menu to `Move to a project` and press it, by keyboard alone. */
export async function chooseMove(page: Page) {
	await expect.poll(() => role(page), POLL).toBe('menuitem');
	const at = () => focused(page).then(({ label }) => label);
	for (let step = 0; step < 10 && (await at()) !== 'Move to a project'; step++)
		await page.keyboard.press('ArrowDown');
	expect(await at()).toBe('Move to a project');
	await page.keyboard.press('Enter');
	await expect.poll(() => dialog(page).isVisible(), POLL).toBe(true);
}
export async function moveFrom(page: Page, from: ReturnType<typeof row>) {
	// A row takes no focus until its group shows, a moment after its section opens.
	await expect
		.poll(async () => {
			await from.focus();
			return from.evaluate((element) => element.matches(':focus'));
		}, POLL)
		.toBe(true);
	await page.keyboard.press('Shift+F10');
	await chooseMove(page);
}
/** Ask as a menu does, with the event any may send, and wait for nothing. */
export const ask = (page: Page, moved: string) =>
	page.evaluate((id) => {
		document
			.querySelector('loam-shell')
			?.dispatchEvent(new CustomEvent('loam-move-document', { detail: { document: id } }));
	}, moved);
export async function askShown(page: Page, document: string) {
	await ask(page, document);
	await expect.poll(() => dialog(page).isVisible(), POLL).toBe(true);
}
/** Choose the project named by a press on its row, and move. */
export async function moveTo(page: Page, name: string) {
	await dialog(page).locator('violet-option', { hasText: name }).click();
	await dialog(page).getByRole('button', { name: 'Move' }).click();
}

/** Projects of these names, one archived, and three documents in the first, on its Documents page. */
export async function openAtlas(
	browser: Browser,
	root: string,
	projects: ReadonlyArray<readonly [name: string, customer?: string]> = [
		['Atlas'],
		['Beacon', 'Harbor Ceramics'],
		['Cellar'],
	],
	before?: (page: Page) => Promise<unknown>
) {
	const opened = await openShell(browser, root);
	const { page } = opened;
	page.setDefaultTimeout(POLL.timeout);
	await surfacesIdle(page);
	await before?.(page);
	const ids: Record<string, string> = {};
	for (const [name, customer] of [...projects, ['Old shop'] as const])
		ids[name] = (
			await call<{ id: string }>(page, 'project-create', {
				name,
				...(customer ? { customer } : {}),
			})
		).id;
	await call(page, 'project-archive', { project: 'old-shop' });
	await call(page, 'scope-set', { project: ids[(projects[0] as readonly [string])[0]] });
	for (const title of ['First', 'Second', 'Third'])
		ids[title] = (await call<{ id: string }>(page, 'document-create', { type: 'notes', title })).id;
	await call(page, 'section-open', { section: 'documents' });
	await row(page, ids.Second as string).waitFor();
	return { ...opened, ids };
}

type Held = Window & { held: Record<string, Array<() => void>> };
/**
 * Hold the answers of a person's own calls, as the dialog makes them, until `release`: `before` it runs, or once it has.
 * The calls of the shell and of these tests go on as they were.
 */
export async function holdCalls(page: Page, name: string, when: 'before' | 'after' = 'before') {
	await page.evaluate(
		([command, at]) => {
			const held: Array<() => void> = [];
			const page = window as unknown as Held;
			page.held = { ...page.held, [command]: held };
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { personCall(): (name: string, ...rest: unknown[]) => Promise<unknown> };
			};
			const make = kernel.personCall.bind(kernel);
			kernel.personCall = () => {
				const run = make();
				return async (called, ...rest) => {
					const wait = () => new Promise<void>((resolve) => held.push(resolve));
					if (called === command && at === 'before') await wait();
					const answer = await run(called, ...rest);
					if (called === command && at === 'after') await wait();
					return answer;
				};
			};
		},
		[name, when] as const
	);
	return {
		/** How many wait. */
		waiting: () =>
			page.evaluate((command) => (window as unknown as Held).held[command]?.length ?? 0, name),
		/** Never let the first go. */
		drop: () =>
			page.evaluate((command) => void (window as unknown as Held).held[command]?.shift(), name),
		/** Let the first go, or every one, those to come too. */
		release: (all = false) =>
			page.evaluate(
				([command, every]) => {
					const held = (window as unknown as Held).held[command as string] ?? [];
					if (!every) return held.shift()?.();
					for (const go of held.splice(0)) go();
					held.push = (...going) => {
						for (const go of going) go();
						return 0;
					};
				},
				[name, all] as const
			),
	};
}
type Refusing = Window & { refusing: Record<string, { on: boolean; times: number }> };
/** Answer a person's own `name` with a refusal, whatever the kernel would: at once, or from `start`. */
export async function refuse(page: Page, name: string, code: string, at: 'now' | 'later' = 'now') {
	await page.evaluate(
		([command, why, on]) => {
			const page = window as unknown as Refusing;
			const state = { on, times: 0 };
			page.refusing = { ...page.refusing, [command]: state };
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { personCall(): (name: string, ...rest: unknown[]) => Promise<unknown> };
			};
			const make = kernel.personCall.bind(kernel);
			kernel.personCall = () => {
				const run = make();
				return async (called, ...rest) => {
					if (called !== command || !state.on) return run(called, ...rest);
					state.times++;
					return {
						success: false,
						error: { code: why, message: 'Said no', suggestion: 'Run scope-set' },
					};
				};
			};
		},
		[name, code, at === 'now'] as const
	);
	return {
		start: () =>
			page.evaluate((command) => {
				const state = (window as unknown as Refusing).refusing[command];
				if (state) state.on = true;
			}, name),
		/** How often it was asked. */
		times: () =>
			page.evaluate(
				(command) => (window as unknown as Refusing).refusing[command]?.times ?? 0,
				name
			),
	};
}
export const signIn = async (page: Page, name: string) => {
	await kernelCall(page, 'auth-sign-out');
	await call(page, 'auth-sign-in', {
		method: 'credentials',
		email: `${name}@example.com`,
		password: 'x',
	});
};
