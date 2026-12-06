import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseFragments } from './control.mjs';
import {
	checkMajorWindows,
	closeShippedWindows,
	nextMajor,
	WINDOWS_FILE,
} from './major-windows.mjs';

const unit = (id, names, { fixed = false } = {}) => ({
	id,
	protocol: 'npm-changesets',
	fixed,
	distributions: names.map((name) => ({
		name,
		registry: 'npm',
		manifest: `packages/${name.split('/')[1]}/package.json`,
		format: 'npm',
	})),
});
const inventory = {
	schemaVersion: 1,
	units: [
		unit('group', ['@fixture/core', '@fixture/auth'], { fixed: true }),
		unit('preview', ['@fixture/preview']),
		unit('young', ['@fixture/young']),
	],
};
const LAST = { version: '3.0.0', date: '2026-11-29' };
const day = (text) => new Date(`${text}T12:00:00Z`);
/** 56 days after LAST.date is 2027-01-24. */
const AFTER_GAP = day('2027-02-01');

/**
 * A repository with the three units at the given versions, the fragments by file name and, when
 * `windows` is given, the windows file (an object is written as JSON, a string as it is). `units`
 * replaces the inventory, whose units here record no initialVersion unless a test gives them one.
 */
function fixture(t, { versions = {}, fragments = {}, windows, units = inventory } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'major-windows-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const write = (file, content) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(
			join(root, file),
			typeof content === 'string' ? content : `${JSON.stringify(content, null, '\t')}\n`
		);
	};
	const all = { group: '3.1.0', preview: '2.2.0-preview.10', young: '0.4.0', ...versions };
	for (const entry of units.units)
		for (const { name, manifest } of entry.distributions)
			write(manifest, { name, version: all[entry.id] });
	mkdirSync(join(root, '.changeset'), { recursive: true });
	for (const [file, text] of Object.entries(fragments)) write(`.changeset/${file}`, text);
	if (windows !== undefined) write(WINDOWS_FILE, windows);
	const check = (today = AFTER_GAP) =>
		checkMajorWindows({ root, inventory: units, fragments: parseFragments(root, units), today });
	return { root, write, check, messages: (today) => check(today).map((found) => found.message) };
}
const fragment = (name, type) => `---\n"${name}": ${type}\n---\n\nA change.\n`;
const file = (units, minimumGapDays = 56) => ({ schemaVersion: 1, minimumGapDays, units });
const MAJOR = { 'break.md': fragment('@fixture/auth', 'major') };
const HELD = /break\.md bumps @fixture\/auth by major, and the group major window is closed/;
/** What the check finds five days after LAST, with a window open for 4 and the file's gap `gap`. */
const withGap = (t, gap) =>
	fixture(t, {
		fragments: MAJOR,
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }, gap),
	}).check(day('2026-12-04'));

test('with no major fragment there is nothing to hold, with or without the file', (t) => {
	assert.deepEqual(fixture(t).check(), []);
	assert.deepEqual(
		fixture(t, { fragments: { 'add.md': fragment('@fixture/auth', 'minor') } }).check(),
		[]
	);
	assert.deepEqual(
		fixture(t, {
			fragments: { 'fix.md': fragment('@fixture/core', 'patch') },
			windows: file({ group: { lastMajor: LAST } }),
		}).check(),
		[]
	);
});

test('a major fragment is refused when no file opens its unit, and the refusal names it', (t) => {
	const [found, ...rest] = fixture(t, { fragments: MAJOR }).check();
	assert.deepEqual(rest, []);
	assert.equal(
		found.message,
		'.changeset/break.md bumps @fixture/auth by major, and the group major window is closed (3.1.0 would become 4.0.0)'
	);
	assert.match(found.suggestion, /compatible half as a minor/);
	assert.match(found.suggestion, /owner's decision/);
});

test('a unit with only its last major recorded is closed', (t) => {
	const f = fixture(t, { fragments: MAJOR, windows: file({ group: { lastMajor: LAST } }) });
	assert.deepEqual(f.messages(), [
		'.changeset/break.md bumps @fixture/auth by major, and the group major window is closed (3.1.0 would become 4.0.0)',
	]);
});

test('an open window admits the major it names, for every package of the unit', (t) => {
	const f = fixture(t, {
		fragments: { ...MAJOR, 'core.md': fragment('@fixture/core', 'major') },
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }),
	});
	assert.deepEqual(f.check(), []);
});

