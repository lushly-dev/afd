/**
 * How `report-test-changes.mjs --prove-added` runs an added Rust case (lushly-dev/afd#6408): by its
 * crate, its test target and its name, never as the workspace's whole suite, which outlasts the
 * proof's time limit on Umbel. A case no step ran is told apart from one that passed, with the
 * command that would run it. Used by `findings-prove.mjs` and `findings-prove-added.mjs`; the
 * replays of review findings keep their own steps.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { blank, closing, narrowCargo } from './findings-rust.mjs';

/** A cargo command line's room for filters: Windows stops at 8,191 characters. */
const MAX_FILTERS = 6000;

const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

/** The parts of `text` between its top-level commas. */
function commaParts(text) {
	const parts = [''];
	let depth = 0;
	for (const ch of text) {
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
		if (ch === ',' && depth === 0) parts.push('');
		else parts[parts.length - 1] += ch;
	}
	return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * The features a `cfg` predicate asks for: `{ features, unknown }`, where `unknown` says that it
 * asks for something else as well (`any`, `not`, a platform), which no feature list answers.
 */
function cfgNeeds(predicate) {
	const text = predicate.trim();
	const feature = /^feature\s*=\s*"([\w+./-]+)"$/.exec(text)?.[1];
	if (feature) return { features: [feature], unknown: false };
	if (text === 'test') return { features: [], unknown: false };
	const all = /^all\s*\(([\s\S]*)\)$/.exec(text)?.[1];
	return all === undefined
		? { features: [], unknown: true }
		: joined(commaParts(all).map(cfgNeeds));
}

/** Several needs as one. */
const joined = (needs) => ({
	features: [...new Set(needs.flatMap((need) => need.features))],
	unknown: needs.some((need) => need.unknown),
});

/** What the `cfg`s among an item's attributes ask for. */
const attributeNeeds = (attributes) =>
	joined(
		attributes.flatMap((text) => {
			const predicate = /^#\s*!?\s*\[\s*cfg\s*\(([\s\S]*)\)\s*\]$/.exec(text)?.[1];
			return predicate === undefined ? [] : [cfgNeeds(predicate)];
		})
	);

const IS_TEST = /^#\s*\[\s*(?:[A-Za-z_]\w*\s*::\s*)*test\b/;

const PATH_ATTRIBUTE = /^#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]$/;

/**
 * A Rust file's test cases, at any depth of its inline modules, and the modules it keeps in files:
 * `{ cases: [{ name, text, needs }], modules: [{ name, scopes, path, needs }] }`. A case's name is
 * its path within the file (`tests::adds`), `scopes` are the inline modules around a declaration,
 * `path` is its `#[path]`, and `needs` is what the `cfg`s around each ask for.
 */
export function rustItems(source) {
	const code = blank(source);
	const cases = [];
	const modules = [];
	const file = [];
	const scopes = []; // One per open brace: an inline module's `{ name, needs }`, or null.
	let attributes = [];
	let from = 0;
	const around = (own) =>
		joined([
			attributeNeeds(file),
			...scopes.filter(Boolean).map((scope) => scope.needs),
			attributeNeeds(own),
		]);
	const token =
		/#\s*(!?)\s*\[|\bmod\s+((?:r#)?[A-Za-z_]\w*)\s*([{;])|\bfn\s+((?:r#)?[A-Za-z_]\w*)\s*[<(]|[{};]/g;
	for (let match = token.exec(code); match; match = token.exec(code)) {
		const [text, inner, module, opens, fn] = match;
		if (text.startsWith('#')) {
			let depth = 0;
			let end = match.index;
			for (; end < code.length; end++) {
				if (code[end] === '[') depth++;
				else if (code[end] === ']' && --depth === 0) break;
			}
			const attribute = source.slice(match.index, end + 1);
			if (inner) {
				if (!scopes.length) file.push(attribute);
			} else {
				if (!attributes.length) from = match.index;
				attributes.push(attribute);
			}
			token.lastIndex = end + 1;
			continue;
		}
		const names = () => scopes.filter(Boolean).map((scope) => scope.name);
		if (module && opens === '{') scopes.push({ name: module, needs: attributeNeeds(attributes) });
		else if (module) {
			const path = attributes.map((text) => PATH_ATTRIBUTE.exec(text)?.[1]).find(Boolean);
			modules.push({ name: module, scopes: names(), path, needs: around(attributes) });
		} else if (fn) {
			if (attributes.some((attribute) => IS_TEST.test(attribute))) {
				const open = code.indexOf('{', match.index);
				const close = open === -1 ? -1 : closing(code, open);
				cases.push({
					name: [...names(), fn].join('::'),
					// Git may check out the base with CRLF while the candidate uses LF.
					text: source
						.slice(from, close === -1 ? source.length : close + 1)
						.replaceAll('\r\n', '\n'),
					needs: around(attributes),
				});
				if (close !== -1) token.lastIndex = close + 1;
			}
		} else if (text === '{') scopes.push(null);
		else if (text === '}') scopes.pop();
		attributes = [];
	}
	return { cases, modules };
}

/**
 * How a target's root file reaches a file of its crate through `mod` declarations, `#[path]` ones
 * included: `{ modules, needs }`, or null. `read` gives a file's text, or null.
 */
function moduleRoute(read, root, wanted) {
	const plain = (name) => name.replace(/^r#/, '');
	const seen = new Set();
	const open = [{ file: root, dir: posix.dirname(root), modules: [], needs: joined([]) }];
	for (const { file, dir, modules, needs } of open) {
		if (file === wanted) return { modules, needs };
		if (seen.has(file)) continue;
		seen.add(file);
		const source = read(file);
		if (source === null) continue;
		for (const entry of rustItems(source).modules) {
			const within = posix.join(dir, ...entry.scopes.map(plain));
			const next = {
				modules: [...modules, ...entry.scopes, entry.name],
				needs: joined([needs, entry.needs]),
			};
			if (entry.path) {
				const from = entry.scopes.length ? within : posix.dirname(file);
				const path = posix.join(from, entry.path);
				open.push({ ...next, file: path, dir: posix.dirname(path) });
				continue;
			}
			const own = posix.join(within, plain(entry.name));
			const path = [`${own}.rs`, `${own}/mod.rs`].find((name) => read(name) !== null);
			if (path) open.push({ ...next, file: path, dir: own });
		}
	}
	return null;
}

/** The root files of a crate's targets under `folder`: `<folder>/a.rs` and `<folder>/a/main.rs`. */
function targetRoots(worktree, crate, folder, read, added) {
	const dir = join(worktree, crate, folder);
	const names = existsSync(dir) ? readdirSync(dir) : [];
	const roots = [
		...names.map((name) => (name.endsWith('.rs') ? name : `${name}/main.rs`)),
		...added
			.filter((path) => path.startsWith(`${folder}/`))
			.map((path) => path.slice(folder.length + 1))
			.filter((name) => /^[^/]+(?:\/main)?\.rs$/.test(name)),
	];
	return [...new Set(roots)]
		.map((name) => `${folder}/${name}`)
		.filter((name) => read(name) !== null);
}

/**
 * Reads what an added case's run needs, from the base source in the worktree and the job's own
 * files over it: `job.rust`, with the package, its target flags, the full names of the cases to
 * look for and what each asks for. An integration file's target is the one whose modules reach it.
 * Returns the key that keeps the target in a run of its own, so a source file's cases and an
 * integration target's never share one that fits neither: '' for any other job.
 */
export function rustUnit(job, worktree) {
	const check = job.source === 'added' && job.checks.length === 1 ? job.checks[0] : null;
	const rust = check?.rust;
	if (!rust?.package) return '';
	const { crate } = rust;
	const texts = new Map();
	const read = (within) => {
		const path = posix.join(crate, within);
		if (!texts.has(path))
			texts.set(path, job.files.get(path)?.toString('utf8') ?? readText(join(worktree, path)));
		return texts.get(path);
	};
	const added = [...job.files.keys()].map((path) => posix.relative(crate, path));
	const file = posix.relative(crate, check.path);
	const before = new Map(
		rustItems(readText(join(worktree, check.path)) ?? '').cases.map(({ name, text }) => [
			name,
			text,
		])
	);
	const cases = rustItems(read(file)).cases.filter(({ name, text }) => before.get(name) !== text);
	const reach = (roots) => {
		const own = roots.includes(file) ? [file] : roots;
		return own.map((root) => ({ root, ...moduleRoute(read, root, file) })).filter((at) => at.needs);
	};
	let flags;
	let found;
	if (rust.integration) {
		[found] = reach(targetRoots(worktree, crate, 'tests', read, added));
		const name = /^tests\/([\w-]+?)(?:\/main)?\.rs$/.exec(found?.root ?? '')?.[1];
		if (name) rust.target = { target: name, source: found.root, module: found.modules.join('::') };
		if (!rust.target) {
			const command = `cd ${crate} && cargo test -p ${rust.package} -- ${cases.map((entry) => entry.name).join(' ')}`;
			job.refusal = `no test target of ${rust.package} on the base source declares ${check.path}: add the file that declares it with --with, or run \`${command}\``;
			return '';
		}
		flags = ['--test', rust.target.target];
	} else {
		const binaries = [
			...['src/main.rs'].filter((name) => read(name) !== null),
			...targetRoots(worktree, crate, 'src/bin', read, added),
		];
		const lib = read('src/lib.rs') === null ? [] : ['src/lib.rs'];
		const routes = reach([...lib, ...binaries]);
		found = routes[0];
		// `#[path]` may give the file another name than its own.
		if (found) rust.module = found.modules.join('::');
		const reached = routes.length ? routes.map((at) => at.root) : [...lib, ...binaries];
		flags = [
			...(reached.includes('src/lib.rs') ? ['--lib'] : []),
			...(reached.some((root) => root !== 'src/lib.rs') ? ['--bins'] : []),
		];
		if (!flags.length) flags = ['--lib'];
	}
	const module = rust.integration ? rust.target.module : rust.module;
	const prefix = module ? `${module}::` : '';
	const target = rust.integration ? rust.target.target : null;
	job.rust = {
		pkg: rust.package,
		crate,
		flags,
		target,
		// As cargo names them in its `Running` lines.
		binaries: (target ? [target] : (rust.binaries ?? [])).map((name) => name.replaceAll('-', '_')),
		prefix,
		undeclared: rust.integration && !found ? posix.join(crate, rust.target.source) : null,
		cases: cases.map(({ name, needs }) => ({
			name: `${prefix}${name}`,
			needs: joined([...(found ? [found.needs] : []), needs]),
		})),
		ran: new Set(),
		tested: false,
	};
	return `${crate}\0${target ?? 'src'}`;
}

/**
 * A `cargo test` step as the jobs' cases need it, as `narrowCargo` answers: null for a step that
 * runs none of them. The jobs share one target (`rustUnit`).
 */
export function focusCargo(shell, jobs, cwd) {
	const { pkg, target, crate } = jobs[0].rust;
	for (const job of jobs)
		Object.assign(job.rust, { cwd, locked: job.rust.locked || /\s--locked\b/.test(shell) });
	const names = jobs.flatMap((job) => job.cases ?? job.rust.cases.map((entry) => entry.name));
	const prefixes = [...new Set(jobs.map((job) => job.rust.prefix))];
	return narrowCargo(shell, {
		pkg,
		targets: target ? [target] : [],
		kinds: target ? null : [...new Set(jobs.flatMap((job) => job.rust.flags))],
		cases: names,
		// Too many names for a command line: their modules, or the whole target.
		filters: names.join(' ').length <= MAX_FILTERS ? null : prefixes.includes('') ? [] : prefixes,
		crateIsCwd: crate === cwd,
	});
}

/** The features cargo says a target needs before it runs any of it (`required-features`). */
export function requiredFeatures(log) {
	const list = /^error: target `[^`]+` in package `[^`]+` requires the features: (.+)$/m.exec(log);
	return list ? [...list[1].matchAll(/`([\w+./-]+)`/g)].map((match) => match[1]) : null;
}

/** Whether a name cargo printed is a case, or one a test macro made under its name. */
const isCase = (printed, name) => printed === name || printed.startsWith(`${name}::`);

/**
 * A step's output with each `#[should_panic]` case's row as any other's: libtest prints
 * `test <name> - should panic ... ok`.
 */
export const plainRows = (log) => log.replace(/^(test \S+) - should panic(?= \.\.\. )/gm, '$1');

/** Adds the cases a step's output shows as run (`cargoCasesRun`) to each job's. */
export function noteRan(jobs, printed) {
	const rows = [...printed].map((line) => ({
		binary: line.split(' ')[0].replaceAll('-', '_'),
		name: line.slice(line.indexOf(': ') + 2),
	}));
	for (const { rust } of jobs) {
		rust.tested = true;
		// Another binary of the crate may hold a case of the same name.
		const own = rows.filter(
			({ binary }) => !rust.binaries.length || rust.binaries.includes(binary)
		);
		for (const { name } of rust.cases)
			if (own.some((row) => isCase(row.name, name))) rust.ran.add(name);
	}
}

/**
 * The added cases no step ran, each with why and the command that would run it. None for a job
 * whose steps did not get as far as its tests: its own result says why.
 */
export function rustCasesNotRun(job) {
	if (!job?.rust?.tested) return [];
	const { pkg, flags, required = [], undeclared, cases, ran, cwd, locked } = job.rust;
	return cases
		.filter(({ name }) => !ran.has(name))
		.map(({ name, needs }) => {
			const features = [...new Set([...needs.features, ...required])];
			const turnOn = needs.unknown ? [...features, '<feature>'] : features;
			const command = [
				...(cwd ? [`cd ${cwd} &&`] : []),
				'cargo test',
				...(locked ? ['--locked'] : []),
				`-p ${pkg} ${flags.join(' ')}`,
				...(turnOn.length ? [`--features ${turnOn.join(',')}`] : []),
				`-- ${name}`,
			].join(' ');
			const reason = undeclared
				? `${undeclared} on the base source does not declare its module: add it with --with ${undeclared}, or run`
				: features.length && !needs.unknown
					? `it needs ${features.map((feature) => `\`${feature}\``).join(', ')} turned on: run`
					: needs.unknown
						? 'it is behind a `cfg` whose feature or platform could not be worked out: run'
						: 'it is ignored, or not compiled there: run';
			return { name, why: `no step of the proof ran this case; ${reason} \`${command}\`` };
		});
}

/** The result of an added job no failing step answered: a case that did not run is not a pass. */
export function rustUnanswered(job, passed) {
	job.rust.tested = true;
	if (job.rust.cases.length === 0)
		return { result: 'could-not-replay', why: 'no added case could be read in the file' };
	const missing = rustCasesNotRun(job);
	return missing.length && missing.length === job.rust.cases.length
		? { result: 'could-not-replay', why: missing[0].why }
		: passed;
}
