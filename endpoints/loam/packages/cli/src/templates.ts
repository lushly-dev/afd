/**
 * @fileoverview What `loam app new` writes (phase 1 specification, section 11; phase 8 specification,
 * section 1.1). Manifest version 5 for all kinds; native and frame views start without `[ui]` unless a
 * document type is requested so the console is their first UI (D48); worker views match `app-export`'s
 * layout (phase 7 §5.3 & §11.1). Strings a person chose are written through `JSON.stringify`, so they
 * cannot change the shape of what they land in.
 */

import { AFD_CONTRACT, TRUST_LINES_V1 } from '@lushly-dev/loam-manifest';

export type AppKind = 'native' | 'view' | 'mounted';
export type AppRuntime = 'frame' | 'worker';
export type AppDocumentType = 'none' | 'native' | 'kit-text' | 'kit-table';

export interface ScaffoldOptions {
	runtime?: AppRuntime;
	documentType?: AppDocumentType;
}

const titleOf = (id: string): string => `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
const json = (value: unknown): string => `${JSON.stringify(value, null, '\t')}\n`;

/** Validate flag combinations before writing any file (phase 8 §1.1); returns an error message or undefined. */
export function scaffoldOptionsProblem(
	kind: AppKind,
	options: ScaffoldOptions = {}
): { key: string; message: string } | undefined {
	if (options.runtime !== undefined && kind !== 'view') {
		return {
			key: '--runtime',
			message: '`--runtime` is only valid when `--kind view` is selected.',
		};
	}
	if (options.documentType === 'native' && kind !== 'native') {
		return {
			key: '--document-type',
			message: '`--document-type native` is only valid when `--kind native` is selected.',
		};
	}
	if (
		(options.documentType === 'kit-text' || options.documentType === 'kit-table') &&
		kind === 'mounted'
	) {
		return {
			key: '--document-type',
			message: `\`--document-type ${options.documentType}\` is not valid when \`--kind mounted\` is selected.`,
		};
	}
	return undefined;
}

function effectiveRuntime(kind: AppKind, runtime?: AppRuntime): AppRuntime | undefined {
	return kind === 'view' ? (runtime ?? 'frame') : undefined;
}

function docTypeId(id: string, documentType: AppDocumentType): string {
	if (documentType === 'kit-text') return `${id}-note`;
	if (documentType === 'kit-table') return `${id}-items`;
	return id;
}

