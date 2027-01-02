import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadInventory } from './release/control.mjs';
import { pendingMajorRanges } from './release/major-ranges.mjs';

/** Fixture folders, removed once this file's tests finish so none outlives the run. */
const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-versions.mjs');

const parityDoc = (version, contract) =>
	[
		'| Field | Value |',
		'|---|---|',
		'| Updated | 2026-09-27 |',
		'',
		'| | TypeScript | Python | Rust | C++ |',
		'|---|---|---|---|---|',
		'| Package | 9 packages | `afd` | `afd` crate | `afd-cpp` |',
		version,
		contract,
		'',
	].join('\n');

const readme = (rustBadge, cppContract, skillPin = '2.0.0') =>
	[
		`[![Rust](https://img.shields.io/badge/Rust-${rustBadge}+-DEA584.svg)](#)`,
		'',
		`- \`npx degit "lushly-dev/afd/.claude/skills/afd#@lushly-dev/afd-core@${skillPin}" .claude/skills/afd\``,
		'',
		'| Implementation | Package | Latest release | Status | Contract |',
		'|---|---|---|---|---|',
		'| TypeScript | core | npm badge | Beta | [1.0-rc](./spec/CHANGELOG.md) |',
		'| Python | `afd` | PyPI badge | Beta | [1.0-rc](./spec/CHANGELOG.md) |',
		'| Rust | `afd` crate | Not on crates.io yet | Preview | [1.0-rc](./spec/CHANGELOG.md) |',
		`| C++ | \`afd-cpp\` | tag badge | Preview | [${cppContract}](./spec/CHANGELOG.md) |`,
		'',
	].join('\n');

const VERSION_ROW = '| Version | 2.0.0 | 0.8.0 | 0.1.0 | 0.1.0, release candidate |';
const CONTRACT_ROW = '| Contract | 1.0-rc | 1.0-rc (`afd.CONTRACT_VERSION`) | 1.0-rc | 1.0-rc |';

/** A repository whose versions all agree, with `overrides` replacing whole files. */
function fixture(overrides = {}) {
	const files = {
		'scripts/release/inventory.json': JSON.stringify({
			schemaVersion: 1,
			units: [
				{
					id: 'afd-npm',
					family: 'afd',
					fixed: true,
					protocol: 'npm-changesets',
					sourceRevision: 'fixture',
					authority: 'fixture',
					state: 'admitted',
					routes: ['npm-main'],
					gates: ['fixture'],
					distributions: [
						{
							name: '@lushly-dev/afd-core',
							registry: 'npm',
							manifest: 'packages/core/package.json',
							format: 'npm',
						},
						{
							name: '@lushly-dev/afd-server',
							registry: 'npm',
							manifest: 'packages/server/package.json',
							format: 'npm',
						},
					],
				},
			],
		}),
		'packages/core/package.json': '{ "name": "@lushly-dev/afd-core", "version": "2.0.0" }',
		'packages/server/package.json': '{ "name": "@lushly-dev/afd-server", "version": "2.0.0" }',
		'packages/demo/package.json': '{ "name": "demo", "version": "0.0.1", "private": true }',
		'packages/core/src/contract.ts': "export const AFD_CONTRACT_VERSION = '1.0-rc';\n",
		'python/pyproject.toml':
			'[project]\nname = "afd"\nversion = "0.8.0"\n\n[tool.x]\nversion = "9.9.9"\n',
		'python/src/afd/__init__.py': '__version__ = "0.8.0"\n',
		'python/src/afd/core/contract.py': 'CONTRACT_VERSION: str = "1.0-rc"\n',
		'packages/rust/Cargo.toml':
			'[package]\nname = "afd"\nversion = "0.1.0"\nrust-version = "1.82"\n\n' +
			'[dependencies]\nserde = { version = "1.0" }\n',
		'packages/rust/src/lib.rs':
			'pub const VERSION: &str = env!("CARGO_PKG_VERSION");\n' +
			'pub const CONTRACT_VERSION: &str = "1.0-rc";\n',
		'packages/cpp/CMakeLists.txt':
			'project(\n    afd\n    VERSION 0.1.0\n    DESCRIPTION "AFD (core)"\n    LANGUAGES CXX)\n',
		'packages/cpp/cmake/version.hpp.in':
			'namespace afd {\ninline constexpr std::string_view contract_version = "1.0-rc";\n}\n',
		'spec/VERSION': '1.0-rc\n',
		'docs/language-parity.md': parityDoc(VERSION_ROW, CONTRACT_ROW),
		'README.md': readme('1.82', '1.0-rc'),
		...overrides,
	};
	const root = tempDir('afd-versions-');
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	return root;
}