test("one unit's window does not admit another unit's major", (t) => {
	const f = fixture(t, {
		fragments: { 'young.md': fragment('@fixture/young', 'major') },
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }),
	});
	assert.deepEqual(f.messages(), [
		'.changeset/young.md bumps @fixture/young by major, and the young major window is closed (0.4.0 would become 1.0.0)',
	]);
});

test('a window that opens inside the minimum gap is refused, and admits nothing, without a waiver', (t) => {
	const windows = file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } });
	const f = fixture(t, { fragments: MAJOR, windows });
	const [gap, held, ...rest] = f.check(day('2026-12-10'));
	assert.deepEqual(rest, []);
	assert.equal(
		gap.message,
		`${WINDOWS_FILE}: group opens 4.0.0 11 days after 3.0.0 (2026-11-29); the minimum is 56`
	);
	assert.match(gap.suggestion, /on or after 2027-01-24, or say in "waiver"/);
	assert.match(held.message, /break\.md bumps @fixture\/auth by major/);
	// The last day inside the gap fails; the first day outside it passes.
	assert.equal(f.check(day('2027-01-23')).length, 2);
	assert.deepEqual(f.check(new Date('2027-01-24T00:00:00Z')), []);

	const waived = fixture(t, {
		fragments: MAJOR,
		windows: file({
			group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12, waiver: 'A security fix.' } },
		}),
	});
	assert.deepEqual(waived.check(day('2026-12-10')), []);
});

test("the file can raise the gap, and the check measures by the file's number", (t) => {
	const f = fixture(t, {
		fragments: MAJOR,
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }, 90),
	});
	// 90 days after LAST.date is 2027-02-27; eight weeks would have opened it on 2027-01-24.
	assert.match(f.messages(day('2027-02-26'))[0], /89 days after 3\.0\.0 .*the minimum is 90/);
	assert.deepEqual(f.check(day('2027-02-27')), []);
	// Both bounds are gaps: the file is read, and it is the window that is too early.
	for (const gap of [56, 3650])
		assert.match(
			withGap(t, gap)[0].message,
			new RegExp(`group opens 4\\.0\\.0 5 days after 3\\.0\\.0 .*the minimum is ${gap}$`)
		);
});

test('a gap under eight weeks is refused, and the file then opens nothing', (t) => {
	// The edit that opens a window could otherwise set the gap to a day and need no waiver.
	for (const gap of [1, 55, 56.5, '56']) {
		const found = withGap(t, gap);
		assert.equal(found.length, 2, `a gap of ${gap} was taken as written`);
		assert.match(found[0].message, /a minimumGapDays from 56 to 3650 and units/, String(gap));
		assert.match(found[0].suggestion, /takes "waiver" in its window/);
		assert.match(found[1].message, HELD);
	}
});

test('a gap past ten years is refused: no day lies that far ahead to compare today with', (t) => {
	// 100000001 days after any day is no date, and "today is before no date" is false, so that
	// window opened at once (found in review).
	for (const gap of [100_000_001, 3651]) {
		const found = withGap(t, gap);
		assert.equal(found.length, 2, `a gap of ${gap} admitted the major`);
		assert.match(found[0].message, /a minimumGapDays from 56 to 3650 and units/, String(gap));
		assert.match(found[1].message, HELD);
	}
});

