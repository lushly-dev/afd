import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	assertNoReleaseHold,
	declaresBreak,
	describeChange,
	digest,
	LIST_PATH,
	main,
	parseList,
	statedVersion,
} from './check-january-breaks.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2027-01-09T12:00:00Z');
const EXPIRES = '2027-01-12T00:00:00Z';
const NOWHERE = 'f'.repeat(40);

const fragment = (packages, body) =>
	`---\n${Object.entries(packages)
		.map(([name, bump]) => `"${name}": ${bump}`)
		.join('\n')}\n---\n\n${body}\n`;
const breaking = (name, bump = 'minor', text = 'Removes the old name.') =>
	fragment({ [name]: bump }, `### Breaking changes\n\n- ${text}`);

/** One release unit per language, as scripts/release/inventory.json records them. */
const distribution = (name, manifest, format, extra = {}) => ({ name, manifest, format, ...extra });
const inventory = {
	schemaVersion: 1,
	units: [
		{ id: 'npm-unit', distributions: [distribution('@x/npm', 'npm/package.json', 'npm')] },
		{ id: 'python', distributions: [distribution('python', 'python/pyproject.toml', 'python')] },
		{ id: 'rust', distributions: [distribution('rust', 'rust/Cargo.toml', 'rust')] },
		{ id: 'cpp', distributions: [distribution('cpp', 'cpp/CMakeLists.txt', 'cpp')] },
		...['python', 'rust', 'cpp', 'botcore'].map((name) => ({
			id: `${name}-changes`,
			distributions: [distribution(`x-${name}`, `${name}/package.json`, 'npm', { private: true })],
		})),
		{
			id: 'app',
			distributions: [distribution('app', 'app/package.json', 'npm', { private: true })],
		},
	],
};
const OLD = '.changeset/old-break.md';
const OLD_TEXT = breaking('x-rust', 'minor', 'An older break, on main before the round.');
const START = {
	'.changeset/README.md': 'What `### Breaking changes` means.\n',
	'.changeset/config.json': '{}\n',
	[OLD]: OLD_TEXT,
	'.changeset/plain.md': fragment({ '@x/npm': 'minor' }, 'Adds a name.'),
	'.release/npm-intent.json': '{ "version": 1 }\n',
	'.release/npm-recovery.json': '{ "runId": "1" }\n',
	'scripts/release/inventory.json': `${JSON.stringify(inventory, null, '\t')}\n`,
	'npm/package.json': '{ "name": "@x/npm", "version": "1.0.0", "description": "a" }\n',
	'python/pyproject.toml': '[project]\nname = "python"\nversion = "0.1.0"\n',
	'rust/Cargo.toml': '[package]\nname = "rust"\nversion = "0.1.0"\n\n[dependencies]\na = "1"\n',
	'cpp/CMakeLists.txt': 'project(cpp\n  VERSION 0.1.0\n  LANGUAGES CXX)\n',
	...Object.fromEntries(
		['python', 'rust', 'cpp', 'botcore'].map((name) => [
			`${name}/package.json`,
			`{ "name": "x-${name}", "private": true, "version": "0.1.0" }\n`,
		])
	),
	'app/package.json': '{ "name": "app", "private": true, "version": "0.0.1" }\n',
	'src/code.txt': `${Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')}\n`,
	'src/data.txt': 'data 1\n',
	'src/data.bin': Buffer.from([0, 1, 2, 3]),
};

let dir;
let source;
let start;
const env = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
	GIT_CONFIG_NOSYSTEM: '1',
};
const git = (...args) =>
	execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], {
		cwd: source,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
/** A commit on `parent` that writes `files` (null deletes), whatever is checked out. */
function commit(files, parent = start) {
	if (parent) git('checkout', '-q', '--detach', parent);
	for (const [path, content] of Object.entries(files)) {
		if (content === null) rmSync(join(source, path), { recursive: true });
		else {
			mkdirSync(dirname(join(source, path)), { recursive: true });
			writeFileSync(join(source, path), content);
		}
	}
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change', '--allow-empty');
	return git('rev-parse', 'HEAD');
}
/** The same change on another parent, as the queue's rebase lands it. */
function rebase(sha, parent) {
	git('checkout', '-q', '--detach', parent);
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'cherry-pick', '--allow-empty', sha);
	return git('rev-parse', 'HEAD');
}
const editLine = (n, text) => START['src/code.txt'].replace(`line ${n}\n`, `${text}\n`);

/** GitHub's compare, answered from the source repository. */
const github = (override = {}) => ({
	fetchImpl: async (url) => {
		const [, base, head] = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})/.exec(url);
		let body;
		try {
			const commits = git('rev-list', '--reverse', '--parents', `${base}..${head}`)
				.split('\n')
				.filter(Boolean)
				.map((line) => line.split(' '))
				.map(([sha, ...parents]) => ({ sha, parents: parents.map((parent) => ({ sha: parent })) }));
			body = {
				merge_base_commit: { sha: git('merge-base', base, head) },
				total_commits: commits.length,
				commits,
				...override,
			};
		} catch {
			return { ok: false, status: 404, text: async () => 'Not Found' };
		}
		return { ok: true, status: 200, json: async () => body };
	},
});

