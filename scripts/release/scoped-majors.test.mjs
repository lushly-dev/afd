import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { wiredWorkflow } from './binding-wiring.fixture.mjs';
import { BINDING_WORKFLOWS } from './binding-wiring.mjs';
import { parseFragments } from './control.mjs';
import {
	assertMajorReleaseHold,
	assertNoUnwindowedMajor,
	checkMajorWindows,
	recordedHolds,
	WINDOWS_FILE,
} from './major-windows.mjs';
import {
	fragmentDigest,
	NO_TRUSTED_EVIDENCE,
	PREREQUISITES,
	RELEASE_TAGGER,
	SCOPE,
	SCOPED_FILE,
	scopedAdmissions,
	scopedUnit,
} from './scoped-majors.mjs';

const repository = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CORE = '@lushly-dev/afd-core';
const TESTING = '@lushly-dev/afd-testing';
const VIOLET = '@lushly-dev/violet-elements';
const SPECIMEN = '@lushly-dev/specimen-afd';
const VIOLET_CORE = '@lushly-dev/violet-core';
const FAST = '@lushly-dev/fast-element';
const OTHER = '@lushly-dev/other';
const ISSUES = {
	'afd-npm': [4265, 5008, 5011, 5012, 5013, 5014, 5015, 5337],
	'violet-elements': [2450, 4977, 4979, 4980, 5312, 5315],
	'specimen-afd': [5218],
	'violet-npm': [5324, 5325],
	'fast-element': [5326],
	'afd-python-changes': [5327, 5328, 5329],
	'afd-rust-changes': [5330, 5331, 5332, 5333, 5334, 5335],
	'afd-cpp-changes': [5336],
};
const ALL = Object.values(ISSUES).flat();
const TRACK_UNITS = ['afd-python-changes', 'afd-rust-changes', 'afd-cpp-changes'];
const TODAY = new Date('2026-12-20T12:00:00Z');

const distribution = (name, manifest, initialVersion) => ({
	name,
	registry: 'npm',
	manifest,
	format: 'npm',
	initialVersion,
});
const npmUnit = (id, distributions, extra = {}) => ({
	id,
	protocol: 'npm-changesets',
	state: 'admitted',
	distributions,
	...extra,
});
const inventory = {
	schemaVersion: 1,
	units: [
		npmUnit(
			'afd-npm',
			[
				distribution(CORE, 'packages/core/package.json', '2.2.0'),
				distribution(TESTING, 'packages/testing/package.json', '2.2.0'),
			],
			{ fixed: true }
		),
		npmUnit('violet-elements', [
			distribution(VIOLET, 'packages/violet/package.json', '0.2.0-preview'),
		]),
		npmUnit('specimen-afd', [
			distribution(SPECIMEN, 'packages/specimen-afd/package.json', '2.0.0'),
		]),
		npmUnit('violet-npm', [
			distribution(VIOLET_CORE, 'packages/violet-core/package.json', '0.1.0'),
		]),
		npmUnit('fast-element', [
			distribution(FAST, 'packages/fast-element/package.json', '3.0.1-preview'),
		]),
		npmUnit('afd-python-changes', [distribution('afd-python', 'python/package.json', '0.13.0')], {
			state: 'quarantined',
		}),
		npmUnit('afd-rust-changes', [distribution('afd-rust', 'packages/rust/package.json', '0.2.0')], {
			state: 'quarantined',
		}),
		npmUnit('afd-cpp-changes', [distribution('afd-cpp', 'packages/cpp/package.json', '0.2.0')], {
			state: 'quarantined',
		}),
		npmUnit('afd-spec-changes', [distribution('afd-spec', 'spec/package.json', '0.1.0')], {
			state: 'quarantined',
		}),
		npmUnit('other', [distribution(OTHER, 'packages/other/package.json', '1.0.0')]),
	],
};
const STUB = {
	'afd-python-changes': 'afd-python',
	'afd-rust-changes': 'afd-rust',
	'afd-cpp-changes': 'afd-cpp',
};
const PACKAGE = {
	'afd-npm': CORE,
	'violet-elements': VIOLET,
	'specimen-afd': SPECIMEN,
	'violet-npm': VIOLET_CORE,
	'fast-element': FAST,
	...STUB,
};
/** Each unit after the two normal releases: afd-npm past 3.2.0, Violet Elements past preview.8. */
const RELEASED = {
	'afd-npm': '3.3.0',
	'violet-elements': '0.2.0-preview.9',
	'specimen-afd': '2.2.0',
	'violet-npm': '0.4.0',
	'fast-element': '3.1.0',
	'afd-python-changes': '0.14.0',
	'afd-rust-changes': '0.3.0',
	'afd-cpp-changes': '0.3.0',
	'afd-spec-changes': '0.1.3',
	other: '1.1.0',
};
const comment = (n) => `https://github.com/lushly-dev/afd/issues/5308#issuecomment-${n}`;
const CLEARANCE = {
	releases: [
		{ unit: 'afd-npm', version: '3.3.0' },
		{ unit: 'violet-elements', version: '0.2.0-preview.9' },
	],
	consumers: comment(1),
	freeze: comment(2),
};
const WINDOWS = {
	schemaVersion: 1,
	minimumGapDays: 56,
	units: {
		'afd-npm': { epic: 4446, lastMajor: { version: '3.0.0', date: '2026-11-29' } },
		'violet-elements': { epic: 5130 },
		'specimen-afd': { epic: 5310 },
		'violet-npm': { epic: 5316 },
		'fast-element': { epic: 5317 },
		'afd-python-changes': { epic: 5318 },
		'afd-rust-changes': { epic: 5319 },
		'afd-cpp-changes': { epic: 5320 },
	},
};
const body = (issue, extra = '') =>
	`Breaking change for #${issue}: remove the deprecated surface.${extra}`;
const trackBody = (issue, extra = '') =>
	`### Breaking changes\n\n- **\`afd.thing\`** is removed (#${issue}).${extra}`;
