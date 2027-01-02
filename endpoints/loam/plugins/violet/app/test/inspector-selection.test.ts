/**
 * @fileoverview Editor and inspector stay in sync when the selected node or token is deleted (#6764).
 * Real elements in Chromium against the app's real commands in a test kernel.
 */
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildInspectorPage } from './inspector-page.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser;
let script: string;

beforeAll(async () => {
	[script, browser] = await Promise.all([buildInspectorPage(), chromium.launch()]);
}, 60_000);
afterAll(() => browser?.close());

interface EditorInspectorSession {
	page: Page;
	call: <T = unknown>(name: string, input: Record<string, unknown>) => Promise<T>;
	/** Notify both elements the tree changed, as Loam's shell does after another writer's change. */
	changed: () => Promise<void>;
	/** Selection events dispatched by `token-tree-editor` (`loam-editor-selection`). */
	selectionEvents: () => Promise<unknown[]>;
	/** Hold the editor's next call to `name` until the returned function is called. */
	holdEditorCall: (name: string) => Promise<() => Promise<void>>;
	/** Replace the editor with a fresh element on the same document, as closing and reopening its tab does. */
	reopenEditor: () => Promise<void>;
	/** Wait until the editor finishes its current load. */
	waitEditorIdle: () => Promise<void>;
	state: () => Promise<{
		editorNode: string;
		editorToken: string | null;
		inspectorNode: string;
		inspectorToken: string;
		inspectorAlert: string;
		inspectorHeading: string;
	}>;
	close: () => Promise<void>;
}

async function openEditorAndInspector(
	options: {
		template?: 'blank' | 'example';
		tokens?: Array<{ node: string; token: string; value: unknown; type?: string }>;
	} = {}
): Promise<EditorInspectorSession> {
	const { kernel } = await createAppTestKernel({
		scope: { project: 'atlas' },
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/native.js'),
	});
	const created = await kernel.call<{ id: string }>('document-create', {
		type: 'violet-tree',
		template: options.template ?? 'example',
		title: 'Tree',
	});
	const docId = created.data?.id as string;
	const call = async <T>(name: string, input: Record<string, unknown>): Promise<T> => {
		const result = await kernel.call<T>(name, { document: docId, ...input });
		expect(result.success, JSON.stringify(result.error)).toBe(true);
		return result.data as T;
	};
	for (const { node, token, value, type } of options.tokens ?? []) {
		await call('violet-token-add', {
			node,
			token,
			value,
			...(type ? { metadata: { type } } : {}),
		});
	}

	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	await page.exposeFunction('callApp', (name: string, input: unknown) =>
		kernel.call(name, input as Record<string, unknown>)
	);
	await page.addScriptTag({ content: script, type: 'module' });
	await page.evaluate(async (id) => {
		await Promise.all([
			customElements.whenDefined('token-tree-editor'),
			customElements.whenDefined('token-tree-inspector'),
		]);
		const events: unknown[] = [];
		Reflect.set(window, 'selectionEvents', events);
		document.body.addEventListener('loam-editor-selection', (event) => {
			events.push((event as CustomEvent).detail ?? null);
		});
		const context = { client: { call: Reflect.get(window, 'callApp') } };
		const editor = Object.assign(document.createElement('token-tree-editor'), {
			context,
			document: { id, title: 'Tree' },
		});
		const inspector = Object.assign(document.createElement('token-tree-inspector'), {
			context,
			document: { id, title: 'Tree' },
		});
		document.body.replaceChildren(editor, inspector);
	}, docId);

	const changed = () =>
		page.evaluate(() => {
			const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
				documentChanged(change: unknown): void;
			};
			const editor = document.querySelector('token-tree-editor') as HTMLElement & {
				documentChanged(change: unknown): void;
			};
			inspector.documentChanged({});
			editor.documentChanged({});
		});

	const selectionEvents = () =>
		page.evaluate(() => [...(Reflect.get(window, 'selectionEvents') as unknown[])]);

	const state = () =>
		page.evaluate(() => {
			const editor = document.querySelector('token-tree-editor') as HTMLElement & {
				selectedNode: string;
				selectedToken: string | null;
			};
			const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
				selectedNode: string;
				selectedToken: string;
			};
			const alert = inspector.shadowRoot?.querySelector('[role=alert]')?.textContent?.trim() ?? '';
			const headingEl = inspector.shadowRoot?.querySelector('[data-heading]');
			const inspectorHeading =
				headingEl?.getAttribute('heading') ?? headingEl?.textContent?.trim() ?? '';
			return {
				editorNode: editor.selectedNode,
				editorToken: editor.selectedToken,
				inspectorNode: inspector.selectedNode,
				inspectorToken: inspector.selectedToken,
				inspectorAlert: alert,
				inspectorHeading,
			};
		});

	let holds = 0;
	const holdEditorCall = async (name: string) => {
		const key = `release-editor-${++holds}`;
		await page.evaluate(
			([held, release]) => {
				const editor = document.querySelector('token-tree-editor') as HTMLElement & {
					context: { client: { call(cmd: string, input: unknown): Promise<unknown> } };
				};
				const baseCall = editor.context.client.call;
				let settled: Promise<unknown> | null = null;
				const released = new Promise<void>((resolve) =>
					Reflect.set(window, release as string, async () => {
						resolve();
						await settled;
					})
				);
				editor.context = {
					...editor.context,
					client: {
						call: async (cmd, input) => {
							if (cmd === held) {
								editor.context = { ...editor.context, client: { call: baseCall } };
								const pending = baseCall(cmd, input);
								settled = pending.then(
									() => undefined,
									() => undefined
								);
								const result = await pending;
								await released;
								return result;
							}
							return baseCall(cmd, input);
						},
					},
				};
			},
			[name, key]
		);
		return () => page.evaluate((release) => Reflect.get(window, release)(), key);
	};

	const reopenEditor = () =>
		page.evaluate((id) => {
			const old = document.querySelector('token-tree-editor');
			const fresh = Object.assign(document.createElement('token-tree-editor'), {
				context: { client: { call: Reflect.get(window, 'callApp') } },
				document: { id, title: 'Tree' },
			});
			old?.replaceWith(fresh);
		}, docId);

	const waitEditorIdle = async () => {
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						(document.querySelector('token-tree-editor') as HTMLElement & { loading: boolean })
							.loading
				)
			)
			.toBe(false);
	};

	return {
		page,
		call,
		changed,
		selectionEvents,
		holdEditorCall,
		reopenEditor,
		waitEditorIdle,
		state,
		close: async () => {
			await page.close();
			await kernel.dispose();
		},
	};
}