const list = (changes = {}) => ({
	schemaVersion: 1,
	merge: true,
	hold: true,
	expires: EXPIRES,
	queueCutoffMinutes: 120,
	approved: [],
	existing: [{ unit: 'rust-changes', changeset: OLD, sha256: digest(OLD_TEXT) }],
	...changes,
});
/** The list entry for a reviewed change, as `entry` prints it, with its issue and unit. */
const entryFor = (sha, unit, issue = 1) => ({
	issue,
	unit,
	...describeChange({ repository: source, base: git('rev-parse', `${sha}^`), head: sha }),
});
async function check(kind, base, head, listed, { now = NOW, override, ...options } = {}) {
	return main([kind, '--base', base, '--head', head], {
		env: { GITHUB_REPOSITORY: 'x/y' },
		remote: pathToFileURL(source).href,
		readList: () => (typeof listed === 'string' ? listed : JSON.stringify(listed)),
		now: () => now,
		...github(override),
		...options,
	});
}
const pull = (head, listed, options) =>
	check('--pull-request', options?.base ?? start, head, listed, options);
const group = (head, listed, options) =>
	check('--merge-group', options?.base ?? start, head, listed, options);
/** Refused by the pull request's run and by the merge group's, each naming `pattern`. */
async function refused(head, listed, pattern, options) {
	for (const run of [pull, group]) {
		const { code, out } = await run(head, listed, options);
		assert.equal(code, 1, out);
		assert.match(out, pattern);
		assert.match(out, /Next: /, 'a refusal says what to do next');
	}
}
async function allowed(head, listed, options) {
	for (const run of [pull, group]) {
		const { code, out } = await run(head, listed, options);
		assert.equal(code, 0, out);
	}
}

