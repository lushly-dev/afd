/**
 * The proof's handling of tests that live in a Rust source file (lushly-dev/afd#3181): the cases
 * a fix added to a `#[cfg(test)] mod` are applied to the reviewed file by themselves, so the proof
 * runs them against the code the reviewer read and not against the fix. Where the cases cannot be
 * told from the fix, the answer says why, and the proof records `could-not-replay`.
 *
 * A file holds its cases in one module, `#[cfg(test)] mod <name> { ... }`. The reviewed file keeps
 * everything outside that module; its own module, if it has one, is replaced by the current one.
 */

/**
 * The source's items with comments, strings and character literals blanked to spaces, so braces,
 * attributes and `fn` inside them are never read as code. Offsets and line breaks are kept.
 */
export function blank(source) {
	const out = source.split('');
	const wipe = (from, to) => {
		for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
	};
	let i = 0;
	while (i < source.length) {
		const rest = source.slice(i, i + 3);
		if (rest.startsWith('//')) {
			const end = source.indexOf('\n', i);
			const stop = end === -1 ? source.length : end;
			wipe(i, stop);
			i = stop;
		} else if (rest.startsWith('/*')) {
			let depth = 0;
			let j = i;
			while (j < source.length) {
				if (source.startsWith('/*', j)) {
					depth++;
					j += 2;
				} else if (source.startsWith('*/', j)) {
					depth--;
					j += 2;
					if (depth === 0) break;
				} else j++;
			}
			wipe(i, j);
			i = j;
		} else {
			const raw = /^b?r(#*)"/.exec(source.slice(i, i + 260));
			if (raw && !/[\w]/.test(source[i - 1] ?? '')) {
				const close = `"${raw[1]}`;
				const end = source.indexOf(close, i + raw[0].length);
				const stop = end === -1 ? source.length : end + close.length;
				wipe(i, stop);
				i = stop;
			} else if (source[i] === '"' || (source[i] === 'b' && source[i + 1] === '"')) {
				let j = source[i] === 'b' ? i + 2 : i + 1;
				while (j < source.length && source[j] !== '"') j += source[j] === '\\' ? 2 : 1;
				wipe(i, j + 1);
				i = j + 1;
			} else if (source[i] === "'") {
				// A character literal ('a', '\n', '\u{1F600}', '{') rather than a lifetime ('a).
				const literal = /^'(?:\\(?:u\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/u.exec(
					source.slice(i, i + 12)
				);
				if (literal) {
					wipe(i, i + literal[0].length);
					i += literal[0].length;
				} else i++;
			} else i++;
		}
	}
	return out.join('');
}

/** The offset of the brace that closes the one at `open` in blanked source, or -1. */
function closing(code, open) {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === '{') depth++;
		else if (code[i] === '}') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

const CFG_TEST = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;
/** A test attribute: `#[test]`, `#[tokio::test]`, `#[tokio::test(flavor = "...")]`. */
const TEST_ATTRIBUTE = /#\s*\[\s*(?:[A-Za-z_]\w*\s*::\s*)*test\s*(?:\([^)]*\))?\s*\]/g;

/**
 * The file's test module: `{ start, end, name, open, close }` with `start` at its `#[cfg(test)]`
 * and `end` past its closing brace, or `{ reason }` when the file holds none, or more than one
 * `#[cfg(test)]` item, or a case outside it.
 */
export function testModule(source) {
	const code = blank(source);
	const marks = [...code.matchAll(CFG_TEST)];
	if (marks.length === 0) return { reason: 'it has no #[cfg(test)] module' };
	if (marks.length > 1)
		return {
			reason: `it has ${marks.length} #[cfg(test)] items, so its cases cannot be told from the fix`,
		};
	const [mark] = marks;
	// Other attributes may stand between #[cfg(test)] and the module.
	const after =
		/^\s*(?:#\s*(?:!\s*)?\[[^[\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/.exec(
			code.slice(mark.index + mark[0].length)
		);
	if (!after) return { reason: 'its #[cfg(test)] item is not an inline module' };
	const open = mark.index + mark[0].length + after[0].length - 1;
	const close = closing(code, open);
	if (close === -1) return { reason: 'its test module is not closed' };
	const module = { start: mark.index, end: close + 1, name: after[1], open, close };
	const outside = [...code.matchAll(TEST_ATTRIBUTE)].filter(
		(match) => match.index < module.start || match.index >= module.end
	);
	if (outside.length)
		return { reason: 'it has a test outside its test module, which cannot be told from the fix' };
	return module;
}

/**
 * The cases directly inside a module's braces, each `{ name, text }`: a test attribute followed by
 * its `fn`, with the text from the attribute to the function's closing brace, so a changed case is
 * told from one that stayed the same and an item after it is not read as part of it.
 */
