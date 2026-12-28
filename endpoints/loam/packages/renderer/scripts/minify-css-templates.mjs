/**
 * minifyCssTemplates: a Vite plugin that minifies static CSS inside FAST-AF `css\`...\`` and
 * `css.partial\`...\`` tagged template literals at build time (stripping CSS comments and collapsing
 * formatting whitespace while preserving quoted strings, `calc()` operator spacing, `${...}`
 * interpolations, and any comment that holds one). Lives in `loam-renderer/scripts/` beside
 * `module-record.mjs` so both the renderer frame build and `loam-web` share it cleanly
 * (`architecture.json`).
 */

const CSS_TAG_HINT = /\bcss(?:\s*\.\s*partial)?\s*`/;
const HTML_TAG_HINT = /\bhtml\s*(?:<[^>]*>\s*)?`/;

function isCssTag(tag) {
	if (!tag) return false;
	if (tag.type === 'Identifier' && tag.name === 'css') return true;
	return (
		tag.type === 'MemberExpression' &&
		!tag.computed &&
		tag.object?.type === 'Identifier' &&
		tag.object.name === 'css' &&
		tag.property?.type === 'Identifier' &&
		tag.property.name === 'partial'
	);
}

function minifyCssQuasi(
	css,
	{ preserveStart = false, preserveEnd = false, quote = '', inComment = false } = {}
) {
	const tokens = [];
	let i = 0;
	let buf = '';
	let q = quote;
	let comment = inComment;
	const flush = () => {
		if (buf) {
			tokens.push({ kind: 'code', text: buf });
			buf = '';
		}
	};
	while (i < css.length) {
		if (comment) {
			// The comment holds a `${...}`: it stays as written, so the value stays inside it.
			const end = css.indexOf('*/', i);
			const stop = end === -1 ? css.length : end + 2;
			tokens.push({ kind: 'comment', text: css.slice(i, stop) });
			comment = end === -1;
			i = stop;
			continue;
		}
		if (q) {
			flush();
			let j = i;
			while (j < css.length) {
				if (css[j] === '\\') {
					j += 2;
					continue;
				}
				if (css[j] === q) {
					j += 1;
					q = '';
					break;
				}
				j += 1;
			}
			tokens.push({ kind: 'str', text: css.slice(i, j) });
			i = j;
			continue;
		}
		const ch = css[i];
		if (ch === '"' || ch === "'") {
			flush();
			q = ch;
			let j = i + 1;
			while (j < css.length) {
				if (css[j] === '\\') {
					j += 2;
					continue;
				}
				if (css[j] === q) {
					j += 1;
					q = '';
					break;
				}
				j += 1;
			}
			tokens.push({ kind: 'str', text: css.slice(i, j) });
			i = j;
			continue;
		}
		if (ch === '/' && css[i + 1] === '*') {
			const end = css.indexOf('*/', i + 2);
			if (end === -1) {
				// `preserveEnd` means a `${...}` follows, so the comment crosses it.
				if (preserveEnd) {
					flush();
					tokens.push({ kind: 'comment', text: css.slice(i) });
				}
				comment = true;
				i = css.length;
				break;
			}
			const prevChar = buf.length > 0 ? buf[buf.length - 1] : '';
			const nextChar = css[end + 2] ?? '';
			// Only emit a separator when removing the comment would fuse two identifier/number tokens
			// (e.g. `1px/**/solid` -> `1px solid`), never between selector punctuation (`a/**/.b`, `div/**/#id`).
			if (/[\w$\\-]/.test(prevChar) && /[\w$\\-]/.test(nextChar)) {
				buf += ' ';
			}
			i = end + 2;
			continue;
		}
		buf += ch;
		i += 1;
	}
	flush();

	let out = '';
	for (let t = 0; t < tokens.length; t++) {
		const tok = tokens[t];
		if (tok.kind !== 'code') {
			out += tok.text;
			continue;
		}
		let s = tok.text
			.replace(/\s+/g, ' ')
			.replace(/\s*([{},])\s*/g, '$1')
			.replace(/(?<!:)\s*;\s*/g, ';')
			.replace(/:\s+;\s*/g, ': ;')
			.replace(/:\s+(?=[^;}\s])/g, ':')
			.replace(/\(\s+/g, '(')
			.replace(/\s+\)/g, ')')
			.replace(/(?<!:\s);}/g, '}');
		if (tokens[t + 1]?.kind === 'str') {
			s = s.replace(/:\s+$/, ':');
		}
		out += s;
	}
	if (!preserveStart && !quote) out = out.replace(/^ /, '');
	if (!preserveEnd && !q) out = out.replace(/ $/, '');
	return { text: out, quote: q, inComment: comment };
}

