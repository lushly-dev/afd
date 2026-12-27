/**
 * narrowPreload: a Vite plugin that takes the preloading out of Vite's dynamic import helper, which first paint
 * holds (`vite/preload-helper`, #862).
 *
 * Vite wraps each dynamic import in the helper, which first adds a `<link>` for every file the import needs and the
 * page does not have. Loam's build sets `modulePreload: false`, and its one stylesheet is linked in `index.html`, so
 * the helper only ever finds that stylesheet on the page and adds nothing. The imports, and the `vite:preloadError`
 * event of one that fails, stay as Vite writes them.
 *
 * It fails the build when what it takes out is not, letter for letter, what was read here, when `modulePreload` is not
 * off, and when an import needs a stylesheet `index.html` does not link, as a lazy chunk's own would be.
 */

import { createHash } from 'node:crypto';

const HELPER = /^\0vite\/preload-helper\.js$/;
const PRELOADS = 'let promise = Promise.resolve();';
const FAILURE = 'function handlePreloadError(err) {';
const WAITS = 'return promise.then((res) => {';
const IMPORTS = 'return baseModule().catch(handlePreloadError);';
/** What is taken out, as Vite 8 writes it: read the new text, and only then put its hash here. */
const TAKEN = '07238798200d34ab7907b3e41e2bb8cd4e05fe5f4dab319720d7e165e539e1ac';
const NEEDS = /__vite__mapDeps=\(.*?\bm\.f=(\[[^\]]*\])/;
const STYLESHEET = /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g;

const fileName = (path) => path.slice(path.lastIndexOf('/') + 1);

/** Vite's helper without the links and the wait for them: the import, and the event of one that fails. */
export function narrowPreloadHelper(source) {
	const [preloads, failure, waits, imports] = [PRELOADS, FAILURE, WAITS, IMPORTS].map((marker) =>
		source.indexOf(marker)
	);
	const end = source.indexOf('});', imports);
	const inOrder =
		preloads !== -1 && failure > preloads && waits > failure && imports > waits && end !== -1;
	const taken = inOrder ? source.slice(preloads, failure) + source.slice(waits, end + 3) : '';
	const hash = createHash('sha256').update(taken.replaceAll('\r\n', '\n')).digest('hex');
	if (hash !== TAKEN)
		throw new Error(
			`narrow-preload: Vite's preload helper changed shape (${hash}); read what it does now, then review scripts/narrow-preload.mjs`
		);
	return source.slice(0, preloads) + source.slice(failure, waits) + IMPORTS + source.slice(end + 3);
}

/**
 * The stylesheets a chunk's dynamic imports need, from the bundle itself, as Vite works them out: each imported chunk's
 * own and those of every chunk it imports. Vite takes a chunk of nothing but styles out of the bundle, so an import of
 * one may need any stylesheet that `index.html` does not link.
 */
function neededStyles(owner, bundle, unlinked) {
	const styles = new Set();
	const visited = new Set([owner.fileName]);
	const visit = (name) => {
		if (visited.has(name)) return;
		visited.add(name);
		const chunk = bundle[name];
		if (!chunk) {
			for (const style of unlinked) styles.add(style);
			return;
		}
		for (const style of chunk.viteMetadata?.importedCss ?? []) styles.add(style);
		for (const imported of chunk.imports ?? []) visit(imported);
	};
	for (const name of owner.dynamicImports) visit(name);
	return styles;
}

/**
 * Refuse a bundle in which a dynamic import needs a file that `index.html` does not link. It reads the needs twice, from
 * the bundle and from the list Vite writes into each chunk, and refuses a chunk whose imports need something and whose
 * list it cannot find.
 */
export function checkPreloads(bundle) {
	const linked = new Set(
		[...String(bundle['index.html']?.source).matchAll(STYLESHEET)].map(([, href]) => fileName(href))
	);
	const unlinked = Object.keys(bundle).filter(
		(file) => file.endsWith('.css') && !linked.has(fileName(file))
	);
	for (const output of Object.values(bundle)) {
		if (output.type !== 'chunk') continue;
		const styles = neededStyles(output, bundle, unlinked);
		const list = NEEDS.exec(output.code)?.[1];
		if (!list && (styles.size > 0 || output.code.includes('__vite__mapDeps')))
			throw new Error(
				`narrow-preload: cannot read what the imports of ${output.fileName} need; review scripts/narrow-preload.mjs`
			);
		const needs = [...styles, ...(list ? JSON.parse(list) : [])];
		const missing = new Set(needs.map(fileName).filter((file) => !linked.has(file)));
		if (missing.size > 0)
			throw new Error(
				`narrow-preload: an import in ${output.fileName} needs ${[...missing].join(', ')}, which index.html does not link. Import that stylesheet from src/main.ts, or remove this plugin from vite.config.ts`
			);
	}
}

export function narrowPreload() {
	return {
		name: 'loam-narrow-preload',
		apply: 'build',
		configResolved({ build }) {
			// Vite then lists scripts too, and the page would wait on none of them.
			if (build.modulePreload !== false)
				throw new Error(
					'narrow-preload: this plugin takes module preloading out. Set build.modulePreload to false, or remove this plugin from vite.config.ts'
				);
		},
		transform(code, id) {
			return HELPER.test(id) ? { code: narrowPreloadHelper(code), map: null } : null;
		},
		generateBundle: {
			// After Vite has written each import's list and `index.html`.
			order: 'post',
			handler(_options, bundle) {
				checkPreloads(bundle);
			},
		},
	};
}
