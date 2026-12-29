import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as apiReport from './api-report.mjs';
import {
	API_REPORT_UNITS,
	checkApiReports,
	exportEntries,
	reportPath,
	reportTargets,
} from './api-report.mjs';
// memberInfo is read off the module so the file still loads on a tree that predates it.
import * as diff from './api-report-diff.mjs';
import { compareReports, memberKey, parseReport, requiredBumps } from './api-report-diff.mjs';
import { loadInventory } from './control.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function write(root, file, text) {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), text);
}

const TSCONFIG = JSON.stringify({
	compilerOptions: {
		outDir: './dist',
		rootDir: './src',
		target: 'ES2022',
		lib: ['ES2022'],
		module: 'NodeNext',
		moduleResolution: 'NodeNext',
		strict: true,
		types: [],
		declaration: true,
	},
	include: ['src/**/*'],
});

const INDEX = `export * from './inner.js';
export { renamedSource as renamed } from './inner.js';
export interface Options {
	name: string;
	retries?: number;
}
export class Store {
	private hidden = 1;
	constructor(options: Options) {}
	get(id: string): string | undefined { return id; }
}
export function keep(): void {}
export function gone(value: string): string { return value; }
`;
const INNER = `export const LIMIT = 3;
export function renamedSource(): number { return 1; }
`;

/** A one-package repository; `pkg` is published as @fx/pkg from packages/pkg. */
function fixture({ index = INDEX, inner = INNER, extra = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'api-report-'));
	temps.push(root);
	const exports = {
		'.': { types: './dist/index.d.ts', import: './dist/index.js' },
		'./css': './css/theme.css',
	};
	if (extra) exports['./extra'] = { types: './dist/extra.d.ts', import: './dist/extra.js' };
	write(
		root,
		'packages/pkg/package.json',
		JSON.stringify({ name: '@fx/pkg', version: '1.0.0', type: 'module', exports })
	);
	write(root, 'packages/pkg/tsconfig.json', TSCONFIG);
	write(root, 'packages/pkg/src/index.ts', index);
	write(root, 'packages/pkg/src/inner.ts', inner);
	write(root, 'packages/pkg/src/extra.ts', 'export const EXTRA = true;\n');
	mkdirSync(join(root, '.changeset'), { recursive: true });
	return root;
}

const inventory = {
	schemaVersion: 1,
	storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
	units: [
		{
			id: 'fx',
			protocol: 'npm-changesets',
			distributions: [{ name: '@fx/pkg', registry: 'npm', manifest: 'packages/pkg/package.json' }],
		},
		{
			id: 'fy',
			protocol: 'npm-changesets',
			distributions: [
				{ name: '@fx/other', registry: 'npm', manifest: 'packages/other/package.json' },
			],
		},
	],
};

/** A merge base whose report for every path is `text`; `changed` null counts every fragment. */
const at = (text, changed = null) => ({ read: () => text, changed });

const pkgReport = reportPath('@fx/pkg');
const run = (root, options = {}) => checkApiReports({ root, inventory, units: ['fx'], ...options });

/** Writes the report for the fixture as it stands and returns its text: the merge base's report. */
function baseReport(root) {
	run(root, { write: true });
	return readFileSync(join(root, pkgReport), 'utf8');
}

/** Changes the source, regenerates the report and checks it against `base`. */
function change(root, base, edit, fragment) {
	edit();
	if (fragment)
		write(root, '.changeset/change.md', `---\n"@fx/pkg": ${fragment}\n---\n\nChange.\n`);
	assert.deepEqual(run(root, { write: true }).problems, []);
	return run(root, { base: at(base) });
}

const editIndex = (root, from, to) => () => {
	const file = join(root, 'packages/pkg/src/index.ts');
	const text = readFileSync(file, 'utf8');
	assert.ok(text.includes(from), `fixture lacks ${from}`);
	writeFileSync(file, text.replace(from, to));
};

test('the report lists each entry point, follows re-exports and leaves out private members', () => {
	const root = fixture();
	const text = baseReport(root);
	assert.match(text, /## `\.`\n\n```ts\n/);
	assert.match(text, /^export function gone\(value: string\): string;$/m);
	assert.match(text, /^export const LIMIT: 3;$/m, 'export * is followed');
	assert.match(
		text,
		/^export function renamed\(\): number;$/m,
		'a renamed re-export uses its new name'
	);
	assert.match(text, /^export interface Options \{\n\tname: string;\n\tretries\?: number;\n\}$/m);
	assert.match(text, /^\tconstructor\(options: Options\);$/m);
	assert.doesNotMatch(text, /hidden/);
	assert.match(text, /## `\.\/css`\n\nFile: `\.\/css\/theme\.css`/);
	assert.match(text, /## `\.\/extra`\n\n```ts\nexport const EXTRA: true;\n```/);
	assert.doesNotMatch(text, /[A-Za-z]:[\\/]|\/tmp\//, 'no machine path');
});

test('an unchanged source passes against its own merge-base report', () => {
	const root = fixture();
	const base = baseReport(root);
	assert.deepEqual(run(root, { base: at(base) }), { problems: [], notes: [], written: [] });
});

test('removing an export without a major fragment fails, naming the export', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(root, base, editIndex(root, 'export function gone', 'function gone'));
	assert.equal(problems.length, 1);
	assert.match(problems[0], /@fx\/pkg needs a `major` release fragment/);
	assert.match(problems[0], /removed export gone\b/);
	assert.match(problems[0], /this change's own fragments give it none/);
});

test('removing an export with a major fragment passes', () => {
	const root = fixture();
	const base = baseReport(root);
	const result = change(
		root,
		base,
		editIndex(root, 'export function gone', 'function gone'),
		'major'
	);
	assert.deepEqual(result.problems, []);
});

test('removing an export with only a minor fragment fails', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(
		root,
		base,
		editIndex(root, 'export function gone', 'function gone'),
		'minor'
	);
	assert.match(problems[0], /needs a `major`.*give it `minor`/s);
});

test('a major fragment for another package does not cover this one', () => {
	const root = fixture();
	const base = baseReport(root);
	write(root, '.changeset/other.md', '---\n"@fx/other": major\n---\n\nOther.\n');
	const { problems } = change(root, base, editIndex(root, 'export function gone', 'function gone'));
	assert.match(
		problems[0],
		/@fx\/pkg needs a `major`[\s\S]*this change's own fragments give it none/
	);
});

test('a changed signature needs major', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(
		root,
		base,
		editIndex(root, 'gone(value: string)', 'gone(value: number)')
	);
	assert.match(
		problems[0],
		/changed export gone: `export function gone\(value: string\): string;` is now `export function gone\(value: number\): string;`/
	);
});

test('a new required interface member needs major; a new optional one needs minor', () => {
	const root = fixture();
	const base = baseReport(root);
	let { problems } = change(
		root,
		base,
		editIndex(root, 'name: string;', 'name: string;\n\tlevel: number;')
	);
	assert.match(problems[0], /needs a `major`[\s\S]*new required member Options\.level/);
	const optional = fixture();
	const optionalBase = baseReport(optional);
	({ problems } = change(
		optional,
		optionalBase,
		editIndex(optional, 'name: string;', 'name: string;\n\tlevel?: number;')
	));
	assert.match(problems[0], /needs a `minor`[\s\S]*added member Options\.level/);
});

test('a member that becomes required needs major', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(root, base, editIndex(root, 'retries?: number;', 'retries: number;'));
	assert.match(problems[0], /changed member Options\.retries/);
});

test('an added export needs at least minor: none or patch fails, minor passes', () => {
	const root = fixture();
	const base = baseReport(root);
	const add = editIndex(
		root,
		'export function keep',
		'export function fresh(): void {}\nexport function keep'
	);
	let { problems } = change(root, base, add);
	assert.match(problems[0], /needs a `minor`[\s\S]*added export fresh\b/);
	({ problems } = change(root, base, () => {}, 'patch'));
	assert.match(problems[0], /give it `patch`/);
	({ problems } = change(root, base, () => {}, 'minor'));
	assert.deepEqual(problems, []);
});

test('a new class member needs minor, not major', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(
		root,
		base,
		editIndex(
			root,
			'get(id: string)',
			'has(id: string): boolean { return !!id; }\n\tget(id: string)'
		)
	);
	assert.match(problems[0], /needs a `minor`[\s\S]*added member Store\.has/);
});

