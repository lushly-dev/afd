import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
// Exports newer than the first version, read through the namespace so this file still loads there.
import * as cloneSpread from './check-clone-spread.mjs';
import {
	checkRegister,
	findSpread,
	isAccepted,
	similarWindows,
	windowsOf,
} from './check-clone-spread.mjs';

/** A window's id as the check prints it, computed here so this file loads against any version. */
const copyId = (key) => createHash('sha256').update(key).digest('hex').slice(0, 12);

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-clone-spread.mjs');

/** Distinct statements: one copy, longer than the ten-line window. */
function block(tag, count = 12) {
	return Array.from(
		{ length: count },
		(_, i) => `const ${tag}${i} = compute(${i}, '${tag}');`
	).join('\n');
}

/** `block(tag)` with three of its twelve lines changed: a near-copy, half its lines shared. */
function nearCopy(tag) {
	return block(tag)
		.replace(`compute(2, '${tag}')`, `compute(2, 'near')`)
		.replace(`compute(6, '${tag}')`, `compute(6, 'near')`)
		.replace(`compute(10, '${tag}')`, `compute(10, 'near')`);
}

let unique = 0;
/** Copies parted by a line no other file holds, so no window spans two of them. */
function file(...parts) {
	unique += 1;
	return `${parts.join(`\n\nexport const separator${unique} = ${unique};\n\n`)}\n`;
}

const files = (names, text) => new Map(names.map((name) => [`src/${name}.ts`, text]));

test('a copy reaching a third file spreads; the finding names its lines, id and holders', () => {
	const base = new Map([
		['src/a.ts', file(block('x'))],
		['src/b.ts', file(block('x'))],
		['src/c.ts', file(block('y'))],
	]);
	const changed = new Map([['src/c.ts', file(block('y'), block('x'))]]);
	const [finding, ...rest] = findSpread({ base, changed });
	assert.deepEqual(rest, []);
	assert.equal(finding.path, 'src/c.ts');
	assert.deepEqual(finding.files, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
	assert.equal(finding.before, 2);
	assert.equal(finding.line, 16);
	assert.equal(finding.endLine, 27);
	assert.deepEqual(
		finding.copies,
		windowsOf(block('x')).map(({ key }) => copyId(key))
	);
});

test('a new file widening a copy already in three files spreads it, and only there', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	// a is touched too, but held the copy before: only d is named.
	const changed = new Map([
		['src/a.ts', file(block('x'), 'export const touched = 1;')],
		['src/d.ts', file(block('x'))],
	]);
	const findings = findSpread({ base, changed });
	assert.deepEqual(
		findings.map(({ path, before, files }) => [path, before, files.length]),
		[['src/d.ts', 3, 4]]
	);
});

test('a copy in two files is not counted, and nor is one the change left alone', () => {
	const base = new Map([
		...files(['a', 'b', 'c'], file(block('x'))),
		['src/d.ts', file(block('z'))],
	]);
	const changed = new Map([
		['src/d.ts', file(block('z'), block('w'))],
		['src/e.ts', file(block('w'))],
	]);
	assert.deepEqual(findSpread({ base, changed }), []);
});

test('moving a copy from one file to another keeps its count and passes', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	const changed = new Map([
		['src/c.ts', undefined],
		['src/d.ts', file(block('x'))],
	]);
	assert.deepEqual(findSpread({ base, changed }), []);
	assert.deepEqual(
		findSpread({ base, changed, renamedFrom: new Map([['src/d.ts', 'src/c.ts']]) }),
		[]
	);
});

test('an edit made to every copy of an existing copy is not a spread, renamed or not', () => {
	const before = block('x');
	const edited = before.replace("compute(3, 'x')", "compute(3, 'renamed')");
	const base = files(['a', 'b', 'c'], file(before));
	assert.deepEqual(findSpread({ base, changed: files(['a', 'b', 'c'], file(edited)) }), []);
	// c renamed to d in the same change: d's old text is c's.
	const changed = new Map([...files(['a', 'b', 'd'], file(edited)), ['src/c.ts', undefined]]);
	assert.deepEqual(
		findSpread({ base, changed, renamedFrom: new Map([['src/d.ts', 'src/c.ts']]) }),
		[]
	);
	// Without the rename known, d's new text has no old text to be an edit of.
	assert.ok(findSpread({ base, changed }).length > 0);
});

