/**
 * What `schema:build` generates, as pure functions, so the package's tests compile the same
 * validators and compare the committed files with a fresh generation.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

export const packageRoot = resolve(here, '..');
const repositoryRoot = resolve(packageRoot, '../../../..');

const corePath = (version) => resolve(repositoryRoot, `spec/plugin-manifest.core.v${version}.json`);
const VERSION_PATH = resolve(repositoryRoot, 'spec/VERSION');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const schemaPath = (name) => resolve(packageRoot, `schemas/${name}.json`);

/**
 * The Ajv options every schema in this package compiles under. `inlineRefs: false` shares a core
 * definition's function between the two paths a closing profile reaches it by, which is smaller.
 */
export const AJV_OPTIONS = { strict: true, allErrors: true, inlineRefs: false };

/** The core's definitions: version 1, which profile versions 1 and 2 conform to, or version 2, which version 3 does. */
export const readCore = (version = 1) => json(corePath(version));
export const readSchema = (name, version = 1) => json(schemaPath(`${name}.v${version}`));
export const readShapeSchema = () => json(schemaPath('json-schema-shape'));

function createAjv(options = {}) {
	const Ajv2020 = require('ajv/dist/2020').default;
	return new Ajv2020({ ...AJV_OPTIONS, ...options });
}

/**
 * Strip purely annotational keywords (`title`, `description`, `$comment`) from a JSON Schema tree
 * before compiling standalone validators. Keeps `properties` entries with those names intact so
 * object schemas declaring a property called `description` or `title` validate identically.
 */
export function stripAnnotations(node) {
	if (Array.isArray(node)) return node.map(stripAnnotations);
	if (node === null || typeof node !== 'object') return node;
	const out = {};
	for (const [key, value] of Object.entries(node)) {
		if (key === 'title' || key === 'description' || key === '$comment') continue;
		if (
			(key === 'properties' ||
				key === 'patternProperties' ||
				key === '$defs' ||
				key === 'definitions' ||
				key === 'dependentSchemas') &&
			value !== null &&
			typeof value === 'object' &&
			!Array.isArray(value)
		) {
			const map = {};
			for (const [propKey, propVal] of Object.entries(value)) {
				map[propKey] = stripAnnotations(propVal);
			}
			out[key] = map;
		} else if (
			key === 'const' ||
			key === 'enum' ||
			key === 'default' ||
			key === 'examples' ||
			key === 'dependentRequired'
		) {
			out[key] = value;
		} else {
			out[key] = stripAnnotations(value);
		}
	}
	return out;
}

/**
 * An Ajv instance with the cores and the schemas added. The manifest is version 5, the one
 * schema that reads all five versions (phase 2 specification, 8.1; phase 5 specification, 9.1; phase 7
 * specification, 5.3), on core version 2; version 2 stays added for the projection's layout, and `app-manifest.v1.json`
 * stays committed and is added by the test that holds every valid version 1 case valid.
 */
export function schemaAjv(options = {}) {
	const { stripDocs = false, ...ajvOptions } = options;
	const prep = stripDocs ? stripAnnotations : (x) => x;
	const ajv = createAjv(ajvOptions);
	ajv.addSchema(prep(readCore()));
	ajv.addSchema(prep(readCore(2)));
	ajv.addSchema(prep(readSchema('app-manifest', 2)));
	ajv.addSchema(prep(readSchema('app-manifest', 3)));
	ajv.addSchema(prep(readSchema('app-manifest', 4)));
	ajv.addSchema(prep(readSchema('app-manifest', 5)));
	ajv.addSchema(prep(readSchema('app-manifest', 6)));
	for (const name of ['deployment', 'projection']) ajv.addSchema(prep(readSchema(name)));
	// Version 2 of the deployment file and the projection (phase 2 specification, 2.2 and 4.2).
	for (const name of ['deployment', 'projection']) ajv.addSchema(prep(readSchema(name, 2)));
	// Version 3, with the deployment's identity (phase 3 specification, 2.2).
	for (const name of ['deployment', 'projection']) ajv.addSchema(prep(readSchema(name, 3)));
	// Version 4, with the host that serves it (phase 6 specification, 3.3).
	for (const name of ['deployment', 'projection']) ajv.addSchema(prep(readSchema(name, 4)));
	// Version 5, with agent packs (phase 5 specification, 9.6).
	for (const name of ['deployment', 'projection']) ajv.addSchema(prep(readSchema(name, 5)));
	ajv.addSchema(prep(readSchema('pack-manifest', 1)));
	return ajv;
}

