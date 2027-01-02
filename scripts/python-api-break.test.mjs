import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { python3 } from './release/exec-tool.mjs';

const script = resolve('scripts/python-api-break.py');
// The command python.yml runs: griffe from python/'s locked `api-break` group, which `uv sync`
// installs, so it runs offline after an install (#4351). A fixture test below runs it when uv is
// installed.
const GRIFFE = [
	'uv',
	'run',
	'--project',
	resolve('python'),
	'--frozen',
	'--only-group',
	'api-break',
	'griffe',
];
const hasUv = spawnSync('uv', ['--version'], { encoding: 'utf8' }).status === 0;
/** Honor AFD_REQUIRE_TOOLS=1 (ci.yml) so a missing uv fails rather than silently skips (#3260). */
const required = process.env.AFD_REQUIRE_TOOLS === '1';

const REMOVED = 'python/src/afd/api.py:0: bar: Public object was removed\n';
const BREAKING = '---\n"afd-python": minor\n---\n\n### Breaking changes\n\n- `bar` is gone.\n';
const ADDED_ONLY = '---\n"afd-python": minor\n---\n\n### Added\n\n- `baz`.\n';

function git(dir, ...args) {
	execFileSync('git', args, {
		cwd: dir,
		stdio: 'pipe',
		env: {
			...process.env,
			GIT_DIR: undefined,
			GIT_WORK_TREE: undefined,
			GIT_INDEX_FILE: undefined,
			GIT_CONFIG_NOSYSTEM: '1',
		},
	});
}

/** A repository with python/ and .changeset/, tagged at each version in `tags`. */
function fixture({ tags = ['python-v0.1.0'], version = '0.1.0', source, changelog = '' } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-api-break-'));
	mkdirSync(join(dir, 'python/src/afd'), { recursive: true });
	mkdirSync(join(dir, '.changeset'));
	writeFileSync(
		join(dir, '.changeset/README.md'),
		'# Changesets\n\n### Breaking changes\n\n- no\n'
	);
	writeFileSync(
		join(dir, 'python/pyproject.toml'),
		`[project]\nname = "afd"\nversion = "${version}"\n`
	);
	writeFileSync(join(dir, 'python/CHANGELOG.md'), `# Changelog\n\n${changelog}`);
	writeFileSync(
		join(dir, 'python/src/afd/__init__.py'),
		source ?? 'from afd.api import bar, foo\n\n__all__ = ["bar", "foo"]\n'
	);
	writeFileSync(
		join(dir, 'python/src/afd/api.py'),
		'def foo() -> int:\n    return 1\n\n\ndef bar() -> int:\n    return 2\n'
	);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'add', '.');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
	for (const tag of tags) git(dir, 'tag', tag);
	return dir;
}

/** A griffe stand-in that prints `stderr` and exits `status`, recording its arguments. */
function fakeGriffe(dir, { stderr = '', status = 0 } = {}) {
	const fake = join(dir, 'fake_griffe.py');
	writeFileSync(
		fake,
		[
			'import json, sys',
			`open(${JSON.stringify(join(dir, 'args.json'))}, "w").write(json.dumps(sys.argv[1:]))`,
			`sys.stderr.write(${JSON.stringify(stderr)})`,
			`sys.exit(${status})`,
		].join('\n')
	);
	const { file, args } = python3();
	return [file, ...args, fake];
}

function run(dir, griffe) {
	const { file, args } = python3();
	const result = spawnSync(file, [...args, script, '--root', dir, '--', ...griffe], {
		encoding: 'utf8',
	});
	return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function withFixture(options, body) {
	const dir = fixture(options);
	try {
		return body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('a removed public name without a Breaking changes entry fails, naming it', () =>
	withFixture({}, (dir) => {
		writeFileSync(join(dir, '.changeset/added-python.md'), ADDED_ONLY);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(
			result.out,
			/no pending afd-python fragment bumping minor or major has a ### Breaking changes entry/
		);
		assert.match(result.out, /Changed: bar \(python\/src\/afd\/api\.py\)/);
		assert.match(result.out, /in \.changeset\/added-python\.md/);
	}));

test('the same removal with a Breaking changes entry passes', () =>
	withFixture({}, (dir) => {
		writeFileSync(join(dir, '.changeset/drop-bar-python.md'), BREAKING);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
		assert.match(
			result.out,
			/Recorded under ### Breaking changes in: \.changeset\/drop-bar-python\.md/
		);
	}));

test('an empty Breaking changes section, or one in another track, does not count', () =>
	withFixture({}, (dir) => {
		writeFileSync(
			join(dir, '.changeset/empty-python.md'),
			'---\n"afd-python": minor\n---\n\n### Breaking changes\n\n### Added\n\n- x\n'
		);
		writeFileSync(join(dir, '.changeset/rust.md'), BREAKING.replace('"afd-python"', '"afd-rust"'));
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /Changed: bar/);
	}));

test('no breakage passes without any fragment, against the newest tag by version', () =>
	withFixture({ tags: ['python-v0.9.0', 'python-v0.14.0', 'python-v0.10.0'] }, (dir) => {
		const result = run(dir, fakeGriffe(dir));
		assert.equal(result.status, 0, result.out);
		assert.match(result.out, /No breaking change to the afd API since python-v0\.14\.0/);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')), [
			'check',
			'afd',
			'--search',
			'python/src',
			'--against',
			'python-v0.14.0',
			'--format',
			'oneline',
			'--no-color',
			'--no-inspection',
		]);
	}));