async function using(
	run: (session: EditorInspectorSession) => Promise<void>,
	options?: Parameters<typeof openEditorAndInspector>[0]
): Promise<void> {
	const session = await openEditorAndInspector(options);
	try {
		await run(session);
	} finally {
		await session.close();
	}
}

it('clears the selected token and moves the inspector when the selected node is deleted', async () => {
	await using(async ({ page, call, changed, selectionEvents, state }) => {
		const editor = page.locator('token-tree-editor');
		await editor.getByRole('button', { name: /^dark\b/ }).click();
		await editor.getByRole('button', { name: 'color.text.primary', exact: true }).click();
		await expect.poll(state).toMatchObject({
			editorNode: 'example/dark',
			editorToken: 'color.text.primary',
			inspectorNode: 'example/dark',
			inspectorToken: 'color.text.primary',
			inspectorAlert: '',
			inspectorHeading: 'color.text.primary',
		});

		await call('violet-node-delete', { node: 'example/dark' });
		await changed();

		await expect.poll(async () => (await state()).editorNode).not.toBe('example/dark');
		const nextNode = (await state()).editorNode;
		expect(nextNode).not.toBe('');
		await expect.poll(state).toEqual({
			editorNode: nextNode,
			editorToken: null,
			inspectorNode: nextNode,
			inspectorToken: '',
			inspectorAlert: '',
			inspectorHeading: 'No token selected',
		});
		expect((await selectionEvents()).at(-1)).toEqual({ kind: 'item', id: nextNode });
	});
});