const fragment = (bumps, text) =>
	`---\n${Object.entries(bumps)
		.map(([name, type]) => `"${name}": ${type}`)
		.join('\n')}\n---\n\n${text}\n`;
/** The fragment and record an approved issue's pull request would add. */
function change(issue, { bumps, text, file, unit } = {}) {
	unit ??= scopedUnit(issue) ?? 'afd-npm';
	const track = TRACK_UNITS.includes(unit);
	bumps ??= { [PACKAGE[unit] ?? OTHER]: track ? 'minor' : 'major' };
	file ??= `.changeset/break-${issue}.md`;
	const content = fragment(bumps, text ?? (track ? trackBody(issue) : body(issue)));
	return {
		file,
		content,
		record: { issue, unit, fragment: file, sha256: fragmentDigest(content), packages: bumps },
	};
}

const shell = (root, ...args) =>
	execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const as = (name, email) => ['-c', `user.name=${name}`, '-c', `user.email=${email}`];
const commitAll = (root, message) => {
	shell(root, 'add', '.');
	shell(
		root,
		...as('Fixture', 'fixture@example.invalid'),
		'commit',
		'-q',
		'--allow-empty',
		'-m',
		message
	);
	return shell(root, 'rev-parse', 'HEAD').trim();
};
const scopedFile = (clearance, admissions) => ({ schemaVersion: 1, clearance, admissions });

/**
 * A repository as main holds it, then a change on top:
 *
 * 1. "release": each unit at RELEASED, the two prerequisites tagged as release.yml tags a published
 *    release (`tags`: 'release', 'lightweight', 'stranger' or false).
 * 2. "later", when `versions` differs from RELEASED.
 * 3. "base", the base commit: the windows, ci-ok and the author gate running the binding (`wired`), the
 *    records file with `baseClearance` and `landed`'s records, and `landed`'s fragments.
 * 4. Uncommitted, the change under test: `changes`' fragments, `fragments` written as given, and the
 *    records file (`scoped` as given, else `clearance` and `records`, by default landed then changes).
 */
function fixture(
	t,
	{
		changes = [],
		landed = [],
		records,
		clearance = CLEARANCE,
		baseClearance = clearance,
		fragments,
		scoped,
		baseScoped,
		versions = RELEASED,
		windows = WINDOWS,
		tags = 'release',
		wired = true,
	} = {}
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'scoped-majors-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const write = (file, content) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(
			join(root, file),
			typeof content === 'string' ? content : `${JSON.stringify(content, null, '\t')}\n`
		);
	};
	const manifests = (at) => {
		for (const unit of inventory.units)
			for (const { name, manifest } of unit.distributions)
				write(manifest, { name, version: at[unit.id] });
	};
	shell(root, 'init', '-q', '-b', 'main');
	shell(root, 'config', 'core.autocrlf', 'false');
	manifests(RELEASED);
	commitAll(root, 'release');
	const tagger = {
		release: as('github-actions[bot]', RELEASE_TAGGER),
		stranger: as('Someone', 'someone@example.invalid'),
		lightweight: [],
	}[tags];
	if (tags)
		for (const id of Object.keys(PREREQUISITES))
			for (const { name } of inventory.units.find((unit) => unit.id === id).distributions)
				shell(
					root,
					...tagger,
					'tag',
					...(tags === 'lightweight' ? [] : ['-a', '-m', 'release']),
					`${name}@${RELEASED[id]}`
				);
	if (JSON.stringify(versions) !== JSON.stringify(RELEASED)) {
		manifests(versions);
		commitAll(root, 'later');
	}
	mkdirSync(join(root, '.changeset'), { recursive: true });
	if (windows !== undefined) write(WINDOWS_FILE, windows);
	for (const workflow of Object.keys(BINDING_WORKFLOWS))
		write(workflow, wired ? wiredWorkflow(workflow) : 'on: push\njobs: {}\n');
	for (const { file, content } of landed) write(file, content);
	write(
		SCOPED_FILE,
		baseScoped ??
			scopedFile(
				baseClearance,
				landed.filter((entry) => entry.record).map((entry) => entry.record)
			)
	);
	const base = commitAll(root, 'base');
	for (const { file, content } of changes) write(file, content);
	for (const [file, content] of Object.entries(fragments ?? {})) write(file, content);
	if (scoped === null) rmSync(join(root, SCOPED_FILE));
	else
		write(
			SCOPED_FILE,
			scoped ??
				scopedFile(clearance, records ?? [...landed, ...changes].map((entry) => entry.record))
		);
	// `at` is the base commit admission compares with; `at: undefined` leaves it to origin/main or
	// AFD_BASE. The record rules are read with the trusted evidence accepted unless `untrusted`, as
	// no command reads them: every real clearance is refused (NO_TRUSTED_EVIDENCE).
	const read = (options = {}) => {
		const at = Object.hasOwn(options, 'at') ? options.at : base;
		const units = options.inventory ?? inventory;
		const parsed = parseFragments(root, units);
		let windowsFile = null;
		try {
			windowsFile = JSON.parse(readFileSync(join(root, WINDOWS_FILE), 'utf8'));
		} catch {}
		const result = scopedAdmissions({
			root,
			inventory: units,
			fragments: parsed,
			windows: windowsFile,
			base: at,
			...(options.untrusted ? {} : { trustedEvidence: () => null }),
		});
		return {
			...result,
			messages: result.problems.map((problem) => problem.message),
			// What pnpm check:tracks reports: the records' problems and the windows read through them.
			check: [
				...result.problems,
				...checkMajorWindows({
					root,
					inventory: units,
					fragments: parsed,
					today: TODAY,
					admitted: result.admitted,
				}),
			].map((problem) => problem.message),
			// What every version step reads: the windows with nothing admitted, and the records.
			hold: () =>
				assertMajorReleaseHold({ root, inventory: units, fragments: parsed, today: TODAY }),
			// What plan, publish and recovery read.
			publish: () => assertNoUnwindowedMajor({ root, inventory: units, today: TODAY }),
			recorded: recordedHolds({ root, inventory: units, windows: windowsFile }).map(
				(problem) => problem.message
			),
		};
	};
	return {
		root,
		base,
		write,
		read,
		shell: (...args) => shell(root, ...args),
		commit: (message) => commitAll(root, message),
	};
}
const closed = (file, name, unit, from, to) =>
	`${file} bumps ${name} by major, and the ${unit} major window is closed (${from} would become ${to}.0.0)`;