/**
 * Minify one CSS text chunk safely, preserving quoted strings (`'...'`, `"..."`), `calc(...)`
 * binary operator spacing, and leading/trailing whitespace adjacent to `${...}` interpolation
 * boundaries.
 */
export function minifyCssChunk(css, { preserveStart = false, preserveEnd = false } = {}) {
	return minifyCssQuasi(css, { preserveStart, preserveEnd }).text;
}

/**
 * Minify every `css\`...\`` and `css.partial\`...\`` tagged template expression in `source` using
 * Rollup/Rolldown's AST, threading quote and block-comment state across `${...}` interpolations.
 */
export function minifyCssTemplatesInSource(source, parse) {
	if (!CSS_TAG_HINT.test(source)) return null;
	const ast = parse(source);
	const edits = [];
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (
			node.type === 'TaggedTemplateExpression' &&
			isCssTag(node.tag) &&
			node.quasi?.type === 'TemplateLiteral'
		) {
			const quasis = node.quasi.quasis;
			let quote = '';
			let inComment = false;
			for (let idx = 0; idx < quasis.length; idx++) {
				const q = quasis[idx];
				const raw = q.value?.raw;
				if (typeof raw !== 'string') continue;
				const res = minifyCssQuasi(raw, {
					preserveStart: idx > 0,
					preserveEnd: idx < quasis.length - 1,
					quote,
					inComment,
				});
				quote = res.quote;
				inComment = res.inComment;
				if (raw.length > 0 && res.text !== raw) {
					edits.push({ start: q.start, end: q.end, text: res.text });
				}
			}
		}
		for (const key of Object.keys(node)) {
			if (key === 'start' || key === 'end' || key === 'type') continue;
			const val = node[key];
			if (Array.isArray(val)) {
				for (const item of val) visit(item);
			} else if (val && typeof val === 'object') {
				visit(val);
			}
		}
	};
	visit(ast);
	if (edits.length === 0) return null;
	edits.sort((a, b) => b.start - a.start);
	let next = source;
	for (const edit of edits) {
		next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
	}
	return next;
}

export function minifyCssTemplates() {
	return {
		name: 'loam-minify-css-templates',
		transform(code, id) {
			if (!CSS_TAG_HINT.test(code)) return null;
			if (id.includes('?inline')) return null;
			const next = minifyCssTemplatesInSource(code, (src) => this.parse(src));
			return next === null ? null : { code: next, map: null };
		},
	};
}

const RAW_HTML_TAGS = /<(?:pre|code|textarea|script|style)\b/i;

/**
 * Minify one static chunk of a FAST-AF `html\`...\`` template literal without changing rendered
 * whitespace or text semantics:
 * - Strips HTML comments (`<!-- ... -->`) outside quoted attribute values (never touching FAST
 *   hydration markers or directives).
 * - Preserves text-node whitespace verbatim so elements with `white-space: pre-wrap` / `pre-line`
 *   never lose newlines or indentation.
 * - Collapses whitespace runs inside open/close tags (`<div\n\t\tpart="x"\n\t>` -> `<div part="x">`)
 *   while preserving quoted attribute values and interpolation boundary whitespace.
 */
function minifyHtmlQuasi(
	html,
	{ preserveStart = false, preserveEnd = false, inTag = false, quote = '' } = {}
) {
	let out = '';
	let i = 0;
	let tag = inTag;
	let q = quote;
	while (i < html.length) {
		const ch = html[i];
		if (!tag) {
			if (ch === '<' && html.startsWith('<!--', i)) {
				const end = html.indexOf('-->', i + 4);
				if (end !== -1) {
					i = end + 3;
					continue;
				}
			}
			if (ch === '<' && /[a-zA-Z!/]/.test(html[i + 1] ?? '')) {
				tag = true;
				out += ch;
				i += 1;
				continue;
			}
			out += ch;
			i += 1;
		} else {
			if (q) {
				out += ch;
				if (ch === q) q = '';
				i += 1;
				continue;
			}
			if (ch === '"' || ch === "'") {
				q = ch;
				out += ch;
				i += 1;
				continue;
			}
			if (ch === '>') {
				out = out.replace(/[ \t]+$/, '');
				out += '>';
				tag = false;
				i += 1;
				continue;
			}
			if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
				let j = i;
				while (
					j < html.length &&
					(html[j] === ' ' || html[j] === '\t' || html[j] === '\r' || html[j] === '\n')
				) {
					j += 1;
				}
				if (!out.endsWith('<') && html[j] !== '>') {
					out += ' ';
				}
				i = j;
				continue;
			}
			out += ch;
			i += 1;
		}
	}
	if (!preserveStart && !q) out = out.replace(/^[ \t]+/, '');
	if (!preserveEnd && !q) out = out.replace(/[ \t]+$/, '');
	return { text: out, inTag: tag, quote: q };
}