test('the same edit made one file at a time passes on the last file too', () => {
	const before = block('x');
	const edited = before.replace("compute(3, 'x')", "compute(3, 'renamed')");
	const base = new Map([
		['src/a.ts', file(edited)],
		['src/b.ts', file(edited)],
		['src/c.ts', file(before)],
	]);
	assert.deepEqual(findSpread({ base, changed: new Map([['src/c.ts', file(edited)]]) }), []);
});

test('swapping a copy for a near-copy two files hold beside it still spreads', () => {
	// a and b hold both; c trades its copy for the near-copy, which a and b did not roll out.
	const base = new Map([
		['src/a.ts', file(block('x'), nearCopy('x'))],
		['src/b.ts', file(block('x'), nearCopy('x'))],
		['src/c.ts', file(block('x'))],
	]);
	const findings = findSpread({ base, changed: new Map([['src/c.ts', file(nearCopy('x'))]]) });
	assert.deepEqual(
		findings.map(({ path, before }) => [path, before]),
		[['src/c.ts', 2]]
	);
});

test('a codemod changing most lines of every copy at once passes', () => {
	const before = block('x');
	const edited = before.replaceAll('const ', 'let ').replaceAll('compute(', 'calculate(');
	assert.ok(!similarWindows(windowsOf(edited)[0].key, windowsOf(before)[0].key));
	const base = files(['a', 'b', 'c'], file(before));
	assert.deepEqual(findSpread({ base, changed: files(['a', 'b', 'c'], file(edited)) }), []);
});

test('trimming a shared copy does not license a new copy pasted beside it', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	// One old window goes in each file; the new copy brings several.
	const trimmed = block('x').split('\n').slice(0, 11).join('\n');
	const findings = findSpread({
		base,
		changed: files(['a', 'b', 'c'], file(trimmed, block('q'))),
	});
	assert.deepEqual(
		[...new Set(findings.map(({ path }) => path))],
		['src/a.ts', 'src/b.ts', 'src/c.ts']
	);
});

test('a renamed holder is not blamed when another file gains the copy', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	const changed = new Map([
		['src/c.ts', undefined],
		['src/c2.ts', file(block('x'), 'export const moved = 1;')],
		['src/d.ts', file(block('x'))],
	]);
	const findings = findSpread({
		base,
		changed,
		renamedFrom: new Map([['src/c2.ts', 'src/c.ts']]),
	});
	assert.deepEqual(
		findings.map(({ path }) => path),
		['src/d.ts']
	);
	// The last step of a rollout made under a new name: c2's old text is c's.
	const edited = block('x').replace("compute(3, 'x')", "compute(3, 'renamed')");
	const rollout = new Map([
		['src/a.ts', file(edited)],
		['src/b.ts', file(edited)],
		['src/c.ts', file(block('x'))],
	]);
	assert.deepEqual(
		findSpread({
			base: rollout,
			changed: new Map([
				['src/c.ts', undefined],
				['src/c2.ts', file(edited)],
			]),
			renamedFrom: new Map([['src/c2.ts', 'src/c.ts']]),
		}),
		[]
	);
	// Or with another holder renamed in the same change.
	assert.deepEqual(
		findSpread({
			base: rollout,
			changed: new Map([
				['src/b.ts', undefined],
				['src/b2.ts', file(edited)],
				['src/c.ts', file(edited)],
			]),
			renamedFrom: new Map([['src/b2.ts', 'src/b.ts']]),
		}),
		[]
	);
});