test('the scope is exactly the twenty-eight approved issues, under their units, epics and majors', () => {
	assert.deepEqual(
		Object.fromEntries(Object.entries(SCOPE.units).map(([id, entry]) => [id, entry.issues])),
		ISSUES
	);
	assert.equal(new Set(ALL).size, 28);
	assert.deepEqual(
		Object.entries(SCOPE.units).map(([id, { kind, epic, major }]) => [id, kind, epic, major]),
		[
			['afd-npm', 'major', 4446, 4],
			['violet-elements', 'major', 5130, 1],
			['specimen-afd', 'major', 5310, 3],
			['violet-npm', 'major', 5316, 1],
			['fast-element', 'major', 5317, 4],
			['afd-python-changes', 'track', 5318, undefined],
			['afd-rust-changes', 'track', 5319, undefined],
			['afd-cpp-changes', 'track', 5320, undefined],
		]
	);
	// Two prerequisites, and no others: no Specimen, fast-element or track release is one.
	assert.deepEqual(PREREQUISITES, {
		'afd-npm': { after: '3.2.0', next: 4, prerelease: null },
		'violet-elements': { after: '0.2.0-preview.8', next: 1, prerelease: 'preview' },
	});
	assert.ok(Object.isFrozen(SCOPE) && Object.isFrozen(SCOPE.units['afd-npm'].issues));
	assert.ok(Object.isFrozen(PREREQUISITES['afd-npm']));
	assert.throws(() => SCOPE.units['afd-npm'].issues.push(4978), TypeError);
	for (const issue of [4978, 4446, 5130, 5310, 5311, 5313, 5314, 5321, 5009, 5224, 5308, 5316])
		assert.equal(scopedUnit(issue), null, `#${issue}`);
});

test("the scope agrees with this repository's windows, inventory and records file", () => {
	const windows = JSON.parse(readFileSync(join(repository, WINDOWS_FILE), 'utf8'));
	const units = JSON.parse(
		readFileSync(join(repository, 'scripts/release/inventory.json'), 'utf8')
	);
	for (const [id, { epic }] of Object.entries(SCOPE.units)) {
		assert.equal(windows.units[id].epic, epic, `${id}'s epic moved`);
		assert.ok(units.units.some((unit) => unit.id === id && unit.protocol === 'npm-changesets'));
	}
	// The file's shape only: records arrive in their own issues' pull requests.
	const file = JSON.parse(readFileSync(join(repository, SCOPED_FILE), 'utf8'));
	assert.deepEqual(Object.keys(file), ['schemaVersion', 'clearance', 'admissions']);
	assert.equal(file.schemaVersion, 1);
	assert.ok(Array.isArray(file.admissions));
});

test('each approved issue lands its exact recorded fragment once the clearance is on the base', (t) => {
	for (const issue of ALL) {
		const entry = change(issue);
		const found = fixture(t, { changes: [entry] }).read();
		assert.deepEqual(found.messages, [], `#${issue}`);
		assert.deepEqual([...found.admitted], [entry.file], `#${issue}`);
		assert.deepEqual(found.check, [], `#${issue}`);
	}
	// All at once, and a fixed group's two packages in one fragment.
	const all = ALL.map((issue) =>
		issue === 5011
			? change(issue, { bumps: { [CORE]: 'major', [TESTING]: 'major' } })
			: change(issue)
	);
	const found = fixture(t, { changes: all }).read();
	assert.deepEqual(found.check, []);
	assert.equal(found.admitted.size, 28);
});