export function minifyHtmlChunk(html, { preserveStart = false, preserveEnd = false } = {}) {
	if (RAW_HTML_TAGS.test(html)) return html;
	return minifyHtmlQuasi(html, { preserveStart, preserveEnd }).text;
}

function isHtmlTag(tag) {
	return Boolean(tag && tag.type === 'Identifier' && tag.name === 'html');
}

export function minifyHtmlTemplatesInSource(source, parse) {
	if (!HTML_TAG_HINT.test(source)) return null;
	const ast = parse(source);
	const edits = [];
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (
			node.type === 'TaggedTemplateExpression' &&
			isHtmlTag(node.tag) &&
			node.quasi?.type === 'TemplateLiteral'
		) {
			const quasis = node.quasi.quasis;
			const hasRawTag = quasis.some(
				(q) => typeof q.value?.raw === 'string' && RAW_HTML_TAGS.test(q.value.raw)
			);
			if (!hasRawTag) {
				let inTag = false;
				let quote = '';
				for (let idx = 0; idx < quasis.length; idx++) {
					const q = quasis[idx];
					const raw = q.value?.raw;
					if (typeof raw !== 'string') continue;
					const res = minifyHtmlQuasi(raw, {
						preserveStart: idx > 0,
						preserveEnd: idx < quasis.length - 1,
						inTag,
						quote,
					});
					inTag = res.inTag;
					quote = res.quote;
					if (raw.length > 0 && res.text !== raw) {
						edits.push({ start: q.start, end: q.end, text: res.text });
					}
				}
			}
		}
		for (const key of Object.keys(node)) {
			if (key === 'start' || key === 'end' || key === 'type') continue;
			const val = node[key];
			if (Array.isArray(val)) {
				for (const item of val) visit(item);
			} else if (val && typeof val === 'object') {
				visit(val);
			}
		}
	};
	visit(ast);
	if (edits.length === 0) return null;
	edits.sort((a, b) => b.start - a.start);
	let next = source;
	for (const edit of edits) {
		next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
	}
	return next;
}

export function minifyHtmlTemplates() {
	return {
		name: 'loam-minify-html-templates',
		transform(code, id) {
			if (!HTML_TAG_HINT.test(code)) return null;
			if (id.includes('?inline')) return null;
			const next = minifyHtmlTemplatesInSource(code, (src) => this.parse(src));
			return next === null ? null : { code: next, map: null };
		},
	};
}

