import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { SCOPE, SCOPED_FILE } from './release/scoped-scope.mjs';
import {
	ADMISSIONS_OPEN,
	bindingProblems,
	check,
	fragmentBumps,
	GATE_FILES,
	isBreak,
	main,
} from './scoped-major-binding.mjs';

const repository = 'lushly-dev/afd';
const sha1 = (text) => createHash('sha1').update(text).digest('hex');
const sha256 = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const INVENTORY = {
	schemaVersion: 1,
	units: [
		{
			id: 'afd-npm',
			distributions: [{ name: '@lushly-dev/afd-core' }, { name: '@lushly-dev/afd-testing' }],
		},
		{ id: 'violet-elements', distributions: [{ name: '@lushly-dev/violet-elements' }] },
		{ id: 'afd-python-changes', distributions: [{ name: 'afd-python' }] },
		{ id: 'afd-rust-changes', distributions: [{ name: 'afd-rust' }] },
	],
};
const fragment = (bumps, body) =>
	`---\n${Object.entries(bumps)
		.map(([name, type]) => `"${name}": ${type}`)
		.join('\n')}\n---\n\n${body}\n`;
const npmBreak = (issue) =>
	fragment({ '@lushly-dev/afd-core': 'major' }, `Remove the deprecated surface (#${issue}).`);
const trackBreak = (issue, name = 'afd-rust') =>
	fragment({ [name]: 'minor' }, `### Breaking changes\n\n- **\`thing\`** is removed (#${issue}).`);
const recordFor = (issue, unit, path, text, packages) => ({
	issue,
	unit,
	fragment: path,
	sha256: sha256(text),
	packages,
});
const recordsFile = (admissions) =>
	`${JSON.stringify({ schemaVersion: 1, clearance: null, admissions }, null, '\t')}\n`;

/**
 * A fake of GitHub's git data API over in-memory commits: `commits` maps a sha to
 * `{ files: { path: text }, parents: [sha], executable: [path] }`. `faults` breaks one read at a time.
 */
function github({ commits, closes = [], faults = {} }) {
	const trees = new Map();
	const blobs = new Map();
	const commitTree = new Map();
	const build = (files, prefix = '', executable = []) => {
		const here = new Map();
		for (const [path, text] of Object.entries(files)) {
			const [head, ...rest] = path.split('/');
			if (rest.length) {
				if (!here.has(head)) here.set(head, { dir: {} });
				here.get(head).dir[rest.join('/')] = text;
			} else here.set(head, { text });
		}
		const entries = [];
		for (const [name, item] of here) {
			if (item.dir) {
				const sha = build(item.dir, `${prefix}${name}/`, executable);
				const untyped = faults.untyped === `${prefix}${name}`;
				const modeless = faults.modeless === `${prefix}${name}`;
				const renamed = faults.path?.at === `${prefix}${name}`;
				entries.push({
					path: renamed ? faults.path.path : name,
					...(untyped ? {} : { type: 'tree' }),
					...(modeless ? {} : { mode: '040000' }),
					sha,
				});
			} else {
				const sha = sha1(`blob ${item.text}`);
				blobs.set(sha, item.text);
				const link = faults.symlink === `${prefix}${name}`;
				const mode = executable.includes(`${prefix}${name}`) ? '100755' : '100644';
				entries.push({ path: name, type: 'blob', mode: link ? '120000' : mode, sha });
			}
		}
		const sha = sha1(`tree ${prefix} ${JSON.stringify(entries)}`);
		trees.set(sha, { entries, prefix });
		return sha;
	};
	for (const [sha, { files, executable }] of Object.entries(commits))
		commitTree.set(sha, build(files, '', executable));
	const answer = (body, status = 200) => ({
		ok: status < 400,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	});
	const asked = [];
	return {
		asked,
		fetchImpl: async (url, options = {}) => {
			asked.push(url);
			const { pathname } = new URL(url);
			if (pathname.endsWith('/graphql')) {
				if (faults.graphql) return answer(faults.graphql);
				const nodes = closes.map((number) =>
					typeof number === 'number'
						? { number, repository: { nameWithOwner: repository } }
						: number
				);
				return answer({
					data: {
						repository: {
							pullRequest: {
								closingIssuesReferences: { totalCount: faults.totalCount ?? nodes.length, nodes },
							},
						},
					},
				});
			}
			let match = /\/git\/commits\/([0-9a-f]{40})$/.exec(pathname);
			if (match) {
				const found = commits[match[1]];
				if (!found || faults.commit === match[1]) return answer({ message: 'Not Found' }, 404);
				return answer({
					sha: match[1],
					tree: { sha: commitTree.get(match[1]) },
					parents: (found.parents ?? []).map((parent) => ({ sha: parent })),
				});
			}
			match = /\/git\/trees\/([0-9a-f]{40})$/.exec(pathname);
			if (match) {
				const found = trees.get(match[1]);
				if (!found) return answer({ message: 'Not Found' }, 404);
				return answer({
					sha: match[1],
					truncated: faults.truncate === found.prefix,
					tree: found.entries,
				});
			}
			match = /\/git\/blobs\/([0-9a-f]{40})$/.exec(pathname);
			if (match) {
				const text = blobs.get(match[1]);
				if (text === undefined || faults.blob === text) return answer({ message: 'boom' }, 502);
				const content = Buffer.from(text).toString('base64');
				return answer({
					sha: match[1],
					encoding: 'base64',
					content,
					size: Buffer.byteLength(text) + (faults.cut === text ? 1 : 0),
				});
			}
			throw new Error(`unexpected ${url} ${options.method ?? 'GET'}`);
		},
	};
}