test('removing an entry point needs major and names it once', () => {
	const root = fixture();
	const base = baseReport(root);
	const { problems } = change(root, base, () => {
		const file = join(root, 'packages/pkg/package.json');
		const manifest = JSON.parse(readFileSync(file, 'utf8'));
		delete manifest.exports['./extra'];
		writeFileSync(file, JSON.stringify(manifest));
	});
	assert.match(problems[0], /removed entry point \.\/extra\n/);
	assert.doesNotMatch(problems[0], /EXTRA/);
});

test('a hand-edited or missing report fails as stale', () => {
	const root = fixture();
	baseReport(root);
	writeFileSync(
		join(root, pkgReport),
		readFileSync(join(root, pkgReport), 'utf8').replace('keep', 'kept')
	);
	assert.match(
		run(root, { base: at(null) }).problems[0],
		/docs\/api\/pkg\.api\.md is stale or edited by hand/
	);
	rmSync(join(root, pkgReport));
	assert.match(run(root, { base: at(null) }).problems[0], /docs\/api\/pkg\.api\.md is missing/);
	write(root, 'docs/api/gone.api.md', 'old\n');
	run(root, { write: true });
	assert.match(run(root, { base: at(null) }).problems.join('\n'), /^$/);
	write(root, 'docs/api/gone.api.md', 'old\n');
	assert.match(
		run(root, { base: at(null) }).problems[0],
		/docs\/api\/gone\.api\.md belongs to no reported package/
	);
});

test('a report the merge base did not have is not compared', () => {
	const root = fixture();
	baseReport(root);
	assert.deepEqual(run(root, { base: at(null) }).problems, []);
});

test('a merge-base report in another format is noted when the package is untouched, refused when touched', () => {
	const root = fixture();
	const text = baseReport(root);
	assert.match(text, /api-report-format: 2/);
	const old = text.replace('api-report-format: 2', 'api-report-format: 1');
	editIndex(root, 'export function gone', 'function gone')();
	run(root, { write: true });
	const untouched = run(root, { base: at(old, ['scripts/release/api-report.mjs']) });
	assert.deepEqual(untouched.problems, []);
	assert.match(untouched.notes[0], /another format/);
	const touched = run(root, { base: at(old, ['packages/pkg/src/index.ts']) });
	assert.match(touched.problems[0], /format changed .* in the same change as packages\/pkg/);
	assert.match(run(root, { base: at(old) }).problems[0], /format changed/, 'unknown changes');
	assert.match(
		run(root, { base: at(old, ['docs/api/pkg.api.md', 'pnpm-lock.yaml']) }).problems[0],
		/in the same change as pnpm-lock\.yaml/,
		'a lockfile can change the types a report inlines'
	);
});

test("only the change's own fragments count, not ones already pending at the merge base", () => {
	const root = fixture();
	const base = baseReport(root);
	const result = change(
		root,
		base,
		editIndex(root, 'export function gone', 'function gone'),
		'major'
	);
	assert.deepEqual(result.problems, []);
	const pending = run(root, { base: at(base, ['packages/pkg/src/index.ts']) });
	assert.match(pending.problems[0], /needs a `major`[\s\S]*give it none/);
	const own = run(root, { base: at(base, ['packages/pkg/src/index.ts', '.changeset/change.md']) });
	assert.deepEqual(own.problems, []);
});

/** The problems a change of the entry point from `before` to `after` gives with no fragment. */
function problemsFor(before, after, inner) {
	const root = fixture({ index: before, inner });
	const base = baseReport(root);
	const result = change(root, base, () => write(root, 'packages/pkg/src/index.ts', after));
	return result.problems.join('\n');
}