test('an edit is a spread when the other holders keep the old copy and gain the new one', () => {
	const before = block('x');
	const edited = before.replace("compute(3, 'x')", "compute(3, 'renamed')");
	const base = files(['a', 'b', 'c'], file(before));
	const changed = new Map([
		['src/a.ts', file(before, edited)],
		['src/b.ts', file(before, edited)],
		['src/c.ts', file(edited)],
	]);
	const paths = new Set(findSpread({ base, changed }).map(({ path }) => path));
	assert.deepEqual([...paths].sort(), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
});

test('a line inserted into every copy passes, at once or one file at a time', () => {
	const before = block('x');
	const lines = before.split('\n');
	const inserted = [...lines.slice(0, 5), 'const inserted = true;', ...lines.slice(5)].join('\n');
	const base = files(['a', 'b', 'c'], file(before));
	assert.deepEqual(findSpread({ base, changed: files(['a', 'b', 'c'], file(inserted)) }), []);
	const rollout = new Map([
		['src/a.ts', file(inserted)],
		['src/b.ts', file(inserted)],
		['src/c.ts', file(before)],
	]);
	assert.deepEqual(
		findSpread({ base: rollout, changed: new Map([['src/c.ts', file(inserted)]]) }),
		[]
	);
});

test('edits to two copies pass whichever comes first in the file', () => {
	const edit = (tag) => block(tag).replace(`compute(3, '${tag}')`, `compute(3, 'edited')`);
	for (const [first, second] of [
		['x', 'y'],
		['y', 'x'],
	]) {
		const base = new Map([
			['src/a.ts', file(edit('x'), block('y'))],
			['src/b.ts', file(edit('x'), block('y'))],
			['src/c.ts', file(block(first), block(second))],
		]);
		const changed = new Map([
			['src/a.ts', file(edit('x'), edit('y'))],
			['src/b.ts', file(edit('x'), edit('y'))],
			['src/c.ts', file(edit(first), edit(second))],
		]);
		assert.deepEqual(findSpread({ base, changed }), [], `${first} before ${second}`);
	}
});

test('a codemod passes in a file holding the copy twice', () => {
	const before = block('x');
	const edited = before.replaceAll('const ', 'let ').replaceAll('compute(', 'calculate(');
	const base = new Map([
		['src/a.ts', file(before)],
		['src/b.ts', file(before)],
		['src/c.ts', file(before, before)],
	]);
	const changed = new Map([
		['src/a.ts', file(edited)],
		['src/b.ts', file(edited)],
		['src/c.ts', file(edited, edited)],
	]);
	assert.deepEqual(findSpread({ base, changed }), []);
});

test("replacing a file's own code with a copy two files hold spreads", () => {
	const base = new Map([
		['src/a.ts', file(block('q'))],
		['src/b.ts', file(block('q'))],
		['src/c.ts', file(block('z'))],
	]);
	const findings = findSpread({ base, changed: new Map([['src/c.ts', file(block('q'))]]) });
	assert.deepEqual(
		findings.map(({ path }) => path),
		['src/c.ts']
	);
});

test('a file keeping a copy the others dropped cannot trade it for a new one', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	const changed = new Map([
		['src/a.ts', file(block('q'))],
		['src/b.ts', file(block('q'))],
		['src/c.ts', file(block('x'), block('q'))],
	]);
	assert.ok(findSpread({ base, changed }).some(({ path }) => path === 'src/c.ts'));
});

test('editing a shared copy does not license text inserted beside or inside it', () => {
	const before = block('x');
	const edited = before.replace("compute(3, 'x')", "compute(3, 'edited')");
	const base = files(['a', 'b', 'c'], file(before));
	const spreads = (text) => [
		...new Set(findSpread({ base, changed: files(['a', 'b', 'c'], text) }).map(({ path }) => path)),
	];
	const all = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
	// A near-copy beside the edited copy, or after a line trimmed from it.
	assert.deepEqual(spreads(file(edited, nearCopy('x'))), all);
	assert.deepEqual(spreads(file(before.split('\n').slice(0, 11).join('\n'), nearCopy('x'))), all);
	// New lines woven between the copy's lines.
	const woven = edited
		.split('\n')
		.flatMap((line, i) => [line, `const woven${i} = ${i};`, `const extra${i} = ${i};`])
		.join('\n');
	assert.deepEqual(spreads(file(woven)), all);
});