test('a window needs the date of the major before it', (t) => {
	const none = fixture(t, {
		fragments: MAJOR,
		windows: file({ group: { epic: 12, open: { major: 4, epic: 12 } } }),
	});
	const [missing, held, ...rest] = none.check();
	assert.deepEqual(rest, []);
	assert.equal(
		missing.message,
		`${WINDOWS_FILE}: group opens 4.0.0 with no lastMajor to measure the gap from`
	);
	assert.match(missing.suggestion, /or, if the unit never released 3\.0\.0, say so in "waiver"/);
	assert.equal(
		held.message,
		'.changeset/break.md bumps @fixture/auth by major, and the group major window is closed (3.1.0 would become 4.0.0)'
	);
	const stale = fixture(t, {
		windows: file({
			group: {
				lastMajor: { version: '2.0.0', date: '2026-10-12' },
				epic: 12,
				open: { major: 4, epic: 12 },
			},
		}),
	});
	// A lastMajor behind the unit's version is also named: 3.x was reached with no window for it.
	assert.deepEqual(stale.messages(), [
		`${WINDOWS_FILE}: group is at 3.1.0, past its last major 2.0.0, and no window is open for 3.0.0`,
		`${WINDOWS_FILE}: group opens 4.0.0 without the date of 3.0.0`,
	]);
});

test('a unit first published above 1.0 opens its first window with a waiver, and only then', (t) => {
	// Specimen began at 2.2.0-preview and never released 2.0.0, so no lastMajor can be written.
	const major = { 'preview.md': fragment('@fixture/preview', 'major') };
	const seeded = (open) =>
		fixture(t, { fragments: major, windows: file({ preview: { epic: 12, open } }) });
	assert.deepEqual(
		seeded({
			major: 3,
			epic: 12,
			waiver: 'First published at 2.2.0-preview; no 2.0.0 was released.',
		}).check(day('2026-12-05')),
		[]
	);
	const bare = seeded({ major: 3, epic: 12 }).messages(day('2026-12-05'));
	assert.equal(bare.length, 2);
	assert.equal(
		bare[0],
		`${WINDOWS_FILE}: preview opens 3.0.0 with no lastMajor to measure the gap from`
	);
	assert.match(
		bare[1],
		/preview\.md bumps @fixture\/preview by major, and the preview major window is closed/
	);
	// A lastMajor that is written keeps its gap: a waiver is then the only way round it, as before,
	// and one that cannot be read is refused rather than read as absent.
	const unreadable = fixture(t, {
		fragments: major,
		windows: file({
			preview: {
				lastMajor: { version: '2.0.0' },
				epic: 12,
				open: { major: 3, epic: 12, waiver: 'x' },
			},
		}),
	}).messages(day('2026-12-05'));
	assert.match(unreadable[0], /has a lastMajor that is not/);
	assert.match(unreadable.at(-1), /the preview major window is closed/);
});

test('a version written past the last major with no window for it is refused', (t) => {
	// No fragment at all: the version was edited by hand, which manifest-breaks takes as the bump.
	const handEdited = fixture(t, {
		versions: { group: '4.0.0' },
		windows: file({ group: { lastMajor: LAST } }),
	});
	const [found, ...rest] = handEdited.check();
	assert.deepEqual(rest, []);
	assert.equal(
		found.message,
		`${WINDOWS_FILE}: group is at 4.0.0, past its last major 3.0.0, and no window is open for 4.0.0`
	);
	assert.match(found.suggestion, /Put the version back/);
	// A preview of the major is past it too.
	assert.match(
		fixture(t, {
			versions: { group: '4.0.0-preview.0' },
			windows: file({ group: { lastMajor: LAST } }),
		})
			.messages()
			.join('\n'),
		/is at 4\.0\.0-preview\.0, past its last major 3\.0\.0/
	);
	// Through the open window, on its way to the major, it is where it should be.
	assert.deepEqual(
		fixture(t, {
			versions: { group: '4.0.0-preview.0' },
			windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }),
		}).check(),
		[]
	);
});

