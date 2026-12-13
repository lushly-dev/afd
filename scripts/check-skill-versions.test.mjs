import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
// A namespace import, so a test file proven against an older copy of the check (findings.mjs
// prove) fails only in the tests that use an export it lacks, not at load.
import * as checker from './check-skill-versions.mjs';

const SKILLS_DIR = 'endpoints/botcore/src/botcore/skills';
const VERSION_FILE = 'endpoints/botcore/package.json';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'skill-versions-'));
	temps.push(root);
	const git = (...args) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 'fixture@example.invalid');
	git('config', 'user.name', 'Fixture');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'tag.gpgsign', 'false');
	const write = (path, text) => {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	};
	const skill = (name, version, body = 'Guidance.', file = 'SKILL.md') =>
		write(
			`${SKILLS_DIR}/${name}/${file}`,
			`---\nname: ${name}\ndescription: A skill.\nmetadata:\n  source: botcore\n  version: ${version}\n---\n\n${body}\n`
		);
	const commit = (message) => {
		git('add', '-A');
		git('commit', '-q', '-m', message);
		return git('rev-parse', 'HEAD').trim();
	};
	/** Set Botcore's own version, commit and tag it, as a release does. */
	const release = (version) => {
		write(VERSION_FILE, `${JSON.stringify({ name: 'lushly-botcore', version })}\n`);
		commit(`release ${version}`);
		git('tag', `botcore-v${version}`);
	};
	const problems = (options = {}) => checker.checkSkillVersions({ root, ...options });
	const check = (options = {}) => checker.compareSkills({ root, ...options });
	const names = (options) => problems(options).map((p) => p.skill);
	return { root, git, write, skill, commit, release, problems, check, names };
}

test('a skill changed since the last tag fails until its version moves, once per release', () => {
	const f = fixture();
	f.skill('code-reviewer', '2.3.0');
	f.skill('docs-manager', '2.2.0');
	f.release('0.24.0');

	f.skill('code-reviewer', '2.3.0', 'What to test.');
	const before = f.commit('change the guidance');
	const { tag, problems } = f.check();
	assert.equal(tag, 'botcore-v0.24.0');
	assert.deepEqual(
		problems.map(({ skill, version }) => ({ skill, version })),
		[{ skill: 'code-reviewer', version: '2.3.0' }]
	);
	assert.match(
		problems[0].message,
		/code-reviewer has changed since botcore-v0\.24\.0.*still 2\.3\.0/
	);

	// A change to a file beside SKILL.md counts too.
	f.write(`${SKILLS_DIR}/docs-manager/scripts/tool.mjs`, 'export {};\n');
	assert.deepEqual(f.names(), ['code-reviewer', 'docs-manager'], 'an untracked file counts');
	f.git('clean', '-fdq');

	f.skill('code-reviewer', '2.4.0', 'What to test.');
	f.commit('bump');
	assert.deepEqual(f.problems(), []);
	f.skill('code-reviewer', '2.4.0', 'What to test, again.');
	f.commit('second change before the next tag');
	assert.deepEqual(f.problems(), [], 'one bump per release is enough');

	// --ref reads history, not the working tree.
	assert.deepEqual(f.names({ ref: before }), ['code-reviewer']);
});

test('a file moved between skills changes both', () => {
	const f = fixture();
	f.skill('a', '1.0.0');
	f.skill('b', '1.0.0');
	f.write(`${SKILLS_DIR}/a/scripts/helper.mjs`, 'export const helper = 1;\n'.repeat(20));
	f.release('1.0.0');
	mkdirSync(join(f.root, SKILLS_DIR, 'b/scripts'), { recursive: true });
	renameSync(
		join(f.root, SKILLS_DIR, 'a/scripts/helper.mjs'),
		join(f.root, SKILLS_DIR, 'b/scripts/helper.mjs')
	);
	f.skill('b', '1.1.0');
	f.commit('move the helper; bump only b');
	assert.deepEqual(f.names(), ['a']);
});