test('a heading written as the release tooling accepts it counts', () =>
	withFixture({}, (dir) => {
		writeFileSync(
			join(dir, '.changeset/drop-bar-python.md'),
			BREAKING.replace('### Breaking changes', '###  Breaking Changes')
		);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
	}));

test('a change to a private name only is not a break; a public one beside it is', () => {
	const privateOnly =
		'python/src/afd/core.py:0: Context.__init__(_signal): Positional parameter was moved\n' +
		'python/src/afd/core.py:0: _helper: Public object was removed\n';
	withFixture({}, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: privateOnly, status: 1 }));
		assert.equal(result.status, 0, result.out);
		assert.match(result.out, /Not counted, private: Context\.__init__\(_signal\), _helper/);
	});
	withFixture({}, (dir) => {
		const mixed = `${privateOnly}python/src/afd/core.py:0: Context.__init__(signal): Parameter was removed\n`;
		const result = run(dir, fakeGriffe(dir, { stderr: mixed, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(
			result.out,
			/Changed: Context\.__init__\(signal\) \(python\/src\/afd\/core\.py\)$/m
		);
	});
});

test('a private parameter added as required is a break', () =>
	withFixture({}, (dir) => {
		const added = 'python/src/afd/api.py:5: foo(_b): Parameter was added as required\n';
		const result = run(dir, fakeGriffe(dir, { stderr: added, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /Changed: foo\(_b\)/);
	}));

test('an indented Breaking changes heading does not count', () =>
	withFixture({}, (dir) => {
		writeFileSync(
			join(dir, '.changeset/drop-bar-python.md'),
			BREAKING.replace('### Breaking changes', '   ### Breaking changes')
		);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	}));

test('griffe exiting 0 while printing breakages fails closed', () =>
	withFixture({}, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 0 }));
		assert.equal(result.status, 2, result.out);
		assert.match(result.out, /griffe exited 0 but printed breakage lines/);
	}));

test('no python-v tag fails closed', () =>
	withFixture({ tags: ['v1.0.0', 'python-v1.0'] }, (dir) => {
		const result = run(dir, fakeGriffe(dir));
		assert.equal(result.status, 2, result.out);
		assert.match(result.out, /no python-v\* tag to compare against/);
	}));

test('a griffe failure that reports no breakage fails closed', () =>
	withFixture({}, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: 'fatal: bad revision\n', status: 1 }));
		assert.equal(result.status, 2, result.out);
		assert.match(result.out, /griffe exited 1 without reporting a breakage/);
	}));

test('a staged, untagged version counts its changelog Breaking changes section', () => {
	const staged = '## [0.2.0] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ version: '0.2.0', changelog: staged }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
		assert.match(result.out, /for 0\.2\.0 in python\/CHANGELOG\.md/);
	});
	// The tagged version's own section is history, not a record of this change.
	const released = '## [0.1.0] - 2026-12-01\n\n### Breaking changes\n\n- old\n';
	withFixture({ changelog: released }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	});
	// A staged section without one does not borrow the released section's below it.
	const addedAbove = `## [0.2.0] - 2026-12-04\n\n### Added\n\n- baz\n\n${released}`;
	withFixture({ version: '0.2.0', changelog: addedAbove }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	});
});