test('with no lastMajor, the major a unit entered the inventory at holds a hand-raised version', (t) => {
	// The inventory records where each unit began: fast-element was imported at 3.0.1-preview and
	// Specimen at 2.2.0-preview, and neither versioned an N.0.0 here to write as lastMajor.
	const seeded = (id, ...initial) => {
		const made = unit(
			id,
			initial.map((_, index) => `@fixture/${id}${index || ''}`)
		);
		made.distributions.forEach((entry, index) => {
			entry.initialVersion = initial[index];
		});
		return made;
	};
	const units = {
		schemaVersion: 1,
		units: [
			unit('group', ['@fixture/core', '@fixture/auth'], { fixed: true }),
			seeded('preview', '2.2.0-preview'),
			seeded('young', '0.1.0'),
			seeded('pair', '1.0.0', '2.0.1'),
		],
	};
	const at = (versions, windows = file({ group: { lastMajor: LAST } })) =>
		fixture(t, { units, versions: { pair: '2.3.0', ...versions }, windows });
	// Where each began, nothing is past.
	assert.deepEqual(at({}).check(), []);
	// A unit the file does not name, raised past its baseline by hand.
	assert.deepEqual(at({ preview: '3.0.0' }).messages(), [
		`${WINDOWS_FILE}: preview is at 3.0.0, past its baseline major 2 (initialVersion 2.2.0-preview in scripts/release/inventory.json), and no window is open for 3.0.0`,
	]);
	// A 0.x unit raised to 1.0 by hand: 1.0 is a window too.
	assert.match(
		at({ young: '1.0.0' }).messages().join('\n'),
		/young is at 1\.0\.0, past its baseline major 0/
	);
	// Of several distributions, the highest initial major is the baseline: 2.x stands, 3.x is past.
	assert.match(
		at({ pair: '3.0.0' }).messages().join('\n'),
		/pair is at 3\.0\.0, past its baseline major 2 \(initialVersion 2\.0\.1/
	);
	// Named in the file with only a window, the baseline still holds, and the window admits its major.
	assert.match(
		at(
			{ preview: '4.0.0' },
			file({ preview: { epic: 12, open: { major: 5, epic: 12, waiver: 'x' } } })
		)
			.messages()
			.join('\n'),
		/preview is at 4\.0\.0, past its baseline major 2/
	);
	assert.deepEqual(
		at(
			{ preview: '3.0.0-preview.0' },
			file({
				preview: {
					epic: 12,
					open: { major: 3, epic: 12, waiver: 'First published at 2.2.0-preview.' },
				},
			})
		).check(day('2026-12-05')),
		[]
	);
	// A lastMajor, once written, is what the version is measured from.
	assert.deepEqual(at({ preview: '3.1.0' }, file({ preview: { lastMajor: LAST } })).check(), []);
	// A windows file that cannot be read is named once, not once per unit read against its baseline.
	assert.equal(at({ preview: '3.0.0' }, '{').messages().length, 1);
	// A missing file is the closed default: the unit is still held, and the fix named is the file.
	const [gone, ...more] = fixture(t, {
		units,
		versions: { pair: '2.3.0', preview: '3.0.0' },
	}).check();
	assert.deepEqual(more, []);
	assert.match(gone.message, /preview is at 3\.0\.0, past its baseline major 2/);
	assert.match(gone.suggestion, /^Restore scripts\/release\/major-windows\.json from main/);
	// An admitted unit with neither record is named, not passed whatever its version.
	const bare = { ...unit('bare', ['@fixture/bare']), state: 'admitted' };
	assert.deepEqual(
		fixture(t, { units: { schemaVersion: 1, units: [bare] }, windows: file({}) }).messages(),
		[
			`${WINDOWS_FILE}: bare has no lastMajor and no initialVersion, so no major to hold its version to`,
		]
	);
});

test("a track's published unit is measured through its stub's unit, which holds its window", (t) => {
	// Botcore's version step writes endpoints/botcore/package.json (the stub, botcore-changes) and
	// pyproject.toml (the published unit, botcore) together; the window and lastMajor are the stub's.
	const track = (id, manifest) => ({
		id,
		protocol: 'npm-changesets',
		fixed: false,
		state: 'admitted',
		distributions: [
			{ name: `lushly-botcore`, registry: 'npm', manifest, format: 'npm', initialVersion: '0.5.0' },
		],
	});
	const units = {
		schemaVersion: 1,
		units: [
			track('botcore-changes', 'endpoints/botcore/package.json'),
			{ ...track('botcore', 'endpoints/botcore/pyproject.toml'), protocol: 'language-tag-v1' },
		],
	};
	const released = file({
		'botcore-changes': { lastMajor: { version: '2.0.0', date: '2026-06-01' } },
	});
	// After the track's 2.0.0, both read 2.x and nothing is past.
	assert.deepEqual(
		fixture(t, {
			units,
			versions: { 'botcore-changes': '2.0.1', botcore: '2.0.1' },
			windows: released,
		}).check(),
		[]
	);
	// A hand edit to 3.0.0 is caught on the stub, the file the track check ties the others to.
	assert.deepEqual(
		fixture(t, {
			units,
			versions: { 'botcore-changes': '3.0.0', botcore: '3.0.0' },
			windows: released,
		}).messages(),
		[
			`${WINDOWS_FILE}: botcore-changes is at 3.0.0, past its last major 2.0.0, and no window is open for 3.0.0`,
		]
	);
});

test('a window for a major the unit has reached is spent, and admits no further major', (t) => {
	const f = fixture(t, {
		versions: { group: '4.0.0' },
		fragments: MAJOR,
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }),
	});
	const [spent, held, ...rest] = f.check();
	assert.deepEqual(rest, []);
	assert.equal(
		spent.message,
		`${WINDOWS_FILE}: group is open for 4.0.0, which is spent: the unit is at 4.0.0`
	);
	assert.match(spent.suggestion, /the version step does both/);
	assert.match(held.message, /the group major window is closed \(4\.0\.0 would become 5\.0\.0\)/);
});