it('clears the selected token in both editor and inspector when the token is deleted', async () => {
	await using(
		async ({ page, call, changed, selectionEvents, state }) => {
			const editor = page.locator('token-tree-editor');
			await editor.getByRole('button', { name: /^dark\b/ }).click();
			await editor.getByRole('button', { name: 'custom.accent', exact: true }).click();
			await expect.poll(state).toMatchObject({
				editorNode: 'example/dark',
				editorToken: 'custom.accent',
				inspectorNode: 'example/dark',
				inspectorToken: 'custom.accent',
				inspectorAlert: '',
				inspectorHeading: 'custom.accent',
			});

			await call('violet-token-reset', { node: 'example/dark', token: 'custom.accent' });
			await changed();

			await expect.poll(state).toEqual({
				editorNode: 'example/dark',
				editorToken: null,
				inspectorNode: 'example/dark',
				inspectorToken: '',
				inspectorAlert: '',
				inspectorHeading: 'No token selected',
			});
			expect((await selectionEvents()).at(-1)).toEqual({ kind: 'item', id: 'example/dark' });
		},
		{ tokens: [{ node: 'example/dark', token: 'custom.accent', value: '#7744dd', type: 'color' }] }
	);
});

it('keeps a token selected when hidden by the filter, and clears it if deleted while filtered', async () => {
	await using(
		async ({ page, call, changed, waitEditorIdle, state }) => {
			const editor = page.locator('token-tree-editor');
			await editor.getByRole('button', { name: /^dark\b/ }).click();
			await editor.getByRole('button', { name: 'custom.accent', exact: true }).click();
			await expect.poll(state).toMatchObject({
				editorNode: 'example/dark',
				editorToken: 'custom.accent',
				inspectorNode: 'example/dark',
				inspectorToken: 'custom.accent',
				inspectorAlert: '',
				inspectorHeading: 'custom.accent',
			});

			await editor.getByRole('textbox', { name: 'Filter tokens' }).fill('color.surface.*');
			await expect
				.poll(() => editor.getByRole('button', { name: 'custom.accent', exact: true }).count())
				.toBe(0);
			await expect.poll(() => editor.getByRole('status').textContent()).toContain('1 token');
			await waitEditorIdle();
			// Still exists on the node, only hidden by the filter: stays selected in both.
			expect(await state()).toEqual({
				editorNode: 'example/dark',
				editorToken: 'custom.accent',
				inspectorNode: 'example/dark',
				inspectorToken: 'custom.accent',
				inspectorAlert: '',
				inspectorHeading: 'custom.accent',
			});

			// Now actually delete it while the filter is still hiding it.
			await call('violet-token-reset', { node: 'example/dark', token: 'custom.accent' });
			await changed();

			await expect.poll(state).toEqual({
				editorNode: 'example/dark',
				editorToken: null,
				inspectorNode: 'example/dark',
				inspectorToken: '',
				inspectorAlert: '',
				inspectorHeading: 'No token selected',
			});
		},
		{ tokens: [{ node: 'example/dark', token: 'custom.accent', value: '#7744dd', type: 'color' }] }
	);
});

it('clears the selected token when deleted while another editor view is active', async () => {
	await using(
		async ({ page, call, changed, state }) => {
			const editor = page.locator('token-tree-editor');
			await editor.getByRole('button', { name: /^dark\b/ }).click();
			await editor.getByRole('button', { name: 'custom.accent', exact: true }).click();
			await expect.poll(state).toMatchObject({
				editorNode: 'example/dark',
				editorToken: 'custom.accent',
				inspectorNode: 'example/dark',
				inspectorToken: 'custom.accent',
				inspectorHeading: 'custom.accent',
			});

			await editor.getByRole('tab', { name: 'History' }).click();
			await editor.getByRole('table', { name: 'Change history' }).waitFor();

			await call('violet-token-reset', { node: 'example/dark', token: 'custom.accent' });
			await changed();

			await expect.poll(state).toEqual({
				editorNode: 'example/dark',
				editorToken: null,
				inspectorNode: 'example/dark',
				inspectorToken: '',
				inspectorAlert: '',
				inspectorHeading: 'No token selected',
			});
		},
		{ tokens: [{ node: 'example/dark', token: 'custom.accent', value: '#7744dd', type: 'color' }] }
	);
});

