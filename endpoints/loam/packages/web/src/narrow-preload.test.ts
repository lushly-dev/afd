import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BuildOptions, build, type Plugin, type Rolldown } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPreloads, narrowPreload, narrowPreloadHelper } from '../scripts/narrow-preload.mjs';

const HELPER = '\0vite/preload-helper.js';
const FONTS = './index-abc.css';

/** Vite's helper as the installed version writes it for a build like Loam's, narrowed or not. */
async function helper(narrowed: boolean): Promise<string> {
	let source = '';
	const files: Record<string, string> = {
		'\0entry': "import('virtual:lazy').then((lazy) => lazy.run());",
		'\0lazy': 'export const run = () => 1;',
	};
	await build({
		configFile: false,
		logLevel: 'silent',
		base: './',
		plugins: [
			{
				name: 'files',
				resolveId: (id) => (id.startsWith('virtual:') ? `\0${id.slice(8)}` : null),
				load: (id) => files[id] ?? null,
			},
			...(narrowed ? [narrowPreload()] : []),
			{
				name: 'read',
				transform(code, id) {
					if (id === HELPER) source = code;
				},
			} satisfies Plugin,
		],
		build: {
			write: false,
			modulePreload: false,
			rolldownOptions: { input: 'virtual:entry' },
		},
	});
	return source;
}

const page = (fileName = 'index.html') => ({
	[fileName]: {
		type: 'asset',
		fileName,
		source: `<link rel="stylesheet" crossorigin href="./assets/${FONTS.slice(2)}">`,
	},
});
const chunk = (needs: string[]) => ({
	'assets/late.js': {
		type: 'chunk',
		fileName: 'assets/late.js',
		dynamicImports: [] as string[],
		code: `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=${JSON.stringify(needs)})))=>i.map(i=>d[i]);\n`,
	},
});

let scratch: string;
beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), 'loam-narrow-preload-'));
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

/** Builds a page of `files` with the plugin, as Loam's build is set up, and gives its scripts' code. */
async function site(
	files: Record<string, string>,
	options: BuildOptions = {},
	before: Plugin[] = []
): Promise<string> {
	const root = await mkdtemp(join(scratch, 'site-'));
	const all = {
		'index.html': '<script type="module" src="./main.js"></script>',
		'main.css': 'body { color: red }',
		'late.css': 'p { color: blue }',
		...files,
	};
	for (const [name, text] of Object.entries(all)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), text);
	}
	const result = (await build({
		configFile: false,
		logLevel: 'silent',
		root,
		base: './',
		plugins: [...before, narrowPreload()],
		build: { write: false, modulePreload: false, minify: false, ...options },
	})) as Rolldown.RolldownOutput;
	return result.output.map((output) => (output.type === 'chunk' ? output.code : '')).join('\n');
}

/** A page with a lazy chunk that loads another over the entry: that import needs the entry's stylesheet, a linked one. */
const LINKED = {
	'main.js':
		"import './main.css'; export const shared = () => 1; import('./late.js').then((m) => m.run());",
	'late.js': "export const run = () => import('./later.js').then((m) => m.run());",
	'later.js': "import { shared } from './main.js'; export const run = () => shared();",
};