function manifestToml(
	id: string,
	kind: AppKind,
	runtime: AppRuntime | undefined,
	documentType: AppDocumentType
): string {
	const name = JSON.stringify(id);
	const title = titleOf(id);
	const isWorker = kind === 'view' && runtime === 'worker';
	const head = [
		'manifest_version = 5',
		'protocol = 1',
		`afd_contract = ${JSON.stringify(AFD_CONTRACT)}`,
		'',
		'[plugin]',
		`id = ${name}`,
		`title = ${JSON.stringify(title)}`,
		'version = "0.1.0"',
		`description = ${JSON.stringify(`The ${title} app; describe what it is for.`)}`,
		`kind = ${JSON.stringify(kind)}`,
		`domains = [${name}]`,
		'license = "MIT"',
		'',
	];
	if (kind === 'mounted') {
		return [...head, '[mount]', `prefix = ${name}`, 'transport = "http"', ''].join('\n');
	}
	const section =
		kind === 'native'
			? ['[native]', 'entry = "dist/native.js"']
			: isWorker
				? ['[view]', 'runtime = "worker"', 'handlers = "dist/handlers.js"']
				: ['[view]', 'handlers = "dist/handlers.html"'];

	const lines: string[] = [...head, ...section];

	// In a project too, where a document is made.
	if (documentType !== 'none') {
		lines.push('', '[app]', 'scope_levels = ["workspace", "project"]');
	}

	if (documentType === 'native') {
		lines.push(
			'',
			'[[grants]]',
			'name = "store"',
			`reason = ${JSON.stringify(`Keeps each ${title} document's content.`)}`,
			'',
			'[[grants]]',
			'name = "documents"',
			`reason = ${JSON.stringify(`Creates and reads ${title} documents.`)}`
		);
	} else if (documentType === 'kit-text' || documentType === 'kit-table') {
		lines.push(
			'',
			'[[grants]]',
			'name = "documents"',
			`reason = ${JSON.stringify(`Reads and writes ${title} kit documents.`)}`
		);
	}

	lines.push(
		'',
		'[[commands]]',
		`name = ${JSON.stringify(`${id}-ping`)}`,
		`title = ${JSON.stringify(`Ping ${title}`)}`,
		`description = ${JSON.stringify(`Returns a pong, to show that ${title} is loaded.`)}`
	);
	if (!isWorker) {
		lines.push(`category = ${name}`);
	}
	lines.push('effects = ["inspect"]');
	if (isWorker) {
		lines.push('input_schema = { type = "object", properties = {}, additionalProperties = false }');
	} else {
		lines.push(`input_schema = ${JSON.stringify(`schemas/${id}-ping.input.json`)}`);
	}

	if (documentType === 'native') {
		lines.push(
			'',
			'[[commands]]',
			`name = ${JSON.stringify(`${id}-content-get`)}`,
			`title = ${JSON.stringify(`Read ${title} content`)}`,
			`description = ${JSON.stringify(`Retrieves the stored body for one ${title} document by id.`)}`,
			`category = ${name}`,
			'effects = ["inspect"]',
			`input_schema = ${JSON.stringify(`schemas/${id}-content-get.input.json`)}`,
			'',
			'[[commands]]',
			`name = ${JSON.stringify(`${id}-content-set`)}`,
			`title = ${JSON.stringify(`Save ${title} content`)}`,
			`description = ${JSON.stringify(`Updates and saves new text into a ${title} document.`)}`,
			`category = ${name}`,
			'effects = ["store-write"]',
			`input_schema = ${JSON.stringify(`schemas/${id}-content-set.input.json`)}`
		);
	}

	if (isWorker) {
		lines.push(
			'',
			'[[ui.resources]]',
			`uri = ${JSON.stringify(`ui://${id}/main`)}`,
			'path = "dist/view.js"',
			`title = ${JSON.stringify(title)}`,
			'',
			'[ui.surfaces.main]',
			`resource = ${JSON.stringify(`ui://${id}/main`)}`
		);
	}

	if (documentType === 'native') {
		lines.push(
			'',
			'[[ui.documents]]',
			`id = ${name}`,
			`title = ${JSON.stringify(title)}`,
			'icon = "system/document"',
			`content_schema = ${JSON.stringify(`schemas/${id}.content.json`)}`,
			'content_version = 1',
			`instance_commands = [${JSON.stringify(`${id}-content-get`)}, ${JSON.stringify(`${id}-content-set`)}]`,
			'',
			'[ui.documents.editor]',
			`element = ${JSON.stringify(`${id}-editor`)}`,
			'',
			'[ui.documents.binding]',
			'model = "command"',
			'selection = "text-range"',
			'locator = "text-range"',
			'conflict = "last-writer-wins"',
			'',
			'[[ui.documents.templates]]',
			'id = "blank"',
			`title = ${JSON.stringify(`Blank ${title}`)}`,
			'content = { text = "" }'
		);
	} else if (documentType === 'kit-text') {
		lines.push(
			'',
			'[[ui.documents]]',
			`id = ${JSON.stringify(docTypeId(id, documentType))}`,
			`title = ${JSON.stringify(`${title} note`)}`,
			'editor = { kit = "text" }'
		);
	} else if (documentType === 'kit-table') {
		lines.push(
			'',
			'[[ui.documents]]',
			`id = ${JSON.stringify(docTypeId(id, documentType))}`,
			`title = ${JSON.stringify(`${title} items`)}`,
			'editor = { kit = "table" }',
			'row_schema = { type = "object", properties = { name = { type = "string", title = "Name", maxLength = 80 }, done = { type = "boolean", title = "Done" } }, required = ["name"], additionalProperties = false }'
		);
	}

	lines.push('');
	return lines.join('\n');
}