test('a window that names a major beyond the next one is refused', (t) => {
	const f = fixture(t, {
		windows: file({ group: { lastMajor: LAST, epic: 12, open: { major: 5, epic: 12 } } }),
	});
	assert.deepEqual(f.messages(), [
		`${WINDOWS_FILE}: group is open for 5.0.0, but the next major from 3.1.0 is 4.0.0`,
	]);
});

test('from 0.x a window declares 1.0.0 and has no earlier major to measure from', (t) => {
	const f = fixture(t, {
		fragments: { 'young.md': fragment('@fixture/young', 'major') },
		windows: file({ young: { epic: 12, open: { major: 1, epic: 12 } } }),
	});
	assert.deepEqual(f.check(day('2026-12-10')), []);
});

test('a prerelease counts toward the major it previews', (t) => {
	assert.equal(nextMajor('3.1.0'), 4);
	assert.equal(nextMajor('2.2.0-preview.10'), 3);
	assert.equal(nextMajor('3.0.0-preview.2'), 3);
	assert.equal(nextMajor('0.4.0'), 1);
	const windows = file({
		preview: {
			lastMajor: { version: '2.0.0', date: '2026-06-01' },
			epic: 12,
			open: { major: 3, epic: 12 },
		},
	});
	const major = { 'preview.md': fragment('@fixture/preview', 'major') };
	assert.deepEqual(fixture(t, { fragments: major, windows }).check(), []);
	// 3.0.0-preview.2 is still on its way to 3.0.0, so the window for 3 is not spent.
	const underway = fixture(t, {
		versions: { preview: '3.0.0-preview.2' },
		fragments: major,
		windows,
	});
	assert.deepEqual(underway.check(), []);
	assert.deepEqual(closeShippedWindows({ root: underway.root, inventory, today: AFTER_GAP }), []);
});

test('a file the check cannot read as written opens nothing', (t) => {
	const refused = (windows) => fixture(t, { fragments: MAJOR, windows }).messages();
	const held = /break\.md bumps @fixture\/auth by major, and the group major window is closed/;
	const open = { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } };

	const broken = refused('{ "schemaVersion": 1, ');
	assert.match(broken[0], /major-windows\.json is not JSON/);
	assert.match(broken[1], held);

	for (const windows of [
		{ ...file({ group: open }), schemaVersion: 2 },
		{ ...file({ group: open }), minimumGapDays: 0 },
		{ ...file({ group: open }), units: [open] },
		{ ...file({ group: open }), open: true },
	]) {
		const found = refused(windows);
		assert.match(found[0], /must hold schemaVersion 1, a minimumGapDays from 56 to 3650 and units/);
		assert.match(found[1], held);
		assert.equal(found.length, 2);
	}
});

test('JSON that is no object is named as no windows file, with no major pending', (t) => {
	for (const text of ['null', 'false', '0', '""', '[]']) {
		const found = fixture(t, { windows: `${text}\n` }).messages();
		assert.equal(found.length, 1, `${text} passed as a windows file`);
		assert.match(found[0], /major-windows\.json must hold schemaVersion 1/, text);
	}
});

