/**
 * splitZodCore: splits Zod's monolithic `v4/core/{schemas,api,checks,util,regexes}.js` files into
 * per-export virtual sub-modules keyed on the original file (`<path>?loam-split=<name>`), turning
 * each original file into a pure re-export barrel.
 *
 * Why: Loam's first paint uses `zod/mini` (only ~15 core constructors), while lazy chunks (`apps`,
 * `mount`, `copilot-panel`) use classic `zod` (`fromJSONSchema`, all 29 string formats, `coerce`,
 * `pipe`, etc.). Because ES modules split whole, Rolldown's `$initial` group otherwise hoists all
 * ~119 KB of `zod/v4/core` into `index-*.js`. Splitting by export DAG lets Rolldown place only the
 * constructors first paint actually imports in `index-*.js`, and the rest in the lazy chunk that
 * uses them — changing zero runtime behavior and preserving the real file path for `notices.mjs`.
 */

const SPLIT_TARGETS =
	/[\\/]zod[\\/]v4[\\/]core[\\/](?:schemas|api|checks|util|regexes|parse|errors)\.js$/;
const SPLIT_QUERY = '?loam-split=';

// Keep the handful of `zod/mini` check helpers that `late` shares with `index` in `__shared` so
// `late`'s budget row does not absorb extra split-chunk overhead from first paint.
const KEEP_SHARED = new Set([
	'$ZodCheck',
	'$ZodCheckGreaterThan',
	'$ZodCheckLessThan',
	'$ZodCheckRegex',
	'_string',
	'_gte',
	'_lte',
	'_regex',
]);

function leadingPureComment(source, prevEnd, stmtStart) {
	const gap = source.slice(prevEnd, stmtStart);
	const m = gap.match(
		/(\/\*[\s\S]*?(?:__PURE__|__NO_SIDE_EFFECTS__)[\s\S]*?\*\/|\/\/[^\n]*(?:__PURE__|__NO_SIDE_EFFECTS__)[^\n]*)\s*$/
	);
	return m ? `${m[1]}\n` : '';
}

function collectIdentifiers(text) {
	const out = new Set();
	for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)(?![\w$])/g)) out.add(m[1]);
	return out;
}

function extractImportLocals(stmt) {
	const locals = [];
	for (const spec of stmt.specifiers ?? []) {
		if (spec.local?.name) locals.push(spec.local.name);
	}
	return locals;
}

function extractDeclaredNames(decl) {
	if (!decl) return [];
	if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
		return decl.id?.name ? [decl.id.name] : [];
	}
	if (decl.type === 'VariableDeclaration') {
		const names = [];
		for (const d of decl.declarations) {
			if (d.id?.type === 'Identifier') names.push(d.id.name);
		}
		return names;
	}
	return [];
}

/**
 * Partition a side-effect-free ES module into `{ barrel, parts: Map<name, code> }`.
 * `parse` is Rollup/Rolldown's `this.parse`.
 */