test('two codemods pass whichever copy comes first, holders differing', () => {
	const mod = (text) => text.replaceAll('const ', 'let ').replaceAll('compute(', 'calculate(');
	// c's copies in either order.
	for (const [was, order] of [
		[
			['x', 'y'],
			['x', 'y'],
		],
		[
			['y', 'x'],
			['y', 'x'],
		],
	]) {
		const base = new Map([
			['src/a.ts', file(block('x'), block('y'))],
			['src/b.ts', file(block('x'))],
			['src/c.ts', file(...was.map((tag) => block(tag)))],
			['src/d.ts', file(block('x'), block('y'))],
		]);
		const changed = new Map([
			['src/a.ts', file(mod(block('x')), mod(block('y')))],
			['src/b.ts', file(mod(block('x')))],
			['src/c.ts', file(...order.map((tag) => mod(block(tag))))],
			['src/d.ts', file(block('x'), mod(block('y')))],
		]);
		assert.deepEqual(findSpread({ base, changed }), [], order.join(' before '));
	}
});

test('a codemod of one of two copies in a file passes', () => {
	const mod = (text) => text.replaceAll('const ', 'let ').replaceAll('compute(', 'calculate(');
	const base = new Map([
		['src/a.ts', file(block('x'))],
		['src/b.ts', file(block('x'))],
		['src/c.ts', file(block('x'), block('x'))],
	]);
	const changed = new Map([
		['src/a.ts', file(mod(block('x')))],
		['src/b.ts', file(mod(block('x')))],
		['src/c.ts', file(mod(block('x')), block('x'))],
	]);
	assert.deepEqual(findSpread({ base, changed }), []);
});

test('lines keep or replace the old line they align with; the rest are inserted', () => {
	const lineOrigins = (...args) => cloneSpread.alignLines(...args).origins;
	assert.deepEqual(lineOrigins(['a', 'b', 'c'], ['a', 'b', 'c']), [0, 1, 2]);
	assert.deepEqual(lineOrigins(['a', 'b', 'c'], ['a', 'x', 'b', 'c']), [0, -1, 1, 2]);
	assert.deepEqual(lineOrigins(['a', 'b', 'c'], ['a', 'x', 'y', 'c']), [0, 1, -1, 2]);
	assert.deepEqual(lineOrigins(['a', 'b', 'c', 'd'], ['a', 'q', 'b', 'd']), [0, -1, 1, 3]);
	assert.deepEqual(lineOrigins([], ['a', 'b']), [-1, -1]);
	assert.deepEqual(lineOrigins(['a', 'b', 'c'], ['c', 'a', 'b']), [-1, 0, 1]);
	// Past the edit limit the middle is one changed run, paired in order.
	assert.deepEqual(lineOrigins(['a', 'b', 'q'], ['b', 'a', 'c', 'q'], 1), [0, 1, -1, 2]);
	// A small change in a long file is found wherever it is.
	const long = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
	const changed = [...long];
	changed[10] = 'edited';
	changed[4990] = 'edited too';
	const origins = lineOrigins(long, changed);
	assert.ok(origins.every((origin, i) => origin === i));
});