test('an entry the check cannot read as written opens nothing', (t) => {
	const refused = (group) => fixture(t, { fragments: MAJOR, windows: file({ group }) }).messages();
	const held = /break\.md bumps @fixture\/auth by major, and the group major window is closed/;
	for (const [group, expected] of [
		// A misspelt key would otherwise read as a window that is simply not there.
		[
			{ lastMajor: LAST, opened: { major: 4, epic: 12 } },
			/takes "lastMajor", "epic" and "open" only/,
		],
		[{ lastMajor: LAST, open: true }, /has an open that is not/],
		[{ lastMajor: LAST, open: { major: 4 } }, /has an open that is not/],
		[{ lastMajor: LAST, open: { major: '4', epic: 12 } }, /has an open that is not/],
		[
			{ lastMajor: LAST, epic: 12, open: { major: 4, epic: 12, waiver: ' ' } },
			/has an open that is not/,
		],
		[
			{ lastMajor: LAST, epic: 12, open: { major: 4, epic: 12, until: '2027-03-01' } },
			/has an open that is not/,
		],
	]) {
		const found = refused(group);
		assert.match(found[0], expected);
		assert.match(found[1], held);
		assert.equal(found.length, 2);
	}
});

test('a last major is a released N.0.0 on a real day that has come', (t) => {
	const refused = (lastMajor) =>
		fixture(t, { windows: file({ group: { lastMajor } }) }).messages(day('2026-12-10'));
	for (const lastMajor of [
		{ version: '3.1.0', date: '2026-11-29' },
		{ version: '3.0.0-preview.1', date: '2026-11-29' },
		{ version: '0.0.0', date: '2026-11-29' },
		{ version: '3.0.0', date: '2026-02-30' },
		{ version: '3.0.0', date: '29 November 2026' },
		{ version: '3.0.0', date: '2026-11-29', by: 'hand' },
		'3.0.0',
	])
		assert.match(refused(lastMajor)[0], /has a lastMajor that is not/, JSON.stringify(lastMajor));
	assert.deepEqual(refused({ version: '3.0.0', date: '2026-12-11' }), [
		`${WINDOWS_FILE}: group records 3.0.0 on 2026-12-11, which is after today`,
	]);
	assert.deepEqual(refused(LAST), []);
});

test('an entry for something that is not a release unit is named', (t) => {
	const f = fixture(t, { windows: file({ '@fixture/auth': { lastMajor: LAST } }) });
	assert.deepEqual(f.messages(), [`${WINDOWS_FILE}: @fixture/auth is not a release unit`]);
});

test('the version step closes a window whose major shipped, and the check then passes', (t) => {
	const f = fixture(t, {
		versions: { group: '4.0.0' },
		windows: file({
			group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12, waiver: 'A security fix.' } },
			young: { epic: 13, open: { major: 1, epic: 13 } },
		}),
	});
	assert.deepEqual(f.messages(), [
		`${WINDOWS_FILE}: group is open for 4.0.0, which is spent: the unit is at 4.0.0`,
	]);
	// The clock's UTC day: late on 1 February in New York is already the 2nd.
	const today = new Date('2027-02-01T23:30:00-05:00');
	assert.deepEqual(closeShippedWindows({ root: f.root, inventory, today }), ['group']);
	assert.deepEqual(JSON.parse(readFileSync(join(f.root, WINDOWS_FILE), 'utf8')), {
		schemaVersion: 1,
		minimumGapDays: 56,
		units: {
			// Its epic goes with the window: the next major gets an epic of its own.
			group: { lastMajor: { version: '4.0.0', date: '2027-02-02' } },
			// Still on 0.4.0: its window stays open.
			young: { epic: 13, open: { major: 1, epic: 13 } },
		},
	});
	assert.deepEqual(f.check(today), []);
});