const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const PARENT = 'd'.repeat(40);
/** A pull request's own head: HEAD is GitHub's test merge of it into BASE. */
const PR_HEAD = 'a'.repeat(40);
/** The base's files: the inventory, an empty records file and a reviewed historical track break. */
const HISTORICAL = '.changeset/journal-range-last-rust.md';
const baseFiles = (extra = {}) => ({
	'scripts/release/inventory.json': JSON.stringify(INVENTORY),
	[SCOPED_FILE]: recordsFile([]),
	[HISTORICAL]: trackBreak(5330),
	'.changeset/README.md': '# Changesets\n',
	...extra,
});
const run = ({ base = baseFiles(), head, closes = [], faults, queue = false, executable } = {}) => {
	const at = queue ? PARENT : BASE;
	const fake = github({
		commits: {
			[at]: { files: base },
			[HEAD]: { files: head ?? base, parents: queue ? [at] : [at, PR_HEAD], executable },
		},
		closes,
		faults,
	});
	const result = check({
		inQueue: queue,
		repository,
		number: 9,
		prHeadSha: PR_HEAD,
		baseSha: PARENT,
		headSha: HEAD,
		headRef: `refs/heads/gh-readonly-queue/main/pr-41-${'e'.repeat(40)}`,
		fetchImpl: fake.fetchImpl,
	});
	return { fake, result };
};
const problems = async (options) => (await run(options).result).problems;