function appSource(id: string, documentType: AppDocumentType): string {
	if (documentType !== 'native') {
		return `import { defineApp, success } from '@lushly-dev/loam-sdk';

export default defineApp({
	sdk: 1,
	handlers: {
		${JSON.stringify(`${id}-ping`)}: async () => success({ pong: true }, { reasoning: 'The app is loaded.' }),
	},
});
`;
	}
	return `import {
	type AppCallContextV1,
	defineApp,
	documentContentKey,
	success,
} from '@lushly-dev/loam-sdk';

export default defineApp({
	sdk: 1,
	handlers: {
		${JSON.stringify(`${id}-ping`)}: async () => success({ pong: true }, { reasoning: 'The app is loaded.' }),
		${JSON.stringify(`${id}-content-get`)}: (async (
			input: { document: string },
			context: AppCallContextV1
		) => {
			const stored = (await context.store?.get<{ text: string }>(
				documentContentKey(input.document)
			)) ?? { text: '' };
			return success({ document: input.document, text: stored.text });
		}) as never,
		${JSON.stringify(`${id}-content-set`)}: (async (
			input: { document: string; text: string },
			context: AppCallContextV1
		) => {
			await context.store?.put(documentContentKey(input.document), { text: input.text });
			return success({ document: input.document, text: input.text });
		}) as never,
	},
	async activate(context) {
		const { defineEditor } = await import('./editor.js');
		defineEditor(context);
	},
});
`;
}

function nativeEditorSource(id: string): string {
	const tag = `${id}-editor`;
	return `import type { AppContextV1 } from '@lushly-dev/loam-sdk';

export function defineEditor(context: AppContextV1): void {
	if (context.registry.get(${JSON.stringify(tag)})) return;
	class StarterEditor extends HTMLElement {
		connectedCallback(): void {
			if (this.shadowRoot) return;
			const root = this.attachShadow({ mode: 'open' });
			const label = document.createElement('p');
			label.textContent = ${JSON.stringify(`${titleOf(id)} editor ready.`)};
			root.append(label);
		}
	}
	context.registry.define(${JSON.stringify(tag)}, StarterEditor);
}
`;
}

function workerAppSource(): string {
	return `/** @type {import('@lushly-dev/loam-sdk/remote').WorkerHandlersV1} */
export const handlers = {
	async ping() {
		return { success: true, data: { pong: true }, reasoning: 'The app is loaded.' };
	},
};
`;
}

function workerHandlersSource(): string {
	return `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';
import { handlers } from './app.js';

serveWorkerHandlers(handlers);
`;
}

function workerViewSource(id: string): string {
	return `import { client, connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';

connectWorkerView((root) => {
	const status = h('p', null, 'Waiting for a ping.');
	const button = h('violet-button', { appearance: 'primary' }, 'Ping');
	button.on('click', async () => {
		const result = await client.call('ping');
		status.setText(JSON.stringify(result.data ?? result.error));
	});
	root.append(h('h1', null, ${JSON.stringify(titleOf(id))}), button, status);
});
`;
}

const WORKER_VITE = `// Classic IIFE bundles in \`dist/\` matching \`app-export\`'s layout (phase 7 §11.1).
const bundle = (input, file) => ({
	consumer: 'client',
	build: {
		outDir: 'dist',
		emptyOutDir: false,
		copyPublicDir: false,
		modulePreload: false,
		rollupOptions: { input, output: { format: 'iife', entryFileNames: file } },
	},
});

export default {
	builder: {},
	environments: {
		client: bundle('src/handlers.js', 'handlers.js'),
		view: bundle('src/view.js', 'view.js'),
	},
};
`;

const HANDLERS_SOURCE = `import { serveHandlers } from '@lushly-dev/loam-sdk/view';
import app from './app.js';

serveHandlers(app);
`;

const HANDLERS_PAGE = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Handlers</title>
		<script type="module" src="./handlers.ts"></script>
	</head>
	<body></body>
</html>
`;

function mainPage(id: string): string {
	return `<!doctype html>
<!-- Not listed yet: add [ui] with a resource and a main surface to the manifest to show this. -->
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>${titleOf(id)}</title>
	</head>
	<body>
		<h1>${titleOf(id)}</h1>
		<p id="answer">Waiting for the shell.</p>
		<script type="module">
			import { connectView } from '@lushly-dev/loam-sdk/view';

			const view = await connectView({ name: ${JSON.stringify(id).replaceAll('"', "'")}, version: '0.1.0' });
			const result = await view.client.call(${JSON.stringify(`${id}-ping`).replaceAll('"', "'")});
			document.getElementById('answer').textContent = JSON.stringify(result.data ?? result.error);
		</script>
	</body>