test('dropping a class or enum value to a type-only re-export needs major', () => {
	const inner = 'export class Store { get(): number { return 1; } }\nexport enum Mode { A }\n';
	const problems = problemsFor(
		"export { Store, Mode } from './inner.js';\n",
		"export type { Store, Mode } from './inner.js';\n",
		inner
	);
	assert.match(problems, /needs a `major`[\s\S]*changed export Mode[\s\S]*changed export Store/);
	const root = fixture({ index: "export type { Store } from './inner.js';\n", inner });
	assert.match(baseReport(root), /^export \/\* type-only \*\/ class Store \{$/m);
});

test('constructors are listed even when implicit, so making one private or required needs major', () => {
	const before = 'export class Svc { run(): void {} }\n';
	const root = fixture({ index: before });
	assert.match(baseReport(root), /^\tconstructor\(\);$/m);
	assert.match(
		problemsFor(before, 'export class Svc { private constructor() {} run(): void {} }\n'),
		/needs a `major`[\s\S]*changed member Svc\.constructor/
	);
	assert.match(
		problemsFor(before, 'export class Svc { constructor(url: string) {} run(): void {} }\n'),
		/needs a `major`[\s\S]*`constructor\(\);` is now `constructor\(url: string\);`/
	);
	assert.match(
		problemsFor(before, 'export class Svc { constructor(url?: string) {} run(): void {} }\n'),
		/needs a `minor`[\s\S]*added optional parameter to Svc\.constructor/
	);
});

test('a declared namespace, a default export and destructured exports are typed and compared', () => {
	const before = `export namespace Ns {
	export function keep(): void {}
	export function gone(): void {}
}
const obj = { a: 1, b: 'x' };
export const { a, b } = obj;
export default { n: 1 };
`;
	const root = fixture({ index: before });
	const text = baseReport(root);
	assert.match(
		text,
		/^export const Ns\.gone: \(\) => void;$|^export function Ns\.gone\(\): void;$/m
	);
	assert.match(text, /^export const a: number;$/m);
	assert.match(text, /^export const default: \{$|^export const default: \{ n: number; \};$/m);
	assert.match(
		problemsFor(before, before.replace('\texport function gone(): void {}\n', '')),
		/needs a `major`[\s\S]*removed export Ns\.gone/
	);
	assert.match(
		problemsFor(before, before.replace('{ n: 1 }', "{ n: 'one' }")),
		/needs a `major`[\s\S]*default/
	);
	assert.match(
		problemsFor(before, before.replace("b: 'x'", 'b: 2')),
		/needs a `major`[\s\S]*changed export b/
	);
});

test('a property that stops being readonly, or becomes it, needs major', () => {
	assert.match(
		problemsFor('export type RO = Readonly<{ a: string }>;\n', 'export type RO = { a: string };\n'),
		/needs a `major`[\s\S]*changed member RO\.a/
	);
});

test('a new abstract member of a class needs major', () => {
	assert.match(
		problemsFor(
			'export abstract class Base { abstract start(): void; }\n',
			'export abstract class Base { abstract start(): void; abstract stop(): void; }\n'
		),
		/needs a `major`[\s\S]*new abstract member Base\.stop/
	);
});

test('a new optional member needs minor even when readonly and named like a modifier', () => {
	assert.match(
		problemsFor(
			'export interface Cfg { name: string; }\n',
			'export interface Cfg { name: string; readonly on?: () => void; readonly read?: boolean; }\n'
		),
		/needs a `minor`[\s\S]*added member Cfg\.on[\s\S]*added member Cfg\.read/
	);
});

test('an added trailing optional parameter or overload needs minor, a reordered one major', () => {
	assert.match(
		problemsFor(
			'export function f(a: string): void {}\n',
			'export function f(a: string, b?: number, ...rest: string[]): void {}\n'
		),
		/needs a `minor`[\s\S]*added optional parameter to f/
	);
	const one = 'export function g(a: string): void;\nexport function g(a: unknown): void {}\n';
	assert.match(
		problemsFor(
			one,
			one.replace(
				'export function g(a: unknown)',
				'export function g(a: number): void;\nexport function g(a: unknown)'
			)
		),
		/needs a `minor`[\s\S]*added overload to g/
	);
	assert.match(
		problemsFor(
			'export function f(a: string, b?: number): void {}\n',
			'export function f(b?: number, a?: string): void {}\n'
		),
		/needs a `major`/
	);
	const first =
		'export function h(x: unknown): string;\nexport function h(x: unknown): string { return ""; }\n';
	assert.match(
		problemsFor(first, `export function h(x: string): number;\n${first}`),
		/needs a `major`[\s\S]*changed export h/,
		'an overload ahead of the old ones changes what old calls resolve to'
	);
	assert.match(
		problemsFor(
			'export interface Store { get(key: string): string; }\n',
			'export interface Store { get(key: string): string; get(key: number): string; }\n'
		),
		/needs a `major`[\s\S]*changed member Store\.get/,
		'every implementation of an interface must add the overload'
	);
});

test('the unexported section follows public and static members, not private ones', () => {
	const before = `interface Cache { a: string }
interface Opts { a: string }
export class Svc {
	private c: Cache = { a: '' };
	#d: Cache = { a: '' };
	private constructor(c: Cache) {}
	static create(o: Opts): Svc { return new Svc({ a: o.a }); }
}
`;
	const root = fixture({ index: before });
	const text = baseReport(root);
	assert.match(text, /^\tprivate constructor\(\);$/m);
	assert.match(text, /^declare interface Opts \{$/m);
	assert.doesNotMatch(text, /Cache/);
	assert.equal(
		problemsFor(
			before,
			before.replace('interface Cache { a: string }', 'interface Cache { a: string; b: number }')
		),
		''
	);
	assert.match(
		problemsFor(
			before,
			before.replace('interface Opts { a: string }', 'interface Opts { a: number }')
		),
		/needs a `major`[\s\S]*changed member \(not exported\) Opts\.a/
	);
});

test('a declaration the exports reach without exporting is listed, and changing it needs major', () => {
	const before =
		'interface Hidden { x: string }\nexport function use(): Hidden { return { x: "" }; }\n';
	const root = fixture({ index: before });
	const text = baseReport(root);
	assert.match(
		text,
		/## `\(not exported\)`\n\n[^\n]+\n\n```ts\ndeclare interface Hidden \{\n\tx: string;\n\}/
	);
	assert.match(
		problemsFor(before, before.replace('x: string', 'x: number')),
		/needs a `major`[\s\S]*changed member \(not exported\) Hidden\.x/
	);
});

test("the merge base is read with git: AFD_BASE, a missing base and the branch's own fragments", () => {
	const root = fixture();
	const git = (...args) =>
		execFileSync('git', ['-c', 'user.name=fx', '-c', 'user.email=fx@example.invalid', ...args], {
			cwd: root,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	git('init', '-q', '-b', 'topic');
	git('config', 'core.autocrlf', 'false');
	run(root, { write: true });
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	const sha = git('rev-parse', 'HEAD').trim();
	editIndex(root, 'export function gone', 'function gone')();
	run(root, { write: true });
	const ci = { CI: 'true' };
	assert.match(
		run(root, { environment: { AFD_BASE: 'no-such-ref' } }).problems[0],
		/AFD_BASE \(no-such-ref\) has no merge base with HEAD/
	);
	assert.match(run(root, { environment: ci }).problems[0], /not compared with the merge base/);
	assert.match(run(root, { environment: {} }).notes[0], /not compared with the merge base/);
	const env = { AFD_BASE: sha };
	assert.match(
		run(root, { environment: env }).problems[0],
		/needs a `major`[\s\S]*removed export gone/
	);
	write(root, '.changeset/break.md', '---\n"@fx/pkg": major\n---\n\nBreak.\n');
	assert.deepEqual(run(root, { environment: env }).problems, [], 'an untracked fragment counts');
	git('add', '-A');
	git('commit', '-q', '-m', 'break');
	assert.deepEqual(run(root, { environment: env }).problems, [], 'a committed one too');
	// A fragment already at the merge base belongs to an earlier change.
	assert.match(
		run(root, { environment: { AFD_BASE: 'HEAD' } }).problems.join('\n'),
		/^$/,
		'nothing changed since HEAD'
	);
	git('rm', '-q', `${pkgReport}`);
	git('commit', '-q', '-m', 'drop report');
	run(root, { write: true });
	assert.deepEqual(
		run(root, { environment: { AFD_BASE: 'HEAD' } }).problems,
		[],
		'a report absent at the merge base is not compared'
	);
});

test('an import that does not resolve fails instead of reading as any', () => {
	const root = fixture({
		index: `import type { Missing } from 'not-installed';\nexport const x: Missing = 1 as never;\n`,
	});
	assert.throws(() => run(root, { write: true }), /import\(s\) do not resolve[^\n]*not-installed/);
});

test('an entry point that exports nothing fails', () => {
	const root = fixture({ index: 'const internal = 1;\nexport {};\n' });
	assert.throws(() => run(root, { write: true }), /exports nothing/);
});

test('an import of another reported package reads its source, not dist', () => {
	const root = fixture();
	write(
		root,
		'packages/other/package.json',
		JSON.stringify({
			name: '@fx/other',
			version: '1.0.0',
			type: 'module',
			exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
		})
	);
	write(root, 'packages/other/tsconfig.json', TSCONFIG);
	write(
		root,
		'packages/other/src/index.ts',
		"import { type Options } from '@fx/pkg';\nexport function make(options: Options): Options['name'] { return options.name; }\n"
	);
	const result = checkApiReports({ root, inventory, units: ['fx', 'fy'], write: true });
	assert.deepEqual(result.problems, []);
	const text = readFileSync(join(root, reportPath('@fx/other')), 'utf8');
	assert.match(text, /^export function make\(options: Options\): Options\['name'\];$/m);
});

test('exportEntries reads conditions, plain files and types per condition', () => {
	assert.deepEqual(
		exportEntries({
			exports: {
				'.': { types: './dist/index.d.ts', import: './dist/index.js' },
				'./css': './css/a.css',
				'./split': {
					import: { types: './dist/a.d.mts', default: './dist/a.mjs' },
					require: { types: './dist/a.d.cts', default: './dist/a.cjs' },
				},
			},
		}),
		[
			{ subpath: '.', types: './dist/index.d.ts' },
			{ subpath: './css', target: './css/a.css' },
			{ subpath: './split [import]', types: './dist/a.d.mts' },
			{ subpath: './split [require]', types: './dist/a.d.cts' },
		]
	);
	assert.deepEqual(exportEntries({ types: './dist/index.d.ts' }), [
		{ subpath: '.', types: './dist/index.d.ts' },
	]);
	assert.deepEqual(exportEntries({ exports: {} }), [], '`exports: {}` publishes nothing');
	assert.deepEqual(
		exportEntries({ exports: { '.': './dist/index.d.mts', './internal/*': null } }),
		[{ subpath: '.', types: './dist/index.d.mts' }],
		'a null subpath is hidden, not an entry point'
	);
});

test('wildcard exports reject repeated stars in declarations, public keys and exclusions', () => {
	const root = fixture();
	const file = 'packages/pkg/package.json';
	const pkg = JSON.parse(readFileSync(join(root, file), 'utf8'));
	const icons = { types: './dist/icons/*.d.ts' };
	write(root, 'packages/pkg/src/icons/arrow.ts', 'export const arrow = true;');
	for (const [key, value] of [
		['./icons/a**', null],
		['./icons/*-*.js', icons],
		['./icons/**', icons],
		['./unrelated/**', './files/*'],
		['./other/*', { types: './dist/icons/**.d.ts' }],
		['./exact', icons],
	]) {
		const exports = { ...pkg.exports, './icons/*': icons, [key]: value };
		write(root, file, JSON.stringify({ ...pkg, exports }));
		assert.throws(() => baseReport(root), /unsupported export pattern/, key);
	}
});

test('wildcard winners respect exact keys, prefix then suffix and literal captures', () => {
	const root = fixture();
	const file = 'packages/pkg/package.json';
	const pkg = JSON.parse(readFileSync(join(root, file), 'utf8'));
	const capture = "$&-$$-$1-$`-$'";
	const exports = {
		...pkg.exports,
		'./icons/*': { types: './dist/icons/*.d.ts' },
		'./icons/*-mini': null,
		'./icons/a*': { types: './dist/preferred/*.d.ts' },
		'./icons/arrow-mini': { types: './dist/extra.d.ts' },
	};
	write(root, file, JSON.stringify({ ...pkg, exports }));
	for (const icon of [capture, 'arrow-mini', 'axis-mini', 'box-mini'])
		write(root, `packages/pkg/src/icons/${icon}.ts`, 'export const WIDE = true;');
	for (const icon of ['rrow-mini', 'xis-mini'])
		write(root, `packages/pkg/src/preferred/${icon}.ts`, 'export const NARROW = true;');
	const { entries } = parseReport(baseReport(root));
	assert.ok(entries.has(`./icons/${capture} WIDE`));
	assert.ok(entries.has('./icons/arrow-mini EXTRA'));
	assert.ok(entries.has('./icons/axis-mini NARROW'));
	assert.ok(!entries.has('./icons/arrow-mini NARROW'));
	assert.ok(!entries.has('./icons/axis-mini WIDE'));
	assert.ok(!entries.has('./icons/box-mini'));
});

test('conditional wildcard exports retain both import and require declarations', () => {
	const root = fixture();
	const manifest = 'packages/pkg/package.json';
	const pkg = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
	pkg.exports['./icons/*'] = {
		import: { types: './dist/esm/*.d.mts' },
		require: { types: './dist/cjs/*.d.cts' },
	};
	write(root, manifest, JSON.stringify(pkg));
	write(root, 'packages/pkg/src/esm/arrow.mts', "export type Style = 'line' | 'solid';");
	write(root, 'packages/pkg/src/cjs/arrow.cts', "export type Style = 'thin' | 'bold';");
	const base = baseReport(root);
	const { entries } = parseReport(base);
	assert.match(entries.get('./icons/arrow [import] Style')?.text ?? '', /'line'/);
	assert.match(entries.get('./icons/arrow [require] Style')?.text ?? '', /'thin'/);
	const result = change(root, base, () =>
		write(root, 'packages/pkg/src/cjs/arrow.cts', "export type Style = 'bold';")
	);
	assert.match(result.problems.join('\n'), /changed export \.\/icons\/arrow \[require\] Style/);
});

test('memberKey names members by what a consumer refers to', () => {
	assert.equal(memberKey('readonly name?: string;'), 'name');
	assert.equal(memberKey('get size(): number;'), 'get size');
	assert.equal(memberKey('get<T>(id: string): T;'), 'get');
	assert.equal(memberKey('get(id: string): string;'), 'get');
	assert.equal(memberKey('static create(): Store;'), 'static create');
	assert.equal(memberKey('protected static readonly LIMIT: 3;'), 'static LIMIT');
	assert.equal(memberKey('[key: string]: unknown;'), '[string]');
	assert.equal(memberKey('(input: string): void;'), '()');
	assert.equal(memberKey('new (input: string): Store;'), 'new()');
	assert.equal(memberKey("'content-type': string;"), "'content-type'");
	assert.equal(memberKey('constructor(options: Options);'), 'constructor');
	assert.equal(memberKey('private constructor();'), 'constructor');
	assert.equal(memberKey('constructorArgs: string;'), 'constructorArgs');
	assert.equal(memberKey('[Symbol.iterator](): Iterator<string>;'), '[Symbol.iterator]');
	assert.equal(diff.memberInfo('readonly on?: () => void;').optional, true);
	assert.equal(diff.memberInfo('readonly only: string;').optional, false);
	assert.equal(diff.memberInfo('protected abstract stop(): void;').abstract, true);
});

test('requiredBumps reports a removed container once, not once per member', () => {
	const before = parseReport(
		'<!-- api-report-format: 1 -->\n## `.`\n\n```ts\nexport interface A {\n\tx: string;\n\ty: number;\n}\n```\n'
	);
	const after = parseReport(
		'<!-- api-report-format: 1 -->\n## `.`\n\n```ts\nexport const B: 1;\n```\n'
	);
	const need = requiredBumps(compareReports(before, after));
	assert.equal(need.level, 'major');
	assert.deepEqual(need.reasons, ['removed export A']);
});

test('requiredBumps judges an entry point or export beside one whose name starts the same way', () => {
	const section = (subpath, body) => `## \`${subpath}\`\n\n\`\`\`ts\n${body}\n\`\`\`\n`;
	const report = (...sections) =>
		parseReport(`<!-- api-report-format: 2 -->\n${sections.join('')}`);
	const need = (before, after) => requiredBumps(compareReports(before, after));
	const theme = section('./theme', 'export interface Theme {\n\tname: string;\n}');
	const css = (members, more = '') =>
		section('./theme.css', `export interface Sheet {\n${members}\n}${more}`);
	const extra = '\nexport interface Extra {\n\tid: string;\n}';
	// A new `./theme` does not take in `./theme.css`.
	assert.deepEqual(
		need(report(css('\thref: string;')), report(theme, css('\thref: string;\n\tmedia: string;'))),
		{ level: 'major', reasons: ['new required member ./theme.css Sheet.media'] }
	);
	// What a new entry point or export holds is not listed apart from it.
	assert.deepEqual(
		need(report(css('\thref: string;')), report(theme, css('\thref: string;', extra))),
		{ level: 'minor', reasons: ['added entry point ./theme', 'added export ./theme.css Extra'] }
	);
	assert.deepEqual(need(report(theme, css('\thref: string;')), report()), {
		level: 'major',
		reasons: ['removed entry point ./theme', 'removed entry point ./theme.css'],
	});
	assert.deepEqual(
		need(
			report(theme, css('\thref: string;')),
			report(section('./theme.css', 'export const x: 1;'))
		).reasons,
		['removed entry point ./theme', 'removed export ./theme.css Sheet']
	);
	// A namespace's exports are exports of their own.
	const other = 'export const other: 1;';
	const kit = `export namespace kit\nexport const kit.Part: 1;\n${other}`;
	assert.deepEqual(need(report(section('.', kit)), report(section('.', other))), {
		level: 'major',
		reasons: ['removed export kit', 'removed export kit.Part'],
	});
});

test('a plain-file entry point keeps its File line as its whole text', () => {
	const report = parseReport('<!-- api-report-format: 2 -->\n## `./css`\n\nFile: `./a.css`\n');
	assert.equal(report.entries.get('./css').text, 'File: `./a.css`');
});

test('overloads drop their implementation; parameter properties and namespaces are listed', () => {
	const root = fixture({
		index: `export * as inner from './inner.js';
export function parse(value: string): number;
export function parse(value: number): string;
export function parse(value: string | number): number | string { return value; }
export class Client {
	constructor(public readonly url: string, private secret: string, protected retries = 2) {}
	send(body: string): void;
	send(body: Uint8Array): void;
	send(_body: string | Uint8Array): void {}
	static create(url: string): Client { return new Client(url, ''); }
	[Symbol.iterator](): Iterator<string> { return [].values(); }
}
`,
	});
	const text = baseReport(root);
	assert.match(
		text,
		/^export function parse\(value: string\): number;\nexport function parse\(value: number\): string;$/m
	);
	assert.doesNotMatch(text, /parse\(value: string \| number\)/);
	assert.match(text, /^\treadonly url: string;\n\tprotected retries: number;$/m);
	assert.doesNotMatch(text, /^\t(?:\w+ )*secret:/m, 'a private parameter property is not a member');
	assert.match(text, /^\tsend\(body: string\): void;\n\tsend\(body: Uint8Array\): void;$/m);
	assert.doesNotMatch(text, /_body/);
	assert.match(text, /^\tstatic create\(url: string\): Client;$/m);
	assert.match(text, /^\t\[Symbol\.iterator\]\(\): Iterator<string>;$/m, 'one pair of brackets');
	assert.match(text, /^export namespace inner\nexport const inner\.LIMIT: 3;$/m);
	const parsed = parseReport(text);
	assert.ok(parsed.entries.has('. inner.LIMIT'));
	assert.ok(parsed.entries.has('. Client.url'));
	assert.ok(parsed.entries.has('. Client.static create'));
});

test('a prebuilt native-host package (os or cpu in its manifest) gets no report', () => {
	const root = fixture();
	write(
		root,
		'packages/host/package.json',
		JSON.stringify({ name: '@fx/host-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] })
	);
	const withHost = structuredClone(inventory);
	withHost.units[0].distributions.push({
		name: '@fx/host-x64',
		registry: 'npm',
		manifest: 'packages/host/package.json',
	});
	assert.deepEqual(
		reportTargets(root, withHost, ['fx']).map((t) => t.name),
		['@fx/pkg']
	);
	assert.deepEqual(
		checkApiReports({ root, inventory: withHost, units: ['fx'], write: true }).written,
		[pkgReport]
	);
});

test('a platform-bound package that exports an API keeps its report', () => {
	const root = fixture();
	const file = join(root, 'packages/pkg/package.json');
	const manifest = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(file, JSON.stringify({ ...manifest, os: ['linux', 'darwin', 'win32'] }));
	assert.deepEqual(
		reportTargets(root, inventory, ['fx']).map((t) => t.name),
		['@fx/pkg']
	);
	const base = baseReport(root);
	const { problems } = change(root, base, editIndex(root, 'export function gone', 'function gone'));
	assert.match(problems[0], /removed export gone\b/);
});

test('a declaration-only build with a declarationDir and no outDir is read', () => {
	const root = fixture({ extra: false });
	const config = JSON.parse(TSCONFIG);
	delete config.compilerOptions.outDir;
	config.compilerOptions.declarationDir = './types';
	config.compilerOptions.emitDeclarationOnly = true;
	write(root, 'packages/pkg/tsconfig.json', JSON.stringify(config));
	write(
		root,
		'packages/pkg/package.json',
		JSON.stringify({
			name: '@fx/pkg',
			version: '1.0.0',
			type: 'module',
			exports: { '.': { types: './types/index.d.ts', import: './src/index.js' } },
		})
	);
	assert.match(baseReport(root), /^export function gone\(value: string\): string;$/m);
});

test('a build that writes declarations to a declarationDir is read, and a removal there needs major', () => {
	const root = fixture({ extra: false });
	const config = JSON.parse(TSCONFIG);
	config.compilerOptions.outDir = './dist/esm';
	config.compilerOptions.declarationDir = './dist/dts';
	write(root, 'packages/pkg/tsconfig.json', JSON.stringify(config));
	write(
		root,
		'packages/pkg/package.json',
		JSON.stringify({
			name: '@fx/pkg',
			version: '1.0.0',
			type: 'module',
			exports: { '.': { types: './dist/dts/index.d.ts', import: './dist/esm/index.js' } },
		})
	);
	const base = baseReport(root);
	assert.match(base, /^export function gone\(value: string\): string;$/m);
	const { problems } = change(root, base, editIndex(root, 'export function gone', 'function gone'));
	assert.equal(problems.length, 1);
	assert.match(problems[0], /removed export gone\b/);
});

const violetName = '@lushly-dev/violet-elements';

function violetFixture(inner) {
	const root = fixture({ index: "export * from './inner.js';", inner });
	const manifest = 'packages/pkg/package.json';
	const entries = {
		'.': { types: './dist/index.d.ts' },
		'./color-swatch': { types: './dist/inner.d.ts' },
		'./extra': { types: './dist/extra.d.ts' },
		'./icons/*': { types: './dist/icons/*.d.ts' },
		'./icons/internal': null,
	};
	write(
		root,
		manifest,
		JSON.stringify({ name: violetName, version: '0.2.0-preview.8', exports: entries })
	);
	write(
		root,
		'packages/pkg/src/extra.ts',
		"export type { VioletColorSwatchSize as Size } from './inner.js';"
	);
	write(root, 'packages/pkg/src/icons/folder/one.ts', "export type Style = 'solid' | 'line';");
	write(root, 'packages/pkg/src/icons/two.ts', 'export const OTHER = 1;');
	write(root, 'packages/pkg/src/icons/internal.ts', 'export const PRIVATE = 1;');
	const preview = {
		...inventory,
		units: [
			{
				...inventory.units[0],
				id: 'violet-elements',
				distributions: [{ name: violetName, registry: 'npm', manifest }],
			},
		],
	};
	write(root, 'scripts/release/inventory.json', JSON.stringify(preview));
	const git = (...args) =>
		execFileSync('git', ['-c', 'user.name=fx', '-c', 'user.email=fx@example.invalid', ...args], {
			cwd: root,
		});
	git('init', '-q', '-b', 'topic');
	git('add', '-A');
	git('commit', '-qm', 'source before coverage');
	const check = (write = false, environment = { AFD_BASE: 'HEAD' }) =>
		checkApiReports({
			root,
			inventory: preview,
			units: ['violet-elements'],
			environment,
			write,
		}).problems;
	return {
		root,
		git,
		check,
		report: reportPath(violetName),
		manifest,
		entries,
		inventory: preview,
	};
}

test('Violet resolves more specific subpath exclusions before expanding icon exports', () => {
	const { root, check, manifest, entries } = violetFixture(
		'export type VioletColorSwatchSize = "md";'
	);
	const pkg = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
	write(
		root,
		manifest,
		JSON.stringify({ ...pkg, exports: { ...entries, './icons/folder/*': null } })
	);
	check(true);
	assert.match(check().join('\n'), /removed entry point \.\/icons\/folder\/one/);
});

test('Violet compares regenerated source across a standalone report format upgrade', () => {
	const { root, check, git, report } = violetFixture('export type VioletColorSwatchSize = "md";');
	check(true);
	const text = readFileSync(join(root, report), 'utf8');
	write(root, report, text.replace('api-report-format: 2', 'api-report-format: 1'));
	git('add', report);
	git('commit', '-qm', 'previous format');
	check(true);
	assert.deepEqual(check(), []);
	write(root, 'packages/pkg/src/inner.ts', 'export type VioletColorSwatchSize = "lg";');
	check(true);
	const problems = check().join('\n');
	assert.match(problems, /format changed/);
	assert.match(problems, /changed export VioletColorSwatchSize/);
});

test('Violet preview compares actual exports at each entry point, even on the first report', () => {
	const legacy = "'compact' | 'natural' | 'comfortable'";
	const current = "'sm' | 'md' | 'lg'";
	const source = (members) => `export type VioletColorSwatchSize = ${members};\n`;
	const { root, git, check, report } = violetFixture(source(legacy));
	assert.match(check().join('\n'), /violet-elements.api.md is missing/);
	check(true);
	assert.deepEqual(check(), []);
	assert.match(check(false, {}).join('\n'), /neither origin\/main nor main has a merge base/);
	const baseline = readFileSync(join(root, report), 'utf8');
	assert.match(baseline, /## `\.\/icons\/folder\/one`/);
	assert.match(baseline, /## `\.\/icons\/two`/);
	assert.doesNotMatch(baseline, /PRIVATE/);
	write(root, 'packages/pkg/src/inner.ts', source(current));
	write(root, '.changeset/size.md', `---\n"${violetName}": minor\n---\n\nDensity.\n`);
	assert.match(check().join('\n'), /stale or edited/);
	check(true);
	const problem = check().join('\n');
	assert.match(problem, /needs a `major`[\s\S]*changed export VioletColorSwatchSize/);
	assert.match(problem, /changed export \.\/color-swatch VioletColorSwatchSize/);
	assert.match(problem, /changed export \.\/extra Size/);
	assert.match(problem, /removed "compact", "natural", "comfortable"/);
	assert.doesNotMatch(problem, /OTHER/);
	// Start the next comparison with the three current names (#5311).
	git('add', 'packages', report);
	git('commit', '-qm', 'current swatches');
	write(root, 'packages/pkg/src/inner.ts', source(`${current} | ${legacy}`));
	check(true);
	assert.deepEqual(check(), [], 'restoring legacy values beside the new ones is compatible');
	write(root, 'packages/pkg/src/icons/folder/one.ts', "export type Style = 'solid' | 'outline';");
	check(true);
	assert.match(check().join('\n'), /changed export \.\/icons\/folder\/one Style/);
	write(root, report, baseline);
	git('add', report);
	git('commit', '-qm', 'stale evidence');
	check(true);
	assert.match(check().join('\n'), /stale.*merge base/);
	git('rm', '--cached', '-q', report);
	git('commit', '-qm', 'drop existing report');
	assert.match(check().join('\n'), /missing at the merge base/);
});

test('Violet rebuilds the merge base only when one of its inputs changed or cannot be told', () => {
	const {
		root,
		check,
		report,
		inventory: preview,
	} = violetFixture('export type VioletColorSwatchSize = "md";');
	check(true);
	const text = readFileSync(join(root, report), 'utf8');
	const fast = {
		...inventory.units[1],
		id: 'fast-element',
		distributions: [{ name: '@fx/fast', registry: 'npm', manifest: 'packages/fast/package.json' }],
	};
	const withFast = { ...preview, units: [...preview.units, fast] };
	// This base has no revision, so rebuilding from it throws.
	const against = (changed, before = text) =>
		checkApiReports({
			root,
			inventory: withFast,
			units: ['violet-elements'],
			base: { read: () => before, changed },
		}).problems;
	const rebuilds = /needs a readable merge base for source comparison/;
	for (const changed of [[], ['docs/guide.md', 'packages/pkg-other/src/a.ts', '.changeset/a.md']])
		assert.deepEqual(against(changed), []);
	assert.deepEqual(against([], text.replace(/\n/g, '\r\n')), []);
	for (const path of [
		'packages/pkg/src/inner.ts',
		'packages/pkg/package.json',
		'packages/fast/src/index.ts',
		report,
		reportPath('@fx/fast'),
		'tsconfig.json',
		'packages/tsconfig.base.wc.json',
		'scripts/release/api-report-render.mjs',
		'scripts/release/inventory.json',
		'package.json',
		'pnpm-lock.yaml',
		'pnpm-workspace.yaml',
		'"packages/pkg/src/caf\\303\\251.ts"',
	])
		assert.throws(() => against(['docs/guide.md', path]), rebuilds, path);
	assert.throws(() => against(null), rebuilds, 'a list git could not give');
	assert.throws(() => against([], `${text}\n`), rebuilds, 'a stale base report');
	assert.throws(() => against([], null), rebuilds, 'no base report');
});

function linkDir(relativeTarget, absoluteTarget, dest) {
	mkdirSync(dirname(dest), { recursive: true });
	try {
		symlinkSync(relativeTarget, dest, 'dir');
	} catch (error) {
		if (process.platform === 'win32' && error?.code === 'EPERM')
			symlinkSync(absoluteTarget, dest, 'junction');
		else throw error;
	}
}

test('Violet baseline resolves relative pnpm links while keeping isolation, cleanup, missing-import checks and API drift detection', () => {
	const root = fixture({
		index:
			"export * from './inner.js';\nexport type { FastToken } from '@lushly-dev/fast-element';\n",
		inner:
			"import type { VirtualItem } from '@tanstack/virtual-core';\nimport type { AncestorInfo } from 'ancestor-dep';\nexport type VioletColorSwatchSize = 'sm' | 'md';\nexport interface GridWindow { item: VirtualItem; info: AncestorInfo; }\n",
	});
	const manifest = 'packages/pkg/package.json';
	const fastManifest = 'packages/fast/package.json';
	const entries = {
		'.': { types: './dist/index.d.ts' },
		'./color-swatch': { types: './dist/inner.d.ts' },
	};
	write(
		root,
		manifest,
		JSON.stringify({
			name: violetName,
			version: '0.2.0-preview.8',
			type: 'module',
			exports: entries,
		})
	);
	write(
		root,
		fastManifest,
		JSON.stringify({
			name: '@lushly-dev/fast-element',
			version: '3.1.4-preview.1',
			type: 'module',
			exports: { '.': { types: './dist/index.d.ts' } },
		})
	);
	write(root, 'packages/fast/tsconfig.json', TSCONFIG);
	write(root, 'packages/fast/src/index.ts', "export type FastToken = 'base';\n");

	// Mimic pnpm's virtual store with a transitive relative link and a workspace relative link.
	const depStore =
		'node_modules/.pnpm/@tanstack+virtual-core@3.19.13/node_modules/@tanstack/virtual-core';
	const peerStore = 'node_modules/.pnpm/virtual-peer@1.0.0/node_modules/virtual-peer';
	write(
		root,
		`${peerStore}/package.json`,
		JSON.stringify({ name: 'virtual-peer', types: './index.d.ts' })
	);
	write(root, `${peerStore}/index.d.ts`, 'export type PeerKey = string | number;\n');
	linkDir(
		'../../virtual-peer@1.0.0/node_modules/virtual-peer',
		join(root, peerStore),
		join(root, 'node_modules/.pnpm/@tanstack+virtual-core@3.19.13/node_modules/virtual-peer')
	);
	write(
		root,
		`${depStore}/package.json`,
		JSON.stringify({ name: '@tanstack/virtual-core', types: './index.d.ts' })
	);
	write(
		root,
		`${depStore}/index.d.ts`,
		"import type { PeerKey } from 'virtual-peer';\nexport interface VirtualItem { key: PeerKey; index: number; }\n"
	);
	linkDir(
		'../../../../node_modules/.pnpm/@tanstack+virtual-core@3.19.13/node_modules/@tanstack/virtual-core',
		join(root, depStore),
		join(root, 'packages/pkg/node_modules/@tanstack/virtual-core')
	);
	linkDir(
		'../../../fast',
		join(root, 'packages/fast'),
		join(root, 'packages/pkg/node_modules/@lushly-dev/fast-element')
	);
	// Also install an ancestor dependency at root/node_modules to verify root-level resolution.
	const ancestorStore = 'node_modules/.pnpm/ancestor-dep@1.0.0/node_modules/ancestor-dep';
	write(
		root,
		`${ancestorStore}/package.json`,
		JSON.stringify({ name: 'ancestor-dep', types: './index.d.ts' })
	);
	write(root, `${ancestorStore}/index.d.ts`, 'export interface AncestorInfo { tag: string; }\n');
	linkDir(
		'.pnpm/ancestor-dep@1.0.0/node_modules/ancestor-dep',
		join(root, ancestorStore),
		join(root, 'node_modules/ancestor-dep')
	);
	write(root, '.gitignore', 'node_modules/\n');

	const preview = {
		...inventory,
		units: [
			{
				...inventory.units[0],
				id: 'fast-element',
				distributions: [
					{ name: '@lushly-dev/fast-element', registry: 'npm', manifest: fastManifest },
				],
			},
			{
				...inventory.units[0],
				id: 'violet-elements',
				distributions: [{ name: violetName, registry: 'npm', manifest }],
			},
		],
	};
	write(root, 'scripts/release/inventory.json', JSON.stringify(preview));
	const git = (...args) =>
		execFileSync('git', ['-c', 'user.name=fx', '-c', 'user.email=fx@example.invalid', ...args], {
			cwd: root,
		});
	git('init', '-q', '-b', 'topic');
	git('add', '-A');
	git('commit', '-qm', 'base with relative pnpm links');

	// Verify linkBaselineDependencies materializes real node_modules directories with direct
	// absolute targets (no outer junction wrapping relative pnpm symlinks) and keeps workspace
	// packages isolated to the scratch baseline.
	assert.equal(typeof apiReport.linkBaselineDependencies, 'function');
	const scratch = mkdtempSync(join(tmpdir(), 'violet-link-check-'));
	temps.push(scratch);
	mkdirSync(join(scratch, 'packages/pkg'), { recursive: true });
	mkdirSync(join(scratch, 'packages/fast'), { recursive: true });
	apiReport.linkBaselineDependencies(root, scratch, ['packages/pkg', 'packages/fast']);
	assert.equal(lstatSync(join(scratch, 'packages/pkg/node_modules')).isSymbolicLink(), false);
	assert.equal(
		lstatSync(join(scratch, 'packages/pkg/node_modules/@tanstack')).isSymbolicLink(),
		false
	);
	const virtualLink = join(scratch, 'packages/pkg/node_modules/@tanstack/virtual-core');
	assert.equal(isAbsolute(readlinkSync(virtualLink)), true);
	assert.equal(realpathSync(virtualLink), realpathSync(join(root, depStore)));
	const fastLink = join(scratch, 'packages/pkg/node_modules/@lushly-dev/fast-element');
	assert.equal(realpathSync(fastLink), realpathSync(join(scratch, 'packages/fast')));
	rmSync(scratch, { recursive: true, force: true });
	assert.equal(existsSync(join(root, depStore, 'index.d.ts')), true);

	const isolatedTmp = mkdtempSync(join(tmpdir(), 'violet-api-tmp-'));
	temps.push(isolatedTmp);
	const withIsolatedTmp = (fn) => {
		const saved = {
			TMPDIR: process.env.TMPDIR,
			TEMP: process.env.TEMP,
			TMP: process.env.TMP,
		};
		process.env.TMPDIR = isolatedTmp;
		process.env.TEMP = isolatedTmp;
		process.env.TMP = isolatedTmp;
		try {
			return fn();
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	};

	const check = (writeReport = false) =>
		withIsolatedTmp(
			() =>
				checkApiReports({
					root,
					inventory: preview,
					units: ['fast-element', 'violet-elements'],
					environment: { AFD_BASE: 'HEAD' },
					write: writeReport,
				}).problems
		);

	check(true);
	assert.deepEqual(check(), []);
	assert.deepEqual(
		readdirSync(isolatedTmp),
		[],
		'baseline scratch directory is cleaned up after a passing run'
	);

	// Isolation and API drift detection: editing working-tree sources (including workspace dep)
	// must be compared against the unmodified baseline, never against the working tree.
	write(root, 'packages/fast/src/index.ts', "export type FastToken = 'changed';\n");
	write(
		root,
		'packages/pkg/src/inner.ts',
		"import type { VirtualItem } from '@tanstack/virtual-core';\nimport type { AncestorInfo } from 'ancestor-dep';\nexport type VioletColorSwatchSize = 'sm';\nexport interface GridWindow { item: VirtualItem; info: AncestorInfo; }\n"
	);
	check(true);
	const drift = check().join('\n');
	assert.match(drift, /@lushly-dev\/violet-elements needs a `major`/);
	assert.match(drift, /changed export VioletColorSwatchSize/);
	assert.match(drift, /removed "md"/);
	assert.match(drift, /changed export FastToken/);

	// Genuine missing imports in the baseline must still fail inside violetBaseReport and clean up.
	const validInner =
		"import type { VirtualItem } from '@tanstack/virtual-core';\nimport type { AncestorInfo } from 'ancestor-dep';\nexport type VioletColorSwatchSize = 'sm' | 'md';\nexport interface GridWindow { item: VirtualItem; info: AncestorInfo; }\n";
	write(
		root,
		'packages/pkg/src/inner.ts',
		"import type { Missing } from 'not-installed-dep';\nexport type VioletColorSwatchSize = 'sm' | 'md';\nexport const broken: Missing = 1 as never;\n"
	);
	git('add', 'packages/pkg/src/inner.ts');
	git('commit', '-qm', 'missing import in baseline');
	// Restore a valid working tree so check(false) reaches violetBaseReport(root, base).
	write(root, 'packages/fast/src/index.ts', "export type FastToken = 'base';\n");
	write(root, 'packages/pkg/src/inner.ts', validInner);
	check(true);
	assert.throws(() => check(false), /import\(s\) do not resolve[^\n]*not-installed-dep/);
	assert.equal(existsSync(join(root, depStore, 'index.d.ts')), true);
	assert.deepEqual(
		readdirSync(isolatedTmp),
		[],
		'baseline scratch directory is cleaned up after a failure'
	);
});

test('Violet compares values of private aliases reached through public properties', () => {
	const report = (members) =>
		parseReport(
			`## \`(not exported)\`\n\n\`\`\`ts\ndeclare type VioletControlDensity = ${members};\n\`\`\`\n`
		);
	const old = report("'compact' | 'natural'");
	const reordered = report("'natural' | 'compact'");
	assert.equal(
		requiredBumps(compareReports(old, reordered), { packageName: violetName }).level,
		null
	);
	const more = report("'natural' | 'compact' | 'spacious'");
	assert.equal(
		requiredBumps(compareReports(old, more), { packageName: violetName }).level,
		'minor'
	);
	assert.equal(
		requiredBumps(compareReports(more, old), { packageName: violetName }).level,
		'major'
	);
});

test('Violet literal aliases compare sets without relaxing unrelated signatures', () => {
	const levels = (from, to, name = violetName) => {
		const report = (type) =>
			parseReport(`## \`./other\`\n\n\`\`\`ts\nexport type Size = ${type};\n\`\`\`\n`);
		return requiredBumps(compareReports(report(from), report(to)), { packageName: name }).level;
	};
	const before = "'a|b' | 'c'";
	assert.equal(levels(before, before), null);
	assert.equal(levels(before, "'c' | 'a|b'"), null);
	assert.equal(levels(before, "'c' | 'a|b' | 'd'"), 'minor');
	assert.equal(levels(before, "'a' | 'b' | 'c'"), 'major');
	assert.equal(levels(before, "'a|b'"), 'major');
	assert.equal(levels(before, 'string'), 'major');
	assert.equal(levels("'x()' | 'y'", "'x(a?: string)' | 'y'"), 'major');
	assert.equal(levels(before, `${before} | 'd'`, '@fx/pkg'), 'major');
});

test('reported preview packages include Violet below 1.0 but exclude native hosts', () => {
	const root = fileURLToPath(new URL('../..', import.meta.url));
	for (const unit of [
		'fast-element',
		'specimen',
		'specimen-afd',
		'specimen-cli',
		'violet-elements',
	])
		assert.ok(API_REPORT_UNITS.includes(unit), `${unit} is reported`);
	const names = reportTargets(root, loadInventory(root)).map((t) => t.name);
	for (const name of [
		'@lushly-dev/fast-element',
		'@lushly-dev/specimen',
		'@lushly-dev/specimen-afd',
		'@lushly-dev/specimen-cli',
		violetName,
	])
		assert.ok(names.includes(name), `${name} has a report`);
	assert.deepEqual(
		names.filter((name) => name.includes('-host-')),
		[]
	);
});

test('adding optional fields to an exported ZodObject schema or inline object type needs minor (#4645)', () => {
	const report = (body) => `<!-- api-report-format: 2 -->\n## \`.\`\n\n\`\`\`ts\n${body}\n\`\`\`\n`;
	const bump = (before, after) =>
		requiredBumps(compareReports(parseReport(report(before)), parseReport(report(after))));

	const baseSchema =
		'export const reqSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;';
	const withOptional =
		'export const reqSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; workers: z.ZodOptional<z.ZodNumber>; keepPackPass: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;';
	assert.deepEqual(bump(baseSchema, withOptional), {
		level: 'minor',
		reasons: ['added optional field to reqSchema'],
	});

	// Removing an optional field or adding a required field is still major.
	assert.equal(bump(withOptional, baseSchema).level, 'major');
	const withRequired =
		'export const reqSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; workers: z.ZodOptional<z.ZodNumber>; keepPackPass: z.ZodBoolean; }, z.core.$strict>;';
	assert.equal(bump(baseSchema, withRequired).level, 'major');

	// Changing an existing optional field's type or strictness wrapper is still major.
	const changedField =
		'export const reqSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;';
	assert.equal(bump(baseSchema, changedField).level, 'major');
	const changedStrict =
		'export const reqSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; workers: z.ZodOptional<z.ZodNumber>; keepPackPass: z.ZodOptional<z.ZodBoolean>; }, z.core.$strip>;';
	assert.equal(bump(baseSchema, changedStrict).level, 'major');

	// Adding an optional field to a ZodObject and inline output object inside a command factory return type is minor.
	const baseFactory =
		'export function createCommands(): readonly [ZodCommandDefinition<ZodObject<{ workers: ZodOptional<ZodNumber>; }, $strict>, { valid: boolean; elapsedMs: number; }>];';
	const withBothOptional =
		'export function createCommands(): readonly [ZodCommandDefinition<ZodObject<{ workers: ZodOptional<ZodNumber>; keepPackPass: ZodOptional<ZodBoolean>; }, $strict>, { valid: boolean; packPass?: { kept: boolean; reason: string; cases: number; } | undefined; elapsedMs: number; }>];';
	assert.deepEqual(bump(baseFactory, withBothOptional), {
		level: 'minor',
		reasons: ['added optional field to createCommands'],
	});

	// Adding a required field to an inline object type or a member to a ZodEnum stays major.
	const withRequiredOutput =
		'export function createCommands(): readonly [ZodCommandDefinition<ZodObject<{ workers: ZodOptional<ZodNumber>; }, $strict>, { valid: boolean; packPass: { kept: boolean; }; elapsedMs: number; }>];';
	assert.equal(bump(baseFactory, withRequiredOutput).level, 'major');
	const baseEnum = "export const modeSchema: z.ZodEnum<{ a: 'a'; b: 'b'; }>;";
	const extendedEnum = "export const modeSchema: z.ZodEnum<{ a: 'a'; b: 'b'; c: 'c'; }>;";
	assert.equal(bump(baseEnum, extendedEnum).level, 'major');
});

test('breaking changes outside ZodObject and ZodCommandDefinition payloads stay major (#4645)', () => {
	const report = (body) => `<!-- api-report-format: 2 -->\n## \`.\`\n\n\`\`\`ts\n${body}\n\`\`\`\n`;
	const bump = (before, after) =>
		requiredBumps(compareReports(parseReport(report(before)), parseReport(report(after))));

	for (const [before, after, label] of [
		[
			'export function f(x: Required<{ id: string; }>): void;',
			'export function f(x: Required<{ id: string; label?: string; }>): void;',
			'Required<{...}> parameter',
		],
		[
			'export type Key = keyof { id: string; };',
			'export type Key = keyof { id: string; label?: string; };',
			'keyof {...}',
		],
		[
			'export type Check<T> = T extends { id: string; } ? true : false;',
			'export type Check<T> = T extends { id: string; label?: string; } ? true : false;',
			'extends {...}',
		],
		[
			"export const literal: '{ id: string; }';",
			"export const literal: '{ id: string; label?: string; }';",
			'single-quoted string literal',
		],
		[
			'export const tmpl: `{ id: string; }`;',
			'export const tmpl: `{ id: string; label?: string; }`;',
			'template literal',
		],
		[
			'export function createCommands(): readonly [ZodCommandDefinition<ZodObject<{ a: ZodString; }, $strict>, Required<{ id: string; }>>];',
			'export function createCommands(): readonly [ZodCommandDefinition<ZodObject<{ a: ZodString; }, $strict>, Required<{ id: string; label?: string; }>>];',
			'Required<{...}> inside ZodCommandDefinition output',
		],
	])
		assert.equal(bump(before, after).level, 'major', `${label} must stay major`);
});

test('strict append-only ZodCommandDefinition additions to createSpecimenCommands need minor (#2214)', () => {
	const report = (body, subpath = '.') =>
		`<!-- api-report-format: 2 -->\n## \`${subpath}\`\n\n\`\`\`ts\n${body}\n\`\`\`\n`;
	const bump = (
		before,
		after,
		options = { packageName: '@lushly-dev/specimen-afd' },
		subpath = '.'
	) =>
		requiredBumps(
			compareReports(parseReport(report(before, subpath)), parseReport(report(after, subpath))),
			options
		);
	const cmd = (n) =>
		`ZodCommandDefinition<ZodObject<{ id${n}: ZodString; }, $strict>, { ok: boolean; index: ${n}; }>`;
	const base48 = Array.from({ length: 48 }, (_, i) => cmd(i));
	const fn = (
		elements,
		sig = 'export function createSpecimenCommands(bench: SpecimenCommandBench)'
	) => `${sig}: readonly [${elements.join(', ')}];`;

	// Positive: strict append of 1 or 2 ZodCommandDefinition entries after all 48 identical elements.
	const discardCmd =
		"ZodCommandDefinition<ZodObject<{ decision: ZodString; variants: ZodArray<ZodString>; }, $strict>, { discarded: string[]; kept: string[]; exports: { module: string; exportName: string; }[]; revision: string | null; onDone?: () => 'ok'; }>";
	const restoreCmd =
		'ZodCommandDefinition<ZodObject<{ decision: ZodString; variants: ZodArray<ZodString>; }, $strict>, { kept: string[]; discarded: string[]; }>';
	assert.deepEqual(bump(fn(base48), fn([...base48, discardCmd])), {
		level: 'minor',
		reasons: ['appended command definition to createSpecimenCommands'],
	});
	assert.deepEqual(bump(fn(base48), fn([...base48, discardCmd, restoreCmd])), {
		level: 'minor',
		reasons: ['appended command definition to createSpecimenCommands'],
	});

	// Negative: changes to earlier elements, removals, reordering, widening, signature changes,
	// non-ZodCommandDefinition additions, unrelated tuples, and ambiguous diffs stay major.
	const editedFirst = [cmd(0).replace('ok: boolean', 'ok: string'), ...base48.slice(1), discardCmd];
	const editedLast = [
		...base48.slice(0, 47),
		cmd(47).replace('ok: boolean', 'ok: boolean; extra?: string'),
		discardCmd,
	];
	const reordered = [base48[1], base48[0], ...base48.slice(2), discardCmd];
	const insertedMid = [...base48.slice(0, 37), discardCmd, ...base48.slice(37)];
	const short2 = [cmd(0), cmd(1)];

	for (const [label, before, after, options, subpath] of [
		['edit to first existing element while appending', fn(base48), fn(editedFirst)],
		['optional field added to element 47 while appending', fn(base48), fn(editedLast)],
		['element removal (48 -> 47)', fn(base48), fn(base48.slice(0, 47))],
		['element removal (50 -> 48)', fn([...base48, discardCmd, restoreCmd]), fn(base48)],
		['reordering earlier elements while appending', fn(base48), fn(reordered)],
		['inserting new element mid-tuple instead of appending', fn(base48), fn(insertedMid)],
		[
			'widening readonly tuple to readonly array',
			fn(short2),
			'export function createSpecimenCommands(bench: SpecimenCommandBench): readonly ZodCommandDefinition<unknown, unknown>[];',
		],
		[
			'dropping readonly modifier on tuple',
			fn(short2),
			`export function createSpecimenCommands(bench: SpecimenCommandBench): [${[...short2, discardCmd].join(', ')}];`,
		],
		[
			'widening return type to union with another tuple',
			fn(short2),
			`${fn([...short2, discardCmd]).slice(0, -1)} | readonly [${cmd(99)}];`,
		],
		['appending a rest tuple element', fn(short2), fn([...short2, `...${discardCmd}[]`])],
		['appending an optional tuple element', fn(short2), fn([...short2, `${discardCmd}?`])],
		[
			'changing parameter type alongside append',
			fn(short2),
			fn([...short2, discardCmd], 'export function createSpecimenCommands(bench: OtherBench)'),
		],
		[
			'adding optional parameter alongside append',
			fn(short2),
			fn(
				[...short2, discardCmd],
				'export function createSpecimenCommands(bench: SpecimenCommandBench, opts?: Options)'
			),
		],
		[
			'adding generic type parameter alongside append',
			fn(short2),
			fn(
				[...short2, discardCmd],
				'export function createSpecimenCommands<T>(bench: SpecimenCommandBench)'
			),
		],
		['appending non-ZodCommandDefinition type', fn(short2), fn([...short2, 'string'])],
		[
			'appending union wrapped around ZodCommandDefinition',
			fn(short2),
			fn([...short2, `${discardCmd} | undefined`]),
		],
		[
			'appending ZodCommandDefinition with wrong type-arg arity (1)',
			fn(short2),
			fn([...short2, 'ZodCommandDefinition<ZodObject<{ a: ZodString; }, $strict>>']),
		],
		[
			'appending ZodCommandDefinition with wrong type-arg arity (3)',
			fn(short2),
			fn([...short2, 'ZodCommandDefinition<ZodString, string, number>']),
		],
		['appending labeled tuple element', fn(short2), fn([...short2, `extra: ${discardCmd}`])],
		[
			'unrelated function tuple in @lushly-dev/specimen-afd',
			fn(short2, 'export function createOtherCommands(bench: SpecimenCommandBench)'),
			fn(
				[...short2, discardCmd],
				'export function createOtherCommands(bench: SpecimenCommandBench)'
			),
		],
		[
			'createSpecimenCommands exported on non-root subpath',
			fn(short2),
			fn([...short2, discardCmd]),
			{ packageName: '@lushly-dev/specimen-afd' },
			'./extra',
		],
		[
			'createSpecimenCommands in another package',
			fn(short2),
			fn([...short2, discardCmd]),
			{ packageName: '@lushly-dev/afd-server' },
		],
		[
			'createSpecimenCommands when packageName is omitted',
			fn(short2),
			fn([...short2, discardCmd]),
			{},
		],
		[
			'const export named createSpecimenCommands',
			`export const createSpecimenCommands: readonly [${short2.join(', ')}];`,
			`export const createSpecimenCommands: readonly [${[...short2, discardCmd].join(', ')}];`,
		],
		[
			'ambiguous trailing comma in tuple',
			fn(short2),
			`export function createSpecimenCommands(bench: SpecimenCommandBench): readonly [${[...short2, discardCmd].join(', ')},];`,
		],
		[
			'ambiguous empty tuple element',
			fn(short2),
			`export function createSpecimenCommands(bench: SpecimenCommandBench): readonly [${short2.join(', ')}, , ${discardCmd}];`,
		],
		[
			'malformed unbalanced delimiter inside appended element',
			fn(short2),
			fn([
				...short2,
				'ZodCommandDefinition<ZodObject<{ a: ZodString; }, $strict>, { ok: boolean ]>',
			]),
		],
		[
			'malformed unclosed quote inside appended element',
			fn(short2),
			fn([...short2, "ZodCommandDefinition<ZodString, 'unclosed>"]),
		],
		[
			'non-ZodCommandDefinition already present in base tuple',
			fn([cmd(0), 'string']),
			fn([cmd(0), 'string', discardCmd]),
		],
	]) {
		assert.equal(
			bump(before, after, options ?? { packageName: '@lushly-dev/specimen-afd' }, subpath ?? '.')
				.level,
			'major',
			`${label} must stay major`
		);
	}
});