test('the version step leaves alone a file with nothing shipped, and one it cannot read', (t) => {
	const windows = `${JSON.stringify(file({ group: { lastMajor: LAST, epic: 12, open: { major: 4, epic: 12 } } }))}\n`;
	const f = fixture(t, { windows });
	assert.deepEqual(closeShippedWindows({ root: f.root, inventory, today: AFTER_GAP }), []);
	assert.equal(readFileSync(join(f.root, WINDOWS_FILE), 'utf8'), windows);
	assert.deepEqual(closeShippedWindows({ root: fixture(t).root, inventory, today: AFTER_GAP }), []);
	// The step has written the version by the time it closes windows, so it never throws here: a
	// file it cannot read stays as it is, for the check to name.
	for (const text of ['{ "schemaVersion": 1, ', 'null\n', '{ "units": [] }\n']) {
		const broken = fixture(t, { versions: { group: '4.0.0' }, windows: text });
		assert.deepEqual(closeShippedWindows({ root: broken.root, inventory, today: AFTER_GAP }), []);
		assert.equal(readFileSync(join(broken.root, WINDOWS_FILE), 'utf8'), text);
	}
});

test('the track map the caller passes decides which units a stub stands for', (t) => {
	// checkTracks passes its own map, the one it ties the version files to their stubs with.
	const units = {
		schemaVersion: 1,
		units: [
			{
				...unit('native', ['@fixture/native']),
				state: 'admitted',
				distributions: [
					{
						name: '@fixture/native',
						registry: 'npm',
						manifest: 'packages/native/package.json',
						format: 'npm',
						initialVersion: '0.1.0',
					},
				],
			},
		],
	};
	const f = fixture(t, { units, versions: { native: '1.0.0' }, windows: file({}) });
	const run = (tracks) =>
		checkMajorWindows({
			root: f.root,
			inventory: units,
			fragments: [],
			today: AFTER_GAP,
			tracks,
		}).map((found) => found.message);
	assert.match(run(undefined).join('\n'), /native is at 1\.0\.0, past its baseline major 0/);
	const tracks = { native: { versionFiles: [{ file: 'packages/native/package.json' }] } };
	assert.deepEqual(run(tracks), []);
});

test("a unit's next-major epic is an issue, and an open window names the same one", (t) => {
	const at = (group) => fixture(t, { windows: file({ group }) }).messages();
	// Recorded while the window is closed: triage files breaking work under it.
	assert.deepEqual(at({ lastMajor: LAST, epic: 4321 }), []);
	assert.deepEqual(at({ lastMajor: LAST, epic: 4321, open: { major: 4, epic: 4321 } }), []);
	assert.deepEqual(at({ lastMajor: LAST, epic: 4321, open: { major: 4, epic: 12 } }), [
		`${WINDOWS_FILE}: group is open with epic #12, but the unit's next-major epic is #4321`,
	]);
	assert.match(
		at({ lastMajor: LAST, epic: '4321' }).join('\n'),
		/has an epic that is not an issue number/
	);
});

test('a window or epic keyed on a unit that keeps no fragments is named', (t) => {
	// afd-python where afd-python-changes was meant: the key would hold nothing and say nothing.
	const units = {
		schemaVersion: 1,
		storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
		units: [{ ...unit('native', ['@fixture/native']), protocol: 'language-tag-v1' }],
	};
	const [found, ...rest] = fixture(t, {
		units,
		versions: { native: '0.4.0' },
		windows: file({ native: { epic: 7 } }),
	}).check();
	assert.deepEqual(rest, []);
	assert.equal(
		found.message,
		`${WINDOWS_FILE}: native keeps no fragments (its protocol is language-tag-v1), so a window or epic there holds nothing`
	);
	assert.match(found.suggestion, /afd-python-changes/);
});

test("an open window needs the unit's own epic, and no two units share one", (t) => {
	const at = (units) => fixture(t, { windows: file(units) }).messages();
	assert.deepEqual(at({ group: { lastMajor: LAST, open: { major: 4, epic: 12 } } }), [
		`${WINDOWS_FILE}: group is open with epic #12, but records no next-major epic of its own`,
	]);
	assert.deepEqual(at({ group: { lastMajor: LAST, epic: 12 }, preview: { epic: 12 } }), [
		`${WINDOWS_FILE}: #12 is the next-major epic of group and preview`,
	]);
});