test('a path git would quote still counts toward its skill', () => {
	const f = fixture();
	f.skill('a', '1.0.0');
	f.write(`${SKILLS_DIR}/a/references/r\u00e9sum\u00e9.md`, 'One.\n');
	f.release('1.0.0');
	f.write(`${SKILLS_DIR}/a/references/r\u00e9sum\u00e9.md`, 'Two.\n');
	f.commit('change a file with a non-ASCII name');
	assert.deepEqual(f.names(), ['a']);
	assert.deepEqual(f.names({ ref: 'HEAD' }), ['a']);
});

test('a version moved backwards, or not a version, fails; new and removed skills need nothing', () => {
	const f = fixture();
	f.skill('a', '1.2.0');
	f.skill('b', '1.0.0');
	f.skill('gone', '1.0.0');
	f.skill('lower', '1.0.0', 'Guidance.', 'skill.md');
	f.release('1.0.0');

	f.skill('a', '1.1.9', 'Changed.');
	f.write(`${SKILLS_DIR}/b/SKILL.md`, '---\nname: b\n---\n\nChanged, and its version dropped.\n');
	f.skill('fresh', '1.0.0');
	f.skill('lower', '1.0.0', 'Changed.', 'skill.md');
	rmSync(join(f.root, SKILLS_DIR, 'gone'), { recursive: true });
	const problems = f.problems();
	assert.deepEqual(
		problems.map((p) => p.skill),
		['a', 'b', 'lower']
	);
	assert.match(problems[0].message, /below 1\.2\.0/);
	assert.match(problems[1].message, /none, was 1\.0\.0/);
});

test("compares with the highest tag at or below Botcore's own version", () => {
	const f = fixture();
	f.skill('a', '1.0.0');
	f.release('0.9.0');
	f.skill('a', '1.1.0', 'Changed.');
	f.release('0.10.0');
	f.git('tag', 'python-v9.0.0');
	// A publish run on the older tag, after a newer one exists, compares with the tag itself.
	assert.deepEqual(f.problems({ ref: 'botcore-v0.9.0' }), []);
	assert.deepEqual(f.problems(), []);
	assert.equal(f.check({ ref: 'botcore-v0.9.0' }).tag, 'botcore-v0.9.0');
	assert.equal(f.check().tag, 'botcore-v0.10.0', 'by version, not by name');

	// The release pull request has moved Botcore's version past every tag.
	f.write(VERSION_FILE, `${JSON.stringify({ version: '0.11.0' })}\n`);
	f.skill('a', '1.1.0', 'Changed again.');
	assert.match(f.problems()[0].message, /since botcore-v0\.10\.0/);
});

test('fails rather than passes when there is no tag, version or skill to compare', () => {
	const f = fixture();
	f.skill('a', '1.0.0');
	f.commit('first');
	assert.match(f.problems()[0].message, /holds no version/);
	f.write(VERSION_FILE, '{"version":"0.1.0"}\n');
	assert.match(f.problems()[0].message, /No botcore-v\* tag at or below 0\.1\.0/);
	f.release('0.1.0');
	assert.match(f.problems({ directory: 'elsewhere' })[0].message, /No skill .* under elsewhere/);
});

test('reads the version Botcore reads', () => {
	assert.equal(
		checker.skillVersion('---\nversion: 1.0\nmetadata:\n  version: "2.1.0"\n---\n'),
		'2.1.0'
	);
	assert.equal(checker.skillVersion('---\nname: x\nversion: 1.0.0\n---\n'), '1.0.0');
	assert.equal(
		checker.skillVersion(
			'---\nmetadata:\n  tool:\n    version: 3.0.0\n  version: 2.3.0 # pinned\n---\n'
		),
		'2.3.0',
		'a version nested deeper under metadata is not it'
	);
	assert.equal(checker.skillVersion('---\nmetadata:\n  tool:\n    version: 3.0.0\n---\n'), null);
	assert.equal(checker.skillVersion('no frontmatter'), null);
});