export function moduleCases(source, module) {
	const code = blank(source);
	const body = code.slice(module.open + 1, module.close);
	const cases = [];
	let depth = 0;
	let last = 0;
	for (const match of body.matchAll(TEST_ATTRIBUTE)) {
		if (match.index < last) continue; // Inside the case read before.
		for (let i = last; i < match.index; i++)
			if (body[i] === '{') depth++;
			else if (body[i] === '}') depth--;
		last = match.index;
		if (depth !== 0) continue; // A nested module's case: not read.
		const fn =
			/^\s*(?:#\s*\[[^[\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(
				body.slice(match.index + match[0].length)
			);
		if (!fn) continue;
		// The case is its attributes and its function, to the function's closing brace: an item
		// after it (a helper, a constant) is not part of it.
		const open = body.indexOf('{', match.index + match[0].length + fn[0].length);
		const close = open === -1 ? -1 : closing(body, open);
		const end = close === -1 ? body.length : close + 1;
		const from = module.open + 1 + match.index;
		cases.push({ name: fn[1], text: source.slice(from, module.open + 1 + end).trim() });
		last = end; // A balanced function: the depth after it is the depth before it.
	}
	return cases;
}

/**
 * The reviewed file with the current file's test module in place of its own (or added at its end),
 * and the cases the current module adds or changes: `{ source, module, cases }`, or `{ reason }`
 * when they cannot be applied apart from the fix.
 */
export function spliceTests(reviewed, current) {
	if (reviewed === null)
		return {
			reason: 'the file is new since the reviewed state, so its cases cannot be told from the fix',
		};
	const now = testModule(current);
	if (now.reason) return { reason: `the current file: ${now.reason}` };
	const before = testModule(reviewed);
	const hasNone = before.reason === 'it has no #[cfg(test)] module';
	if (before.reason && !hasNone) return { reason: `the reviewed file: ${before.reason}` };
	const added = current.slice(now.start, now.end);
	const old = hasNone ? [] : moduleCases(reviewed, before);
	const kept = new Map(old.map((testCase) => [testCase.name, testCase.text]));
	const cases = moduleCases(current, now)
		.filter((testCase) => kept.get(testCase.name) !== testCase.text)
		.map((testCase) => testCase.name);
	if (cases.length === 0)
		return { reason: 'the current test module adds or changes no case at its top level' };
	const source = hasNone
		? `${reviewed.replace(/\s*$/, '')}\n\n${added}\n`
		: `${reviewed.slice(0, before.start)}${added}${reviewed.slice(before.end)}`;
	return { source, module: now.name, cases };
}

/**
 * The module path of a crate's source file from its path under the crate (`src/a/b.rs` is `a::b`,
 * `src/a/mod.rs` is `a`, the crate root and a binary's file are the root), or null when the file is
 * not under `src/`.
 */
export function modulePath(relative) {
	if (!relative.startsWith('src/') || !relative.endsWith('.rs')) return null;
	const inner = relative.slice(4, -3);
	if (
		['lib', 'main'].includes(inner) ||
		/^bin\/[^/]+$/.test(inner) ||
		/^bin\/[^/]+\/main$/.test(inner)
	)
		return '';
	const parts = inner.split('/');
	if (parts.at(-1) === 'mod') parts.pop();
	if (parts.some((part) => !/^[A-Za-z_]\w*$/.test(part))) return null;
	return parts.join('::');
}

/**
 * The files that may declare `path` as a module (`src/a/tests.rs` is declared in `src/a.rs` or
 * `src/a/mod.rs`; `src/tests.rs` in `src/lib.rs` or `src/main.rs`), relative to the crate.
 */
export function parentFiles(relative) {
	const dir = relative.slice(0, relative.lastIndexOf('/'));
	if (dir === 'src') return ['src/lib.rs', 'src/main.rs'];
	return [`${dir}.rs`, `${dir}/mod.rs`];
}

/** Whether `parent` declares `name` as a test module kept in a file: `#[cfg(test)] mod name;`. */
export function declaresTestFile(parent, name) {
	if (parent === null) return false;
	const code = blank(parent);
	// Each #[cfg(test)] and the attributes after it, then the declaration read where they end: one
	// pass over the file, never a search started again from every mark.
	const declared = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+${name}\\s*;`, 'y');
	for (const mark of code.matchAll(
		/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:#\s*\[[^[\]]*\]\s*)*/g
	)) {
		declared.lastIndex = mark.index + mark[0].length;
		if (declared.test(code)) return true;
	}
	return false;
}

/**
 * The cases a test module kept in its own file adds or changes: the whole file is the module, so it
 * is copied as it is, and `{ cases }` names its top-level cases that are new or changed, or
 * `{ reason }` when it adds none.
 */
export function fileCases(reviewed, current) {
	const whole = (source) => moduleCases(source, { open: -1, close: source.length });
	const kept = new Map((reviewed === null ? [] : whole(reviewed)).map((c) => [c.name, c.text]));
	const cases = whole(current)
		.filter((testCase) => kept.get(testCase.name) !== testCase.text)
		.map((testCase) => testCase.name);
	return cases.length
		? { cases }
		: { reason: 'the test file adds or changes no case at its top level' };
}