test('a staged release rejects a breaking change on a patch or post-1.0 minor bump (#6785)', () => {
	const patchZero = '## [0.1.1] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v0.1.0'], version: '0.1.1', changelog: patchZero }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	});
	const minorOne = '## [1.1.0] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v1.0.0'], version: '1.1.0', changelog: minorOne }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	});
	const patchOne = '## [1.0.1] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v1.0.0'], version: '1.0.1', changelog: patchOne }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
	});
	// Breaking semver boundaries still pass: 0.x -> 1.0.0 and 1.x -> 2.0.0.
	const toOne = '## [1.0.0] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v0.9.0'], version: '1.0.0', changelog: toOne }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
	});
	const toTwo = '## [2.0.0] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v1.0.0'], version: '2.0.0', changelog: toTwo }, (dir) => {
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
	});
});

test('a pending breaking fragment does not excuse a staged non-breaking release with Breaking changes (#6785)', () => {
	const patchZero = '## [0.1.1] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v0.1.0'], version: '0.1.1', changelog: patchZero }, (dir) => {
		writeFileSync(join(dir, '.changeset/unrelated-python.md'), BREAKING);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /not a breaking semver bump/);
	});
	const minorOne = '## [1.1.0] - 2026-12-04\n\n### Breaking changes\n\n- `bar` is gone.\n';
	withFixture({ tags: ['python-v1.0.0'], version: '1.1.0', changelog: minorOne }, (dir) => {
		writeFileSync(join(dir, '.changeset/unrelated-python.md'), BREAKING.replace('minor', 'major'));
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /not a breaking semver bump/);
	});
	// A valid non-breaking staged release (no Breaking changes in CHANGELOG) still accepts a new pending breaking fragment.
	const minorAdded = '## [1.1.0] - 2026-12-04\n\n### Added\n\n- `baz`.\n';
	withFixture({ tags: ['python-v1.0.0'], version: '1.1.0', changelog: minorAdded }, (dir) => {
		writeFileSync(join(dir, '.changeset/new-break-python.md'), BREAKING.replace('minor', 'major'));
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 0, result.out);
	});
});

test('a Breaking changes heading inside fenced code does not count', () =>
	withFixture({}, (dir) => {
		writeFileSync(
			join(dir, '.changeset/fenced-python.md'),
			`${ADDED_ONLY}\n\`\`\`markdown\n### Breaking changes\n\n- quoted\n\`\`\`\n`
		);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /Changed: bar/);
	}));

test('a patch fragment does not record a breaking change; from 1.0 a minor does not either', () => {
	withFixture({}, (dir) => {
		writeFileSync(join(dir, '.changeset/drop-bar-python.md'), BREAKING.replace('minor', 'patch'));
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		assert.match(result.out, /fragment bumping minor or major has a ### Breaking changes entry/);
	});
	withFixture({ tags: ['python-v1.0.0'], version: '1.0.0' }, (dir) => {
		writeFileSync(join(dir, '.changeset/drop-bar-python.md'), BREAKING);
		const result = run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 }));
		assert.equal(result.status, 1, result.out);
		writeFileSync(join(dir, '.changeset/drop-bar-python.md'), BREAKING.replace('minor', 'major'));
		assert.equal(run(dir, fakeGriffe(dir, { stderr: REMOVED, status: 1 })).status, 0);
	});
});

test('--against a ref that is not a release tag fails naming the change, not crashing', () =>
	withFixture({}, (dir) => {
		const { file, args } = python3();
		const griffe = fakeGriffe(dir, { stderr: REMOVED, status: 1 });
		const result = spawnSync(
			file,
			[...args, script, '--root', dir, '--against', 'HEAD', '--', ...griffe],
			{ encoding: 'utf8' }
		);
		assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
		assert.match(result.stdout, /since HEAD and no pending afd-python fragment.*Changed: bar/);
	}));

test(
	'real griffe: removing a public name fails without the entry and passes with it',
	{
		skip: !hasUv && !required && 'uv is not installed',
	},
	() =>
		withFixture({}, (dir) => {
			assert.ok(hasUv, 'uv is missing, and AFD_REQUIRE_TOOLS asks for it (ci.yml installs uv)');
			writeFileSync(
				join(dir, 'python/src/afd/__init__.py'),
				'from afd.api import foo\n\n__all__ = ["foo"]\n'
			);
			writeFileSync(join(dir, 'python/src/afd/api.py'), 'def foo() -> int:\n    return 1\n');
			const failed = run(dir, GRIFFE);
			assert.equal(failed.status, 1, failed.out);
			assert.match(failed.out, /Changed: .*\bbar\b/);
			writeFileSync(join(dir, '.changeset/drop-bar-python.md'), BREAKING);
			const passed = run(dir, GRIFFE);
			assert.equal(passed.status, 0, passed.out);
			assert.match(passed.out, /bar: Public object was removed/);
		})
);