function run(root, ...args) {
	return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
}

test('agreeing versions pass, ignoring private packages and other TOML sections', () => {
	const result = run(fixture());
	assert.equal(result.status, 0, result.stderr);
	assert.match(
		result.stdout,
		/TypeScript 2\.0\.0, Python 0\.8\.0, Rust 0\.1\.0, C\+\+ 0\.1\.0; AFD contract 1\.0-rc/
	);
});

test('a stale Version row in docs/language-parity.md fails', () => {
	const row = '| Version | 2.0.0 | 0.7.0 | 0.1.0 | 0.1.0 |';
	const result = run(fixture({ 'docs/language-parity.md': parityDoc(row, CONTRACT_ROW) }));
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/Version row of docs\/language-parity\.md shows Python 0\.7\.0, but it is 0\.8\.0/
	);
	assert.match(result.stderr, /1 version problem/);
});

test('a missing Contract row in docs/language-parity.md fails', () => {
	const result = run(fixture({ 'docs/language-parity.md': parityDoc(VERSION_ROW, '') }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /docs\/language-parity\.md has no Contract row/);
});

test('pyproject.toml and __version__ must agree', () => {
	const result = run(fixture({ 'python/src/afd/__init__.py': "__version__ = '0.9.0'\n" }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /pyproject\.toml has version 0\.8\.0, but .* __version__ 0\.9\.0/);
});

test('every contract constant must equal spec/VERSION', () => {
	const result = run(
		fixture({
			'packages/rust/src/lib.rs': 'pub const CONTRACT_VERSION: &str = "1.0";\n',
			'packages/core/src/contract.ts': "// export const AFD_CONTRACT_VERSION = '1.0-rc';\n",
		})
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /lib\.rs declares contract 1\.0, but spec\/VERSION is 1\.0-rc/);
	assert.match(result.stderr, /contract\.ts declares no TypeScript contract version/);
	// The documents disagree with the changed constant too.
	assert.match(
		result.stderr,
		/Contract row of docs\/language-parity\.md shows Rust 1\.0-rc, but it is 1\.0/
	);
});

test("README's Contract column and Rust badge are checked", () => {
	const result = run(fixture({ 'README.md': readme('1.70', '0.9') }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Contract column shows C\+\+ 0\.9, but it is 1\.0-rc/);
	assert.match(result.stderr, /Rust badge says 1\.70\+, but .* rust-version 1\.82/);
	assert.match(result.stderr, /2 version problem/);
});

test("a README skill pin behind the npm packages' version fails", () => {
	const result = run(fixture({ 'README.md': readme('1.82', '1.0-rc', '1.9.0') }));
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/README\.md line 3 pins a skill to @lushly-dev\/afd-core@1\.9\.0, but the npm packages are 2\.0\.0/
	);
	assert.match(result.stderr, /1 version problem/);
});

test('a README skill pin must name the whole release tag, and must be there', () => {
	const longer = run(fixture({ 'README.md': readme('1.82', '1.0-rc', '2.0.0+other') }));
	assert.equal(longer.status, 1);
	assert.match(
		longer.stderr,
		/pins a skill to @lushly-dev\/afd-core@2\.0\.0\+other, but the npm packages are 2\.0\.0/
	);

	const missing = readme('1.82', '1.0-rc').replace(
		/^- `npx degit.*$/m,
		'- Copy the skill by hand.'
	);
	const none = run(fixture({ 'README.md': missing }));
	assert.equal(none.status, 1);
	assert.match(none.stderr, /README\.md has no skill pin/);
});

test('the explicit AFD fixed group must share one version', () => {
	const server = '{ "name": "@lushly-dev/afd-server", "version": "2.0.1" }';
	const result = run(fixture({ 'packages/server/package.json': server }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /different versions: .*@lushly-dev\/afd-server@2\.0\.1/);
});

test('--write updates stale document cells from the manifests and constants', () => {
	const root = fixture({
		'packages/core/package.json': '{ "name": "@lushly-dev/afd-core", "version": "2.1.0" }',
		'packages/server/package.json': '{ "name": "@lushly-dev/afd-server", "version": "2.1.0" }',
		'packages/rust/Cargo.toml':
			'[package]\nname = "afd"\nversion = "0.2.0"\nrust-version = "1.85"\n',
		'README.md': readme('1.82', '0.9'),
	});
	const parityBefore = readFileSync(join(root, 'docs/language-parity.md'), 'utf8');
	assert.equal(run(root).status, 1);

	const result = run(root, '--write');
	assert.equal(result.status, 0, result.stderr);
	assert.match(
		result.stdout,
		/Updated the Version row of docs\/language-parity\.md: TypeScript 2\.0\.0 → 2\.1\.0/
	);
	assert.match(result.stdout, /Rust badge: 1\.82 → 1\.85/);
	assert.match(result.stdout, /skill pin \(line 3\): 2\.0\.0 → 2\.1\.0/);

	const parity = readFileSync(join(root, 'docs/language-parity.md'), 'utf8');
	assert.equal(
		parity,
		parityBefore.replace(
			VERSION_ROW,
			'| Version | 2.1.0 | 0.8.0 | 0.2.0 | 0.1.0, release candidate |'
		)
	);
	const readmeText = readFileSync(join(root, 'README.md'), 'utf8');
	assert.equal(readmeText, readme('1.85', '1.0-rc', '2.1.0'));

	// The rewritten documents pass the check, and a second --write changes nothing.
	assert.equal(run(root).status, 0);
	const again = run(root, '--write');
	assert.equal(again.status, 0);
	assert.doesNotMatch(again.stdout, /Updated/);
});

test('--write still fails on problems a document edit cannot fix', () => {
	const root = fixture({
		'python/src/afd/__init__.py': "__version__ = '0.9.0'\n",
		'docs/language-parity.md': parityDoc(
			'| Version | 2.0.0 | 0.7.0 | 0.1.0 | none |',
			CONTRACT_ROW
		),
	});
	const result = run(root, '--write');
	assert.equal(result.status, 1);
	assert.match(result.stderr, /__version__ 0\.9\.0/);
	// A cell with no version in it is reported, not guessed at.
	assert.match(result.stderr, /shows C\+\+ \(nothing\), but it is 0\.1\.0/);
	assert.match(result.stderr, /2 version problem/);
	// The cells it could fix were still written.
	assert.match(
		readFileSync(join(root, 'docs/language-parity.md'), 'utf8'),
		/\| Version \| 2\.0\.0 \| 0\.8\.0 \|/
	);
});

test('--write keeps CRLF line endings', () => {
	const doc = parityDoc('| Version | 1.9.0 | 0.8.0 | 0.1.0 | 0.1.0 |', CONTRACT_ROW).replaceAll(
		'\n',
		'\r\n'
	);
	const root = fixture({ 'docs/language-parity.md': doc });
	assert.equal(run(root, '--write').status, 0);
	assert.equal(
		readFileSync(join(root, 'docs/language-parity.md'), 'utf8'),
		doc.replace('| 1.9.0 |', '| 2.0.0 |')
	);
});

test('an independent same-namespace family keeps its own version', () => {
	const result = run(
		fixture({
			'packages/violet/package.json': JSON.stringify({
				name: '@lushly-dev/violet',
				version: '8.9.0',
			}),
		})
	);
	assert.equal(result.status, 0, result.stderr);
});

test('missing or renamed fixed group manifests fail closed', () => {
	const result = run(
		fixture({
			'packages/server/package.json': JSON.stringify({
				name: '@lushly-dev/renamed',
				version: '2.0.0',
			}),
		})
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Manifest identity changed/);
});

const MAJOR = '---\n"@lushly-dev/afd-core": major\n---\n\nBreak.\n';
const consumer = (range, field = 'dependencies') =>
	JSON.stringify({ name: 'consumer', private: true, [field]: { '@lushly-dev/afd-core': range } });

test('a pending major fails a range that admits the current major only (#3089)', () => {
	const result = run(
		fixture({
			'.changeset/break.md': MAJOR,
			'integrations/consumer/package.json': consumer('workspace:^1.5.0 || ^2.0.0'),
			'endpoints/peer/package.json': consumer('^2.0.0', 'peerDependencies'),
		})
	);
	assert.equal(result.status, 1, result.stdout);
	assert.match(
		result.stderr,
		/integrations\/consumer\/package\.json dependencies has @lushly-dev\/afd-core "workspace:\^1\.5\.0 \|\| \^2\.0\.0", which the pending afd-npm major 3\.0\.0 does not satisfy/
	);
	assert.match(result.stderr, /Widen it to "workspace:\^1\.5\.0 \|\| \^2\.0\.0 \|\| \^3\.0\.0"/);
	assert.match(result.stderr, /endpoints\/peer\/package\.json peerDependencies/);
	assert.match(result.stderr, /2 version problem/);
});

test('a pending major passes ranges the version step moves or that already admit it', () => {
	const result = run(
		fixture({
			'.changeset/break.md': MAJOR,
			'integrations/a/package.json': consumer('workspace:*'),
			'integrations/b/package.json': consumer('workspace:^'),
			'integrations/c/package.json': consumer('workspace:^2.0.0 || ^3.0.0'),
		})
	);
	assert.equal(result.status, 0, result.stderr);
});

test('without a pending major, a single-major range passes', () => {
	const result = run(
		fixture({
			'.changeset/fix.md': '---\n"@lushly-dev/afd-core": minor\n---\n\nAdd.\n',
			'integrations/consumer/package.json': consumer('workspace:^2.0.0'),
		})
	);
	assert.equal(result.status, 0, result.stderr);
});

test('a pending major checks the root manifest and skips the group manifests', () => {
	const result = run(
		fixture({
			'.changeset/break.md': MAJOR,
			'package.json': consumer('workspace:^2.0.0', 'devDependencies'),
			'packages/server/package.json': JSON.stringify({
				name: '@lushly-dev/afd-server',
				version: '2.0.0',
				dependencies: { '@lushly-dev/afd-core': 'workspace:^2.0.0' },
			}),
		})
	);
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /package\.json devDependencies has @lushly-dev\/afd-core/);
	assert.doesNotMatch(result.stderr, /packages\/server\/package\.json/);
	assert.match(result.stderr, /1 version problem/);
});

test('pendingMajorRanges throws with the manifest path on an unparseable consumer package.json (#6785)', () => {
	const badRoot = fixture({
		'.changeset/break.md': MAJOR,
		'integrations/broken/package.json': '{ not valid json',
	});
	assert.throws(
		() => pendingMajorRanges(badRoot, loadInventory(badRoot)),
		/integrations\/broken\/package\.json/
	);
	const cliResult = run(badRoot);
	assert.equal(cliResult.status, 1, cliResult.stdout);
	assert.match(cliResult.stderr, /integrations\/broken\/package\.json/);

	const nullRoot = fixture({
		'.changeset/break.md': MAJOR,
		'integrations/null-pkg/package.json': 'null',
	});
	assert.throws(
		() => pendingMajorRanges(nullRoot, loadInventory(nullRoot)),
		/integrations\/null-pkg\/package\.json/
	);
});
