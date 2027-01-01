/**
 * @fileoverview Opens the inspector in Chromium against the app's real commands in a test kernel.
 */
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import type { Browser, Page } from 'playwright';
import { build, type Rolldown } from 'vite';
import { expect } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Bundle the page's script once for a test file. */
export async function buildInspectorPage(): Promise<string> {
	const built = (await build({
		root: ROOT,
		configFile: false,
		logLevel: 'silent',
		build: {
			write: false,
			lib: {
				entry: `${ROOT}test/inspector-page.entry.ts`,
				formats: ['es'],
			},
		},
	})) as Rolldown.RolldownOutput[];
	return built[0]?.output[0].code ?? '';
}

export interface InspectorPage {
	page: Page;
	/** Run a command as another writer would: the inspector is not told. */
	call: <T = unknown>(name: string, input: Record<string, unknown>) => Promise<T>;
	/** Select a node, or a token as `node#token`, and wait for its lineage. */
	select: (selection: string) => Promise<void>;
	close: () => Promise<void>;
}

/** A tree from the example template, and the inspector on `selection` in a pane `width` wide. */
export async function openInspector(
	browser: Browser,
	script: string,
	options: {
		width?: number;
		tokens?: Array<{ token: string; value: unknown; type?: string }>;
	} = {}
): Promise<InspectorPage> {
	const { kernel } = await createAppTestKernel({
		scope: { project: 'atlas' },
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/native.js'),
	});
	const created = await kernel.call<{ id: string }>('document-create', {
		type: 'violet-tree',
		template: 'example',
		title: 'Tree',
	});
	const document_ = created.data?.id as string;
	const call = async <T>(name: string, input: Record<string, unknown>): Promise<T> => {
		const result = await kernel.call<T>(name, { document: document_, ...input });
		expect(result.success, JSON.stringify(result.error)).toBe(true);
		return result.data as T;
	};
	for (const { token, value, type } of options.tokens ?? []) {
		await call('violet-token-add', {
			node: 'example',
			token,
			value,
			...(type ? { metadata: { type } } : {}),
		});
	}

	const page = await browser.newPage({ viewport: { width: options.width ?? 300, height: 900 } });
	await page.exposeFunction('callApp', (name: string, input: unknown) =>
		kernel.call(name, input as Record<string, unknown>)
	);
	await page.addScriptTag({ content: script, type: 'module' });
	await page.evaluate(async (id) => {
		await customElements.whenDefined('token-tree-inspector');
		document.body.style.margin = '0';
		document.body.append(
			Object.assign(document.createElement('token-tree-inspector'), {
				context: { client: { call: Reflect.get(window, 'callApp') } },
				document: { id },
			})
		);
	}, document_);
	const select = async (selection: string) => {
		await page.evaluate(async (next) => {
			const inspector = document.querySelector('token-tree-inspector') as HTMLElement & {
				selection: string;
				selectionChanged(): void;
				loadLineage(): Promise<void>;
			};
			inspector.selection = next;
			inspector.selectionChanged();
			await inspector.loadLineage();
			await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
		}, selection);
	};
	return {
		page,
		call,
		select,
		close: async () => {
			await page.close();
			await kernel.dispose();
		},
	};
}