/** An Ajv instance with only `loam.server.toml`'s schema, which nothing in the page reads. */
export function serverAjv(options = {}) {
	const { stripDocs = false, ...ajvOptions } = options;
	const prep = stripDocs ? stripAnnotations : (x) => x;
	const ajv = createAjv(ajvOptions);
	ajv.addSchema(prep(readSchema('server')));
	return ajv;
}

/**
 * An Ajv instance with the core and `loam-plugin.toml`'s schema (phase 5 no-terminal amendment, 4.2), which only a
 * deployer's tool reads: `loam plugin check`, `loam plugin pack`, and the desktop's Rust reader of the same rules.
 */
export function pluginAjv(options = {}) {
	const ajv = createAjv(options);
	ajv.addSchema(readCore());
	ajv.addSchema(readSchema('loam-plugin'));
	return ajv;
}

/**
 * Standalone output still `require`s Ajv's small runtime helpers; turn them into imports. Nothing
 * reads an error's `schemaPath` or a compiled validator's `.schema` metadata, and factoring Ajv's
 * repeated error-push, concat, evaluated-reset and object-guard boilerplate into tiny local helpers
 * cuts the page's standalone validator size by >25% with identical runtime behavior.
 */
export function toModule(source, { compact = false } = {}) {
	const imports = [];
	let body = source
		.replace(/require\("(ajv\/dist\/runtime\/[a-z0-9]+)"\)/g, (_match, path) => {
			const name = `__ajvRuntime${imports.length}`;
			// CommonJS interop differs between bundlers and Node; accept either shape.
			imports.push(
				`import ${name}Module from ${JSON.stringify(`${path}.js`)};`,
				`const ${name} = { default: typeof ${name}Module === 'function' ? ${name}Module : ${name}Module.default };`
			);
			return name;
		})
		.replace(/schemaPath:"[^"]*",/g, '');
	const helpers = [];
	if (compact) {
		// Nothing in the browser reads `validateN.schema`; dropping the assignment and inlining
		// `schemaN.<path>` leaf literals (e.g. `enum` arrays for `allowedValues`) lets the bundler
		// drop ~20 KB of embedded JSON Schema objects that would otherwise stay alive for one array.
		body = body.replace(/\bvalidate\d+\.schema = schema\d+;/g, '');
		const schemas = new Map();
		for (const m of body.matchAll(
			/const (schema\d+) = (\{[\s\S]*?\}|\[[\s\S]*?\]);(?=(?:const |function |export |let |var |validate|\n|$))/g
		)) {
			try {
				schemas.set(m[1], { full: m[0], value: JSON.parse(m[2]) });
			} catch {
				// Leave non-JSON literals untouched.
			}
		}
		if (schemas.size > 0) {
			// Inline `schemaN.a.b` or `schemaN["a"]["b"]` reads (used by Ajv for `allowedValues` / `equal`),
			// matching string literals first so schema-shaped text inside quotes is never rewritten.
			body = body.replace(
				/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(schema\d+)((?:\.[A-Za-z_$][\w$]*|\["(?:\\.|[^"\\])*"\]|\[\d+\])+)/g,
				(full, name, pathStr) => {
					if (!name) return full;
					const entry = schemas.get(name);
					if (!entry) return full;
					let cur = entry.value;
					for (const seg of pathStr.matchAll(
						/\.([A-Za-z_$][\w$]*)|\["((?:\\.|[^"\\])*)"\]|\[(\d+)\]/g
					)) {
						const key =
							seg[1] ?? (seg[2] !== undefined ? JSON.parse(`"${seg[2]}"`) : Number(seg[3]));
						if (cur === null || cur === undefined || !Object.hasOwn(cur, key)) return full;
						cur = cur[key];
					}
					return JSON.stringify(cur);
				}
			);
			// Remove any `const schemaN = ...;` declaration that is no longer referenced anywhere.
			for (const [name, { full }] of schemas) {
				const count = (body.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length;
				if (count === 1) body = body.replace(full, '');
			}
		}
		// Reuse compiled `patternN.source` only when `RegExp#source` is byte-identical to the raw JSON
		// Schema pattern string (patterns containing `/` escape to `\/` in `.source`).
		const patternSources = new Map();
		for (const m of body.matchAll(
			/const (pattern\d+) = new RegExp\(("(?:\\.|[^"\\])*"),\s*"u"\);/g
		)) {
			try {
				const raw = JSON.parse(m[2]);
				if (typeof raw === 'string' && new RegExp(raw, 'u').source === raw) {
					patternSources.set(m[2], m[1]);
				}
			} catch {
				// Leave non-literal patterns untouched.
			}
		}
		// Internal validator functions (not exported) can take positional args instead of allocating
		// and destructuring `{instancePath,parentData,parentDataProperty,rootData,dynamicAnchors}` on
		// every recursive sub-validator call (~10 KB minified + fewer per-call allocations).
		const exportedFns = new Set();
		for (const m of body.matchAll(/export const \w+ = (validate\d+);/g)) exportedFns.add(m[1]);
		for (const m of body.matchAll(/root\d+ = \{validate: (validate\d+)\};/g)) exportedFns.add(m[1]);
		const positionalFns = new Set();
		body = body.replace(
			/function (validate\d+)\(data, \{instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors=\{\}\}=\{\}\)\{/g,
			(full, fnName) => {
				if (exportedFns.has(fnName)) return full;
				positionalFns.add(fnName);
				return `function ${fnName}(data,instancePath="",parentData,parentDataProperty,rootData=data,dynamicAnchors={}){`;
			}
		);
		if (positionalFns.size > 0) {
			body = body.replace(
				/\b(validate\d+)\(([^,]+), \{instancePath:([^\n;{}]*?),parentData:([^\n;{}]*?),parentDataProperty:([^\n;{}]*?),rootData,dynamicAnchors\}\)/g,
				(full, fnName, d, p, pd, pp) =>
					positionalFns.has(fnName)
						? `${fnName}(${d},${p},${pd},${pp},rootData,dynamicAnchors)`
						: full
			);
			body = body.replace(
				/\b(validate\d+)\(([^,]+), \{instancePath,parentData,parentDataProperty,rootData,dynamicAnchors\}\)/g,
				(full, fnName, d) =>
					positionalFns.has(fnName)
						? `${fnName}(${d},instancePath,parentData,parentDataProperty,rootData,dynamicAnchors)`
						: full
			);
			for (const fnName of positionalFns) {
				if (new RegExp(`\\b${fnName}\\([^\\n;]*\\{instancePath`).test(body)) {
					throw new Error(`Unrewritten positional validator call to ${fnName}`);
				}
			}
		}
		body = body.replace(
			/if\((evaluated\d+)\.dynamicProps\)\{\1\.props = undefined;\}if\(\1\.dynamicItems\)\{\1\.items = undefined;\}/g,
			'__r($1);'
		);
		body = body.replace(
			/if\(!\((validate\d+)\(([^,]+), \{instancePath:([^\n;{}]*?),parentData:([^\n;{}]*?),parentDataProperty:([^\n;{}]*?),rootData,dynamicAnchors\}\)\)\)\{vErrors = vErrors === null \? \1\.errors : vErrors\.concat\(\1\.errors\);errors = vErrors\.length;\}/g,
			'if(!__s($1,$2,$3,$4,$5,rootData,dynamicAnchors)){vErrors=__c(vErrors,$1.errors);errors=vErrors.length;}'
		);
		body = body.replace(
			/\{instancePath:([^\n;{}]*?),parentData:([^\n;{}]*?),parentDataProperty:([^\n;{}]*?),rootData,dynamicAnchors\}/g,
			'__x($1,$2,$3,rootData,dynamicAnchors)'
		);
		body = body.replace(
			/vErrors = vErrors === null \? (validate\d+\.errors) : vErrors\.concat\(\1\);/g,
			'vErrors=__c(vErrors,$1);'
		);
		body = body.replace(
			/const (err\d+) = \{\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__e0(vErrors);'
		);
		// Factor common error shapes (`required`, `type`, `pattern`, limit keywords) and generic error push.
		body = body.replace(
			/const (err\d+) = \{instancePath:([^\n;{}]*?),keyword:"required",params:\{missingProperty:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__eq(vErrors,$2,$3);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath,keyword:"required",params:\{missingProperty:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__eq(vErrors,instancePath,$2);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath:([^\n;{}]*?),keyword:"type",params:\{type:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__et(vErrors,$2,$3);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath,keyword:"type",params:\{type:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__et(vErrors,instancePath,$2);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath:([^\n;{}]*?),keyword:"pattern",params:\{pattern:\s*("(?:\\.|[^"\\])*")\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			(_m, _e, p, lit) => {
				const pat = patternSources.get(lit);
				return `vErrors=__ep(vErrors,${p},${pat ? `${pat}.source` : lit});`;
			}
		);
		body = body.replace(
			/const (err\d+) = \{instancePath,keyword:"pattern",params:\{pattern:\s*("(?:\\.|[^"\\])*")\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			(_m, _e, lit) => {
				const pat = patternSources.get(lit);
				return `vErrors=__ep(vErrors,instancePath,${pat ? `${pat}.source` : lit});`;
			}
		);
		body = body.replace(
			/const (err\d+) = \{instancePath:([^\n;{}]*?),keyword:("[^"]+"),params:\{limit:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__el(vErrors,$2,$3,$4);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath,keyword:("[^"]+"),params:\{limit:([^}]+)\}\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__el(vErrors,instancePath,$2,$3);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath:([^\n;{}]*?),keyword:("[^"]+"),params:(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__e(vErrors,$2,$3,$4);'
		);
		body = body.replace(
			/const (err\d+) = \{instancePath,keyword:("[^"]+"),params:(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})\};if\(vErrors === null\)\{vErrors = \[\1\];\}else \{vErrors\.push\(\1\);\}/g,
			'vErrors=__e(vErrors,instancePath,$2,$3);'
		);
		body = body.replace(
			/(\bdata\d*\b) && typeof \1 == "object" && !Array\.isArray\(\1\)/g,
			'__o($1)'
		);
		// Compact `allErrors: false` fail-fast error returns (`validate-shape.generated.js`).
		body = body.replace(
			/(validate\d+)\.errors = \[\{instancePath:([^\n;{}]*?),keyword:("[^"]+"),params:(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})\}\];return false;/g,
			'return __f($1,$2,$3,$4);'
		);
		body = body.replace(
			/(validate\d+)\.errors = \[\{instancePath,keyword:("[^"]+"),params:(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})\}\];return false;/g,
			'return __f($1,instancePath,$2,$3);'
		);
		if (body.includes('__f('))
			helpers.push('const __f=(f,p,k,a)=>(f.errors=[{instancePath:p,keyword:k,params:a}],!1);');
		if (
			body.includes('__e(') ||
			body.includes('__eq(') ||
			body.includes('__et(') ||
			body.includes('__ep(') ||
			body.includes('__el(')
		)
			helpers.push(
				'const __e=(v,p,k,a)=>{const o={instancePath:p,keyword:k,params:a};return v===null?[o]:(v.push(o),v);};'
			);
		if (body.includes('__eq('))
			helpers.push('const __eq=(v,p,m)=>__e(v,p,"required",{missingProperty:m});');
		if (body.includes('__et(')) helpers.push('const __et=(v,p,t)=>__e(v,p,"type",{type:t});');
		if (body.includes('__ep(')) helpers.push('const __ep=(v,p,r)=>__e(v,p,"pattern",{pattern:r});');
		if (body.includes('__el(')) helpers.push('const __el=(v,p,k,l)=>__e(v,p,k,{limit:l});');
		if (body.includes('__e0(')) helpers.push('const __e0=(v)=>v===null?[{}]:(v.push({}),v);');
		if (body.includes('__c(')) helpers.push('const __c=(v,e)=>v===null?e:v.concat(e);');
		if (body.includes('__r('))
			helpers.push(
				'const __r=(e)=>{if(e.dynamicProps)e.props=void 0;if(e.dynamicItems)e.items=void 0;};'
			);
		if (body.includes('__x(') || body.includes('__s('))
			helpers.push(
				'const __x=(p,d,k,r,a)=>({instancePath:p,parentData:d,parentDataProperty:k,rootData:r,dynamicAnchors:a});'
			);
		if (body.includes('__s(')) helpers.push('const __s=(f,v,p,d,k,r,a)=>f(v,__x(p,d,k,r,a));');
		if (body.includes('__o('))
			helpers.push('const __o=(d)=>d&&typeof d=="object"&&!Array.isArray(d);');

		// Fixed-point alpha-equivalent deduplication of internal validator functions: `validateManifest`
		// (v5 / core v2) and `validateProjection` (v2 / core v1) emit identical sub-validators for shared
		// definitions under different generated IDs. Merging exact alpha-equivalent internal functions
		// eliminates ~20 KB minified with zero behavioral change.
		const fnBlockRe =
			/function (validate\d+)\(data,instancePath="",parentData,parentDataProperty,rootData=data,dynamicAnchors=\{\}\)\{[\s\S]*?\}\1\.evaluated = \{[^\n]*?\};(?=(?:function |const |export |validate|$))/g;
		const replaceIdentOutsideStrings = (src, ident, replacement) =>
			src.replace(
				new RegExp(`"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|(\\b${ident}\\b)`, 'g'),
				(tok, matched) => (matched ? replacement : tok)
			);
		const alphaCanon = (code, selfName) => {
			const stripped = replaceIdentOutsideStrings(
				code.replace(/\/\*# sourceURL=[^*]+\*\//g, ''),
				selfName,
				'SELF'
			);
			const ids = new Map();
			let next = 0;
			// Match string literals first so identifier-shaped text inside quotes (e.g. `"data1"`,
			// `"validate53"`) is never alpha-renamed; never rename free `schemaN` references.
			return stripped.replace(
				/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(_errs|valid|_valid|data|missing|key|i|props|items|ifClause|passingSchemas|evaluated)\d+\b/g,
				(tok, prefix) => {
					if (!prefix) return tok;
					let id = ids.get(tok);
					if (!id) {
						id = `V${next++}`;
						ids.set(tok, id);
					}
					return id;
				}
			);
		};
		for (let pass = 0; pass < 10; pass++) {
			const seen = new Map();
			const merges = new Map();
			for (const m of body.matchAll(fnBlockRe)) {
				const fnName = m[1];
				if (exportedFns.has(fnName)) continue;
				const key = alphaCanon(m[0], fnName);
				const canon = seen.get(key);
				if (canon) merges.set(fnName, { canon, full: m[0] });
				else seen.set(key, fnName);
			}
			if (merges.size === 0) break;
			for (const [dup, { canon, full }] of merges) {
				body = body.replace(full, '');
				body = replaceIdentOutsideStrings(body, dup, canon);
			}
		}
	}
	if (/\brequire\(/.test(body)) throw new Error('Unexpected require() in the generated validators');
	return `${[...imports, ...helpers].join('\n')}\n${body.replace(/^"use strict";/, '')}`;
}

/**
 * The standalone validators as ESM source, by file name in dist/. A schema that does not compile
 * strictly, or a `$ref` that does not resolve against spec/, throws here and fails the build.
 *
 * Five files, because the package has `sideEffects: false`: a page that imports only `checkManifest`
 * and `checkProjection` carries neither the core's validator nor the deployment file's, and nothing but the hosted
 * server loads the server configuration's, and nothing but a deployer's tool the plugin manifest's.
 */
export function compileValidators() {
	const code = { source: true, esm: true, lines: false };
	const standalone = require('ajv/dist/standalone').default;
	const core = readCore();
	const shape = createAjv({ strict: false, allErrors: false, messages: false, code });
	shape.addSchema(stripAnnotations(readShapeSchema()));
	return {
		// No messages in the page's validator, about 35,000 bytes of 290,000 minified: a refusal quotes
		// `messageOf`'s rebuilding of Ajv's (`src/validator-messages.ts`, #3141).
		'validate.generated.js': toModule(
			standalone(schemaAjv({ code, messages: false, stripDocs: true }), {
				validateManifest: readSchema('app-manifest', 6).$id,
				// Version 2's: `checkProjection` reads a version 3 projection's `identity` and a version 4 one's
				// `host` by hand, as stage A does, and the rest with this (phase 3 specification, 2.2 and 13; phase 6
				// specification, 14). `dist` and its projection are written together.
				validateProjection: readSchema('projection', 2).$id,
			}),
			{ compact: true }
		),
		'validate-host.generated.js': toModule(
			standalone(schemaAjv({ code, stripDocs: true }), {
				validateCoreManifest: `${core.$id}#/$defs/manifest`,
				validateDeployment: readSchema('deployment').$id,
				validateDeploymentV2: readSchema('deployment', 2).$id,
				validateDeploymentV3: readSchema('deployment', 3).$id,
				validateDeploymentV4: readSchema('deployment', 4).$id,
				validateDeploymentV5: readSchema('deployment', 5).$id,
			}),
			{ compact: true }
		),
		'validate-shape.generated.js': toModule(
			standalone(shape, { validateSchemaShape: readShapeSchema().$id }),
			{ compact: true }
		),
		// The hosted server's own file (phase 6 specification, 3.2): only `/server` loads it.
		'validate-server.generated.js': toModule(
			standalone(serverAjv({ code, stripDocs: true }), {
				validateServerConfig: readSchema('server').$id,
			}),
			{ compact: true }
		),
		// A plugin bundle's manifest (phase 5 no-terminal amendment, 4.2): only `/plugin` loads it.
		'validate-plugin.generated.js': toModule(
			standalone(pluginAjv({ code }), { validatePluginManifest: readSchema('loam-plugin').$id })
		),
	};
}

/** Follows a reference within either core or a schema document. */
function resolveRef(ref, document, core) {
	const [id, fragment = ''] = ref.split('#');
	// A version 2 projection's boot record holds a manifest's layout (phase 2 specification, 2.2).
	const manifest = readSchema('app-manifest', 2);
	const coreV2 = readCore(2);
	const from =
		id === core.$id
			? core
			: id === coreV2.$id
				? coreV2
				: id === ''
					? document
					: id === manifest.$id
						? manifest
						: undefined;
	if (!from) throw new Error(`Unresolved $ref ${ref}`);
	const target = fragment
		.split('/')
		.slice(1)
		.reduce((at, part) => at?.[part], from);
	if (target === undefined) throw new Error(`Unresolved $ref ${ref}`);
	return { schema: target, document: from };
}

const SKIPPED = new Set([
	'$schema',
	'$id',
	'$defs',
	'$ref',
	'allOf',
	'if',
	'then',
	'else',
	'unevaluatedProperties',
]);

/** `a` narrowed by `b`: every keyword of both, nested schemas merged and refused values dropped. */
function narrow(a, b) {
	if (a === undefined || a === false || b === false) return a === undefined ? b : false;
	const merged = { ...a, ...b };
	if (a.properties && b.properties) {
		merged.properties = { ...a.properties };
		for (const [name, schema] of Object.entries(b.properties))
			merged.properties[name] = narrow(a.properties[name], schema);
	}
	if (a.items && b.items) merged.items = narrow(a.items, b.items);
	if (a.required && b.required) merged.required = [...new Set([...a.required, ...b.required])];
	if (merged.enum && b.not?.const !== undefined)
		merged.enum = merged.enum.filter((value) => value !== b.not.const);
	return merged;
}

/**
 * One self-contained schema: every `$ref` inlined and merged with its siblings, which is what
 * validation does and what json-schema-to-typescript's own resolver does not (it lets a sibling
 * `properties` replace the target's). `true` keeps the core's definition, and a key set to `false`
 * stays `false` so a later merge cannot bring it back; {@link withoutRefused} drops it.
 */
function flatten(node, document, core) {
	if (typeof node !== 'object' || node === null) return node;
	if (Array.isArray(node)) return node.map((item) => flatten(item, document, core));
	const target = node.$ref ? resolveRef(node.$ref, document, core) : undefined;
	const base = target ? flatten(target.schema, target.document, core) : {};
	const own = {};
	for (const [key, value] of Object.entries(node)) {
		if (SKIPPED.has(key) || key === 'propertyNames') continue;
		if (key === 'properties') {
			own.properties = Object.fromEntries(
				Object.entries(value).map(([name, schema]) => [
					name,
					schema === true ? {} : flatten(schema, document, core),
				])
			);
		} else if (key === 'items' || key === 'additionalProperties' || key === 'oneOf') {
			own[key] = flatten(value, document, core);
		} else own[key] = value;
	}
	return narrow(base, own);
}

function withoutRefused(node) {
	if (typeof node !== 'object' || node === null) return node;
	if (Array.isArray(node)) return node.map(withoutRefused);
	const out = {};
	for (const [key, value] of Object.entries(node)) {
		if (key === 'properties') {
			out.properties = Object.fromEntries(
				Object.entries(value)
					.filter(([, schema]) => schema !== false)
					.map(([name, schema]) => [name, withoutRefused(schema)])
			);
		} else if (key === 'items' || key === 'additionalProperties' || key === 'oneOf') {
			out[key] = withoutRefused(value);
		} else out[key] = value;
	}
	return out;
}

/** A flattened node with no named keys is data: it stays open. Everything else is closed. */
function closeForTypes(node) {
	if (typeof node !== 'object' || node === null) return node;
	if (Array.isArray(node)) return node.map(closeForTypes);
	const out = {};
	for (const [key, value] of Object.entries(node)) {
		if (key === 'description' || key === 'default' || key === 'not') continue;
		if (key === 'properties') {
			out.properties = Object.fromEntries(
				Object.entries(value).map(([name, schema]) => [name, closeForTypes(schema)])
			);
		} else if (key === 'items' || key === 'additionalProperties' || key === 'oneOf') {
			out[key] = closeForTypes(value);
		} else out[key] = value;
	}
	if (out.type === 'object' && out.additionalProperties === undefined)
		out.additionalProperties = out.properties === undefined;
	return out;
}

/** `src/_generated/types.ts`, from the flattened schemas. */
export async function generateTypes() {
	const { compile } = await import('json-schema-to-typescript');
	const core = readCore();
	const options = {
		bannerComment: '',
		additionalProperties: false,
		style: { useTabs: true, singleQuote: true, printWidth: 100 },
	};
	const parts = [];
	for (const [schema, version, name] of [
		['app-manifest', 1, 'ManifestV1'],
		['app-manifest', 2, 'ManifestV2'],
		['app-manifest', 3, 'ManifestV3'],
		['app-manifest', 4, 'ManifestV4'],
		['app-manifest', 5, 'ManifestV5'],
		['app-manifest', 6, 'ManifestV6'],
		['deployment', 1, 'DeploymentV1'],
		['projection', 1, 'ProjectionV1'],
		['deployment', 2, 'DeploymentV2'],
		['projection', 2, 'ProjectionV2'],
		['deployment', 3, 'DeploymentV3'],
		['projection', 3, 'ProjectionV3'],
		['deployment', 4, 'DeploymentV4'],
		['projection', 4, 'ProjectionV4'],
		['deployment', 5, 'DeploymentV5'],
		['projection', 5, 'ProjectionV5'],
		['pack-manifest', 1, 'PackManifestV1'],
		['server', 1, 'ServerConfigV1'],
		['loam-plugin', 1, 'PluginManifestV1'],
	]) {
		const document = readSchema(schema, version);
		const { title: _title, ...flat } = closeForTypes(
			withoutRefused(flatten(document, document, core))
		);
		const compileOptions =
			name === 'PackManifestV1' ||
			name === 'ProjectionV5' ||
			name === 'ManifestV4' ||
			name === 'ManifestV5' ||
			name === 'ManifestV6'
				? { ...options, maxItems: -1 }
				: options;
		parts.push(await compile(flat, name, compileOptions));
	}
	// Every schema's types in one module, which grows with each version: generated, never edited.
	return `// Generated by scripts/schema-build.mjs from schemas/ and spec/. Do not edit.\n\n${parts.join('\n')}`;
}

/** The keys each object admits, by pointer with `*` for an index or a free name. */
function admittedKeys(node, pointer = '', found = {}) {
	if (typeof node !== 'object' || node === null) return found;
	if (node.properties) {
		found[pointer] = Object.keys(node.properties);
		for (const [name, schema] of Object.entries(node.properties))
			admittedKeys(schema, `${pointer}/${name}`, found);
	}
	const inner = node.items ?? node.additionalProperties;
	if (typeof inner === 'object') {
		found[pointer] ??= [];
		admittedKeys(inner, `${pointer}/*`, found);
	}
	return found;
}

/** `src/_generated/facts.ts`: the contract version and the name pattern. */
export function generateFacts() {
	const core = readCore();
	const version = readFileSync(VERSION_PATH, 'utf8').trim();
	return [
		'// Generated by scripts/schema-build.mjs from schemas/ and spec/. Do not edit.',
		'',
		'/** The AFD contract version this shell follows (spec/VERSION). */',
		`export const AFD_CONTRACT = ${JSON.stringify(version)};`,
		'',
		"/** The core's command name pattern. */",
		`export const COMMAND_NAME_PATTERN = ${JSON.stringify(core.$defs.commandName.pattern)};`,
		'',
	].join('\n');
}

/**
 * `src/_generated/admitted-keys.ts`: the admitted keys, a file apart from the facts because only the refusal
 * mapping reads them, which the page loads only when a manifest or projection is refused (#3143).
 */
export function generateAdmittedKeys() {
	const core = readCore();
	const admitted = {};
	for (const [schema, schemaVersion, name] of [
		['app-manifest', 6, 'manifest'],
		['deployment', 1, 'deployment'],
		// Version 3's keys are version 2's and `identity`'s, which `readDeployment` reports itself, so the
		// page's `apps` row carries no table of them (phase 3 specification, 13).
		['deployment', 2, 'deploymentV2'],
		// `checkProjection` checks a version 3 projection's `identity` before the validator, so no error names
		// a key inside it: version 2's keys are the table.
		['projection', 2, 'projection'],
	]) {
		const document = readSchema(schema, schemaVersion);
		admitted[name] = admittedKeys(withoutRefused(flatten(document, document, core)));
	}
	return [
		'// Generated by scripts/schema-build.mjs from schemas/ and spec/. Do not edit.',
		'',
		'/** The keys each object admits, by pointer with `*` for an index or a free name. */',
		`export const ADMITTED_KEYS: Record<string, Record<string, readonly string[]>> = ${JSON.stringify(admitted, null, '\t')};`,
		'',
	].join('\n');
}