describe("narrowing Vite's preload helper for Loam web", () => {
	it('takes out the links, and keeps the import and the event of one that fails', async () => {
		const source = await helper(false);
		expect(source).toContain('document.createElement("link")');
		const narrowed = await helper(true);
		expect(narrowed).toBe(narrowPreloadHelper(source));
		expect(narrowed).not.toContain('appendChild');
		expect(narrowed).not.toContain('return promise.then(');
		expect(narrowed).toContain('vite:preloadError');
		expect(narrowed).toContain('return baseModule().catch(handlePreloadError);');
	});

	it('refuses a helper of another shape', () => {
		expect(() => narrowPreloadHelper('export const __vitePreload = (load) => load();')).toThrow(
			/changed shape/
		);
	});

	it.each(['function handlePreloadError(err) {', 'return baseModule().catch('])(
		'refuses a helper with a new step before `%s`, which it would take out unseen',
		async (marker) => {
			const source = await helper(false);
			expect(() =>
				narrowPreloadHelper(source.replace(marker, `report(deps);\n\t${marker}`))
			).toThrow(/changed shape/);
		}
	);

	it('passes imports that need only the stylesheet index.html links', () => {
		expect(() => checkPreloads({ ...page(), ...chunk([FONTS]) })).not.toThrow();
	});

	it('refuses an import that needs a file index.html does not link', () => {
		expect(() => checkPreloads({ ...page(), ...chunk([FONTS, './editor-abc.css']) })).toThrow(
			/late\.js needs editor-abc\.css, which index\.html does not link/
		);
		expect(() => checkPreloads({ ...page(), ...chunk(['./shared-abc.js']) })).toThrow(
			/needs shared-abc\.js/
		);
		expect(() => checkPreloads(chunk([FONTS]))).toThrow(/does not link/);
	});

	it("does not count another page's link as index.html's", () => {
		expect(() => checkPreloads({ ...page('other.html'), ...chunk([FONTS]) })).toThrow(
			/does not link/
		);
	});

	it('refuses a list it cannot read', () => {
		const late = chunk([]);
		late['assets/late.js'].code = 'const __vite__mapDeps=(i)=>i;';
		expect(() => checkPreloads({ ...page(), ...late })).toThrow(/cannot read/);
	});

	it('passes a real build whose lazy chunk needs only the linked stylesheet', async () => {
		const code = await site(LINKED);
		// The list is there, so the check had something to read.
		expect(code).toMatch(/m\.f=\["\.\/index-[^"]+\.css"\]/);
		expect(code).toContain('vite:preloadError');
		expect(code).not.toContain('appendChild');
	});

	it('passes a real build with one stylesheet for the whole page', async () => {
		await site(
			{ 'main.js': "import './main.css'; import('./late.js');", 'late.js': "import './late.css';" },
			{ cssCodeSplit: false }
		);
	});

	it.each([
		['a lazy chunk', { 'late.js': "import './late.css'; export const run = () => 1;" }],
		[
			'a chunk a lazy chunk loads',
			{
				'late.js': "export const run = () => import('./later.js');",
				'later.js': "import './late.css'; export const run = () => 1;",
			},
		],
	])('refuses a real build in which %s has a stylesheet of its own', async (_name, files) => {
		await expect(
			site({ 'main.js': "import('./late.js').then((m) => m.run());", ...files })
		).rejects.toThrow(/needs late[^ ]*\.css, which index\.html does not link/);
	});

	it('refuses a real build that imports a stylesheet alone', async () => {
		await expect(site({ 'main.js': "import('./late.css');" })).rejects.toThrow(
			/needs late[^ ]*\.css, which index\.html does not link/
		);
	});

	it('refuses a real build whose lists Vite writes under another name', async () => {
		const rename: Plugin = {
			name: 'rename',
			generateBundle: {
				order: 'post',
				handler(_options, bundle) {
					for (const output of Object.values(bundle))
						if (output.type === 'chunk')
							output.code = output.code.replaceAll('__vite__mapDeps', '__vite__deps');
				},
			},
		};
		for (const files of [LINKED, { 'main.js': "import('./late.css');" }])
			await expect(site(files, {}, [rename])).rejects.toThrow(/cannot read what the imports of/);
	});

	it('refuses a build that preloads modules', async () => {
		await expect(site(LINKED, { modulePreload: { polyfill: false } })).rejects.toThrow(
			/Set build\.modulePreload to false/
		);
	});

	it('is in the page build', async () => {
		const config = await readFile(
			fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
			'utf8'
		);
		expect(config).toContain('narrowPreload(),');
		expect(config).toContain('modulePreload: false,');
	});
});