it('clears selection to null when the last remaining node is deleted', async () => {
	await using(
		async ({ page, call, changed, selectionEvents, state }) => {
			await call('violet-node-create', { parent: null, id: 'solo', type: 'root' });
			await call('violet-token-add', {
				node: 'solo',
				token: 'custom.only',
				value: '#112233',
				metadata: { type: 'color' },
			});
			await changed();

			const editor = page.locator('token-tree-editor');
			await editor.getByRole('button', { name: 'custom.only', exact: true }).click();
			await expect.poll(state).toMatchObject({
				editorNode: 'solo',
				editorToken: 'custom.only',
				inspectorNode: 'solo',
				inspectorToken: 'custom.only',
				inspectorHeading: 'custom.only',
			});

			await call('violet-node-delete', { node: 'solo' });
			await changed();

			await expect.poll(state).toEqual({
				editorNode: '',
				editorToken: null,
				inspectorNode: '',
				inspectorToken: '',
				inspectorAlert: '',
				inspectorHeading: 'No token selected',
			});
			expect((await selectionEvents()).at(-1)).toBeNull();
		},
		{ template: 'blank' }
	);
});

it('reconciles a deleted node even when the filter changes during refresh', async () => {
	await using(async ({ page, call, changed, holdEditorCall, selectionEvents, state }) => {
		const editor = page.locator('token-tree-editor');
		await editor.getByRole('button', { name: /^dark\b/ }).click();
		await editor.getByRole('button', { name: 'color.text.primary', exact: true }).click();
		await expect.poll(state).toMatchObject({
			editorNode: 'example/dark',
			editorToken: 'color.text.primary',
			inspectorNode: 'example/dark',
			inspectorToken: 'color.text.primary',
		});

		await call('violet-node-delete', { node: 'example/dark' });
		const release = await holdEditorCall('violet-node-list');
		await changed();
		// A local filter edit while `violet-node-list` is in flight must not cancel node reconciliation.
		await editor.getByRole('textbox', { name: 'Filter tokens' }).fill('color.surface.*');
		await release();

		await expect.poll(async () => (await state()).editorNode).not.toBe('example/dark');
		const nextNode = (await state()).editorNode;
		expect(nextNode).not.toBe('');
		await expect.poll(state).toEqual({
			editorNode: nextNode,
			editorToken: null,
			inspectorNode: nextNode,
			inspectorToken: '',
			inspectorAlert: '',
			inspectorHeading: 'No token selected',
		});
		expect((await selectionEvents()).at(-1)).toEqual({ kind: 'item', id: nextNode });
	});
});

it('ignores a late refresh from a disconnected editor after reopening', async () => {
	await using(async ({ page, call, changed, holdEditorCall, reopenEditor, state }) => {
		const editor = page.locator('token-tree-editor');
		await editor.getByRole('button', { name: /^dark\b/ }).click();
		await editor.getByRole('button', { name: 'color.text.primary', exact: true }).click();
		await expect.poll(state).toMatchObject({
			editorNode: 'example/dark',
			editorToken: 'color.text.primary',
			inspectorNode: 'example/dark',
			inspectorToken: 'color.text.primary',
		});

		await call('violet-node-delete', { node: 'example/dark' });
		const releaseStale = await holdEditorCall('violet-node-list');
		await changed();
		// Reopen the editor tab before the old editor's refresh finishes, and select a token in the new editor.
		await reopenEditor();
		await editor.getByRole('button', { name: 'color.text.primary', exact: true }).click();
		const expectedNode = (await state()).editorNode;
		expect(expectedNode).not.toBe('');
		expect(expectedNode).not.toBe('example/dark');
		await expect.poll(state).toEqual({
			editorNode: expectedNode,
			editorToken: 'color.text.primary',
			inspectorNode: expectedNode,
			inspectorToken: 'color.text.primary',
			inspectorAlert: '',
			inspectorHeading: 'color.text.primary',
		});

		// Releasing the disconnected editor's delayed refresh must not overwrite the reopened selection.
		await releaseStale();
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
		);
		expect(await state()).toEqual({
			editorNode: expectedNode,
			editorToken: 'color.text.primary',
			inspectorNode: expectedNode,
			inspectorToken: 'color.text.primary',
			inspectorAlert: '',
			inspectorHeading: 'color.text.primary',
		});
	});
});