</html>
`;
}

const NATIVE_VITE = `import { defineConfig } from 'vite';

export default defineConfig({
	build: {
		lib: { entry: 'src/app.ts', formats: ['es'], fileName: () => 'native.js' },
	},
});
`;

const VIEW_VITE = `import { singleFileHtml } from '@lushly-dev/loam-cli/vite';
import { defineConfig } from 'vite';

// One build per page, since a page must be one file: \`vite build --mode main\` or \`--mode handlers\`.
export default defineConfig(({ command, mode }) => ({
	...(command === 'build' ? { root: 'src' } : {}),
	plugins: [singleFileHtml()],
	build: {
		outDir: '../dist',
		emptyOutDir: false,
		rollupOptions: { input: \`src/\${mode === 'handlers' ? 'handlers' : 'main'}.html\` },
	},
}));
`;

const VITEST_CONFIG = `import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		environment: 'node',
		// Cold-starting createAppTestKernel and replay() can exceed Vitest's 5 s default under CPU load.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
`;

function tsconfigOf(isWorker: boolean) {
	return {
		compilerOptions: {
			target: 'ES2022',
			lib: ['ES2024', 'DOM', 'DOM.Iterable'],
			module: 'NodeNext',
			moduleResolution: 'NodeNext',
			strict: true,
			...(isWorker ? { allowJs: true } : {}),
			noEmit: true,
			skipLibCheck: true,
			verbatimModuleSyntax: true,
			types: ['node'],
		},
		include: isWorker
			? ['src', 'test', 'vitest.config.ts']
			: ['src', 'test', 'vite.config.ts', 'vitest.config.ts'],
	};
}

/**
 * The code that runs in the browser, checked without Node's globals or `node:` modules, as the
 * repository's apps are (#811). tsconfig.json keeps Node's types for the test and the Vite config.
 */
const TSCONFIG_BROWSER = {
	extends: './tsconfig.json',
	compilerOptions: { types: [] },
	include: ['src'],
	exclude: ['**/*.test.ts'],
};

function documentTestSnippet(id: string, documentType: AppDocumentType): string {
	if (documentType === 'none') return '';
	const typeId = docTypeId(id, documentType);
	if (documentType === 'native') {
		return `
	it('creates a document, saves its content and replays deterministically', async () => {
		const manifest = await readAppManifest(fileURLToPath(new URL('..', import.meta.url)));
		const { kernel, replay } = await createAppTestKernel({ manifest, definition, scope: { project: 'atlas' } });
		const created = await kernel.call<{ id: string }>('document-create', {
			type: ${JSON.stringify(typeId).replaceAll('"', "'")},
			title: 'Starter',
		});
		expect(created.success).toBe(true);
		const document = created.data?.id as string;
		const saved = await kernel.call(${JSON.stringify(`${id}-content-set`).replaceAll('"', "'")}, {
			document,
			text: 'Hello Loam',
		});
		expect(saved.success).toBe(true);
		const read = await kernel.call<{ text: string }>(${JSON.stringify(`${id}-content-get`).replaceAll('"', "'")}, {
			document,
		});
		expect(read.data?.text).toBe('Hello Loam');
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});`;
	}
	const sampleContent =
		documentType === 'kit-text'
			? "'Hello from kit text'"
			: "{ rows: [{ name: 'First item', done: false }] }";
	return `
	it('creates a kit document, updates its content and replays deterministically', async () => {
		const manifest = await readAppManifest(fileURLToPath(new URL('..', import.meta.url)));
		const { kernel, replay } = await createAppTestKernel({ manifest, __SOURCE__, scope: { project: 'atlas' } });
		const created = await kernel.call<{ id: string }>('document-create', {
			type: ${JSON.stringify(typeId).replaceAll('"', "'")},
			title: 'Starter',
		});
		expect(created.success).toBe(true);
		const document = created.data?.id as string;
		const written = await kernel.call('document-content-set', {
			document,
			expectedRevision: 0,
			content: ${sampleContent},
		});
		expect(written.success).toBe(true);
		const read = await kernel.call<{ content: unknown }>('document-content-get', { document });
		expect(read.success).toBe(true);
		expect(read.data?.content).toEqual(${sampleContent});
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});`;
}

function appTest(id: string, isWorker: boolean, documentType: AppDocumentType): string {
	const ping = JSON.stringify(`${id}-ping`).replaceAll('"', "'");
	if (!isWorker) {
		const docCase = documentTestSnippet(id, documentType).replaceAll('__SOURCE__', 'definition');
		return `import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import definition from '../src/app.js';

describe(${JSON.stringify(id).replaceAll('"', "'")}, () => {
	it('answers its command and replays deterministically', async () => {
		const manifest = await readAppManifest(fileURLToPath(new URL('..', import.meta.url)));
		const { kernel, replay } = await createAppTestKernel({ manifest, definition });
		const result = await kernel.call(${ping});
		expect(result.success).toBe(true);
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});${docCase}
});
`;
	}
	const docCase = documentTestSnippet(id, documentType).replaceAll(
		'__SOURCE__',
		'workerHandlers: handlers'
	);
	return `import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import {
	type AffordanceModelV1,
	createAppTestKernel,
	gradeAffordance,
} from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import { handlers } from '../src/app.js';

const sse = (event: string, data: unknown) =>
	new TextEncoder().encode(\`event: \${event}\\ndata: \${JSON.stringify(data)}\\n\\n\`);

const stubModel: AffordanceModelV1 = {
	provider: { id: 'stub', kind: 'test', model: 'stub' },
	async send() {
		const chunks = [
			sse('message_start', {
				type: 'message_start',
				message: {
					id: 'msg_stub_1',
					type: 'message',
					role: 'assistant',
					model: 'stub',
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
			sse('content_block_start', {
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'tool_use', id: 'toolu_stub_0', name: ${ping}, input: {} },
			}),
			sse('content_block_delta', {
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'input_json_delta', partial_json: '{}' },
			}),
			sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
			sse('message_delta', {
				type: 'message_delta',
				delta: { stop_reason: 'tool_use', stop_sequence: null },
				usage: { output_tokens: 1 },
			}),
			sse('message_stop', { type: 'message_stop' }),
		];
		return {
			status: 200,
			body: {
				async *[Symbol.asyncIterator]() {
					for (const chunk of chunks) yield chunk;
				},
			},
		};
	},
};

describe(${JSON.stringify(id).replaceAll('"', "'")}, () => {
	it('answers its command in a worker and replays deterministically', async () => {
		const manifest = await readAppManifest(fileURLToPath(new URL('..', import.meta.url)));
		const { kernel, replay } = await createAppTestKernel({ manifest, workerHandlers: handlers });
		const result = await kernel.call(${ping});
		expect(result.success).toBe(true);
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});

	it('grades its affordance prompts', async () => {
		const root = new URL('..', import.meta.url);
		const manifest = await readAppManifest(fileURLToPath(root));
		const prompts = await readFile(new URL('./tests/affordance.json', root), 'utf8');
		const graded = await gradeAffordance({ manifest, prompts, model: stubModel });
		expect(graded.ok).toBe(true);
		if (graded.ok) expect(graded.affordance.grade).toBe(1);
	});${docCase}
});
`;
}

/** A path names one package, so `--dep-spec` may name the unit: `link:/repo/packages/{unit}`. */
const specFor = (depSpec: string, unit: string): string => depSpec.replaceAll('{unit}', unit);

function packageJson(
	id: string,
	kind: AppKind,
	runtime: AppRuntime | undefined,
	depSpec: string
): string {
	const cli = specFor(depSpec, 'cli');
	const isWorker = kind === 'view' && runtime === 'worker';
	const base = {
		name: `loam-app-${id}`,
		version: '0.1.0',
		private: true,
		type: 'module',
	};
	if (kind === 'mounted') {
		return json({
			...base,
			scripts: { check: 'loam app check .', pack: 'loam app pack . --out dist/package' },
			devDependencies: { '@lushly-dev/loam-cli': cli },
		});
	}
	return json({
		...base,
		scripts: {
			build:
				kind === 'native' || isWorker
					? 'vite build'
					: 'vite build --mode main && vite build --mode handlers',
			check: 'loam app check .',
			pack: 'loam app pack . --out dist/package',
			test: 'vitest run',
			typecheck: 'tsc && tsc -p tsconfig.browser.json',
		},
		dependencies: { '@lushly-dev/loam-sdk': specFor(depSpec, 'sdk') },
		devDependencies: {
			'@lushly-dev/loam-cli': cli,
			'@lushly-dev/loam-testing': specFor(depSpec, 'testing'),
			'@types/node': '^26.6.6',
			typescript: '^7.0.2',
			vite: '^8.3.0',
			vitest: '^5.1.0',
		},
	});
}

function readme(
	id: string,
	kind: AppKind,
	runtime: AppRuntime | undefined,
	documentType: AppDocumentType
): string {
	const isWorker = kind === 'view' && runtime === 'worker';
	const trustLine = isWorker ? TRUST_LINES_V1.worker.line : TRUST_LINES_V1[kind].line;
	const label = isWorker ? 'worker view' : kind;
	const steps =
		kind === 'mounted'
			? '`loam app check .` checks the manifest and `loam app pack . --out dist/package` packs it. A deployment entry names the instance, its URL and its credential; the console is its UI.'
			: isWorker
				? '`vite build` builds `dist/handlers.js` and `dist/view.js`, `loam app check .` checks it, `loam app pack . --out dist/package` packs it, and `vitest run` runs its tests and affordance check.'
				: documentType === 'none'
					? '`vite build` builds it, `loam app check .` checks it, `loam app pack . --out dist/package` packs it, and `vitest run` runs its test. It has no `ui` yet, so the console is its first UI.'
					: '`vite build` builds it, `loam app check .` checks it, `loam app pack . --out dist/package` packs it, and `vitest run` runs its tests.';
	return `# ${titleOf(id)}

A Loam ${label} app.

${trustLine}

${steps}
`;
}

/** Every file of a new app, by its path relative to the app. */
export function scaffold(
	id: string,
	kind: AppKind,
	depSpec: string,
	options: ScaffoldOptions = {}
): Record<string, string> {
	const runtime = effectiveRuntime(kind, options.runtime);
	const documentType: AppDocumentType = options.documentType ?? 'none';
	const isWorker = kind === 'view' && runtime === 'worker';
	const files: Record<string, string> = {
		'loam-app.toml': manifestToml(id, kind, runtime, documentType),
		'package.json': packageJson(id, kind, runtime, depSpec),
		'README.md': readme(id, kind, runtime, documentType),
	};
	if (kind === 'mounted') return files;

	files['tsconfig.json'] = json(tsconfigOf(isWorker));
	files['tsconfig.browser.json'] = json(TSCONFIG_BROWSER);
	files['vitest.config.ts'] = VITEST_CONFIG;
	files['test/app.test.ts'] = appTest(id, isWorker, documentType);

	if (isWorker) {
		files['src/app.js'] = workerAppSource();
		files['src/handlers.js'] = workerHandlersSource();
		files['src/view.js'] = workerViewSource(id);
		files['vite.config.js'] = WORKER_VITE;
		files['tests/affordance.json'] = json({
			prompts: [
				{
					prompt: `Ping ${titleOf(id)} to verify it is loaded.`,
					expect: `${id}-ping`,
				},
			],
		});
		return files;
	}

	files[`schemas/${id}-ping.input.json`] = json({
		type: 'object',
		properties: {},
		additionalProperties: false,
	});
	files['src/app.ts'] = appSource(id, documentType);

	if (documentType === 'native') {
		files[`schemas/${id}-content-get.input.json`] = json({
			type: 'object',
			properties: { document: { type: 'string' } },
			required: ['document'],
			additionalProperties: false,
		});
		files[`schemas/${id}-content-set.input.json`] = json({
			type: 'object',
			properties: { document: { type: 'string' }, text: { type: 'string' } },
			required: ['document', 'text'],
			additionalProperties: false,
		});
		files[`schemas/${id}.content.json`] = json({
			type: 'object',
			properties: { text: { type: 'string' } },
			required: ['text'],
			additionalProperties: false,
		});
		files['src/editor.ts'] = nativeEditorSource(id);
	}

	if (kind === 'native') {
		files['vite.config.ts'] = NATIVE_VITE;
	} else {
		files['vite.config.ts'] = VIEW_VITE;
		files['src/handlers.ts'] = HANDLERS_SOURCE;
		files['src/handlers.html'] = HANDLERS_PAGE;
		files['src/main.html'] = mainPage(id);
	}
	return files;
}