export function splitModuleByExports(source, filePath, parse) {
	const cleanPath = filePath.replaceAll('\\', '/');
	const ast = parse(source);
	const imports = [];
	const stmts = [];
	let prevEnd = 0;
	for (const node of ast.body) {
		const leading = leadingPureComment(source, prevEnd, node.start);
		const text = `${leading}${source.slice(node.start, node.end)}`;
		prevEnd = node.end;
		if (node.type === 'ImportDeclaration') {
			if (!node.specifiers || node.specifiers.length === 0) {
				throw new Error(
					`split-zod-core: bare side-effect import in ${cleanPath} is unsupported; review scripts/split-zod-core.mjs`
				);
			}
			imports.push({
				node,
				text: source.slice(node.start, node.end),
				locals: extractImportLocals(node),
			});
			continue;
		}
		if (node.type === 'ExportAllDeclaration' || node.type === 'ExportDefaultDeclaration') {
			throw new Error(
				`split-zod-core: ${node.type} in ${cleanPath} is unsupported; review scripts/split-zod-core.mjs`
			);
		}
		const isExportNamed = node.type === 'ExportNamedDeclaration' && node.declaration != null;
		const decl = isExportNamed ? node.declaration : node;
		const names = extractDeclaredNames(decl);
		const isMutable = decl.type === 'VariableDeclaration' && decl.kind !== 'const';
		const isSplittable =
			names.length === 1 &&
			!isMutable &&
			(decl.type === 'FunctionDeclaration' ||
				decl.type === 'ClassDeclaration' ||
				(decl.type === 'VariableDeclaration' && decl.kind === 'const'));
		stmts.push({
			node,
			text,
			isExportNamed,
			names,
			isMutable,
			isSplittable,
			idents: collectIdentifiers(source.slice(node.start, node.end)),
		});
	}

	const nameToStmt = new Map();
	const mutableNames = new Set();
	for (let i = 0; i < stmts.length; i++) {
		for (const name of stmts[i].names) {
			nameToStmt.set(name, i);
			if (stmts[i].isMutable) mutableNames.add(name);
		}
	}

	// Build conservative dependency graph between statements.
	const deps = stmts.map((s, i) => {
		const d = new Set();
		for (const id of s.idents) {
			const target = nameToStmt.get(id);
			if (target !== undefined && target !== i) d.add(target);
		}
		return d;
	});

	// Detect cycles via DFS: any node on a cycle, not splittable, or referencing a mutable `let`/`var`
	// binding goes into `__shared` (ES module imports are read-only live bindings).
	const inCycle = new Set();
	for (let start = 0; start < stmts.length; start++) {
		const visited = new Set();
		const stack = [...deps[start]];
		while (stack.length > 0) {
			const cur = stack.pop();
			if (cur === start) {
				inCycle.add(start);
				break;
			}
			if (visited.has(cur)) continue;
			visited.add(cur);
			for (const nxt of deps[cur]) stack.push(nxt);
		}
	}

	const touchesMutable = (s) => {
		for (const name of mutableNames) if (s.idents.has(name)) return true;
		return false;
	};
	const isShared = stmts.map(
		(s, i) =>
			!s.isSplittable ||
			inCycle.has(i) ||
			touchesMutable(s) ||
			s.names.some((n) => KEEP_SHARED.has(n))
	);
	// Avoid introducing a `__shared <-> leaf` cycle if a shared statement depends on a leaf that
	// transitively depends on `__shared`.
	let changed = true;
	while (changed) {
		changed = false;
		const sharedDeps = new Set();
		for (let i = 0; i < stmts.length; i++) {
			if (!isShared[i]) continue;
			const stack = [...deps[i]];
			while (stack.length > 0) {
				const cur = stack.pop();
				if (sharedDeps.has(cur)) continue;
				sharedDeps.add(cur);
				for (const nxt of deps[cur]) stack.push(nxt);
			}
		}
		for (const idx of sharedDeps) {
			if (isShared[idx]) continue;
			// Check if `idx` can reach any shared statement.
			const seen = new Set();
			const stack = [...deps[idx]];
			while (stack.length > 0) {
				const cur = stack.pop();
				if (isShared[cur]) {
					isShared[idx] = true;
					changed = true;
					break;
				}
				if (seen.has(cur)) continue;
				seen.add(cur);
				for (const nxt of deps[cur]) stack.push(nxt);
			}
		}
	}
	const partOf = (i) => (isShared[i] ? '__shared' : stmts[i].names[0]);

	const parts = new Map();
	const sharedStmts = [];
	const sharedUsedIdents = new Set();
	const sharedExportedNames = new Set();
	const sharedPrivateNames = new Set();

	for (let i = 0; i < stmts.length; i++) {
		if (isShared[i]) {
			sharedStmts.push(i);
			for (const id of stmts[i].idents) sharedUsedIdents.add(id);
			for (const name of stmts[i].names) {
				if (stmts[i].isExportNamed) sharedExportedNames.add(name);
				else sharedPrivateNames.add(name);
			}
			if (stmts[i].node.type === 'ExportNamedDeclaration' && stmts[i].node.specifiers) {
				for (const spec of stmts[i].node.specifiers) {
					if (spec.exported?.name) sharedExportedNames.add(spec.exported.name);
				}
			}
		}
	}

	// Build each leaf part.
	const neededFromShared = new Set();
	const barrelLines = [];
	for (let i = 0; i < stmts.length; i++) {
		if (isShared[i]) continue;
		const name = stmts[i].names[0];
		const lines = [];
		// Original imports referenced by this statement.
		for (const imp of imports) {
			if (imp.locals.some((l) => stmts[i].idents.has(l))) lines.push(imp.text);
		}
		// Dependencies on other statements in the same file.
		const fromShared = [];
		const fromLeaves = new Map();
		for (const depIdx of deps[i]) {
			const targetPart = partOf(depIdx);
			const usedNames = stmts[depIdx].names.filter((n) => stmts[i].idents.has(n));
			if (targetPart === '__shared') {
				for (const n of usedNames) {
					fromShared.push(n);
					neededFromShared.add(n);
				}
			} else {
				const arr = fromLeaves.get(targetPart) ?? [];
				arr.push(...usedNames);
				fromLeaves.set(targetPart, arr);
			}
		}
		if (fromShared.length > 0) {
			lines.push(
				`import { ${[...new Set(fromShared)].join(', ')} } from ${JSON.stringify(`${cleanPath}${SPLIT_QUERY}__shared`)};`
			);
		}
		for (const [leaf, names] of fromLeaves) {
			lines.push(
				`import { ${[...new Set(names)].join(', ')} } from ${JSON.stringify(`${cleanPath}${SPLIT_QUERY}${leaf}`)};`
			);
		}
		if (stmts[i].isExportNamed) {
			lines.push(stmts[i].text);
			barrelLines.push(
				`export { ${name} } from ${JSON.stringify(`${cleanPath}${SPLIT_QUERY}${name}`)};`
			);
		} else {
			lines.push(stmts[i].text);
			lines.push(`export { ${name} };`);
		}
		parts.set(name, `${lines.join('\n')}\n`);
	}

	// Build `__shared` if non-empty.
	if (sharedStmts.length > 0) {
		const lines = [];
		for (const imp of imports) {
			if (imp.locals.some((l) => sharedUsedIdents.has(l))) lines.push(imp.text);
		}
		// Dependencies from `__shared` to leaf parts.
		const fromLeaves = new Map();
		for (const i of sharedStmts) {
			for (const depIdx of deps[i]) {
				if (isShared[depIdx]) continue;
				const leaf = partOf(depIdx);
				const usedNames = stmts[depIdx].names.filter((n) => stmts[i].idents.has(n));
				const arr = fromLeaves.get(leaf) ?? [];
				arr.push(...usedNames);
				fromLeaves.set(leaf, arr);
			}
		}
		for (const [leaf, names] of fromLeaves) {
			lines.push(
				`import { ${[...new Set(names)].join(', ')} } from ${JSON.stringify(`${cleanPath}${SPLIT_QUERY}${leaf}`)};`
			);
		}
		for (const i of sharedStmts) lines.push(stmts[i].text);
		const extraExports = [...neededFromShared].filter((n) => sharedPrivateNames.has(n));
		if (extraExports.length > 0) lines.push(`export { ${extraExports.join(', ')} };`);
		parts.set('__shared', `${lines.join('\n')}\n`);
		if (sharedExportedNames.size > 0) {
			barrelLines.unshift(
				`export { ${[...sharedExportedNames].join(', ')} } from ${JSON.stringify(`${cleanPath}${SPLIT_QUERY}__shared`)};`
			);
		}
	}

	return { barrel: `${barrelLines.join('\n')}\n`, parts };
}

export function splitZodCore() {
	const cache = new Map();
	return {
		name: 'loam-split-zod-core',
		enforce: 'pre',
		resolveId(source) {
			if (source.includes(SPLIT_QUERY)) return source;
			return null;
		},
		load(id) {
			const q = id.indexOf(SPLIT_QUERY);
			if (q === -1) return null;
			const base = id.slice(0, q).replaceAll('\\', '/');
			const partName = id.slice(q + SPLIT_QUERY.length);
			const entry = cache.get(base);
			if (!entry) return null;
			const code = entry.parts.get(partName);
			if (code === undefined) return null;
			return { code, map: null, moduleSideEffects: false };
		},
		transform(code, id) {
			if (id.includes(SPLIT_QUERY)) return null;
			const clean = id.replaceAll('\\', '/');
			if (!SPLIT_TARGETS.test(clean)) return null;
			const split = splitModuleByExports(code, clean, (src) => this.parse(src));
			if (split.parts.size <= 1) return null;
			cache.set(clean, split);
			return { code: split.barrel, map: null, moduleSideEffects: false };
		},
	};
}