test('an edited copy does not license new text replacing the lines beside it', () => {
	const before = block('x');
	const names = ['a', 'b', 'c'];
	const base = new Map(
		names.map((name) => [`src/${name}.ts`, `${before}\n${block(`own${name}`, 15)}\n`])
	);
	// The copy's last line is trimmed and the file's own code after it becomes a new copy.
	const trimmed = before.split('\n').slice(0, 11).join('\n');
	const changed = new Map(
		names.map((name) => [`src/${name}.ts`, `${trimmed}\n${block('q', 15)}\n`])
	);
	const paths = new Set(findSpread({ base, changed }).map(({ path }) => path));
	assert.deepEqual([...paths].sort(), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
});

test('a file keeping its copy cannot pass a new one off as its edit', () => {
	// q is x's last six lines and four more: a and b hold it; c keeps x and appends q's last four
	// lines, which share half their window with x's own windows that c still holds.
	const x = block('x').split('\n');
	const tail = block('tail', 4).split('\n');
	const q = [...x.slice(6), ...tail].join('\n');
	const base = new Map([
		['src/a.ts', file(q)],
		['src/b.ts', file(q)],
		['src/c.ts', `${block('x')}\n`],
	]);
	const changed = new Map([['src/c.ts', `${block('x')}\n${tail.join('\n')}\n`]]);
	assert.deepEqual(
		findSpread({ base, changed }).map(({ path }) => path),
		['src/c.ts']
	);
});

test('in a long file, an edit to every copy passes and a copy inserted far from it spreads', () => {
	const names = ['a', 'b', 'c'];
	const filler = (name) => block(`fill${name}`, 2000);
	const before = block('x');
	const edited = before.replace("compute(3, 'x')", "compute(3, 'edited')");
	const at = (text) => new Map(names.map((name) => [`src/${name}.ts`, text(name)]));
	const base = at((name) => `${filler(name)}\n${before}\n`);
	assert.deepEqual(findSpread({ base, changed: at((name) => `${filler(name)}\n${edited}\n`) }), []);
	const inserted = at((name) => `${block('q')}\n${filler(name)}\n${edited}\n`);
	assert.equal(new Set(findSpread({ base, changed: inserted }).map(({ path }) => path)).size, 3);
});

test('edits to every copy pass when each file has its own code around it', () => {
	const names = ['a', 'b', 'c'];
	const lines = block('x').split('\n');
	const around = (name, copy) =>
		`${block(`head${name}`, 4)}\n${copy.join('\n')}\n${block(`tail${name}`, 4)}\n`;
	const at = (copy) => new Map(names.map((name) => [`src/${name}.ts`, around(name, copy)]));
	const inserted = [...lines.slice(0, 6), 'const inserted = true;', ...lines.slice(6)];
	const removed = [...lines.slice(0, 6), ...lines.slice(7)];
	for (const [label, copy] of [
		['a line inserted', inserted],
		['a line removed', removed],
	]) {
		assert.deepEqual(findSpread({ base: at(lines), changed: at(copy) }), [], `${label} at once`);
		// One file at a time: a and b already carry the edit.
		const rollout = new Map([
			['src/a.ts', around('a', copy)],
			['src/b.ts', around('b', copy)],
			['src/c.ts', around('c', lines)],
		]);
		const last = new Map([['src/c.ts', around('c', copy)]]);
		assert.deepEqual(findSpread({ base: rollout, changed: last }), [], `${label}, last file`);
	}
	// A line put before the copy, on the last file of a rollout.
	const prepended = ['const first = true;', ...lines];
	const rollout = new Map([
		['src/a.ts', around('a', prepended)],
		['src/b.ts', around('b', prepended)],
		['src/c.ts', around('c', lines)],
	]);
	assert.deepEqual(
		findSpread({ base: rollout, changed: new Map([['src/c.ts', around('c', prepended)]]) }),
		[]
	);
});

test('growth woven through every copy adds up across its windows and spreads', () => {
	const names = ['a', 'b', 'c'];
	const around = (name, copy) =>
		`${block(`head${name}`, 4)}\n${copy.join('\n')}\n${block(`tail${name}`, 4)}\n`;
	const at = (copy) => new Map(names.map((name) => [`src/${name}.ts`, around(name, copy)]));
	const lines = block('x', 30).split('\n');
	// Four new lines after every six of the copy's.
	const woven = lines.flatMap((line, i) =>
		i % 6 === 5 ? [line, ...block(`grown${i}`, 4).split('\n')] : [line]
	);
	const findings = findSpread({ base: at(lines), changed: at(woven) });
	assert.deepEqual([...new Set(findings.map(({ path }) => path))].sort(), [
		'src/a.ts',
		'src/b.ts',
		'src/c.ts',
	]);
});

test('a near-copy pasted beside the copy it imitates spreads', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	// Into all three: a new copy group, while the old one stays.
	const everywhere = findSpread({
		base,
		changed: files(['a', 'b', 'c'], file(block('x'), nearCopy('x'))),
	});
	assert.equal(everywhere.length, 3);
	assert.ok(everywhere.every((finding) => finding.before === 0));
	// From two files into a third, which keeps its copy of the original.
	const widened = findSpread({
		base: new Map([
			['src/a.ts', file(block('x'), nearCopy('x'))],
			['src/b.ts', file(block('x'), nearCopy('x'))],
			['src/c.ts', file(block('x'))],
		]),
		changed: new Map([['src/c.ts', file(block('x'), nearCopy('x'))]]),
	});
	assert.deepEqual(
		widened.map(({ path, before }) => [path, before]),
		[['src/c.ts', 2]]
	);
});