test('an admitted break holds every version step, npm and track alike, but not an issued publication', (t) => {
	const entry = change(5013);
	const found = fixture(t, { changes: [entry] }).read();
	assert.deepEqual(found.check, []);
	assert.throws(
		found.hold,
		/^Error: Release held by the major windows: \.changeset\/break-5013\.md bumps/
	);
	assert.doesNotThrow(found.publish);
	// A pre-1.0 track break passes the windows, so the record alone holds it.
	const track = fixture(t, { changes: [change(5330)] }).read();
	assert.deepEqual(track.check, []);
	assert.deepEqual(track.recorded, [
		'.changeset/break-5330.md is the admitted breaking change of #5330 (afd-rust-changes), held from every release',
	]);
	assert.throws(track.hold, /break-5330\.md is the admitted breaking change of #5330/);
	assert.doesNotThrow(track.publish);
	// With nothing pending the normal releases go through.
	const none = fixture(t).read();
	assert.doesNotThrow(none.hold);
	assert.doesNotThrow(none.publish);
});

test('a record holds as written, admitted or not, until its unit is released', (t) => {
	// A record that admission refuses still holds.
	const refused = change(5327);
	const found = fixture(t, { changes: [refused], clearance: null }).read();
	assert.equal(found.admitted.size, 0);
	assert.throws(found.hold, /break-5327\.md is the admitted breaking change of #5327/);
	// An unreadable file or record holds everything.
	for (const scoped of ['{', scopedFile(null, ['x'])]) {
		const broken = fixture(t, { changes: [refused], scoped }).read();
		assert.throws(broken.hold, /cannot be read, so it holds every version step/);
	}
	// A record holds without its fragment: removing the fragment lifts nothing.
	const stripped = fixture(t, { records: [refused.record] }).read();
	assert.equal(stripped.recorded.length, 1);
	// An npm record lifts once its unit has shipped the approved major.
	const shipped = fixture(t, {
		records: [change(5013).record],
		versions: { ...RELEASED, 'afd-npm': '4.0.0' },
	}).read();
	assert.deepEqual(shipped.recorded, []);
	// A missing records file holds every version step once the scope module is in the tree.
	const gone = fixture(t, { scoped: null });
	assert.deepEqual(gone.read().recorded, []);
	gone.write('scripts/release/scoped-scope.mjs', 'export {};\n');
	assert.deepEqual(gone.read().recorded, [
		'scripts/release/scoped-majors.json is missing, so it holds every version step',
	]);
	// An npm unit's window for the approved major lifts its records; a track's never lifts here.
	const open = (unit, major) => ({
		...WINDOWS,
		units: {
			...WINDOWS.units,
			[unit]: { ...WINDOWS.units[unit], open: { major, epic: WINDOWS.units[unit].epic } },
		},
	});
	assert.deepEqual(
		fixture(t, { changes: [change(5013)], windows: open('afd-npm', 4) }).read().recorded,
		[]
	);
	assert.equal(
		fixture(t, { changes: [change(5013)], windows: open('afd-npm', 5) }).read().recorded.length,
		1
	);
	assert.equal(
		fixture(t, { changes: [change(5330)], windows: open('afd-rust-changes', 1) }).read().recorded
			.length,
		1
	);
});

test('a reviewed pre-decision track break on the base passes untouched; a new or edited unrecorded break is refused', (t) => {
	// The ten pre-decision fragments are on the base, unrecorded, as this one is.
	const prior = change(5330, { file: '.changeset/journal-range-last-rust.md' });
	const historical = { ...prior, record: undefined };
	const found = fixture(t, { landed: [historical], records: [] }).read();
	assert.deepEqual(found.check, []);
	assert.deepEqual(found.recorded, []);
	assert.doesNotThrow(found.hold);
	const unrecorded = (file) =>
		`${file} is a breaking change added or edited since the base commit, with no admission record`;
	// Edited, renamed, or new: each is a break this change adds, whichever issue it names.
	const edited = fixture(t, {
		landed: [historical],
		records: [],
		fragments: { [prior.file]: prior.content.replace('removed', 'dropped') },
	}).read();
	assert.deepEqual(edited.messages, [unrecorded(prior.file)]);
	const renamed = fixture(t, { landed: [historical], records: [] });
	renamed.shell('mv', prior.file, '.changeset/renamed-rust.md');
	assert.deepEqual(renamed.read().messages, [unrecorded('.changeset/renamed-rust.md')]);
	const other = change(1234, { unit: 'afd-python-changes' });
	assert.deepEqual(
		fixture(t, { fragments: { [other.file]: other.content }, records: [] }).read().messages,
		[unrecorded(other.file)]
	);
	// A track entry under Breaking changes only inside a code fence is no break.
	const fenced = change(1235, {
		unit: 'afd-python-changes',
		text: '### Changed\n\n- An example (#1235):\n\n  ```md\n  ### Breaking changes\n  ```',
	});
	assert.deepEqual(
		fixture(t, { fragments: { [fenced.file]: fenced.content }, records: [] }).read().messages,
		[]
	);
	// A contract entry is prose with no headings, and never a break (afd-spec).
	const contract =
		'---\n"afd-spec": patch\n---\n\nThe contract specifies [a rule](spec/a.md#m1) (#1).\n';
	assert.deepEqual(
		fixture(t, { fragments: { '.changeset/rule-spec.md': contract }, records: [] }).read().messages,
		[]
	);
	// A compatible fragment, and a major whose unit's window is open, need no record.
	const minor = change(5013, { bumps: { [CORE]: 'minor' } });
	assert.deepEqual(
		fixture(t, { fragments: { [minor.file]: minor.content }, records: [] }).read().messages,
		[]
	);
	const windowed = fixture(t, {
		fragments: { [minor.file]: change(5013).content },
		records: [],
		windows: {
			...WINDOWS,
			units: {
				...WINDOWS.units,
				'afd-npm': { ...WINDOWS.units['afd-npm'], open: { major: 4, epic: 4446 } },
			},
		},
	}).read();
	assert.ok(!windowed.messages.some((message) => /no admission record/.test(message)));
	// The window is the unit's that owns the fragment by protocol, though another unit, listed
	// first, publishes the same name (as botcore and botcore-changes both hold lushly-botcore).
	const track = change(1236, { unit: 'afd-python-changes' });
	const decoy = {
		...inventory,
		units: [
			{
				...npmUnit('afd-python', [distribution('afd-python', 'python/pyproject.toml', '0.13.0')]),
				protocol: 'language-tag-v1',
			},
			...inventory.units,
		],
	};
	const open = fixture(t, {
		fragments: { [track.file]: track.content },
		records: [],
		windows: {
			...WINDOWS,
			units: {
				...WINDOWS.units,
				'afd-python-changes': {
					...WINDOWS.units['afd-python-changes'],
					open: { major: 1, epic: 5318 },
				},
			},
		},
	}).read({ inventory: decoy });
	assert.ok(!open.messages.some((message) => /no admission record/.test(message)));
});

test('a pre-1.0 track break is a minor with a Breaking changes entry, below 1.0', (t) => {
	const major = change(5327, { bumps: { 'afd-python': 'major' } });
	assert.match(
		fixture(t, { changes: [major] }).read().messages[0],
		/every one a afd-python-changes package at "minor"/
	);
	const unheaded = change(5327, { text: '### Removed\n\n- `afd.thing` (#5327).' });
	assert.match(
		fixture(t, { changes: [unheaded] }).read().messages[0],
		/break-5327\.md has no "### Breaking changes" entry/
	);
	const grown = fixture(t, {
		changes: [change(5336)],
		versions: { ...RELEASED, 'afd-cpp-changes': '1.0.0' },
	}).read();
	assert.ok(
		grown.messages.some((message) =>
			/afd-cpp-changes is at 1\.0\.0; #5336 was approved as a break below 1\.0/.test(message)
		)
	);
	// A track break recorded under an npm unit, or an npm break under a track.
	const crossed = change(5327, { unit: 'afd-npm' });
	assert.match(
		fixture(t, { changes: [crossed] }).read().messages[0],
		/puts #5327 under "afd-npm", but it was approved under afd-python-changes/
	);
});

test('#4978, the unscoped issues and unknown numbers are refused', (t) => {
	for (const issue of [4978, 5009, 4446, 5130, 5310, 5311, 5313, 5314, 5321, 0, -4979]) {
		const entry = change(issue);
		const found = fixture(t, { changes: [entry] }).read();
		assert.match(
			found.messages[0] ?? '',
			new RegExp(`admissions\\[0\\] names #${issue}, which is not one of the issues approved`),
			`#${issue}`
		);
		assert.equal(found.admitted.size, 0);
		assert.match(found.check.at(-1), /major window is closed/);
	}
	const spelled = change(4979);
	const found = fixture(t, {
		changes: [spelled],
		records: [{ ...spelled.record, issue: '4979' }],
	}).read();
	assert.match(found.messages[0], /names "4979", which is not one of the issues approved/);
});

test('a major fragment with no record stays refused, and the records file may not go', (t) => {
	const entry = change(4980);
	const found = fixture(t, { changes: [entry], records: [] }).read();
	assert.deepEqual(found.messages, [
		`${entry.file} is a breaking change added or edited since the base commit, with no admission record`,
	]);
	assert.equal(
		found.check.at(-1),
		closed(entry.file, VIOLET, 'violet-elements', '0.2.0-preview.9', 1)
	);
	// Once the base holds the file, it stays.
	const gone = fixture(t, { scoped: null }).read();
	assert.deepEqual(gone.messages, [`${SCOPED_FILE} is gone, but the base commit holds it`]);
});

test('emptying or deleting the records file does not lift a landed record, with or without its fragment (#5308)', (t) => {
	const landed = change(5330);
	for (const options of [
		{ records: [] },
		{ scoped: null },
		{ records: [], drop: true },
		{ scoped: null, drop: true },
	]) {
		const repo = fixture(t, { landed: [landed], ...options });
		if (options.drop) repo.shell('rm', '-q', landed.file);
		const { messages } = repo.read();
		assert.match(
			messages.join(' | '),
			options.scoped === null
				? /is gone, but the base commit holds it/
				: /the record for #5330 on the base commit is gone/,
			JSON.stringify(options)
		);
	}
	// An npm record may go once its unit has shipped the approved major, and only then.
	const npm = change(5013);
	const kept = fixture(t, { landed: [npm], records: [] }).read();
	assert.match(kept.messages.join(' | '), /the record for #5013 on the base commit is gone/);
	const spent = fixture(t, {
		landed: [npm],
		records: [],
		versions: { ...RELEASED, 'afd-npm': '4.0.0' },
	});
	spent.shell('rm', '-q', npm.file);
	assert.deepEqual(spent.read().messages, []);
	// Kept, a spent record needs no fragment and admits nothing.
	const stays = fixture(t, { landed: [npm], versions: { ...RELEASED, 'afd-npm': '4.0.0' } });
	stays.shell('rm', '-q', npm.file);
	const read = stays.read();
	assert.deepEqual(read.messages, []);
	assert.equal(read.admitted.size, 0);
});

test('an issue under another unit, or a package of another unit, is refused', (t) => {
	const entry = change(4979);
	assert.match(
		fixture(t, { changes: [entry], records: [{ ...entry.record, unit: 'afd-npm' }] }).read()
			.messages[0],
		/puts #4979 under "afd-npm", but it was approved under violet-elements/
	);
	const crossed = change(5013, { bumps: { [VIOLET]: 'major' } });
	assert.match(
		fixture(t, { changes: [crossed] }).read().messages[0],
		/every one a afd-npm package at "major"/
	);
	// A mixed plan: one fragment bumping two units.
	const mixed = change(5013, { bumps: { [CORE]: 'major', [VIOLET]: 'major' } });
	const found = fixture(t, { changes: [mixed] }).read();
	assert.match(found.messages[0], /every one a afd-npm package at "major"/);
	assert.equal(found.admitted.size, 0);
	const other = change(5324, { bumps: { [VIOLET_CORE]: 'major', [OTHER]: 'major' } });
	assert.match(
		fixture(t, { changes: [other] }).read().messages[0],
		/every one a violet-npm package/
	);
});

test('a changed, extended or swapped fragment is refused', (t) => {
	const entry = change(5012);
	const edited = fixture(t, {
		changes: [entry],
		fragments: { [entry.file]: entry.content.replace('remove', 'rename') },
	}).read();
	assert.match(edited.messages[0], /break-5012\.md has changed since it was recorded/);
	assert.equal(edited.admitted.size, 0);
	const extended = change(5012, { bumps: { [CORE]: 'major', [TESTING]: 'major' } });
	assert.match(
		fixture(t, {
			changes: [extended],
			records: [{ ...extended.record, packages: { [CORE]: 'major' } }],
		}).read().messages[0],
		/bumps @lushly-dev\/afd-core:major, @lushly-dev\/afd-testing:major, but the record lists @lushly-dev\/afd-core:major/
	);
	const minor = change(5012, { bumps: { [CORE]: 'major', [TESTING]: 'minor' } });
	assert.match(fixture(t, { changes: [minor] }).read().messages[0], /at "major"/);
	const a = change(5013);
	const b = change(5014);
	const swapped = fixture(t, {
		changes: [a, b],
		records: [a.record, { ...b.record, fragment: a.file, sha256: a.record.sha256 }],
	}).read();
	assert.deepEqual(swapped.admitted, new Set());
	assert.equal(
		swapped.messages.filter((message) => /is recorded more than once/.test(message)).length,
		2
	);
	// b's own fragment, which no record names any more, is an unrecorded break.
	assert.ok(
		swapped.messages.some((message) => message.startsWith(`${b.file} is a breaking change`))
	);
});

test('a fragment must name its own issue and no other approved one', (t) => {
	const spoofed = change(4980, { text: body(4979) });
	assert.match(
		fixture(t, { changes: [spoofed] }).read().messages[0],
		/break-4980\.md must name #4980 and no other approved issue \(it names #4979\)/
	);
	const across = change(5331, { text: trackBody(5331, ' See #5013.') });
	assert.match(fixture(t, { changes: [across] }).read().messages[0], /it names #5013/);
	const silent = change(4980, { text: 'Breaking change: remove the deprecated surface.' });
	assert.match(fixture(t, { changes: [silent] }).read().messages[0], /must name #4980$/);
	const linked = change(4980, {
		text: body(4980, ' Origin: #1747, other/repo#4979, page.html#4979.'),
	});
	assert.deepEqual(fixture(t, { changes: [linked] }).read().messages, []);
});

test('the clearance counts only as the base commit already holds it', (t) => {
	const entry = change(5011);
	const refused = (options, expected) => {
		const found = fixture(t, { changes: [entry], ...options }).read();
		assert.match(found.messages.join(' | '), expected);
		assert.match(found.messages[0], /no admission counts, because the clearance/);
		assert.equal(found.admitted.size, 0);
		assert.ok(found.check.some((message) => /afd-npm major window is closed/.test(message)));
		return found;
	};
	refused({ clearance: null }, /the clearance is not recorded/);
	// Asserted in the same change as the admission, or changed beside it.
	refused({ baseClearance: null }, /is not on the base commit as written/);
	refused(
		{ baseClearance: { ...CLEARANCE, freeze: comment(3) } },
		/is not on the base commit as written/
	);
	// The base, when none is given: origin/main's merge base, else AFD_BASE as CI sets it. A base
	// that is named and does not resolve is refused, never read as absence or replaced.
	const lost = fixture(t, { changes: [entry] });
	const saved = process.env.AFD_BASE;
	try {
		delete process.env.AFD_BASE;
		assert.match(lost.read({ at: undefined }).messages[0], /no base commit to compare with/);
		// With no records at all, the fragments still need a base: nothing passes unread.
		const bare = fixture(t, { fragments: { [entry.file]: entry.content }, records: [] });
		assert.match(bare.read({ at: undefined }).messages[0], /no base commit to compare with/);
		// origin/main with no merge base here (a shallow or unrelated history) is a failed lookup.
		const orphan = fixture(t, { changes: [entry] });
		const tree = orphan.shell('mktree').trim();
		const unrelated = orphan
			.shell(...as('F', 'f@example.invalid'), 'commit-tree', tree, '-m', 'x')
			.trim();
		orphan.shell('update-ref', 'refs/remotes/origin/main', unrelated);
		assert.match(
			orphan.read({ at: undefined }).messages[0],
			/HEAD has no merge base with origin\/main here, so nothing can be compared/
		);
		for (const named of ['no-such-ref', '0'.repeat(40)]) {
			process.env.AFD_BASE = named;
			assert.match(
				lost.read({ at: undefined }).messages[0],
				new RegExp(`AFD_BASE "${named}" does not name a commit here, so nothing can be compared`)
			);
		}
		assert.match(
			lost.read({ at: 'no-such-ref' }).messages[0],
			/the base "no-such-ref" does not name a commit/
		);
		process.env.AFD_BASE = lost.base;
		assert.deepEqual(lost.read({ at: undefined }).messages, []);
		// origin/main wins over AFD_BASE: in the queue AFD_BASE can hold a pull request queued ahead.
		const queued = fixture(t, { changes: [entry], baseClearance: null });
		queued.shell('update-ref', 'refs/remotes/origin/main', queued.base);
		queued.write(SCOPED_FILE, scopedFile(CLEARANCE, []));
		queued.shell('add', SCOPED_FILE);
		queued.shell(...as('F', 'f@example.invalid'), 'commit', '-q', '-m', 'queued ahead');
		process.env.AFD_BASE = queued.shell('rev-parse', 'HEAD').trim();
		queued.write(SCOPED_FILE, scopedFile(CLEARANCE, [entry.record]));
		assert.match(
			queued.read({ at: undefined }).messages[0],
			/is not on the base commit as written/
		);
	} finally {
		if (saved === undefined) delete process.env.AFD_BASE;
		else process.env.AFD_BASE = saved;
	}
});

test('no clearance counts without trusted evidence, which nothing supplies yet (#5308)', (t) => {
	const found = fixture(t, { changes: [change(5011)] }).read({ untrusted: true });
	assert.deepEqual(found.messages, [
		`${SCOPED_FILE}: no admission counts, because the clearance is not shown by trusted evidence: ${NO_TRUSTED_EVIDENCE}`,
	]);
	assert.equal(found.admitted.size, 0);
	assert.ok(found.check.some((message) => /afd-npm major window is closed/.test(message)));
	// A track break, which no window refuses, is not admitted either.
	const track = fixture(t, { changes: [change(5330)] }).read({ untrusted: true });
	assert.match(track.messages[0], /not shown by trusted evidence/);
	assert.equal(track.admitted.size, 0);
});

test('in the merge queue a clearance queued ahead in the same group does not count', (t) => {
	// main's tip (the group's base) holds no clearance; the pull request ahead lands it, and this
	// one, behind it in the group, adds an admission.
	const entry = change(5011);
	const repo = fixture(t, { changes: [entry], baseClearance: null });
	const tip = repo.base;
	repo.write(SCOPED_FILE, scopedFile(CLEARANCE, []));
	repo.shell('add', SCOPED_FILE);
	repo.shell(...as('F', 'f@example.invalid'), 'commit', '-q', '-m', 'the clearance, queued ahead');
	const ahead = repo.shell('rev-parse', 'HEAD').trim();
	repo.write(SCOPED_FILE, scopedFile(CLEARANCE, [entry.record]));
	assert.match(repo.read({ at: tip }).messages[0], /is not on the base commit as written/);
	// Once it has landed and is the base, the admission counts.
	assert.deepEqual(repo.read({ at: ahead }).messages, []);
});

test('the clearance names both normal publications, published and tagged by release.yml', (t) => {
	const entry = change(5218);
	const refused = (options, expected) => {
		const found = fixture(t, { changes: [entry], ...options }).read();
		assert.match(found.messages[0] ?? '', expected);
		assert.equal(found.admitted.size, 0);
	};
	const releases = (afd, violet) => ({
		clearance: {
			...CLEARANCE,
			releases: [
				...(afd === null ? [] : [{ unit: 'afd-npm', version: afd }]),
				...(violet === null ? [] : [{ unit: 'violet-elements', version: violet }]),
			],
		},
	});
	// One publication does not stand for both, whichever it is.
	refused(
		releases('3.3.0', null),
		/must name one \{ "unit", "version" \} release for each of afd-npm and violet-elements/
	);
	refused(releases(null, '0.2.0-preview.9'), /for each of afd-npm and violet-elements/);
	refused(
		{ clearance: { ...CLEARANCE, releases: [CLEARANCE.releases[0], CLEARANCE.releases[0]] } },
		/for each of/
	);
	refused(
		{
			clearance: {
				...CLEARANCE,
				releases: [CLEARANCE.releases[0], { unit: 'specimen-afd', version: '2.2.0' }],
			},
		},
		/for each of/
	);
	// Past the floor, on the line, on the channel.
	for (const version of ['3.2.0', '3.1.9', '4.0.0', '3.3.0-preview.1', 'v3.3.0', '3.3'])
		refused(
			releases(version, '0.2.0-preview.9'),
			/which is not a stable version past 3\.2\.0 below 4\.0\.0/
		);
	for (const version of ['0.2.0-preview.8', '0.3.0', '0.3.0-beta.1', '1.0.0-preview.0'])
		refused(
			releases('3.3.0', version),
			/which is not a preview version past 0\.2\.0-preview\.8 below 1\.0\.0/
		);
	// The verification and the freeze disposition, each its own comment.
	for (const link of [
		'',
		'https://example.com/ok',
		'https://github.com/other/afd/issues/1#issuecomment-2',
		comment(1).replace('#', ''),
	])
		refused({ clearance: { ...CLEARANCE, consumers: link } }, /"consumers" is not a link/);
	refused({ clearance: { ...CLEARANCE, freeze: undefined } }, /"freeze" is not a link/);
	refused({ clearance: { ...CLEARANCE, freeze: comment(1) } }, /links one comment for both/);
	refused(
		{ clearance: { ...CLEARANCE, waiver: 'x' } },
		/takes "releases", "consumers" and "freeze" only/
	);
	// A manifest bump is no publication.
	refused(
		{ tags: false },
		/afd-npm 3\.3\.0, which is not shown published: the release tag @lushly-dev\/afd-core@3\.3\.0 cannot be read/
	);
	refused({ tags: 'lightweight' }, /is not an annotated tag by 41898282\+github-actions\[bot\]/);
	refused({ tags: 'stranger' }, /is not an annotated tag by 41898282\+github-actions\[bot\]/);
});

test('a release tag must name a published version commit on this history', (t) => {
	const entry = change(5013);
	const tagAs = ['-c', 'user.name=github-actions[bot]', '-c', `user.email=${RELEASE_TAGGER}`];
	const moved = fixture(t, { changes: [entry], versions: { ...RELEASED, 'afd-npm': '3.3.1' } });
	moved.shell(...tagAs, 'tag', '-f', '-a', '-m', 'moved', '@lushly-dev/afd-testing@3.3.0', 'HEAD');
	assert.match(
		moved.read().messages[0],
		/the release tag @lushly-dev\/afd-testing@3\.3\.0 names a commit whose packages\/testing\/package\.json is at 3\.3\.1/
	);
	const off = fixture(t, { changes: [entry] });
	const tree = off.shell('mktree').trim();
	const unrelated = off
		.shell(...as('F', 'f@example.invalid'), 'commit-tree', tree, '-m', 'x')
		.trim();
	off.shell(...tagAs, 'tag', '-f', '-a', '-m', 'off', '@lushly-dev/afd-core@3.3.0', unrelated);
	assert.match(
		off.read().messages[0],
		/the release tag @lushly-dev\/afd-core@3\.3\.0 is not on this history/
	);
	// A later normal release than the one recorded still admits: the record is a floor.
	const later = fixture(t, {
		changes: [entry],
		versions: { ...RELEASED, 'afd-npm': '3.3.1' },
	}).read();
	assert.deepEqual(later.messages, []);
});

test('no record admits anything unless both required workflows run the binding, on the base and here', (t) => {
	const entry = change(5011);
	const found = fixture(t, { changes: [entry], wired: false }).read();
	assert.match(
		found.messages[0],
		/ci-ok\.yml does not run the binding as required on the base commit/
	);
	assert.equal(found.admitted.size, 0);
	for (const workflow of Object.keys(BINDING_WORKFLOWS)) {
		// Wired on the base, dropped or commented out in this change.
		const dropped = fixture(t, { changes: [entry] });
		dropped.write(workflow, wiredWorkflow(workflow).replace(/ {6}- name: Bind[\s\S]*$/, ''));
		assert.match(dropped.read().messages[0], /does not run the binding as required in this tree/);
		// Edited at all, even harmlessly, beside a record this change adds.
		const edited = fixture(t, { changes: [entry] });
		edited.write(workflow, `# edited\n${wiredWorkflow(workflow)}`);
		assert.match(edited.read().messages[0], /or this change, which adds a record, edits it/);
		// With no record added, an edit that keeps the binding passes.
		const later = fixture(t, { landed: [entry] });
		later.write(workflow, `# edited\n${wiredWorkflow(workflow)}`);
		assert.deepEqual(later.read().messages, []);
	}
	// Wired here but not on the base: the base runs the gate, so landed records count for nothing.
	const unwired = fixture(t, { landed: [entry], wired: false });
	for (const workflow of Object.keys(BINDING_WORKFLOWS))
		unwired.write(workflow, wiredWorkflow(workflow));
	assert.match(
		unwired.read().messages[0],
		/does not run the binding as required on the base commit/
	);
});

test('records on the base may not change or go, and a record arrives with its fragment', (t) => {
	const landed = change(5011);
	const next = change(5012);
	// Kept as written beside a new one: both admit.
	const both = fixture(t, { landed: [landed], changes: [next] }).read();
	assert.deepEqual(both.messages, []);
	assert.equal(both.admitted.size, 2);
	// Gone.
	const gone = fixture(t, { landed: [landed], changes: [next], records: [next.record] }).read();
	assert.match(gone.messages.join(' | '), /the record for #5011 on the base commit is gone/);
	// Changed, even to another valid fragment.
	const rewritten = change(5011, { file: '.changeset/break-5011-again.md' });
	const changed = fixture(t, {
		landed: [landed],
		changes: [rewritten],
		records: [rewritten.record],
	}).read();
	assert.match(
		changed.messages.join(' | '),
		/the record for #5011 differs from the one on the base commit/
	);
	// A new record for a fragment the base already held, unrecorded.
	const held = change(5013);
	const late = fixture(t, { landed: [{ ...held, record: undefined }], records: [held.record] });
	// `landed` writes the fragment on the base; the base's records stay empty.
	late.shell('show', `${late.base}:${held.file}`);
	assert.match(late.read().messages[0], /break-5013\.md was already on the base commit/);
});

test('the records file fails closed on any shape it does not know', (t) => {
	const entry = change(5015);
	const file = (extra) => ({ ...scopedFile(CLEARANCE, [entry.record]), ...extra });
	const cases = [
		['{', /is not JSON/],
		[file({ schemaVersion: 2 }), /must hold schemaVersion 1/],
		[file({ admissions: {} }), /must hold schemaVersion 1/],
		[{ schemaVersion: 1, admissions: [entry.record] }, /clearance and an admissions list/],
		[file({ waiver: 'x' }), /and nothing else/],
		[file({ admissions: [{ ...entry.record, window: 'open' }] }), /takes "issue", "unit"/],
		[file({ admissions: ['5015'] }), /takes "issue", "unit"/],
		[file({ admissions: [entry.record, entry.record] }), /#5015 has more than one record/],
		[
			file({ admissions: [{ ...entry.record, fragment: '.changeset/../break-5015.md' }] }),
			/is not a \.changeset\/<name>\.md path/,
		],
		[
			file({ admissions: [{ ...entry.record, sha256: entry.record.sha256.toUpperCase() }] }),
			/sha256 that is not 64 lowercase hex digits/,
		],
		[file({ admissions: [{ ...entry.record, packages: {} }] }), /must list each package/],
		[
			file({ admissions: [{ ...entry.record, fragment: '.changeset/missing.md' }] }),
			/\.changeset\/missing\.md does not exist/,
		],
		// One written form: a key written twice, or other formatting, is refused.
		[
			`${JSON.stringify(file({}), null, '\t').replace('"admissions"', '"admissions": [],\n\t"admissions"')}\n`,
			/is not in its one written form/,
		],
		[`${JSON.stringify(file({}), null, 2)}\n`, /is not in its one written form/],
	];
	for (const [scoped, expected] of cases) {
		const found = fixture(t, { changes: [entry], scoped }).read();
		assert.ok(
			found.messages.some((message) => expected.test(message)),
			`${expected}: ${found.messages.join(' | ')}`
		);
		assert.equal(found.admitted.size, 0, JSON.stringify(scoped));
		assert.ok(found.check.some((message) => /major window is closed/.test(message)));
	}
});

test("a moved or missing epic voids the unit's records, and the approval is for one major", (t) => {
	const entry = change(4265);
	for (const epic of [9999, undefined]) {
		const found = fixture(t, {
			changes: [entry],
			windows: {
				...WINDOWS,
				units: {
					...WINDOWS.units,
					'afd-npm': { lastMajor: WINDOWS.units['afd-npm'].lastMajor, ...(epic ? { epic } : {}) },
				},
			},
		}).read();
		assert.match(
			found.messages[0],
			/afd-npm's epic is (#9999|unset) in .*, but #4265 was approved under #4446/
		);
	}
	const spent = fixture(t, {
		changes: [change(5326)],
		versions: { ...RELEASED, 'fast-element': '4.0.0' },
		windows: {
			...WINDOWS,
			units: {
				...WINDOWS.units,
				'fast-element': { epic: 5317, lastMajor: { version: '4.0.0', date: '2026-12-01' } },
			},
		},
	}).read();
	// Spent: the unit has shipped the approved major, so the record admits nothing, and its
	// fragment, now a 5.0.0 break, is held by the closed window.
	assert.deepEqual(spent.messages, []);
	assert.equal(spent.admitted.size, 0);
	assert.ok(
		spent.check.some((message) =>
			/fast-element major window is closed \(4\.0\.0 would become 5\.0\.0\)/.test(message)
		)
	);
});

test('a version past its major with no window is refused at publication too', (t) => {
	const found = fixture(t, { versions: { ...RELEASED, 'violet-npm': '1.0.0' } }).read();
	assert.throws(
		found.publish,
		/^Error: Publication refused by the major windows: .*violet-npm is at 1\.0\.0/
	);
	assert.throws(found.hold, /violet-npm is at 1\.0\.0/);
});

test('a record for one approved issue does not admit an unrecorded major beside it', (t) => {
	const entry = change(5011);
	const stray = fragment({ [TESTING]: 'major' }, body(5011));
	const found = fixture(t, {
		changes: [entry],
		fragments: { '.changeset/stray.md': stray },
	}).read();
	assert.deepEqual(found.messages, [
		'.changeset/stray.md is a breaking change added or edited since the base commit, with no admission record',
	]);
	assert.equal(found.check.at(-1), closed('.changeset/stray.md', TESTING, 'afd-npm', '3.3.0', 4));
	assert.deepEqual([...found.admitted], [entry.file]);
});
