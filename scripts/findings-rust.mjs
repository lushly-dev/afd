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
export function closing(code, open) {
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
		const text = source
			.slice(from, module.open + 1 + end)
			.trim()
			.replaceAll('\r\n', '\n');
		cases.push({ name: fn[1], text });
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

/**
 * The integration test target a crate's file under `tests/` belongs to (lushly-dev/afd#3910):
 * `{ target, source, module }`, with the target's name, the source cargo names its binary by
 * (`Running tests/it/main.rs`) and the module path of the file within it. `tests/a.rs` and
 * `tests/it/main.rs` are targets of their own, at its root; `tests/it/check.rs` is module `check` of
 * `tests/it/main.rs`, and `tests/it/a/b.rs` (or `a/b/mod.rs`) is `a::b`. Null for a file of a folder
 * with no `main.rs` (a helper module), or a path that is not a module.
 */
export function integrationTarget(relative, hasMain) {
	// A target's name reaches a shell command (`--test <target>`): only cargo's own characters.
	const single = /^tests\/([\w-]+)\.rs$/.exec(relative);
	if (single) return { target: single[1], source: relative, module: '' };
	const nested = /^tests\/([\w-]+)\/(.+)\.rs$/.exec(relative);
	if (!nested) return null;
	const [, target, inner] = nested;
	const source = `tests/${target}/main.rs`;
	if (!hasMain(source)) return null;
	if (inner === 'main') return { target, source, module: '' };
	const parts = inner.split('/');
	if (parts.at(-1) === 'mod') parts.pop();
	if (parts.length === 0 || parts.some((part) => !/^[A-Za-z_]\w*$/.test(part))) return null;
	return { target, source, module: parts.join('::') };
}

/** The `[package]` name in a Cargo.toml, or null (also for a name cargo would refuse). */
export function packageName(manifest) {
	const name = /^\[package\][^[]*?^name\s*=\s*"([^"]+)"/m.exec(manifest ?? '')?.[1] ?? null;
	// It reaches a shell command (`-p <name>`).
	return name && /^[A-Za-z0-9_-]+$/.test(name) ? name : null;
}

/**
 * The modules a Rust file declares as files of their own (`mod name;`, with or without
 * `#[path]`): their cases are those files', not this one's, though their names start with its path.
 */
export function externalModules(source) {
	if (!source) return [];
	return [
		...blank(source).matchAll(
			/(?:^|[;{}\]\s])\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/g
		),
	].map((match) => match[1]);
}

/**
 * Whether a reader's cargo name (`<binary> <source>: <case>`) is a case of an integration target's
 * file: its module's own or an inline module's (`check::tests::x`), not a module the file keeps in
 * a file of its own (`externals`).
 */
export function targetOwns(name, { target, source, module, externals = [] }) {
	const parsed = /^(\S+) (\S+\.rs): (.*)$/s.exec(name);
	if (!parsed) return false;
	const [, binary, from, testCase] = parsed;
	if (from !== source || binary.replaceAll('-', '_') !== target.replaceAll('-', '_')) return false;
	const within =
		module === ''
			? testCase
			: testCase.startsWith(`${module}::`)
				? testCase.slice(module.length + 2)
				: null;
	if (within === null) return false;
	const parts = within.split('::');
	return parts.length === 1 || !externals.includes(parts[0]);
}

const PACKAGE_FLAGS = new Set(['-p', '--package', '--exclude']);
// Flags that pick targets other than integration tests; the last three take a name.
const OTHER_TARGETS = new Set(['--lib', '--doc', '--bins', '--examples', '--benches']);
const NAMED_TARGETS = new Set(['--bin', '--example', '--bench']);

// The test harness's flags that take the next word as their value.
const HARNESS_VALUES = new Set([
	'--test-threads',
	'--skip',
	'--color',
	'--format',
	'--logfile',
	'-Z',
]);

/**
 * What a step hands its test harness after `--`: the `flags` to keep, and whether its filters let a
 * case run. `--nocapture` and `--quiet` go: with them a case's own output, or a dot, stands where
 * its `test <name> ... ok` row would show that it ran.
 */
function harnessArguments(tail) {
	const words = tail.split(/\s+/).filter(Boolean);
	const flags = [];
	const filters = [];
	const skips = [];
	let exact = false;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (!word.startsWith('-')) filters.push(word);
		else if (word === '--exact') exact = true;
		else if (HARNESS_VALUES.has(word)) {
			const value = words[++i];
			if (word === '--skip') skips.push(value);
			flags.push(word, value);
		} else if (!['--nocapture', '--no-capture', '--quiet', '-q'].includes(word)) {
			if (word.startsWith('--skip=')) skips.push(word.slice('--skip='.length));
			flags.push(word);
		}
	}
	const hits = (name) => (part) => (exact ? name === part : name.includes(part));
	return {
		flags: exact && skips.length ? [...flags, '--exact'] : flags,
		lets: (name) => (!filters.length || filters.some(hits(name))) && !skips.some(hits(name)),
	};
}

/**
 * A `cargo test` step narrowed to one package's integration targets, so its output names only that
 * crate's cases (a workspace's crates often share `tests/it/main.rs`) and it runs in a minute, not a
 * workspace's time: `{ shell, narrowed }`, `{ shell, narrowed: false }` where it cannot be narrowed
 * safely (its cases may then be another crate's), or null when the step never runs these targets.
 * `filters` go after `--` when the step names none of its own. An added case's run (#6408) gives
 * `cases`, the full names it looks for: they replace the step's filters, which must let one of them
 * through, unless `filters` is a list to use for them. Its `kinds` pick the library or binaries
 * (`--lib`, `--bins`) of a source file's cases in place of `targets`.
 */
