/**
 * narrowInbound: a Vite plugin that keeps what Loam's inbound endpoint never runs out of the desktop's lazy `inbound`
 * and `inbound-skills` chunks, mirroring `narrow-mcp.mjs`. It changes no behavior Loam uses, fails the build if a module
 * it narrows changes shape, and fails closed if an excluded path is ever called at run time:
 *
 * - `@lushly-dev/afd-server`'s direct tool surface can also register `afd-help`, `afd-docs`, `afd-schema` and the
 *   `afd-context-*` tools. Loam's dispatcher asks for neither: it passes no `bootstrap` and no `contexts`.
 * - `yaml`'s concrete syntax tree re-exports a `visit` with static members, so no bundler can drop it. AFD's frontmatter
 *   reader uses the document's `visit`, another function.
 */

const BOOTSTRAP_REGISTRY = /[\\/]server[\\/]dist[\\/]bootstrap[\\/]registry\.js(\?.*)?$/;
const YAML_CST = /[\\/]yaml[\\/]browser[\\/]dist[\\/]parse[\\/]cst\.js(\?.*)?$/;
const CST_VISIT = /export \{ visit \} from '\.\/cst-visit\.js';\r?\n/;

/** The registry's exports, as reviewed: the names stay, and what builds the tools is refused. */
const REGISTRY_EXPORTS = [
	'BOOTSTRAP_COMMAND_NAMES',
	'CONTEXT_COMMAND_NAMES',
	'createContextCommands',
	'getBootstrapCommands',
];

export function narrowBootstrapRegistry(source) {
	const exported = [...source.matchAll(/^export (?:const|function) (\w+)/gm)].map(
		([, name]) => name
	);
	if (
		exported.sort().join() !== REGISTRY_EXPORTS.join() ||
		/^export (?!const|function)/m.test(source)
	) {
		throw new Error(
			`narrow-inbound: @lushly-dev/afd-server bootstrap/registry.js now exports ${exported.join(', ')}; review scripts/narrow-inbound.mjs`
		);
	}
	const refused = (name) =>
		`export function ${name}() { throw new Error("narrow-inbound: ${name} is disabled in Loam web"); }`;
	return [
		'import { AFD_BOOTSTRAP_COMMAND_NAMES, AFD_CONTEXT_COMMAND_NAMES } from "@lushly-dev/afd-core";',
		'export const BOOTSTRAP_COMMAND_NAMES = AFD_BOOTSTRAP_COMMAND_NAMES;',
		'export const CONTEXT_COMMAND_NAMES = AFD_CONTEXT_COMMAND_NAMES;',
		refused('createContextCommands'),
		refused('getBootstrapCommands'),
		'',
	].join('\n');
}

export function narrowYamlCst(source) {
	if (!CST_VISIT.test(source)) {
		throw new Error(
			'narrow-inbound: yaml parse/cst.js no longer re-exports cst-visit.js; review scripts/narrow-inbound.mjs'
		);
	}
	return source.replace(CST_VISIT, '');
}

export function narrowInbound() {
	return {
		name: 'loam-narrow-inbound',
		enforce: 'pre',
		transform(code, id) {
			if (BOOTSTRAP_REGISTRY.test(id)) return { code: narrowBootstrapRegistry(code), map: null };
			if (YAML_CST.test(id)) return { code: narrowYamlCst(code), map: null };
			return null;
		},
	};
}