test('an unrelated new copy between files that already shared one still spreads', () => {
	const base = files(['a', 'b', 'c'], file(block('x')));
	const findings = findSpread({
		base,
		changed: files(['a', 'b', 'c'], file(block('x'), block('q'))),
	});
	assert.equal(findings.length, 3);
	assert.ok(findings.every((finding) => finding.before === 0));
});

test('adjacent windows with different holders are separate findings', () => {
	// c gains eleven lines: the first ten are a and b's, the last ten d and e's.
	const lines = block('s', 11).split('\n');
	const first = lines.slice(0, 10).join('\n');
	const last = lines.slice(1).join('\n');
	const base = new Map([
		['src/a.ts', file(first)],
		['src/b.ts', file(first)],
		['src/d.ts', file(last)],
		['src/e.ts', file(last)],
	]);
	const findings = findSpread({ base, changed: new Map([['src/c.ts', file(lines.join('\n'))]]) });
	assert.deepEqual(
		findings.map(({ files }) => files),
		[
			['src/a.ts', 'src/b.ts', 'src/c.ts'],
			['src/c.ts', 'src/d.ts', 'src/e.ts'],
		]
	);
});

test('windows and their similarity follow the sweep: ten comparable lines, half shared', () => {
	assert.equal(windowsOf(block('x')).length, 3);
	assert.equal(windowsOf('short\nfile\n').length, 0);
	const [first] = windowsOf(block('x'));
	assert.equal(similarWindows(first.key, first.key), true);
	assert.equal(similarWindows(first.key, windowsOf(nearCopy('x'))[0].key), true);
	assert.equal(similarWindows(first.key, windowsOf(block('y'))[0].key), false);
});

test('a register entry accepts its own copy among its files, and goes stale with it', () => {
	const contents = new Map([
		['src/a.ts', file(block('x'), block('z'))],
		['src/b.ts', file(block('x'), block('z'))],
		['src/c.ts', file(block('x'), block('z'))],
		['src/d.ts', file(block('y'))],
	]);
	const read = (paths) => new Map(paths.map((path) => [path, contents.get(path)]));
	const x = copyId(windowsOf(block('x'))[0].key);
	const entry = { copy: x, files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], reason: 'r', issue: '#1' };
	const { entries, problems } = checkRegister({ accepted: [entry] }, read);
	assert.deepEqual(problems, []);
	const finding = { copies: [x], files: ['src/a.ts', 'src/c.ts', 'src/b.ts'] };
	assert.equal(isAccepted(finding, entries), true);
	assert.equal(
		isAccepted({ ...finding, files: ['src/a.ts', 'src/b.ts', 'src/d.ts'] }, entries),
		false
	);
	// Another copy among the same files is not this entry's.
	const q = copyId(windowsOf(block('q'))[0].key);
	assert.equal(isAccepted({ ...finding, copies: [q] }, entries), false);

	const problemsOf = (accepted) => checkRegister({ accepted }, read).problems.join('\n');
	assert.match(problemsOf([{ ...entry, copy: 'xyz' }]), /"copy"/);
	assert.match(problemsOf([{ ...entry, files: ['src/a.ts', 'src/b.ts'] }]), /3 or more distinct/);
	assert.match(problemsOf([{ ...entry, files: [] }]), /3 or more distinct/);
	assert.match(
		problemsOf([{ ...entry, files: ['src/a.ts', 'src/b.ts', 7] }]),
		/3 or more distinct/
	);
	assert.match(problemsOf([{ ...entry, reason: ' ' }]), /"reason"/);
	assert.match(problemsOf([{ ...entry, issue: '1' }]), /"issue"/);
	assert.match(
		problemsOf([{ ...entry, files: ['src/a.ts', 'src/b.ts', 'src/gone.ts'] }]),
		/stale.*gone/
	);
	// a, b and c still share z, but not the copy the entry names once it leaves c.
	contents.set('src/c.ts', file(block('z')));
	assert.match(problemsOf([entry]), /stale, copy [0-9a-f]{12} is no longer in src\/c\.ts/);
	assert.match(checkRegister({}, read).problems.join(), /no "accepted" list/);
});