export function narrowCargo(
	shell,
	{ pkg, targets, cases = null, filters = cases ? null : [], crateIsCwd = false, kinds = null }
) {
	if (!/^cargo\s+test\b/.test(shell)) return { shell, narrowed: false };
	const split = shell.search(/\s--(?:\s|$)/);
	const head = (split === -1 ? shell : shell.slice(0, split)).trim().split(/\s+/);
	const tail =
		split === -1
			? ''
			: shell
					.slice(split)
					.trim()
					.replace(/^--\s*/, '');
	const packages = [];
	const excluded = [];
	const tests = [];
	let workspace = false;
	let features = false;
	let others = false;
	const picked = new Set(); // the kinds the step names
	let allTests = false;
	const kept = [];
	for (let i = 2; i < head.length; i++) {
		const word = head[i];
		const [flag, inline] =
			word.startsWith('--') && word.includes('=') ? word.split(/=(.*)/s) : [word];
		const value = () => inline ?? head[++i];
		if (flag === '--workspace' || flag === '--all') workspace = true;
		else if (PACKAGE_FLAGS.has(flag)) (flag === '--exclude' ? excluded : packages).push(value());
		else if (flag === '--test') tests.push(value());
		else if (NAMED_TARGETS.has(flag)) {
			value();
			others = true;
			if (flag === '--bin') picked.add('--bins');
		} else if (OTHER_TARGETS.has(flag)) {
			others = true;
			picked.add(flag);
		} else if (flag === '--tests' || flag === '--all-targets') allTests = true;
		else {
			if (/^(?:-F|--features|--all-features)$/.test(flag)) features = true;
			kept.push(word);
		}
	}
	let run;
	if (kinds) {
		run = tests.length || others ? kinds.filter((kind) => allTests || picked.has(kind)) : kinds;
		if (run.length === 0) return null;
	} else {
		if (tests.length && !targets.some((target) => tests.includes(target))) return null;
		// A step of the library, binaries or examples alone runs no integration test.
		if (others && !tests.length && !allTests) return null;
		run = (tests.length ? targets.filter((target) => tests.includes(target)) : targets).flatMap(
			(target) => ['--test', target]
		);
	}
	const selected = workspace
		? !excluded.includes(pkg)
		: packages.length
			? packages.includes(pkg)
			: null;
	if (selected === false) return null;
	// No package named: the step runs the folder's own package, or a workspace's default members.
	if (selected === null && !crateIsCwd) return { shell, narrowed: false };
	// A feature named for other packages may not be this one's.
	if (features && !(packages.length === 1 && packages[0] === pkg) && !(selected === null))
		return { shell, narrowed: false };
	const words = [
		'cargo',
		'test',
		...(cases ? kept.filter((word) => word !== '-q' && word !== '--quiet') : kept),
		'-p',
		pkg,
		...run,
	];
	if (cases) {
		const own = harnessArguments(tail);
		const runs = cases.filter(own.lets);
		if (runs.length === 0) return null;
		const after = [...own.flags, ...(filters ?? runs)].join(' ');
		return { shell: after ? `${words.join(' ')} -- ${after}` : words.join(' '), narrowed: true };
	}
	// The step's own filters stand; its harness's flags alone (`--test-threads=1`) filter nothing.
	const names = tail.split(/\s+/).some((word) => word && !word.startsWith('-'));
	const after = names ? tail : [tail, ...filters].filter(Boolean).join(' ');
	return { shell: after ? `${words.join(' ')} -- ${after}` : words.join(' '), narrowed: true };
}

/**
 * A Rust source file's cases for a job: `{ source, prefix, cases }` with the file to write (null to
 * leave the reviewed one) and the full names of the cases to look for, or `{ reason }`. A covered
 * reason's cases are the reviewed module's own; a check added is the current module's new or
 * changed cases, applied to the reviewed file apart from the fix, or a test module kept in a file
 * of its own, copied whole.
 */
export function rustCases({ path, rust, reviewed, current, covered, parent }) {
	const within = rust.module ? `${rust.module}::` : '';
	if (covered) {
		const module =
			reviewed === null
				? { reason: 'the file is not in the reviewed state' }
				: testModule(reviewed);
		if (module.reason) return { reason: `${path}: ${module.reason}` };
		const names = moduleCases(reviewed, module).map((testCase) => testCase.name);
		if (names.length === 0) return { reason: `${path}: its test module has no case` };
		const prefix = `${within}${module.name}::`;
		return { source: null, prefix, cases: names.map((name) => `${prefix}${name}`) };
	}
	const text = current.toString('utf8');
	const stem = path.slice(path.lastIndexOf('/') + 1, -3);
	if (
		testModule(text).reason === 'it has no #[cfg(test)] module' &&
		declaresTestFile(parent, stem)
	) {
		const found = fileCases(reviewed, text);
		if (found.reason) return { reason: `${path}: ${found.reason}` };
		return {
			source: current,
			prefix: `${within}`,
			cases: found.cases.map((name) => `${within}${name}`),
		};
	}
	const spliced = spliceTests(reviewed, text);
	if (spliced.reason) return { reason: `${path}: ${spliced.reason}` };
	const prefix = `${within}${spliced.module}::`;
	return { source: spliced.source, prefix, cases: spliced.cases.map((name) => `${prefix}${name}`) };
}