before(() => {
	dir = mkdtempSync(join(tmpdir(), 'january-breaks-'));
	source = join(dir, 'source');
	mkdirSync(source);
	git('init', '-q');
	git('config', 'uploadpack.allowFilter', 'true');
	git('config', 'uploadpack.allowAnySHA1InWant', 'true');
	start = commit(START, null);
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('january breaks: what declares a break', () => {
	it('reads a major bump and the word breaking, however it is laid out', () => {
		for (const text of [
			fragment({ a: 'patch', b: 'major' }, 'Text.'),
			fragment({ a: 'minor' }, '### Breaking changes\n\n- x'),
			fragment({ a: 'minor' }, '### Added\n\n- x\n\n### BREAKING CHANGES\n\n- y').replaceAll(
				'\n',
				'\r\n'
			),
			fragment({ a: 'minor' }, '- **Breaking (ABI):** a new field.'),
			fragment({ a: 'minor' }, '- **Pre-1.0 breaking:** a new field.'),
			fragment({ a: 'minor' }, '**Breaking:** no longer exported.'),
			fragment({ a: 'minor' }, '### __Breaking__ changes\n\n- x'),
			fragment({ a: 'minor' }, '### Brea\u212Aing changes\n\n- x'),
			fragment({ a: 'minor' }, '### Added\n\n1. _Breaking:_ x'),
			fragment({ a: 'minor' }, '> **Pre\u20111.0 Breaking:** x'),
			fragment({ a: 'minor' }, '<strong>Break\u00ADing:</strong> x'),
			fragment({ a: 'minor' }, '### Added\n\n- a < b\n\n### Breaking changes\n\n- c > d'),
			fragment({ a: 'minor' }, '### <Breaking> changes\n\n- x'),
			fragment({ a: 'minor' }, 'Some breaking changes\n=====\n\n- x'),
			fragment({ a: 'minor' }, '<div><h2 id="a">Some breaking changes</h2></div>'),
			fragment({ a: 'minor' }, 'Some breaking\nchanges\n=====\n\n- x'),
			fragment({ a: 'minor' }, '> Some breaking\n> changes\n> ---'),
			fragment({ a: 'minor' }, '<h2>\nSome <b>brea</b>king changes\n</h2>').replaceAll(
				'\n',
				'\r\n'
			),
			fragment({ a: 'minor' }, '### Changed\n\n- x without\n\nBreaking changes\n---'),
			'---\n{}\n"a": minor\n---\n',
			'---\n{\n}\n---\n',
			'---\n"a": major\n"a": minor\n---\n',
			'---\n"a: minor\n---\n',
			'---\n"a\': minor\n---\n',
			'---\n@x/a: minor\n---\n',
			fragment({ a: 'minor' }, '### Works without\nBreaking changes: x'),
			fragment({ a: 'minor' }, '**Note**Breaking changes: x'),
			'no header at all\n',
			fragment({ a: 'huge' }, 'Text.'),
			// Tags side by side, one inside another, and one that holds the word itself.
			fragment({ a: 'minor' }, 'br<b><i></i></b>eaking changes'),
			fragment({ a: 'minor' }, 'br<<b>b>eaking changes'),
			fragment({ a: 'minor' }, '<i title="brea<b>king">x</i>'),
			fragment({ a: 'minor' }, `brea${'<'.repeat(1e6)}${'>'.repeat(1e6)}king`),
			fragment({ a: 'minor' }, 'Works without \u2014 **Breaking:** x'),
			fragment({ a: 'minor' }, 'A non-breaking change.'),
			'---\n"a": minor\u00A0\n---\n',
			'---\n"a": minor\n\u00A0\n---\n',
			'---\n"a":  minor\n---\n',
			'---\na: minor\n---\n',
			'---\n"_": minor\n---\n',
			`---\n"${'a'.repeat(215)}": minor\n---\n`,
		])
			assert.ok(declaresBreak(text), text);
		for (const text of [
			fragment({ a: 'minor' }, '### Added\n\n- A name that breaks nothing.'),
			// An opening bracket nothing closes stays in the text, and so parts the word.
			fragment({ a: 'minor' }, 'br<<b>eaking changes'),
			fragment({ a: 'minor' }, `brea${'<'.repeat(1e6)}king`),
			'---\n\'@x/a\': minor\n"b": patch\n---\n',
			"---\r\n'@x/a': minor\r\n---\r\n",
			'---\n---\n',
			'---\n{}\n---\n',
		])
			assert.ok(!declaresBreak(text), text);
	});

	it("reads a break in each of the ten recorded changesets on this repository's list", () => {
		// Each is on main at its recorded digest until a release consumes it.
		// Until `merge` is on, an ordinary edit to one is not this list's business.
		const { existing, merge } = parseList(readFileSync(join(root, LIST_PATH), 'utf8'));
		assert.equal(existing.length, 10);
		for (const { changeset, sha256 } of existing) {
			let bytes;
			try {
				bytes = readFileSync(join(root, changeset));
			} catch (error) {
				if (error.code === 'ENOENT') continue;
				throw error;
			}
			const text = bytes.toString('utf8').replaceAll('\r\n', '\n');
			if (!merge && digest(text) !== sha256) continue;
			assert.equal(digest(text), sha256, changeset);
			assert.ok(declaresBreak(text), changeset);
		}
	});
});

describe('january breaks: the list', () => {
	const refusedList = (changes, pattern) =>
		assert.throws(() => parseList(JSON.stringify(list(changes))), pattern);

	it("reads this repository's list, whose entries name units and packages that exist", () => {
		const real = parseList(readFileSync(join(root, LIST_PATH), 'utf8'));
		const { units } = JSON.parse(
			readFileSync(join(root, 'scripts/release/inventory.json'), 'utf8')
		);
		for (const { unit, packages } of [...real.approved, ...real.existing]) {
			const names = units.find(({ id }) => id === unit)?.distributions.map(({ name }) => name);
			assert.ok(names, `${unit} is a release unit`);
			for (const name of Object.keys(packages ?? {}))
				assert.ok(names.includes(name), `${name} is in ${unit}`);
		}
	});

	it('refuses a list that does not say exactly what it means', () => {
		assert.throws(() => parseList('{'), /does not parse/);
		refusedList({ merge: 'true' }, /merge/);
		refusedList({ hold: undefined }, /hold/);
		refusedList({ extra: 1 }, /extra/);
		refusedList({ hold: false }, /`merge` is on while `hold` is off/);
		refusedList({ expires: null }, /expires/);
		refusedList({ expires: '2027-01-12' }, /expires/);
		refusedList({ expires: '2027-02-31T00:00:00Z' }, /expires/);
		refusedList({ queueCutoffMinutes: 119 }, /queueCutoffMinutes/);
		const pending = { issue: 1, unit: 'u' };
		assert.equal(parseList(JSON.stringify(list({ approved: [pending] }))).approved.length, 1);
		// An entry is supplied whole or not at all.
		refusedList({ approved: [{ ...pending, changeset: '.changeset/a.md' }] }, /approved\[0\]/);
		const whole = {
			...pending,
			changeset: '.changeset/a.md',
			sha256: 'a'.repeat(64),
			packages: { x: 'major' },
			patchId: 'b'.repeat(40),
			places: 'c'.repeat(64),
		};
		assert.equal(parseList(JSON.stringify(list({ approved: [whole] }))).approved.length, 1);
		refusedList({ approved: [whole, whole] }, /twice/);
		refusedList({ approved: [{ ...whole, changeset: '.changeset/../a.md' }] }, /approved\[0\]/);
		refusedList({ approved: [{ ...whole, packages: {} }] }, /approved\[0\]/);
		refusedList({ approved: [{ ...whole, note: 'x' }] }, /approved\[0\]/);
	});
});

describe('january breaks: while merge is on', () => {
	const NEW = '.changeset/new-break.md';
	let reviewed;
	let approved;
	before(() => {
		reviewed = commit({
			[NEW]: breaking('x-python'),
			'src/code.txt': editLine(20, 'changed 20'),
			'src/data.txt': 'data 9\n',
		});
		approved = [entryFor(reviewed, 'python-changes', 5327)];
	});

	it('allows a listed change exactly as reviewed, also after the queue rebases it', async () => {
		await allowed(reviewed, list({ approved }));
		// Another change lands first, and moves the reviewed lines down.
		const ahead = commit({ 'src/code.txt': `first\n${START['src/code.txt']}` });
		await allowed(rebase(reviewed, ahead), list({ approved }), { base: ahead });
		// Behind that change in one group, whose base is main's tip.
		assert.equal((await group(git('rev-parse', 'HEAD'), list({ approved }))).code, 0);
	});

	it('allows a pull request that merged main, judged on its own change', async () => {
		const ahead = commit({ 'src/other.txt': 'other\n' });
		git('checkout', '-q', '--detach', reviewed);
		git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '-m', 'merge', ahead);
		const { code, out } = await pull(git('rev-parse', 'HEAD'), list({ approved }), { base: ahead });
		assert.equal(code, 0, out);
	});

	it('refuses an unlisted break in each language', async () => {
		for (const [name, bump] of [
			['x-python', 'minor'],
			['x-rust', 'minor'],
			['x-cpp', 'minor'],
			['x-botcore', 'minor'],
			['@x/npm', 'minor'],
		])
			await refused(
				commit({ [`.changeset/${bump}.md`]: breaking(name, bump, 'Something else.') }),
				list({ approved }),
				/\.changeset\/minor\.md: .*not on the approved list/
			);
		await refused(
			commit({ '.changeset/major.md': fragment({ '@x/npm': 'major' }, 'Removes it.') }),
			list({ approved }),
			/\.changeset\/major\.md: .*not on the approved list.*Next: .*; if it breaks nothing, leave out the word/
		);
	});

	it('refuses a listed changeset with changed text, a changed path, a copy or a second break', async () => {
		const files = {
			'src/code.txt': editLine(20, 'changed 20'),
			'src/data.txt': 'data 9\n',
		};
		await refused(
			commit({ ...files, [NEW]: breaking('x-python', 'minor', 'Removes another name.') }),
			list({ approved }),
			/new-break\.md: its text is not the approved text/
		);
		await refused(
			commit({ ...files, [NEW]: `${breaking('x-python')}`.replaceAll('\n', '\r\n') }),
			list({ approved }),
			/new-break\.md: its text is not the approved text/
		);
		await refused(
			commit({ ...files, '.changeset/moved.md': breaking('x-python') }),
			list({ approved }),
			/moved\.md: .*the approved text of \.changeset\/new-break\.md, under another path/
		);
		await refused(
			commit({ '.changeset/copy.md': breaking('x-python') }, reviewed),
			list({ approved }),
			/copy\.md: .*under another path/
		);
		await refused(
			commit({
				...files,
				[NEW]: breaking('x-python'),
				'.changeset/second.md': breaking('x-rust'),
			}),
			list({ approved }),
			/second\.md: .*not on the approved list/
		);
		// Both listed, in one change: each is judged alone, so they cannot travel together.
		const other = commit({ '.changeset/second.md': breaking('x-rust') });
		await refused(
			commit({
				...files,
				[NEW]: breaking('x-python'),
				'.changeset/second.md': breaking('x-rust'),
			}),
			list({ approved: [...approved, entryFor(other, 'rust-changes', 5330)] }),
			/one approved break per change/
		);
	});

	it('refuses a listed changeset whose code is not the reviewed patch', async () => {
		const text = { [NEW]: breaking('x-python') };
		const code = { 'src/code.txt': editLine(20, 'changed 20') };
		const data = { 'src/data.txt': 'data 9\n' };
		const cases = {
			'no code': { ...text },
			'one file less': { ...text, ...code },
			'other text': { ...text, ...data, 'src/code.txt': editLine(20, 'changed 21') },
			whitespace: { ...text, ...data, 'src/code.txt': editLine(20, 'changed 20 ') },
			'other data': { ...text, ...code, 'src/data.txt': 'data 8\n' },
			'one file more': { ...text, ...code, ...data, 'zz.txt': 'more\n' },
			'an empty file more': { ...text, ...code, ...data, 'zz.txt': '' },
		};
		for (const [name, files] of Object.entries(cases))
			await refused(
				commit(files),
				list({ approved }),
				/new-break\.md: the change around it is not the reviewed change/,
				{ name }
			);
		if (process.platform !== 'win32') {
			git('checkout', '-q', '--detach', reviewed);
			chmodSync(join(source, 'src/code.txt'), 0o755);
			git('add', '-A');
			git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--amend', '-m', 'mode');
			await refused(git('rev-parse', 'HEAD'), list({ approved }), /not the reviewed change/);
			git('reset', '-q', '--hard');
		}
	});

	it('refuses a patch that git cannot identify whole', async () => {
		// Git reads a file as text when its first 8,000 bytes hold no NUL, and `git patch-id` then
		// stops reading a line at the NUL.
		const late = (tail) => Buffer.from(`${'x\n'.repeat(5000)}a\0${tail}\n`);
		const head = commit({ [NEW]: breaking('x-python'), 'src/late.txt': late('one') });
		assert.throws(() => entryFor(head, 'python-changes'), /NUL/);
		await refused(head, list({ approved }), /late\.txt.*NUL/);
		// Nor does it identify what follows a binary file.
		const binary = commit({ [NEW]: breaking('x-python'), 'src/data.bin': Buffer.from([0, 9]) });
		assert.throws(() => entryFor(binary, 'python-changes'), /binary/);
		await refused(binary, list({ approved }), /data\.bin.*binary.*its own pull request/);
	});

	it('refuses the reviewed edit at another place with the same lines around it', async () => {
		const block = 'a\nb\nc\nold\nd\ne\nf\n';
		const main = commit({ 'src/twice.txt': `${block}${block}` });
		const edit = block.replace('old', 'new');
		const change = (text) => commit({ [NEW]: breaking('x-python'), 'src/twice.txt': text }, main);
		const [first, second] = [change(`${edit}${block}`), change(`${block}${edit}`)];
		const entry = entryFor(first, 'python-changes');
		assert.equal(entry.patchId, entryFor(second, 'python-changes').patchId);
		const listed = list({ approved: [entry] });
		await allowed(first, listed, { base: main });
		assert.notEqual(entry.places, entryFor(second, 'python-changes').places);
		await refused(second, listed, /not the reviewed change/, { base: main });
		// Lines the queue puts far from it do not matter. Lines beside it, or another equal block, do.
		const texts = [
			`${block}${block}end\n`,
			`top\n${block}${block}`,
			`${block}top\n${block}${block}`,
		];
		for (const [index, text] of texts.entries()) {
			const ahead = commit({ 'src/twice.txt': text }, main);
			for (let at = text.indexOf('old'); at >= 0; at = text.indexOf('old', at + 1)) {
				const files = {
					[NEW]: breaking('x-python'),
					'src/twice.txt': `${text.slice(0, at)}new${text.slice(at + 3)}`,
				};
				const { code, out } = await group(commit(files, ahead), listed, { base: ahead });
				assert.equal(
					code,
					index === 0 && at === text.indexOf('old') ? 0 : 1,
					`${text}${at} ${out}`
				);
			}
		}
	});

	it('tells apart edits that git hashes alike because their hunks divide differently', async () => {
		const main = commit({ 'src/same.txt': 'x\n'.repeat(40) });
		const inserted = (...after) =>
			commit(
				{
					[NEW]: breaking('x-python'),
					'src/same.txt': Array.from({ length: 41 }, (_, i) =>
						[i ? 'x\n' : '', after.includes(i) ? 'new\n' : ''].join('')
					).join(''),
				},
				main
			);
		const [first, second] = [inserted(3, 9, 30), inserted(3, 30, 36)];
		const entry = entryFor(first, 'python-changes');
		assert.equal(entry.patchId, entryFor(second, 'python-changes').patchId);
		await allowed(first, list({ approved: [entry] }), { base: main });
		await refused(second, list({ approved: [entry] }), /not the reviewed change/, { base: main });
	});

	it('refuses the reviewed edit at another place of a file that repeats throughout', async () => {
		const line = '\t{ on: true },\n'.repeat(12);
		const main = commit({ 'src/array.txt': line });
		const edited = (n) =>
			commit(
				{
					[NEW]: breaking('x-python'),
					'src/array.txt': line
						.split('\n')
						.map((one, i) => (i === n ? one.replace('true', 'false') : one))
						.join('\n'),
				},
				main
			);
		const [first, second] = [edited(4), edited(6)];
		const entry = entryFor(first, 'python-changes');
		assert.equal(entry.patchId, entryFor(second, 'python-changes').patchId);
		await allowed(first, list({ approved: [entry] }), { base: main });
		await refused(second, list({ approved: [entry] }), /not the reviewed change/, { base: main });
	});

	it('allows a listed removal beside the entry that let the changeset in', async () => {
		const removal = commit({ [NEW]: null, 'src/code.txt': START['src/code.txt'] }, reviewed);
		const entry = entryFor(removal, 'python-changes');
		const listed = list({ approved: [...approved, entry] });
		await allowed(removal, listed, { base: reviewed });
		await allowed(reviewed, listed);
		await refused(removal, list({ approved }), /not the reviewed change/, { base: reviewed });
	});

	it('writes nothing a change chose as a command to the runner', async () => {
		const path = '.changeset/a\n::error::b ##[group]c.md';
		// Built as git objects: Windows cannot hold a file of this name.
		git('checkout', '-q', '--detach', start);
		const file = `100644,${git('rev-parse', `${start}:${OLD}`)},${path}`;
		git('-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', file);
		const tree = git('write-tree');
		git('read-tree', 'HEAD');
		const as = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
		const { code, out } = await pull(
			git(...as, 'commit-tree', tree, '-p', start, '-m', 'change'),
			list()
		);
		assert.equal(code, 1);
		assert.doesNotMatch(out, /::error::|##\[/);
		assert.match(out, /a\\u000a/);
		assert.equal(out.split('\n').length, 2);
	});

	it('judges each commit of a mixed group against its own entry', async () => {
		const unlisted = commit({ '.changeset/unlisted.md': breaking('x-rust') }, reviewed);
		const behind = await group(unlisted, list({ approved }));
		assert.equal(behind.code, 1, behind.out);
		assert.match(behind.out, /unlisted\.md/);
		assert.doesNotMatch(behind.out, /new-break\.md:/, 'the listed change is not refused');
		const first = commit({ '.changeset/unlisted.md': breaking('x-rust') });
		const ahead = await group(rebase(reviewed, first), list({ approved }));
		assert.equal(ahead.code, 1, ahead.out);
		assert.match(ahead.out, /unlisted\.md/);
		// The approved change split over two commits, whose sum is the reviewed patch.
		const half = commit({ [NEW]: breaking('x-python') });
		const split = commit(
			{ 'src/code.txt': editLine(20, 'changed 20'), 'src/data.txt': 'data 9\n' },
			half
		);
		assert.equal((await group(split, list({ approved }))).code, 1);
	});

	it('leaves ordinary changes and the older changesets alone', async () => {
		await allowed(
			commit({
				'.changeset/more.md': fragment({ '@x/npm': 'minor' }, 'Adds more.'),
				'.changeset/plain.md': null,
				'src/code.txt': 'rewritten\n',
			}),
			list({ approved })
		);
		// The recorded text at its recorded path passes; an edit, a copy, a rename or a removal does not.
		const without = commit({ [OLD]: null });
		await allowed(commit({ [OLD]: OLD_TEXT }, without), list(), { base: without });
		await refused(without, list(), /old-break\.md: .*removed/);
		await refused(
			commit({ [OLD]: OLD_TEXT.replace('older', 'other') }),
			list(),
			/old-break\.md: .*not the text recorded/
		);
		await refused(
			commit({ [OLD]: fragment({ 'x-rust': 'minor' }, '### Fixed\n\n- x') }),
			list(),
			/old-break\.md: .*not the text recorded/
		);
		await refused(commit({ '.changeset/old-copy.md': OLD_TEXT }), list(), /old-copy\.md/);
		await refused(commit({ [OLD]: null, '.changeset/old-new.md': OLD_TEXT }), list(), /old-new/);
	});

	it('refuses a changeset that is not a regular file', async () => {
		if (process.platform === 'win32') return;
		git('checkout', '-q', '--detach', start);
		symlinkSync('../src/code.txt', join(source, '.changeset/link.md'));
		await refused(commit({}, null), list(), /link\.md: it is not a regular file/);
	});

	it('refuses a listed changeset whose entry names other packages or another unit', async () => {
		await refused(
			reviewed,
			list({ approved: [{ ...approved[0], packages: { 'x-python': 'major' } }] }),
			/names x-python: minor, and its entry x-python: major/
		);
		await refused(
			reviewed,
			list({ approved: [{ ...approved[0], unit: 'rust-changes' }] }),
			/not in release unit rust-changes/
		);
	});

	it('stops new entries before the end, and refuses every break after it', async () => {
		const at = (text) => ({ now: new Date(text) });
		await allowed(reviewed, list({ approved }), at('2027-01-11T21:59:59Z'));
		await refused(
			reviewed,
			list({ approved }),
			/no new break enters the queue after 2027-01-11T22:00:00/,
			at('2027-01-11T22:00:00Z')
		);
		await refused(
			reviewed,
			list({ approved, queueCutoffMinutes: 180 }),
			/after 2027-01-11T21:00:00/,
			at('2027-01-11T21:30:00Z')
		);
		await refused(
			reviewed,
			list({ approved }),
			/the merge window ended at 2027-01-12T00:00:00/,
			at('2027-01-12T00:00:00Z')
		);
		await allowed(
			commit({ 'src/code.txt': 'ordinary\n' }),
			list({ approved }),
			at('2027-02-01T00:00:00Z')
		);
	});

	it('fails on a base, a head, a comparison or a list it cannot read', async () => {
		for (const [listed, options] of [
			['{', {}],
			[list({ hold: false }), {}],
			[list(), { base: NOWHERE }],
			[list(), { override: { merge_base_commit: null } }],
			[list(), { remote: pathToFileURL(join(dir, 'gone')).href }],
			[
				list(),
				{
					readList: () => {
						throw new Error('ENOENT');
					},
				},
			],
		])
			await refused(reviewed, listed, /could not be read/, options);
		await refused(NOWHERE, list(), /could not be read/);
		// A group whose commits are not one line from its base.
		for (const override of [{ total_commits: 9 }, { commits: [], total_commits: 0 }]) {
			const { code, out } = await group(reviewed, list({ approved }), { override });
			assert.equal(code, 1, out);
			assert.match(out, /could not be read/);
		}
		for (const argv of [
			[],
			['--pull-request', '--base', start],
			['--pull-request', '--merge-group', '--base', start, '--head', start],
			['--pull-request', '--base', 'main', '--head', start],
		])
			assert.equal((await main(argv, { readList: () => JSON.stringify(list()) })).code, 2);
	});
});

describe('january breaks: while hold is on', () => {
	const held = () => list({ merge: false });

	it('refuses a changed release version in every format, and every release record', async () => {
		for (const [path, from, to] of [
			['npm/package.json', '1.0.0', '1.0.1'],
			['python/pyproject.toml', '0.1.0', '0.2.0'],
			['rust/Cargo.toml', '0.1.0', '0.2.0'],
			['cpp/CMakeLists.txt', '0.1.0', '0.2.0'],
			['python/package.json', '0.1.0', '0.2.0'],
			['rust/package.json', '0.1.0', '0.2.0'],
			['cpp/package.json', '0.1.0', '0.2.0'],
			['botcore/package.json', '0.1.0', '0.2.0'],
		])
			await refused(
				commit({ [path]: START[path].replace(from, to) }),
				held(),
				new RegExp(`${path.replace('.', '\\.')}: .*release version`)
			);
		const toml = (path, text) =>
			refused(commit({ [path]: text }), held(), /\.toml: .*release version/);
		for (const text of [
			'[project]\nname = "python"\n"version" = "0.2.0"\n',
			'[project]\nname = "python"\n"\\u0076ersion" = "0.2.0"\n[tool.a]\nversion = "0.1.0"\n',
			'["project"]\nname = "python"\nversion = "0.2.0"\n[tool.a]\nversion = "0.1.0"\n',
			'[tool.a]\nversion = "0.1.0"\n[project]\nname = "python"\nversion = "0.2.0"\n',
			'project = { name = "python", version = "0.2.0" }\n[tool.a]\nversion = "0.1.0"\n',
			'project.name = "python"\nproject.version = "0.2.0"\n',
			'[project]\nname = "python"\nversion = "0.2.0"\nx = \'\'\'\n[project]\nversion = "0.1.0"\n\'\'\'\n',
		])
			await toml('python/pyproject.toml', text);
		await toml('rust/Cargo.toml', '[package]\nname = "rust"\nversion.workspace = true\n');
		await refused(commit({ 'npm/package.json': '{' }), held(), /npm\/package\.json/);
		await refused(commit({ 'npm/package.json': null }), held(), /npm\/package\.json/);
		for (const text of ['{ "version": 2 }\n', null]) {
			await refused(commit({ '.release/npm-intent.json': text }), held(), /npm-intent\.json/);
			await refused(
				commit({ '.release/npm-recovery.json': text }),
				held(),
				/npm-recovery\.json: .*turns `hold` off through an approved change to the list/s
			);
		}
	});

	it('refuses an inventory that stops naming what is held, or where changesets are read', async () => {
		const path = 'scripts/release/inventory.json';
		const [first, ...rest] = inventory.units;
		const [held0] = first.distributions;
		for (const changed of [
			{ units: rest },
			{ units: [{ ...first, distributions: [{ ...held0, format: 'cpp' }] }, ...rest] },
			{ units: [{ ...first, distributions: [{ ...held0, private: true }] }, ...rest] },
			{ storages: [{ path: 'elsewhere', protocol: 'npm-changesets' }] },
		])
			await refused(
				commit({ [path]: JSON.stringify({ ...inventory, ...changed }) }),
				held(),
				/inventory\.json: releases are held/
			);
		const added = {
			id: 'new',
			distributions: [{ ...held0, name: 'n', manifest: 'n/package.json' }],
		};
		await allowed(
			commit({ [path]: JSON.stringify({ ...inventory, units: [...inventory.units, added] }) }),
			held()
		);
	});

	it('reads the whole manifest when its version can sit on a line of its own', () => {
		for (const [format, text] of [
			['python', 'project = {\nname = "a", version = "0.1.0" }\n'],
			['cpp', 'project(a\nVERSION\n0.1.0)\n'],
			['cpp', 'project(a DESCRIPTION "b)" VERSION 0.1.0)\n'],
			['cpp', '# project(a VERSION 9.0.0)\nproject(a VERSION 0.1.0)\n'],
		])
			assert.notEqual(
				statedVersion(format, text),
				statedVersion(format, text.replace('0.1.0', '0.2.0'))
			);
	});

	it('refuses a version moved together with the inventory that names it', async () => {
		const dropped = { ...inventory, units: inventory.units.slice(1) };
		await refused(
			commit({
				'scripts/release/inventory.json': JSON.stringify(dropped),
				'npm/package.json': START['npm/package.json'].replace('1.0.0', '2.0.0'),
			}),
			held(),
			/npm\/package\.json/
		);
		await refused(
			commit({ 'scripts/release/inventory.json': '{' }),
			held(),
			/could not be read.*inventory\.json at/s
		);
	});

	it('allows other edits to a manifest, a private app version, and breaks as today', async () => {
		await allowed(
			commit({
				'npm/package.json': START['npm/package.json'].replace('"a"', '"b"'),
				'rust/Cargo.toml': START['rust/Cargo.toml'].replace(
					'a = "1"',
					'a = { version = "2" }\n\n[target.\'cfg(unix)\'.dependencies.b]\nversion = "3"\n\n[lints]\nworkspace = true\n"a/**" = "x"'
				),
				'cpp/CMakeLists.txt': START['cpp/CMakeLists.txt'].replace(
					'  LANGUAGES',
					'  DESCRIPTION "A VERSION 9 library (in C++)" # version 9\n  LANGUAGES'
				),
				'app/package.json': START['app/package.json'].replace('0.0.1', '0.0.2'),
				'.changeset/new.md': breaking('x-python'),
			}),
			held()
		);
	});

	it('never ends by itself', async () => {
		const head = commit({ '.release/npm-intent.json': '{}\n' });
		const now = new Date('2030-01-01T00:00:00Z');
		await refused(head, held(), /npm-intent\.json/, { now });
		await refused(head, list({ merge: true }), /npm-intent\.json/, { now });
	});

	it('states a version for every released manifest in the real inventory', () => {
		const { units } = JSON.parse(
			readFileSync(join(root, 'scripts/release/inventory.json'), 'utf8')
		);
		const entries = units.flatMap(({ id, distributions }) =>
			distributions.filter((entry) => !entry.private || id.endsWith('-changes'))
		);
		assert.ok(entries.length > 30);
		for (const { manifest, format } of entries) {
			const text = readFileSync(join(root, manifest), 'utf8');
			const version = statedVersion(format, text);
			assert.match(version, /\d+\.\d+\.\d+/, manifest);
			const [number] = /\d+\.\d+\.\d+[-.\w]*/.exec(version);
			assert.notEqual(statedVersion(format, text.replaceAll(number, '99.0.0')), version, manifest);
		}
	});

	// The version steps read the list of the checkout they version. A checkout without the checker
	// (a release fixture, or a source from outside the round) has no hold to read.
	it('refuses every version-writing command before it writes', async () => {
		const at = join(dir, 'checkout');
		mkdirSync(join(at, 'scripts/policy'), { recursive: true });
		assert.doesNotThrow(() => assertNoReleaseHold(at));
		writeFileSync(join(at, 'scripts/check-january-breaks.mjs'), '');
		assert.throws(() => assertNoReleaseHold(at), /could not be read.*Next: /s);
		writeFileSync(join(at, LIST_PATH), JSON.stringify(list({ merge: false, hold: false })));
		assert.doesNotThrow(() => assertNoReleaseHold(at));
		writeFileSync(join(at, LIST_PATH), JSON.stringify(held()));
		assert.throws(() => assertNoReleaseHold(at), /`hold` is on.*Next: /s);

		const { versionSelected } = await import('./release-operations/version.mjs');
		const { saveIntent } = await import('./release-operations/intent.mjs');
		const { versionTrack } = await import('./release-track.mjs');
		assert.throws(() => versionSelected({ root: at }), /`hold` is on/);
		assert.throws(() => saveIntent(at, []), /`hold` is on/);
		for (const name of ['python', 'botcore', 'rust', 'cpp', 'spec'])
			assert.throws(() => versionTrack({ root: at, name }), /`hold` is on/, name);
	});

	it('refuses the commands themselves, on both npm routes, every track and a recovery', () => {
		// The real scripts, in a folder whose list has `hold` on. Each stops at the hold: nothing
		// else a version step reads is there.
		const at = join(dir, 'commands');
		cpSync(join(root, 'scripts'), join(at, 'scripts'), { recursive: true });
		symlinkSync(join(root, 'node_modules'), join(at, 'node_modules'), 'junction');
		writeFileSync(join(at, LIST_PATH), JSON.stringify(held()));
		const run = (...args) => spawnSync(process.execPath, args, { cwd: at, encoding: 'utf8' });
		for (const args of [
			['scripts/release-control.mjs', 'version'],
			['scripts/release-control.mjs', 'version', '--route', 'npm-main'],
			['scripts/release-control.mjs', 'version', '--route', 'npm-prerelease'],
			...['python', 'botcore', 'rust', 'cpp', 'spec'].map((track) => [
				'scripts/release-track.mjs',
				'version',
				track,
			]),
			...['preflight', 'prepare', 'finish'].map((phase) => ['scripts/release-recover.mjs', phase]),
			['scripts/release-claim.mjs', 'reconcile', '--output', 'claim.json'],
		]) {
			const { status, stderr } = run(...args);
			assert.equal(status, 1, args.join(' '));
			assert.match(stderr, /`hold` is on/, args.join(' '));
		}
	});
});

describe('january breaks: while both switches are off', () => {
	it('passes everything without reading the change or GitHub', async () => {
		const off = list({ merge: false, hold: false });
		const head = commit({
			'.changeset/new.md': breaking('x-python'),
			'npm/package.json': START['npm/package.json'].replace('1.0.0', '2.0.0'),
			'.release/npm-intent.json': '{}\n',
			[OLD]: null,
		});
		const silent = {
			remote: 'file:///nowhere',
			fetchImpl: () => assert.fail('GitHub was read'),
		};
		await allowed(head, off, silent);
		assert.equal((await pull(head, '{', silent)).code, 1, 'an unreadable list still fails');
	});
});

describe("january breaks: author-gate.yml's step", () => {
	// GitHub runs main's copy of the workflow, so a pull request that edits the step does not run its
	// own. This is the step's own shell text, on a base checkout as the job leaves it.
	const workflow = readFileSync(join(root, '.github/workflows/author-gate.yml'), 'utf8');
	const block = workflow.slice(
		workflow.indexOf("      - name: Check January's approved breaking changes and the release hold")
	);
	const script = block
		.slice(block.indexOf('        run: |\n') + '        run: |\n'.length)
		.split('\n')
		.map((line) => line.slice(10))
		.join('\n');
	const bash =
		process.platform === 'win32'
			? join(
					execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
					'../../../bin/bash.exe'
				)
			: 'bash';
	const step = (event, baseFiles, base, head) => {
		const job = mkdtempSync(join(dir, 'job-'));
		for (const [path, text] of Object.entries(baseFiles)) {
			mkdirSync(dirname(join(job, '.verdict', path)), { recursive: true });
			writeFileSync(join(job, '.verdict', path), text);
		}
		const [expression, group, pull] =
			/\$\{\{ github\.event_name == 'merge_group' && '(\S+)' \|\| '(\S+)' \}\}/.exec(script);
		const text = script.replace(expression, event === 'merge_group' ? group : pull);
		assert.ok(!text.includes('${{'), 'every expression is replaced');
		return spawnSync(bash, ['-e', '-c', text], {
			cwd: job,
			encoding: 'utf8',
			env: { ...env, BASE_SHA: base, HEAD_SHA: head, GITHUB_REPOSITORY: 'x/y' },
		});
	};
	const checker = readFileSync(join(root, 'scripts/check-january-breaks.mjs'), 'utf8');
	const files = (listed) => ({
		'scripts/check-january-breaks.mjs': checker,
		[LIST_PATH]: JSON.stringify(listed),
	});

	it('passes any change while both switches are off, a revert of the round included', () => {
		const off = files(list({ merge: false, hold: false }));
		const landed = commit({ ...off, '.github/workflows/author-gate.yml': workflow });
		const revert = commit(
			Object.fromEntries(
				[...Object.keys(off), '.github/workflows/author-gate.yml'].map((path) => [path, null])
			),
			landed
		);
		for (const event of ['pull_request', 'merge_group']) {
			const { status, stdout, stderr } = step(event, off, landed, revert);
			assert.equal(status, 0, stdout + stderr);
			assert.match(stdout, /are off, so nothing is checked/);
		}
	});

	it('fails on a base with no checker, no list or a list it cannot read, and says what to do', () => {
		const on = files(list());
		for (const [base, pattern] of [
			[{}, /::error::The base commit [0-9a-f]+ has no .*pnpm base:sync/],
			[{ 'scripts/check-january-breaks.mjs': checker }, /could not be read.*Next: /],
			[{ ...on, [LIST_PATH]: '{' }, /could not be read.*Next: /],
		])
			for (const event of ['pull_request', 'merge_group']) {
				const { status, stdout, stderr } = step(event, base, start, start);
				assert.equal(status, 1);
				assert.match(stdout + stderr, pattern);
			}
	});

	it('takes the base and head from the event, for both events', () => {
		assert.ok(
			block.includes(
				'BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}\n'
			)
		);
		assert.ok(
			block.includes(
				'HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}\n'
			)
		);
		assert.doesNotMatch(
			block,
			/^ {8}(?:if|continue-on-error):/m,
			'the step always runs, and counts'
		);
	});
});

describe('january breaks: the entry command', () => {
	it('prints what a list entry records, whatever git configuration surrounds it', async () => {
		const head = commit({
			'.changeset/entry.md': breaking('x-cpp'),
			'.gitattributes': '*.txt binary\n',
			'src/code.txt': editLine(3, 'three'),
		});
		git('config', 'diff.context', '9');
		git('config', 'diff.noprefix', 'true');
		try {
			const { code, out } = await main(['entry', '--base', start, '--head', head], { cwd: source });
			assert.equal(code, 0, out);
			const entry = JSON.parse(out);
			assert.deepEqual(entry.packages, { 'x-cpp': 'minor' });
			assert.equal(entry.changeset, '.changeset/entry.md');
			await allowed(head, list({ approved: [{ issue: 1, unit: 'cpp-changes', ...entry }] }));
		} finally {
			git('config', '--unset', 'diff.context');
			git('config', '--unset', 'diff.noprefix');
		}
	});

	it('gives the patch identity recorded here, on every git that runs it', () => {
		// A git that computes another identity would refuse every approved change.
		const head = commit({
			'.changeset/pinned.md': breaking('x-cpp'),
			'src/code.txt': editLine(3, 'three'),
			'src/data.txt': 'data 7\n',
		});
		const { patchId } = describeChange({ repository: source, base: start, head });
		assert.equal(patchId, '913cde458c398298c205f026c500f1fc25ac21e7');
	});
});