const PRIVATE_CSS_PROP = /(?<![a-zA-Z0-9_-])--_[a-zA-Z0-9_-]+/g;
const DYNAMIC_PRIVATE_CSS_PROP = /--_(?=['"`$])|['"`]\s*\+\s*['"`]--_/;
const DEFAULT_PRIVATE_PROP_MODULE = /\/violet-elements\/dist\//;
const SHORT_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function encodeShortIndex(index) {
	const base = SHORT_ALPHABET.length;
	let n = index;
	let out = '';
	do {
		out = SHORT_ALPHABET[n % base] + out;
		n = Math.floor(n / base) - 1;
	} while (n >= 0);
	return `--_${out}`;
}

/**
 * Shorten private `--_...` CSS custom properties across a set of bundle outputs consistently.
 * Only properties listed in `candidates` (when provided) and not in `exclude` are renamed, sorted
 * by descending frequency (ties broken lexicographically) so the shortest names go to the hottest
 * properties and output is deterministic. Throws if any input contains a dynamic `--_` prefix.
 */
export function shortenPrivateCssPropsInOutputs(outputs, { candidates = null, exclude = [] } = {}) {
	const excludeSet = new Set(exclude);
	const candidateSet = candidates ? new Set(candidates) : null;
	const observed = new Set(excludeSet);
	const counts = new Map();
	for (const output of outputs) {
		if (!output.code.includes('--_')) continue;
		if (DYNAMIC_PRIVATE_CSS_PROP.test(output.code)) {
			throw new Error(
				`shortenPrivateCssProps: dynamic --_ prefix in ${output.name}; refusing to shorten`
			);
		}
		for (const match of output.code.matchAll(PRIVATE_CSS_PROP)) {
			const prop = match[0];
			observed.add(prop);
			if (excludeSet.has(prop)) continue;
			if (candidateSet && !candidateSet.has(prop)) continue;
			counts.set(prop, (counts.get(prop) ?? 0) + 1);
		}
	}
	if (counts.size === 0) return { map: new Map(), outputs };

	const ordered = [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([prop]) => prop);

	const map = new Map();
	let seq = 0;
	for (const prop of ordered) {
		let shortName = encodeShortIndex(seq++);
		while (observed.has(shortName)) {
			shortName = encodeShortIndex(seq++);
		}
		if (shortName.length < prop.length) {
			map.set(prop, shortName);
			observed.add(shortName);
		}
	}
	if (map.size === 0) return { map, outputs };

	const rewritten = outputs.map((output) => {
		if (!output.code.includes('--_')) return output;
		return {
			...output,
			code: output.code.replace(PRIVATE_CSS_PROP, (m) => map.get(m) ?? m),
		};
	});
	return { map, outputs: rewritten };
}

const HASH_DIGITS = '0123456789';

/**
 * Compute a content-deterministic 7-char private CSS custom property name (`--_<digit><b62><b62><b62>`)
 * from `prop` alone (~2.38M slots) so renaming runs in `transform()` BEFORE chunk hashing: sibling
 * chunk changes can never alter another chunk's bytes or immutable `[hash]` filename.
 */
export function deterministicShortPropName(prop) {
	let h = 0x811c9dc5;
	for (let i = 0; i < prop.length; i++) {
		h ^= prop.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	const base = SHORT_ALPHABET.length;
	const d0 = HASH_DIGITS[h % HASH_DIGITS.length];
	const c1 = SHORT_ALPHABET[Math.floor(h / 10) % base];
	const c2 = SHORT_ALPHABET[Math.floor(h / (10 * base)) % base];
	const c3 = SHORT_ALPHABET[Math.floor(h / (10 * base * base)) % base];
	return `--_${d0}${c1}${c2}${c3}`;
}

/**
 * Vite plugin that shortens Violet's component-private `--_...` CSS custom properties in
 * `transform()` BEFORE Rolldown hashes chunks, so every emitted `[hash]` reflects the final CSS
 * and sibling chunks never affect one another's cache keys. Public `--violet-*` tokens and any
 * names in `exclude` stay intact, and `generateBundle` verifies zero collisions across the build.
 */
export function shortenPrivateCssProps({
	exclude = [],
	moduleFilter = DEFAULT_PRIVATE_PROP_MODULE,
} = {}) {
	const excludeSet = new Set(exclude);
	let shortToOrig = new Map();
	let origToShort = new Map();
	let nonMatchingObserved = new Set();
	let unchangedObserved = new Set();
	return {
		name: 'loam-shorten-private-css-props',
		apply: 'build',
		buildStart() {
			shortToOrig = new Map();
			origToShort = new Map();
			nonMatchingObserved = new Set();
			unchangedObserved = new Set();
		},
		transform(code, id) {
			if (!code.includes('--_')) return null;
			const cleanId = id.replaceAll('\\', '/').split('?')[0];
			if (!moduleFilter.test(cleanId)) {
				for (const match of code.matchAll(PRIVATE_CSS_PROP)) {
					nonMatchingObserved.add(match[0]);
				}
				return null;
			}
			if (DYNAMIC_PRIVATE_CSS_PROP.test(code)) {
				throw new Error(
					`shortenPrivateCssProps: dynamic --_ prefix in ${cleanId}; refusing to shorten`
				);
			}
			let changed = false;
			const next = code.replace(PRIVATE_CSS_PROP, (prop) => {
				if (excludeSet.has(prop)) {
					unchangedObserved.add(prop);
					return prop;
				}
				let shortName = origToShort.get(prop);
				if (shortName === undefined) {
					const candidate = deterministicShortPropName(prop);
					if (candidate.length >= prop.length || excludeSet.has(candidate)) {
						origToShort.set(prop, prop);
						unchangedObserved.add(prop);
						return prop;
					}
					const prev = shortToOrig.get(candidate);
					if (prev !== undefined && prev !== prop) {
						throw new Error(
							`shortenPrivateCssProps: hash collision between ${prev} and ${prop} (${candidate})`
						);
					}
					shortToOrig.set(candidate, prop);
					origToShort.set(prop, candidate);
					shortName = candidate;
				}
				if (shortName !== prop) changed = true;
				else unchangedObserved.add(prop);
				return shortName;
			});
			return changed ? { code: next, map: null } : null;
		},
		generateBundle() {
			for (const [shortName, orig] of shortToOrig) {
				if (nonMatchingObserved.has(shortName) || unchangedObserved.has(shortName)) {
					throw new Error(
						`shortenPrivateCssProps: generated name ${shortName} (for ${orig}) collides with an existing property in the bundle`
					);
				}
				if (nonMatchingObserved.has(orig)) {
					throw new Error(
						`shortenPrivateCssProps: ${orig} is referenced outside moduleFilter; add it to exclude`
					);
				}
			}
		},
	};
}