function cleanEnv(extra = {}) {
	return {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
		AFD_BASE: '',
		...extra,
	};
}

function repo(t, { commit = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'clone-spread-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync('git', args, { cwd: root, env: cleanEnv(), stdio: 'pipe', encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 'test@example.invalid');
	git('config', 'user.name', 'test');
	git('config', 'commit.gpgsign', 'false');
	const write = (path, text) => {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	write('scripts/policy/clone-spread.json', '{"accepted": []}\n');
	write('src/a.ts', file(block('x')));
	write('src/b.ts', file(block('x')));
	write('src/c.ts', file(block('y')));
	if (commit) {
		git('add', '.');
		git('commit', '-q', '-m', 'base');
	}
	const check = (args, env = {}) =>
		spawnSync(process.execPath, [script, '--root', root, ...args], {
			cwd: root,
			env: cleanEnv(env),
			encoding: 'utf8',
		});
	return { root, git, write, check };
}

test('the command fails a staged spread, passes once it is gone, and checks ranges', (t) => {
	const { git, write, check } = repo(t);
	assert.equal(check(['--staged']).status, 0, 'control: nothing staged');

	write('src/c.ts', file(block('y'), block('x')));
	git('add', 'src/c.ts');
	const spread = check(['--staged']);
	assert.equal(spread.status, 1, spread.stderr);
	assert.match(spread.stderr, /src\/c\.ts:\d+-\d+: copy [0-9a-f]{12} is now in 3 files \(was 2\)/);
	assert.match(spread.stderr, /src\/a\.ts/);

	git('commit', '-q', '-m', 'spread');
	const range = check(['--base', 'HEAD~1', '--head', 'HEAD']);
	assert.equal(range.status, 1, range.stderr);

	write('src/c.ts', file(block('y')));
	git('add', 'src/c.ts');
	assert.equal(check(['--staged']).status, 0, 'the copy is gone again');
});

test('a branch is checked against its merge base: AFD_BASE when set, else main', (t) => {
	const { git, write, check } = repo(t);
	git('switch', '-q', '-c', 'feature');
	write('src/c.ts', file(block('y'), block('x')));
	git('add', '.');
	git('commit', '-q', '-m', 'spread');
	const main = check([]);
	assert.equal(main.status, 1, main.stderr);
	assert.equal(check([], { AFD_BASE: 'main' }).status, 1);
	assert.equal(check([], { AFD_BASE: '0'.repeat(40) }).status, 1, 'a zero AFD_BASE means unset');
	// Against HEAD itself the branch changes nothing.
	assert.equal(check([], { AFD_BASE: 'HEAD' }).status, 0);
	const unreadable = check([], { AFD_BASE: 'deadbeef'.repeat(5) });
	assert.equal(unreadable.status, 2, unreadable.stderr);
	assert.match(unreadable.stderr, /AFD_BASE/);

	// Pre-push checks the commits, not the working tree: undoing the copy uncommitted hides nothing.
	write('src/c.ts', file(block('y')));
	assert.equal(check([]).status, 0);
	const pushed = check(['--head', 'HEAD']);
	assert.equal(pushed.status, 1, pushed.stderr);
});

test("--head is checked against its own merge base, not HEAD's", (t) => {
	const { git, write, check } = repo(t);
	git('switch', '-q', '-c', 'feature');
	write('src/d.ts', file(block('x')));
	git('add', '.');
	git('commit', '-q', '-m', 'spread on the branch');
	// main moves on with the copy in c: against main's tip, d would only stand in for c.
	git('switch', '-q', 'main');
	write('src/c.ts', file(block('y'), block('x')));
	git('add', '.');
	git('commit', '-q', '-m', 'spread on main');
	const branch = check(['--head', 'feature']);
	assert.equal(branch.status, 1, branch.stderr);
	assert.match(branch.stderr, /src\/d\.ts/);
});

test('git renames and edits to every copy pass; a file gaining the copy beside a touched holder fails', (t) => {
	const { git, write, check } = repo(t);
	write('src/c.ts', file(block('y'), block('x')));
	git('add', '.');
	git('commit', '-q', '-m', 'three copies');
	const edited = block('x').replace("compute(3, 'x')", "compute(3, 'renamed')");
	git('mv', 'src/c.ts', 'src/moved.ts');
	write('src/a.ts', file(edited));
	write('src/b.ts', file(edited));
	write('src/moved.ts', file(block('y'), edited));
	git('add', '.');
	const renamed = check(['--staged']);
	assert.equal(renamed.status, 0, renamed.stderr);
	git('commit', '-q', '-m', 'rename and edit');

	write('src/a.ts', file(edited, 'export const touched = 1;'));
	write('src/d.ts', file(edited));
	git('add', '.');
	const widened = check(['--staged']);
	assert.equal(widened.status, 1, widened.stderr);
	assert.match(widened.stderr, /src\/d\.ts:.*now in 4 files \(was 3\)/);
	assert.doesNotMatch(widened.stderr, /^src\/a\.ts:/mu);
});

test('the register is read on the side checked, and an accepted copy goes stale with its copy', (t) => {
	const { git, write, check } = repo(t);
	write('src/c.ts', file(block('y'), block('x')));
	git('add', 'src/c.ts');
	const [finding] = JSON.parse(check(['--staged', '--json']).stdout).findings;
	const entry = { copy: finding.copies[0], files: finding.files, reason: 'r', issue: '#1' };
	// Written but not staged: the commit would not carry it.
	write('scripts/policy/clone-spread.json', JSON.stringify({ accepted: [entry] }));
	assert.equal(check(['--staged']).status, 1);
	git('add', '.');
	const accepted = check(['--staged']);
	assert.equal(accepted.status, 0, accepted.stderr);
	assert.match(accepted.stdout, /1 accepted/);

	write('src/c.ts', file(block('y')));
	git('add', '.');
	const stale = check(['--staged']);
	assert.equal(stale.status, 1);
	assert.match(stale.stderr, /accepted\[0\]: stale, copy [0-9a-f]{12} is no longer in src\/c\.ts/);

	git('rm', '-q', '-f', 'scripts/policy/clone-spread.json');
	const missing = check(['--staged']);
	assert.equal(missing.status, 2);
	assert.match(missing.stderr, /no register/);
});

test('a first commit is checked against nothing', (t) => {
	const { git, write, check } = repo(t, { commit: false });
	write('src/c.ts', file(block('x')));
	git('add', '.');
	const first = check(['--staged']);
	assert.equal(first.status, 1, first.stderr);
	assert.match(first.stderr, /now in 3 files \(was 0\)/);
});

test('a merge is checked against the branch it brings in, not blamed for its copies', (t) => {
	const { root, git, write, check } = repo(t);
	git('switch', '-q', '-c', 'older');
	write('src/a.ts', file(block('x'), 'export const ours = 1;'));
	git('commit', '-q', '-am', 'ours');
	git('switch', '-q', 'main');
	write('src/a.ts', file(block('x'), 'export const theirs = 1;'));
	write('src/c.ts', file(block('y'), block('x')));
	git('add', '.');
	git('commit', '-q', '-m', 'main spreads');
	git('switch', '-q', 'older');
	const merging = spawnSync('git', ['merge', '-q', 'main'], { cwd: root, env: cleanEnv() });
	assert.notEqual(merging.status, 0, 'the merge stops on the conflict in a.ts');
	write('src/a.ts', file(block('x'), 'export const both = 1;'));
	git('add', '.');
	const merge = check(['--staged']);
	assert.equal(merge.status, 0, merge.stderr);
});

test('a range with no measured source before it cannot pass by measuring nothing', (t) => {
	const { git, write, check } = repo(t);
	write('botcore.toml', '[sweep]\nextensions = [".absent"]\n');
	write('src/x.nothing', 'one\n');
	git('add', '.');
	git('commit', '-q', '-m', 'unmeasured');
	write('src/y.nothing', 'two\n');
	git('add', '.');
	git('commit', '-q', '-m', 'more');
	const result = check(['--base', 'HEAD~1', '--head', 'HEAD']);
	assert.equal(result.status, 2, result.stderr);
	assert.match(result.stderr, /measured no source files/);
});