describe('scoped-major-binding (#5308)', () => {
	it('passes a change that keeps every record and adds no break', async () => {
		assert.deepEqual(await problems({ closes: [17] }), []);
		const compatible = fragment({ '@lushly-dev/afd-core': 'minor' }, 'Add a thing (#17).');
		assert.deepEqual(
			await problems({ head: baseFiles({ '.changeset/add.md': compatible }), closes: [17] }),
			[]
		);
	});

	it('refuses every record while admissions are closed, whatever it binds', async () => {
		assert.equal(ADMISSIONS_OPEN, false);
		const text = npmBreak(4265);
		const record = recordFor(4265, 'afd-npm', '.changeset/break-4265.md', text, {
			'@lushly-dev/afd-core': 'major',
		});
		const found = await problems({
			head: baseFiles({ '.changeset/break-4265.md': text, [SCOPED_FILE]: recordsFile([record]) }),
			closes: [4265],
		});
		assert.deepEqual(found, [
			`${SCOPED_FILE} gains 1 record(s), but no admission may land until trusted publication and decision evidence is defined (#5308)`,
		]);
		// A gate file beside a record is a change in its bytes, its mode or its type.
		const gate = 'scripts/release-version-pr.mjs';
		const moded = await problems({
			base: baseFiles({ [gate]: 'x\n' }),
			head: baseFiles({
				[gate]: 'x\n',
				'.changeset/break-4265.md': text,
				[SCOPED_FILE]: recordsFile([record]),
			}),
			executable: [gate],
			closes: [4265],
		});
		assert.ok(
			moded.includes(
				`pull request #9 adds a record and changes ${gate}, one of the gate's own files`
			)
		);
		// A record for an edit of a fragment the base already holds is refused as well.
		const edited = await problems({
			base: baseFiles({ '.changeset/break-4265.md': `${text}\nOld.\n` }),
			head: baseFiles({ '.changeset/break-4265.md': text, [SCOPED_FILE]: recordsFile([record]) }),
			closes: [4265],
		});
		assert.ok(
			edited.includes(
				"the record #4265 names .changeset/break-4265.md, which is on the base: a record's fragment is one this change adds"
			),
			edited.join(' | ')
		);
	});

	it('reads the test merge against main, not the branch against its fork point', async () => {
		// main consumed the reviewed historical fragment after the branch forked: the branch still
		// holds it, the test merge does not, and the change adds nothing.
		const consumed = Object.fromEntries(
			Object.entries(baseFiles()).filter(([path]) => path !== HISTORICAL)
		);
		const { fake, result } = run({ base: consumed });
		assert.deepEqual((await result).problems, []);
		assert.ok(!fake.asked.some((url) => url.includes(PR_HEAD)));
	});

	it('keeps every landed record and the file itself', async () => {
		const text = trackBreak(5331);
		const record = recordFor(5331, 'afd-rust-changes', '.changeset/rust.md', text, {
			'afd-rust': 'minor',
		});
		const base = baseFiles({ '.changeset/rust.md': text, [SCOPED_FILE]: recordsFile([record]) });
		const without = (path) =>
			Object.fromEntries(Object.entries(base).filter(([key]) => key !== path));
		// Emptied, with the fragment or without it.
		for (const head of [
			{ ...base, [SCOPED_FILE]: recordsFile([]) },
			{ ...without('.changeset/rust.md'), [SCOPED_FILE]: recordsFile([]) },
		])
			assert.match((await problems({ base, head })).join(' | '), /loses or changes the record/);
		// Changed.
		const changed = {
			...base,
			[SCOPED_FILE]: recordsFile([{ ...record, sha256: '1'.repeat(64) }]),
		};
		assert.match(
			(await problems({ base, head: changed })).join(' | '),
			/loses or changes the record/
		);
		// Deleted.
		assert.match(
			(await problems({ base, head: without(SCOPED_FILE) })).join(' | '),
			/is removed; it stays/
		);
		// Kept.
		assert.deepEqual(await problems({ base, head: base }), []);
	});

	it('refuses every break the change adds or edits without its record, whatever it closes', async () => {
		const unrecorded = (path) =>
			`${path} is a breaking change this change adds or edits without its own admission record: Chief holds every breaking merge`;
		// A track break naming an approved issue it only refers to.
		assert.deepEqual(
			await problems({
				head: baseFiles({ '.changeset/rust-5332.md': trackBreak(5332) }),
				closes: [],
			}),
			[unrecorded('.changeset/rust-5332.md')]
		);
		// A track break for an issue outside the scope, and an npm major.
		assert.deepEqual(
			await problems({ head: baseFiles({ '.changeset/py.md': trackBreak(17, 'afd-python') }) }),
			[unrecorded('.changeset/py.md')]
		);
		assert.deepEqual(await problems({ head: baseFiles({ '.changeset/m.md': npmBreak(17) }) }), [
			unrecorded('.changeset/m.md'),
		]);
		// The reviewed historical break, edited or renamed; deleted, it adds nothing.
		assert.deepEqual(
			await problems({ head: baseFiles({ [HISTORICAL]: `${trackBreak(5330)}\nMore.\n` }) }),
			[unrecorded(HISTORICAL)]
		);
		const renamed = baseFiles({ '.changeset/renamed-rust.md': trackBreak(5330) });
		delete renamed[HISTORICAL];
		assert.deepEqual(await problems({ head: renamed }), [unrecorded('.changeset/renamed-rust.md')]);
		const deleted = baseFiles();
		delete deleted[HISTORICAL];
		assert.deepEqual(await problems({ head: deleted }), []);
		// Breaking changes only inside a code fence is no break; an unreadable fragment is refused.
		const fenced = fragment(
			{ 'afd-rust': 'minor' },
			'### Changed\n\n- An example (#17):\n\n  ```md\n  ### Breaking changes\n  ```'
		);
		assert.deepEqual(await problems({ head: baseFiles({ '.changeset/fenced.md': fenced }) }), []);
		assert.deepEqual(
			await problems({ head: baseFiles({ '.changeset/odd.md': 'no frontmatter' }) }),
			['.changeset/odd.md cannot be read as a fragment']
		);
	});

	it('binds each record to the pull request that closes its issue, both ways', async () => {
		assert.match(
			(await problems({ closes: [5218] })).join(' | '),
			/closes #5218, an approved breaking issue, without adding its record/
		);
		const approved = Object.values(SCOPE.units).flatMap((entry) => entry.issues);
		assert.equal(approved.length, 28);
		for (const issue of approved)
			assert.equal(
				bindingProblems({
					before: null,
					after: null,
					closes: [issue],
					number: 9,
					fragments: {},
					changed: [],
					inventory: INVENTORY,
				}).length,
				1,
				`#${issue}`
			);
	});

	it('verifies each added record against the change itself, once admissions open', () => {
		const path = '.changeset/break-5013.md';
		const text = npmBreak(5013);
		const record = recordFor(5013, 'afd-npm', path, text, { '@lushly-dev/afd-core': 'major' });
		const read = (overrides = {}) =>
			bindingProblems({
				before: { admissions: [] },
				after: { admissions: [record] },
				closes: [5013],
				number: 9,
				fragments: { [path]: text },
				changed: [],
				inventory: INVENTORY,
				open: true,
				...overrides,
			});
		assert.deepEqual(read(), []);
		const refused = (overrides, expected) =>
			assert.match(read(overrides).join(' | '), expected, JSON.stringify(overrides));
		refused({ after: { admissions: [{ ...record, sha256: '0'.repeat(64) }] } }, /does not match/);
		refused(
			{ after: { admissions: [{ ...record, unit: 'violet-elements' }] } },
			/not an approved issue/
		);
		refused({ after: { admissions: [{ ...record, issue: 4978 }] } }, /not an approved issue/);
		refused({ after: { admissions: [{ ...record, extra: 1 }] } }, /nothing else/);
		refused({ fragments: {} }, /not a fragment this change adds or edits/);
		// An edit of a fragment the base holds cannot carry a new record.
		refused(
			{ based: new Set([path]) },
			/which is on the base: a record's fragment is one this change adds/
		);
		const mixed = fragment(
			{ '@lushly-dev/afd-core': 'major', '@lushly-dev/violet-elements': 'major' },
			'(#5013)'
		);
		refused(
			{
				fragments: { [path]: mixed },
				after: {
					admissions: [
						recordFor(5013, 'afd-npm', path, mixed, {
							'@lushly-dev/afd-core': 'major',
							'@lushly-dev/violet-elements': 'major',
						}),
					],
				},
			},
			/all afd-npm packages at major/
		);
		const spoofed = npmBreak(5014);
		refused(
			{
				fragments: { [path]: spoofed },
				after: {
					admissions: [
						recordFor(5013, 'afd-npm', path, spoofed, { '@lushly-dev/afd-core': 'major' }),
					],
				},
			},
			/must name #5013 and no other approved issue/
		);
		refused({ closes: [] }, /does not close it/);
		refused(
			{ changed: ['scripts/release/scoped-majors.mjs'] },
			/changes scripts\/release\/scoped-majors\.mjs/
		);
		// A track record needs its Breaking changes entry outside a fence.
		const tpath = '.changeset/rust.md';
		const fencedTrack = fragment(
			{ 'afd-rust': 'minor' },
			'### Changed\n\n```\n### Breaking changes\n```\n(#5331)'
		);
		refused(
			{
				fragments: { [tpath]: fencedTrack },
				after: {
					admissions: [
						recordFor(5331, 'afd-rust-changes', tpath, fencedTrack, { 'afd-rust': 'minor' }),
					],
				},
				closes: [5331],
			},
			/has no Breaking changes entry outside code fences/
		);
		assert.ok(GATE_FILES.includes('.github/workflows/author-gate.yml'));
	});

	it('in the merge queue reads the pull request the branch names, against the head’s first parent', async () => {
		const { fake, result } = run({ queue: true, closes: [17] });
		const found = await result;
		assert.equal(found.number, 41);
		assert.deepEqual(found.problems, []);
		assert.ok(fake.asked.some((url) => url.endsWith(`/git/commits/${PARENT}`)));
		assert.ok(!fake.asked.some((url) => url.includes(BASE)));
		const queued = {
			inQueue: true,
			repository,
			baseSha: PARENT,
			headSha: HEAD,
			headRef: `refs/heads/gh-readonly-queue/main/pr-41-${PARENT}`,
		};
		await assert.rejects(
			check({ ...queued, headRef: 'main', fetchImpl: fake.fetchImpl }),
			/merge group's branch/
		);
		// The group's base, which GitHub sets, must be the head's only parent: a pull request of two
		// commits, or a head on another base, would leave a commit unread.
		await assert.rejects(
			check({ ...queued, baseSha: undefined, fetchImpl: fake.fetchImpl }),
			/BASE_SHA must be the merge group's base commit/
		);
		await assert.rejects(
			check({ ...queued, baseSha: BASE, fetchImpl: fake.fetchImpl }),
			/is not one commit on its base/
		);
		const twice = github({
			commits: {
				[PARENT]: { files: baseFiles() },
				[HEAD]: { files: baseFiles(), parents: [PARENT, BASE] },
			},
		});
		await assert.rejects(
			check({ ...queued, fetchImpl: twice.fetchImpl }),
			/is not one commit on its base.*pnpm branch:squash/
		);
		// From the command line, the refusal names BASE_SHA among what to check.
		const said = [];
		const code = await main(['--merge-group'], {
			env: {
				GITHUB_REPOSITORY: repository,
				HEAD_SHA: HEAD,
				HEAD_REF: queued.headRef,
				GITHUB_TOKEN: 't',
			},
			fetchImpl: fake.fetchImpl,
			log: () => {},
			fail: (line) => said.push(line),
		});
		assert.equal(code, 2);
		assert.match(said.join('\n'), /BASE_SHA must be the merge group's base commit/);
		assert.match(said.join('\n'), /HEAD_REF and BASE_SHA are set/);
	});

	it('fails closed, with exit 2, on any read that is not whole', async () => {
		const env = {
			GITHUB_REPOSITORY: repository,
			PR_NUMBER: '9',
			PR_HEAD_SHA: PR_HEAD,
			HEAD_SHA: HEAD,
			GITHUB_TOKEN: 't',
		};
		const said = [];
		const quiet = { log: () => {}, fail: (line) => said.push(line) };
		const exit = async ({
			base = baseFiles(),
			head = base,
			closes = [],
			faults = {},
			parents = [BASE, PR_HEAD],
		}) => {
			const fake = github({
				commits: { [BASE]: { files: base }, [HEAD]: { files: head, parents } },
				closes,
				faults,
			});
			return main(['--pull-request'], { env, fetchImpl: fake.fetchImpl, ...quiet });
		};
		assert.equal(await exit({}), 0);
		const cases = {
			'a truncated tree listing': { faults: { truncate: '.changeset/' } },
			'a truncated root listing': { faults: { truncate: '' } },
			'a missing head commit': { faults: { commit: HEAD } },
			'a blob that fails to load': { faults: { blob: recordsFile([]) } },
			'a blob cut short': { faults: { cut: recordsFile([]) } },
			'a symlink among the fragments': { faults: { symlink: HISTORICAL } },
			// A listing entry with no type is unreadable: the paths under it are not absent.
			'a directory listed with no type': {
				base: baseFiles({ '.github/workflows/ci-ok.yml': 'on: push\n' }),
				faults: { untyped: '.github' },
			},
			'a fragment folder listed with no type': { faults: { untyped: '.changeset' } },
			'a fragment folder listed with no mode': { faults: { modeless: '.changeset' } },
			// A path that is empty or holds a slash names no entry of its own tree.
			'a fragment folder listed with an empty path': {
				faults: { path: { at: '.changeset', path: '' } },
			},
			'a fragment folder listed under a path with a slash': {
				faults: { path: { at: '.changeset', path: '.changeset/nested' } },
			},
			'GraphQL errors': { faults: { graphql: { errors: [{ message: 'x' }] } } },
			'a null closing issue': { closes: [null] },
			'a closing issue with no repository': { closes: [{ number: 5218 }] },
			'a closing issue with an empty repository': {
				closes: [{ number: 5218, repository: { nameWithOwner: '' } }],
			},
			'a closing issue with a partial repository': {
				closes: [{ number: 5218, repository: { nameWithOwner: 'lushly-dev' } }],
			},
			'a closing issue numbered 0': {
				closes: [{ number: 0, repository: { nameWithOwner: repository } }],
			},
			// HEAD_SHA is the test merge: its second parent is the pull request's head.
			'a head that is not a merge': { parents: [BASE] },
			'a merge of another head': { parents: [BASE, PARENT] },
			'a short list of closing issues': { closes: [17], faults: { totalCount: 2 } },
			'a records file that is not JSON': { head: { ...baseFiles(), [SCOPED_FILE]: '{' } },
			'a base with no inventory': {
				base: Object.fromEntries(
					Object.entries(baseFiles()).filter(([path]) => path !== 'scripts/release/inventory.json')
				),
			},
		};
		for (const [name, options] of Object.entries(cases)) {
			said.length = 0;
			assert.equal(await exit(options), 2, name);
			assert.match(said.join('\n'), /Nothing is inferred from an incomplete or refused read/, name);
			if (options.parents)
				assert.match(said.join('\n'), /push a commit, or close and reopen the pull request/, name);
		}
		assert.equal(await main([], { env, ...quiet }), 2);
		// A path is absent only when its parent's whole listing lacks it: no records file on either
		// side reads as none, and a missing directory as no fragments.
		const bare = Object.fromEntries(
			Object.entries(baseFiles()).filter(([path]) => path === 'scripts/release/inventory.json')
		);
		assert.equal(await exit({ base: bare }), 0);
	});

	it('exits 1 on a broken rule, with what to do', async () => {
		const said = [];
		const env = {
			GITHUB_REPOSITORY: repository,
			PR_NUMBER: '9',
			PR_HEAD_SHA: PR_HEAD,
			HEAD_SHA: HEAD,
		};
		const fake = github({
			commits: {
				[BASE]: { files: baseFiles() },
				[HEAD]: {
					files: baseFiles({ '.changeset/m.md': npmBreak(17) }),
					parents: [BASE, PR_HEAD],
				},
			},
		});
		const code = await main(['--pull-request'], {
			env,
			fetchImpl: fake.fetchImpl,
			log: (line) => said.push(line),
			fail: (line) => said.push(line),
		});
		assert.equal(code, 1);
		assert.match(said.join('\n'), /Keep every landed record as written/);
	});

	it('reads a fragment as the release scripts do', () => {
		assert.deepEqual(fragmentBumps('---\n"a": major\n---\n\nx\n'), [{ name: 'a', type: 'major' }]);
		assert.deepEqual(fragmentBumps('---\n{}\n---\n'), []);
		assert.equal(fragmentBumps('---\na: huge\n---\n'), null);
		assert.equal(isBreak(trackBreak(1)), true);
		assert.equal(isBreak(fragment({ 'afd-rust': 'minor' }, '### Added\n\n- x')), false);
		assert.equal(isBreak(fragment({ 'afd-rust': 'minor' }, '## Wrong')), null);
		// A contract entry is prose with no headings (afd-spec), and never a break.
		assert.equal(
			isBreak(fragment({ 'afd-spec': 'patch' }, 'The contract specifies a rule (#1).')),
			false
		);
	});
});
