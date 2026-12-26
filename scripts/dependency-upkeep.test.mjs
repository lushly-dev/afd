import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as upkeep from './dependency-upkeep.mjs';
import {
	allowedRequest,
	autoMergeDecision,
	caretCompatible,
	classifyChange,
	classifyUpdate,
	DEPENDABOT,
	FAILING_HOURS,
	lockfileMembers,
	parseUpdate,
	planWeekly,
	REPORT_LABELS,
	REPORT_MARKER,
	REVIEW_HOURS,
	recreateMarker,
	reportTitle,
	requiredCheckState,
	runAutoMerge,
	runWeekly,
	supersededBy,
	WORKFLOW_BOT,
} from './dependency-upkeep.mjs';

// Shapes copied from real Dependabot commits in this repository (#3752, #4404, #5045, #5047).
const single = (name, from, to, type) => `chore(deps): bump ${name} from ${from} to ${to}

Bumps [${name}](https://github.com/example/${name}) from ${from} to ${to}.
- [Release notes](https://github.com/example/${name}/releases)

---
updated-dependencies:
- dependency-name: "${name}"
  dependency-version: ${to}
  dependency-type: direct:production
${type ? `  update-type: version-update:semver-${type}\n` : ''}...

Signed-off-by: dependabot[bot] <support@github.com>`;

const group = (
	members
) => `chore(deps): bump the cargo-minor-patch group across 1 directory with ${members.length} updates

Bumps the cargo-minor-patch group with ${members.length} updates in the /packages/examples/todo/backends/rust directory:
| Package | From | To |
| --- | --- | --- |
${members.map(([n, f, t]) => `| [${n}](https://github.com/example/${n}) | \`${f}\` | \`${t}\` |`).join('\n')}

${members.map(([n, f, t]) => `Updates \`${n}\` from ${f} to ${t}\n- [Commits](https://github.com/example/${n}/compare)`).join('\n\n')}

---
updated-dependencies:
${members
	.map(
		([n, , t, type]) => `- dependency-name: ${n}
  dependency-version: ${t}
  dependency-type: direct:production
  update-type: version-update:semver-${type}
  dependency-group: cargo-minor-patch`
	)
	.join('\n')}
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const digest = `chore(deps): bump node in /endpoints/loam/packages/host

Bumps node from \`0266f6c\` to \`d1bc497\`.

---
updated-dependencies:
- dependency-name: node
  dependency-version: 26-trixie-slim
  dependency-type: direct:production
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const repo = { full_name: 'lushly-dev/afd' };
const pr = (over = {}) => ({
	number: 10,
	state: 'open',
	draft: false,
	user: { login: DEPENDABOT },
	head: { sha: 'b'.repeat(40), ref: 'dependabot/cargo/packages/rust/serde-1.0.230', repo },
	base: { repo },
	auto_merge: null,
	...over,
});
const commit = (message, over = {}) => ({
	sha: 'b'.repeat(40),
	author: { login: DEPENDABOT },
	committer: { login: 'web-flow' },
	commit: { message, verification: { verified: true } },
	...over,
});

// A Cargo.lock hunk in the shape GitHub's files API returns (#5048's r-efi move, cut down).
const cargoLock = (moves) => ({
	filename: 'packages/rust/Cargo.lock',
	patch: moves
		.map(
			([name, from, to]) => `@@ -1,6 +1,6 @@
 [[package]]
 name = "${name}"
-version = "${from}"
+version = "${to}"
 source = "registry+https://github.com/rust-lang/crates.io-index"`
		)
		.join('\n'),
});
const manifest = {
	filename: 'packages/rust/Cargo.toml',
	patch: '@@ -1 +1 @@\n-serde = "1.0.229"\n+serde = "1.0.230"',
};
const filesFor = (moves) => [manifest, cargoLock(moves)];

test('parses single, grouped and digest updates with their from versions', () => {
	assert.deepEqual(parseUpdate(single('@tanstack/ai-openai', '1.1.1', '1.2.0', 'minor')), [
		{
			name: '@tanstack/ai-openai',
			from: '1.1.1',
			to: '1.2.0',
			updateType: 'version-update:semver-minor',
			group: null,
		},
	]);
	const grouped = parseUpdate(
		group([
			['serde', '1.0.229', '1.0.230', 'patch'],
			['serde_json', '1.0.154', '1.0.157', 'patch'],
		])
	);
	assert.deepEqual(
		grouped.map((d) => [d.name, d.from, d.to, d.group]),
		[
			['serde', '1.0.229', '1.0.230', 'cargo-minor-patch'],
			['serde_json', '1.0.154', '1.0.157', 'cargo-minor-patch'],
		]
	);
	const [node] = parseUpdate(digest);
	assert.equal(node.updateType, null);
	assert.deepEqual(parseUpdate('chore: no metadata'), []);
});

test('caret semver decides 0.x, whatever label Dependabot gives', () => {
	assert.equal(caretCompatible('0.61.2', '0.101.0'), false); // #4404, labelled semver-minor
	assert.equal(caretCompatible('0.4.3', '0.4.4'), true);
	assert.equal(caretCompatible('1.2.0', '1.9.0'), true);
	assert.equal(caretCompatible('1.9.0', '1.2.0'), false);
	assert.equal(caretCompatible('0.0.1', '0.0.2'), false);
	assert.equal(caretCompatible('abc1234', 'def5678'), false);
	assert.equal(
		classifyUpdate(parseUpdate(single('windows-sys', '0.61.2', '0.101.0', 'minor'))),
		'major'
	);
});

test('routine, mixed, major and unknown updates', () => {
	const decide = (message, over, moves = [['serde', '1.0.229', '1.0.230']]) =>
		autoMergeDecision({ pr: pr(over), commits: [commit(message)], files: filesFor(moves) });
	const routine = decide(
		group([
			['serde', '1.0.229', '1.0.230', 'patch'],
			['http', '1.5.0', '1.6.0', 'minor'],
		])
	);
	assert.equal(routine.eligible, true);
	assert.equal(routine.classification, 'routine');

	const mixed = decide(
		group([
			['serde', '1.0.229', '1.0.230', 'patch'],
			['jsonschema', '0.63.2', '0.64.1', 'minor'],
		])
	);
	assert.deepEqual([mixed.eligible, mixed.classification], [false, 'mixed']);
	assert.deepEqual(
		[
			decide(single('rand', '0.9.0', '1.0.0', 'major'), {}, [['rand', '0.9.0', '1.0.0']])
				.classification,
		],
		['major']
	);
	const docker = {
		head: { ...pr().head, ref: 'dependabot/docker/endpoints/loam/packages/host/node-d1bc497' },
	};
	const dockerFiles = [
		{
			filename: 'endpoints/loam/packages/host/Containerfile',
			patch: '-FROM node@sha256:0266f6c\n+FROM node@sha256:d1bc497',
		},
	];
	const digestDecision = autoMergeDecision({
		pr: pr(docker),
		commits: [commit(digest)],
		files: dockerFiles,
	});
	assert.deepEqual([digestDecision.eligible, digestDecision.classification], [false, 'unknown']);
	// A readable, routine lockfile move: only the missing metadata can make this unknown.
	assert.equal(decide('chore(deps): no block').classification, 'unknown');
});

test('a transitive major in the lockfile makes a minor-patch group mixed (#5048, #5050)', () => {
	const message = group([
		['serde', '1.0.229', '1.0.230', 'patch'],
		['getrandom', '0.4.3', '0.4.4', 'patch'],
	]);
	const moves = [
		['serde', '1.0.229', '1.0.230'],
		['getrandom', '0.4.3', '0.4.4'],
		['r-efi', '6.0.0', '7.2.0'],
	];
	const decision = autoMergeDecision({
		pr: pr(),
		commits: [commit(message)],
		files: filesFor(moves),
	});
	assert.equal(decision.eligible, false);
	assert.equal(decision.classification, 'mixed');
	assert.match(decision.reason, /r-efi 6\.0\.0 → 7\.2\.0/);
	// A crate the lockfile gains with no version removed is new, and new is not routine.
	const added = {
		filename: 'packages/rust/Cargo.lock',
		patch:
			'@@ -1,2 +1,7 @@\n+[[package]]\n+name = "windows-sys"\n+version = "0.101.0"\n+source = "registry"',
	};
	assert.equal(
		autoMergeDecision({
			pr: pr(),
			commits: [commit(single('serde', '1.0.229', '1.0.230', 'patch'))],
			files: [manifest, cargoLock([['serde', '1.0.229', '1.0.230']]), added],
		}).classification,
		'mixed'
	);
	// pnpm keys: a compatible move and a re-keyed snapshot of the same version are routine.
	const pnpm = {
		filename: 'pnpm-lock.yaml',
		patch:
			"@@ -1,4 +1,4 @@\n-  hono@4.13.17:\n+  hono@4.13.23:\n-  '@scope/x@1.0.0(react@19.0.0)':\n+  '@scope/x@1.0.0(react@19.1.0)':",
	};
	const npmPr = pr({ head: { ...pr().head, ref: 'dependabot/npm_and_yarn/hono-4.13.23' } });
	assert.equal(
		autoMergeDecision({
			pr: npmPr,
			commits: [commit(single('hono', '4.13.17', '4.13.23', 'patch'))],
			files: [{ filename: 'package.json', patch: '+x' }, pnpm],
		}).eligible,
		true
	);
});

const lockOf = (patch) => ({ filename: 'packages/rust/Cargo.lock', patch });
const withLock = (patch) =>
	classifyChange({
		deps: parseUpdate(single('getrandom', '0.3.3', '0.3.4', 'patch')),
		files: [manifest, cargoLock([['getrandom', '0.3.3', '0.3.4']]), lockOf(patch)],
		ecosystem: 'cargo',
	});

test('a lockfile copy dropped with nothing added is held', () => {
	// Consumers consolidate from r-efi 5.3.0 onto the 6.0.0 already there: only a removal shows.
	const dropped = withLock(
		'@@ -1,5 +1,0 @@\n-[[package]]\n-name = "r-efi"\n-version = "5.3.0"\n-source = "registry"'
	);
	assert.equal(dropped.classification, 'mixed');
	assert.match(dropped.reason, /r-efi 5\.3\.0 → \(removed\)/);
});

test('a reference moved between copies already in the lockfile counts', () => {
	// A consumer moves from one existing copy to another: only its dependency line changes.
	const cargoRef = withLock(
		'@@ -1,4 +1,4 @@\n name = "consumer"\n dependencies = [\n- "base64 0.22.1",\n+ "base64 0.23.1",'
	);
	assert.equal(cargoRef.classification, 'mixed');
	assert.match(cargoRef.reason, /base64 0\.22\.1 → 0\.23\.1/);
	const pnpmRef = lockfileMembers({
		filename: 'pnpm-lock.yaml',
		patch:
			'@@ -1,4 +1,4 @@\n   consumer@1.0.0:\n     dependencies:\n-      undici: 7.30.2\n+      undici: 8.12.4',
	});
	assert.deepEqual(
		pnpmRef.map((m) => [m.name, m.from, m.to]),
		[['undici', '7.30.2', '8.12.4']]
	);
	// A dependency a crate only gains points at a copy already there: not a move.
	assert.deepEqual(
		lockfileMembers(lockOf('@@ -1,2 +1,3 @@\n dependencies = [\n+ "libc 0.2.180",')),
		[]
	);
});

test('partial consolidation and paired references cannot hide a major', () => {
	// r-efi 5.2.0 and 6.0.0 both present; 5.2.0 goes, 6.0.0 becomes 6.1.0.
	const consolidated = lockfileMembers(
		lockOf(
			'@@ -1,9 +1,5 @@\n [[package]]\n-name = "r-efi"\n-version = "5.2.0"\n-[[package]]\n name = "r-efi"\n-version = "6.0.0"\n+version = "6.1.0"'
		)
	);
	assert.deepEqual(
		consolidated.map((m) => [m.name, m.from, m.to]),
		[
			['r-efi', '5.2.0', '6.1.0'],
			['r-efi', '6.0.0', '6.1.0'],
		]
	);
	// Consumer a moves 1.0.0 → 2.0.0 while b moves 2.0.0 → 2.1.0: paired, not pooled.
	const paired = lockfileMembers(
		lockOf(
			'@@ -1,8 +1,8 @@\n name = "a"\n dependencies = [\n- "foo 1.0.0",\n+ "foo 2.0.0",\n ]\n name = "b"\n dependencies = [\n- "foo 2.0.0",\n+ "foo 2.1.0",'
		)
	);
	assert.deepEqual(
		paired.map((m) => [m.name, m.from, m.to]),
		[
			['foo', '1.0.0', '2.0.0'],
			['foo', '2.0.0', '2.1.0'],
		]
	);
	// pnpm importers: the version line belongs to the dependency key above it, never "version".
	const importers = lockfileMembers({
		filename: 'pnpm-lock.yaml',
		patch:
			'@@ -1,9 +1,9 @@\n   packages/a:\n     dependencies:\n       foo:\n-        specifier: 1.0.0\n-        version: 1.0.0\n+        specifier: 2.0.0\n+        version: 2.0.0\n       bar:\n-        version: 2.0.0\n+        version: 2.1.0',
	});
	assert.deepEqual(
		importers.map((m) => [m.name, m.from, m.to]),
		[
			['foo', '1.0.0', '2.0.0'],
			['bar', '2.0.0', '2.1.0'],
		]
	);
	// uv.lock's forked references name their version inline.
	const uv = lockfileMembers({
		filename: 'uv.lock',
		patch:
			'@@ -1,4 +1,4 @@\n name = "app"\n dependencies = [\n-    { name = "pyee", version = "12.1.0", source = { registry = "https://pypi.org/simple" } },\n+    { name = "pyee", version = "13.0.1", source = { registry = "https://pypi.org/simple" } },',
	});
	assert.deepEqual(
		uv.map((m) => [m.name, m.from, m.to]),
		[['pyee', '12.1.0', '13.0.1']]
	);
});

test('each side of a lockfile diff keeps its own package name', () => {
	// A `+version` belongs to the name on its own side, never one only the old side named.
	const sides = lockfileMembers(
		lockOf(
			'@@ -1,8 +1,6 @@\n name = "a"\n-version = "6.0.0"\n-[[package]]\n-name = "b"\n-version = "7.0.0"\n+version = "7.2.0"'
		)
	);
	assert.deepEqual(
		sides.map((m) => [m.name, m.from, m.to]),
		[
			['a', '6.0.0', '7.2.0'],
			['b', '7.0.0', null],
		]
	);
});

test('a pre-release is never caret-compatible', () => {
	assert.equal(caretCompatible('1.2.0', '1.3.0-beta.1'), false);
	assert.equal(caretCompatible('2.0.0-rc.1', '2.0.0-rc.5'), false);
	assert.equal(caretCompatible('1.0.0+build.1', '1.0.1+build.2'), true);
});

test("each reviewer's last decisive review decides the approval", () => {
	const review = (login, state) => ({ user: { login }, state });
	assert.equal(upkeep.approvedBy?.([review('a', 'APPROVED'), review('a', 'COMMENTED')]), true);
	assert.equal(upkeep.approvedBy([review('a', 'APPROVED'), review('a', 'DISMISSED')]), false);
	assert.equal(
		upkeep.approvedBy([review('a', 'APPROVED'), review('b', 'CHANGES_REQUESTED')]),
		false
	);
	assert.equal(upkeep.approvedBy([review('a', 'COMMENTED')]), false);
});

test('the workflow turns auto-merge off when the decision fails or refuses', () => {
	const workflow = readFileSync(
		new URL('../.github/workflows/dependency-upkeep.yml', import.meta.url),
		'utf8'
	);
	const step = workflow.slice(workflow.indexOf('- name: Disable auto-merge'));
	assert.match(step, /if: failure\(\) \|\| steps\.decide\.outputs\.eligible != 'true'/);
	assert.match(step, /--disable-auto/);
	assert.doesNotMatch(
		workflow,
		/github\.event\.pull_request\.(title|head\.ref)/,
		'no event text in a run line'
	);
});

test('only a same-repository, all-Dependabot, verified head merges unattended', () => {
	const message = single('serde', '1.0.229', '1.0.230', 'patch');
	const ok = {
		pr: pr(),
		commits: [commit(message)],
		files: filesFor([['serde', '1.0.229', '1.0.230']]),
	};
	assert.equal(autoMergeDecision(ok).eligible, true);
	const refused = [
		{ ...ok, pr: pr({ user: { login: 'someone' } }) },
		{ ...ok, pr: pr({ head: { ...pr().head, repo: { full_name: 'fork/afd' } } }) },
		{ ...ok, pr: pr({ head: { ...pr().head, ref: 'dependabot/maven/x-1' } }) },
		{ ...ok, pr: pr({ draft: true }) },
		{
			...ok,
			commits: [
				commit(message),
				commit(message, { sha: 'c'.repeat(40), author: { login: 'someone' } }),
			],
		},
		// Two verified Dependabot commits: only the last one's metadata would be read.
		{
			...ok,
			commits: [
				commit(single('rand', '0.9.0', '1.0.0', 'major'), { sha: 'c'.repeat(40) }),
				commit(message),
			],
		},
		{
			...ok,
			commits: [commit(message, { commit: { message, verification: { verified: false } } })],
		},
		// Replaced head: the event named one head and the pull request now has another.
		{ ...ok, expectedHead: 'a'.repeat(40) },
		{ ...ok, commits: [commit(message, { sha: 'a'.repeat(40) })] },
		// Files: none read, one outside the ecosystem's dependency files, a lockfile diff GitHub omits.
		{ ...ok, files: [] },
		{ ...ok, files: [...ok.files, { filename: 'scripts/build.mjs', patch: '+x' }] },
		{ ...ok, files: [manifest, { filename: 'packages/rust/Cargo.lock' }] },
	];
	for (const input of refused)
		assert.equal(autoMergeDecision(input).eligible, false, JSON.stringify(input).slice(0, 120));
});

test('a commit naming Dependabot as author counts only when GitHub committed it', () => {
	// GitHub signs Dependabot's commits as web-flow; someone with write access can sign their own
	// commit naming Dependabot as its author, and that signature then attests them, not Dependabot.
	const message = single('serde', '1.0.229', '1.0.230', 'patch');
	const input = (committer) => ({
		pr: pr(),
		commits: [commit(message, { committer })],
		files: filesFor([['serde', '1.0.229', '1.0.230']]),
	});
	assert.equal(autoMergeDecision(input({ login: 'web-flow' })).eligible, true);
	for (const committer of [{ login: 'someone' }, { login: DEPENDABOT }, null])
		assert.match(
			autoMergeDecision(input(committer)).reason,
			/not a verified dependabot\[bot\] commit/
		);
});

test('auto-merge run writes its verdict for the workflow', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'upkeep-'));
	const out = join(dir, 'out');
	const api = async (path) =>
		path.startsWith('/pulls/10/commits')
			? [commit(single('serde', '1.0.229', '1.0.230', 'patch'))]
			: path.startsWith('/pulls/10/files')
				? filesFor([['serde', '1.0.229', '1.0.230']])
				: pr();
	const decision = await runAutoMerge(
		{ PR_NUMBER: '10', HEAD_SHA: 'b'.repeat(40), GITHUB_OUTPUT: out },
		api
	);
	assert.equal(decision.eligible, true);
	const text = readFileSync(out, 'utf8');
	assert.match(text, /^eligible=true$/m);
	assert.match(text, new RegExp(`^head-sha=${'b'.repeat(40)}$`, 'm'));
	assert.match(text, /^auto-merge=disabled$/m);
	// No head, or not a commit: no decision, so the workflow's disable step runs on failure().
	for (const HEAD_SHA of [undefined, '', 'main'])
		await assert.rejects(runAutoMerge({ PR_NUMBER: '10', HEAD_SHA }, api), /HEAD_SHA must be/);
});

const NOW = Date.parse('2026-12-16T06:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();
const run = (conclusion, startedHoursAgo, status = 'completed') => ({
	name: 'ci-ok',
	status,
	conclusion: status === 'completed' ? conclusion : null,
	started_at: hoursAgo(startedHoursAgo),
	completed_at: hoursAgo(startedHoursAgo - 0.5),
});

test('required check state times a failing or passing head from its first such result', () => {
	assert.deepEqual(requiredCheckState([]), { state: 'missing' });
	assert.equal(requiredCheckState([run(null, 1, 'in_progress')]).state, 'pending');
	assert.deepEqual(
		requiredCheckState([
			run('success', 90),
			run('failure', 10),
			run('success', 5),
			run('success', 2),
		]),
		{ state: 'passing', since: hoursAgo(4.5) }
	);
	assert.deepEqual(
		requiredCheckState([run('success', 100), run('failure', 80), run('failure', 5)]),
		{
			state: 'failing',
			since: hoursAgo(79.5),
		}
	);
	assert.equal(requiredCheckState([run('cancelled', 2)]).state, 'missing');
});

const record = (number, over = {}) => ({
	number,
	title: `chore(deps): bump thing ${number}`,
	headSha: `${number}`.padStart(40, 'a'),
	createdAt: hoursAgo(10),
	mergeable: true,
	ecosystem: 'cargo',
	baseRef: 'main',
	dependabotOnly: true,
	membersComplete: true,
	files: ['packages/rust/Cargo.lock'],
	members: [{ name: `dep${number}`, from: '1.0.0', to: '1.0.1' }],
	classification: 'routine',
	check: { state: 'passing' },
	approved: false,
	recreateAsked: [],
	...over,
});
const failingFor = (hours) => ({ state: 'failing', since: hoursAgo(hours) });

test('both age boundaries, and PR age never stands in for failure time', () => {
	const plan = (prs) => planWeekly({ prs, issues: [], complete: true, now: NOW });
	assert.equal(plan([record(1, { check: failingFor(FAILING_HOURS) })]).count, 1);
	assert.equal(plan([record(1, { check: failingFor(FAILING_HOURS - 0.01) })]).count, 0);
	// Opened weeks ago, failing for a day on its new head: not counted.
	assert.equal(plan([record(1, { createdAt: hoursAgo(900), check: failingFor(24) })]).count, 0);
	for (const classification of ['major', 'mixed', 'unknown']) {
		assert.equal(plan([record(1, { classification, createdAt: hoursAgo(REVIEW_HOURS) })]).count, 1);
		assert.equal(
			plan([record(1, { classification, createdAt: hoursAgo(REVIEW_HOURS - 0.01) })]).count,
			0
		);
	}
	assert.equal(
		plan([record(1, { classification: 'major', createdAt: hoursAgo(900), approved: true })]).count,
		0
	);
	// A routine update the auto-merge rule refused (a hand commit) is held like a major.
	const notArmed = plan([
		record(1, {
			held: true,
			heldReason: 'commit abc is not a verified dependabot[bot] commit',
			createdAt: hoursAgo(REVIEW_HOURS),
		}),
	]);
	assert.equal(notArmed.count, 1);
	assert.match(notArmed.issue.body, /not armed for auto-merge/);
	assert.equal(plan([record(1, { held: false, createdAt: hoursAgo(900) })]).count, 0);
	// Failing and an old major at once: counted once.
	const both = plan([
		record(1, { classification: 'major', createdAt: hoursAgo(900), check: failingFor(100) }),
	]);
	assert.equal(both.count, 1);
	assert.match(both.issue.body, /`ci-ok` failing/);
});

test('a routine update green for 24 hours and still open is reported (#3747, #5812, #6069)', () => {
	const plan = (over) =>
		planWeekly({ prs: [record(1, over)], issues: [], complete: true, now: NOW });
	const green = (hours) => ({ state: 'passing', since: hoursAgo(hours) });
	const due = plan({ held: false, check: green(24) });
	assert.equal(due.count, 1);
	assert.match(due.issue.body, /a routine update green for at least 24 hours and still open/);
	assert.match(due.issue.body, /\| routine, green, still open \(#5812\) \| 2026-12-15 \| 1\.0 \|/);
	assert.equal(plan({ held: false, check: green(23.99) }).count, 0);
	// A held update keeps its own reason and its own wait.
	assert.equal(plan({ classification: 'major', check: green(900) }).count, 0);
	// Asking Dependabot to recreate a conflicted one does not hide it: it may refuse, as on #5265.
	const conflicted = plan({ mergeable: false, check: green(900) });
	assert.equal(conflicted.count, 1);
	assert.equal(conflicted.comments.length, 1);
});

test('recreate is asked once per conflicted head', () => {
	const head = 'f'.repeat(40);
	const first = planWeekly({
		prs: [record(1, { mergeable: false, headSha: head })],
		issues: [],
		complete: true,
		now: NOW,
	});
	assert.deepEqual(first.comments, [
		{ number: 1, body: `@dependabot recreate\n\n${recreateMarker(head)}` },
	]);
	const again = planWeekly({
		prs: [record(1, { mergeable: false, headSha: head, recreateAsked: [head] })],
		issues: [],
		complete: true,
		now: NOW,
	});
	assert.deepEqual(again.comments, []);
	const replaced = planWeekly({
		prs: [record(1, { mergeable: false, headSha: 'e'.repeat(40), recreateAsked: [head] })],
		issues: [],
		complete: true,
		now: NOW,
	});
	assert.equal(replaced.comments.length, 1);
	assert.deepEqual(
		planWeekly({ prs: [record(1, { mergeable: null })], issues: [], complete: true, now: NOW })
			.comments,
		[]
	);
});

test('recreate is not asked on a hand-fixed head or a pull request closed in the same run', () => {
	const head = 'f'.repeat(40);
	// A maintainer's commit on the branch: recreate would drop it, so it is not asked.
	const handFixed = record(1, { mergeable: false, headSha: head, dependabotOnly: false });
	assert.deepEqual(
		planWeekly({ prs: [handFixed], issues: [], complete: true, now: NOW }).comments,
		[]
	);
	// A conflicted pull request the same run closes as superseded is not asked to rebuild.
	const conflicted = record(1, { mergeable: false, members: [{ name: 'serde', to: '1.0.230' }] });
	const newer = record(2, { members: [{ name: 'serde', to: '1.0.231' }] });
	const closing = planWeekly({ prs: [conflicted, newer], issues: [], complete: true, now: NOW });
	assert.deepEqual([closing.closes.map((c) => c.number), closing.comments], [[1], []]);
});

test('closes an older pull request only when a newer one covers every dependency and target', () => {
	const older = record(1, {
		members: [
			{ name: 'serde', to: '1.0.230' },
			{ name: 'http', to: '1.6.0' },
		],
	});
	const covers = record(2, {
		members: [
			{ name: 'serde', to: '1.0.231' },
			{ name: 'http', to: '1.6.0' },
			{ name: 'rand', to: '0.10.5' },
		],
	});
	assert.equal(supersededBy(older, [older, covers])?.number, 2);
	const partial = record(2, { members: [{ name: 'serde', to: '1.0.231' }] });
	const behind = record(2, {
		members: [
			{ name: 'serde', to: '1.0.229' },
			{ name: 'http', to: '1.6.0' },
		],
	});
	const otherFiles = { ...covers, files: ['endpoints/umbel/Cargo.lock'] };
	const digestOnly = record(2, {
		members: [
			{ name: 'serde', to: 'd1bc497' },
			{ name: 'http', to: '1.6.0' },
		],
	});
	for (const newer of [
		partial,
		behind,
		otherFiles,
		digestOnly,
		{ ...covers, ecosystem: 'npm_and_yarn' },
	])
		assert.equal(supersededBy(older, [older, newer]), null);
	assert.equal(supersededBy(covers, [older, covers]), null, 'never by an older one');
	// A transitive move only the older one makes, or another base, keeps it open.
	const withTransitive = {
		...older,
		members: [
			...older.members,
			{ name: 'base64', from: '0.22.1', to: '0.23.1', updateType: 'lockfile' },
		],
	};
	assert.equal(supersededBy(withTransitive, [withTransitive, covers]), null);
	assert.equal(supersededBy(older, [older, { ...covers, baseRef: 'release' }]), null);
	// A pre-release target or a removed copy covers nothing.
	const rc = record(2, {
		members: [
			{ name: 'serde', to: '1.0.231-rc.1' },
			{ name: 'http', to: '1.6.0' },
		],
	});
	assert.equal(supersededBy(older, [older, rc]), null);
	assert.equal(supersededBy({ ...older, membersComplete: false }, [older, covers]), null);
	assert.equal(supersededBy(older, [older, { ...covers, membersComplete: false }]), null);
	const removes = {
		...older,
		members: [...older.members, { name: 'r-efi', from: '5.3.0', to: null }],
	};
	assert.equal(supersededBy(removes, [removes, covers]), null);
	const plan = planWeekly({
		prs: [{ ...older, check: failingFor(100) }, covers],
		issues: [],
		complete: true,
		now: NOW,
	});
	assert.deepEqual(
		plan.closes.map((c) => [c.number, c.by]),
		[[1, 2]]
	);
	assert.match(plan.closes[0].body, /Superseded by #2/);
	assert.equal(plan.count, 0, 'a closed pull request is not reported');
});

const issue = (number, over = {}) => ({
	number,
	user: { login: WORKFLOW_BOT },
	body: `${REPORT_MARKER}\nold`,
	labels: REPORT_LABELS.map((name) => ({ name })),
	assignees: [],
	...over,
});

test('one report: created, updated on repeats, deduplicated, and closed at zero after a complete read', () => {
	const failing = [
		record(1, { check: failingFor(100) }),
		record(2, { classification: 'major', createdAt: hoursAgo(200) }),
	];
	const created = planWeekly({ prs: failing, issues: [], complete: true, now: NOW });
	assert.equal(created.issue.action, 'create');
	assert.equal(created.issue.title, reportTitle(2));
	assert.equal(created.issue.title, 'Dependency upkeep: 2 PRs need a fix');
	assert.deepEqual(created.issue.labels, REPORT_LABELS);
	assert.ok(created.issue.body.startsWith(REPORT_MARKER));
	assert.match(created.issue.body, /#1 .*\| 2026-12-12 \|/);

	// A repeated run finds the report and updates it in place; a hand-filed copy is never taken.
	const human = { ...issue(3), user: { login: 'someone' } };
	const repeated = planWeekly({
		prs: failing,
		issues: [human, issue(9)],
		complete: true,
		now: NOW,
	});
	assert.deepEqual([repeated.issue.action, repeated.issue.number], ['update', 9]);
	assert.deepEqual(repeated.issue.addLabels, []);
	assert.deepEqual(repeated.duplicates, []);
	const twice = planWeekly({ prs: failing, issues: [issue(9)], complete: true, now: NOW });
	assert.deepEqual(twice, repeated);

	const dup = planWeekly({ prs: failing, issues: [issue(12), issue(9)], complete: true, now: NOW });
	assert.deepEqual([dup.issue.number, dup.duplicates], [9, [{ number: 12, of: 9 }]]);

	// Active ownership is kept: no labels are added to an assigned or in-progress report.
	const bare = { labels: [] };
	assert.deepEqual(
		planWeekly({ prs: failing, issues: [issue(9, bare)], complete: true, now: NOW }).issue
			.addLabels,
		REPORT_LABELS
	);
	assert.deepEqual(
		planWeekly({
			prs: failing,
			issues: [issue(9, { ...bare, assignees: [{ login: 'Falkicon' }] })],
			complete: true,
			now: NOW,
		}).issue.addLabels,
		[]
	);
	// Triage re-profiled the report: the family it chose is not added to again.
	assert.deepEqual(
		planWeekly({
			prs: failing,
			issues: [
				issue(9, {
					labels: ['type:chore', 'area:ci', 'status:planned', 'execution:bounded'].map((name) => ({
						name,
					})),
				}),
			],
			complete: true,
			now: NOW,
		}).issue.addLabels,
		[]
	);
	assert.deepEqual(
		planWeekly({
			prs: failing,
			issues: [issue(9, { labels: [{ name: 'status:in-progress' }] })],
			complete: true,
			now: NOW,
		}).issue.addLabels,
		[]
	);

	const clear = planWeekly({ prs: [record(1)], issues: [issue(9)], complete: true, now: NOW });
	assert.deepEqual([clear.issue.action, clear.issue.number, clear.count], ['close', 9, 0]);
	assert.equal(planWeekly({ prs: [], issues: [], complete: true, now: NOW }).issue.action, 'noop');
});

test('a partial read never closes the report and says the count is a floor', () => {
	const partial = planWeekly({
		prs: [],
		issues: [issue(9)],
		complete: false,
		errors: ['#4: GitHub API failed (502)'],
		now: NOW,
	});
	assert.equal(partial.issue.action, 'update');
	assert.match(partial.issue.body, /Read complete:\*\* no/);
	assert.match(partial.issue.body, /#4: GitHub API failed/);
	assert.equal(planWeekly({ prs: [], issues: [], complete: false, now: NOW }).issue.action, 'noop');
	// Missing evidence is listed, not counted.
	const missing = planWeekly({
		prs: [record(5, { check: { state: 'missing' } })],
		issues: [],
		complete: true,
		now: NOW,
	});
	assert.equal(missing.count, 0);
	assert.equal(missing.issue.action, 'noop');
});

test('weekly run: one failed pull request read makes the read partial, writes still follow the plan', async () => {
	const head = '1'.padStart(40, 'a');
	const writes = [];
	const api = async (path, options) => {
		if (options?.method) {
			writes.push([options.method, path]);
			assert.ok(allowedRequest(options.method, path, options.body), `${options.method} ${path}`);
			return { number: 77 };
		}
		if (path.startsWith('/pulls?state=open'))
			return [
				{ number: 1, user: { login: DEPENDABOT } },
				{ number: 2, user: { login: DEPENDABOT } },
				{ number: 3, user: { login: 'someone' } },
			];
		if (path === '/pulls/2') throw new Error('GitHub API GET /pulls/2 failed (502)');
		if (path === '/pulls/1')
			return pr({
				number: 1,
				mergeable: false,
				created_at: hoursAgo(10),
				title: 'bump',
				head: { ...pr().head, sha: head },
			});
		if (path.startsWith('/pulls/1/files')) return filesFor([['serde', '1.0.229', '1.0.230']]);
		if (path.startsWith('/pulls/1/commits'))
			return [commit(single('serde', '1.0.229', '1.0.230', 'patch'), { sha: head })];
		if (path.startsWith('/pulls/1/reviews')) return [];
		if (path.startsWith(`/commits/${head}/check-runs`))
			return { check_runs: [run('failure', 100)] };
		if (path.startsWith('/issues/1/comments')) return [];
		if (path.startsWith('/issues?state=open')) return [];
		throw new Error(`unexpected ${path}`);
	};
	const before = process.exitCode;
	const plan = await runWeekly({}, api, NOW);
	process.exitCode = before;
	assert.equal(plan.count, 1);
	assert.deepEqual(writes, [
		['POST', '/issues/1/comments'],
		['POST', '/issues'],
	]);
	assert.match(plan.issue.body, /Read complete:\*\* no/);
});

test('every Dependabot entry is weekly on Monday, cooled for three days and groups minor and patch', async () => {
	const { createRequire } = await import('node:module');
	const require = createRequire(new URL('../packages/testing/package.json', import.meta.url));
	const { parse } = require('yaml');
	const config = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
	assert.ok(config.updates.length >= 12);
	for (const entry of config.updates) {
		const where = `${entry['package-ecosystem']} ${entry.directory}`;
		assert.deepEqual(entry.schedule, { interval: 'weekly', day: 'monday' }, where);
		assert.equal(entry.cooldown?.['default-days'], 3, where);
		const groups = Object.values(entry.groups ?? {});
		assert.ok(
			groups.some((g) => !g.patterns && g['update-types']?.join() === 'minor,patch'),
			`${where}: no minor and patch group`
		);
		// Majors keep their own pull requests: only a named group (`patterns`) whose members must
		// move together may take them, and it takes nothing else.
		for (const g of groups)
			assert.ok(
				g.patterns || g['update-types']?.join() === 'minor,patch',
				`${where}: a catch-all group takes majors`
			);
	}
});

test('weekly run closes a superseded pull request only if neither moved since the read', async () => {
	const heads = { 1: '1'.padStart(40, 'a'), 2: '2'.padStart(40, 'a') };
	const lockFor = (to) => [manifest, cargoLock([['serde', '1.0.229', to]])];
	const make = (moved) => {
		const writes = [];
		let reads = 0;
		const api = async (path, options) => {
			if (options?.method) {
				writes.push([options.method, path]);
				assert.ok(allowedRequest(options.method, path, options.body), `${options.method} ${path}`);
				return { number: 77 };
			}
			if (path.startsWith('/pulls?state=open'))
				return [1, 2].map((number) => ({ number, user: { login: DEPENDABOT } }));
			const m = path.match(/^\/pulls\/(\d)(\/\w+)?/);
			if (m && !m[2]) {
				const n = Number(m[1]);
				reads += 1;
				const sha = moved && reads > 2 && n === 2 ? 'f'.repeat(40) : heads[n];
				return pr({
					number: n,
					mergeable: true,
					created_at: hoursAgo(10),
					title: `bump ${n}`,
					head: { ...pr().head, sha },
					base: { repo, ref: 'main' },
				});
			}
			if (m?.[2] === '/files') return lockFor(m[1] === '1' ? '1.0.230' : '1.0.231');
			if (m?.[2] === '/commits')
				return [
					commit(single('serde', '1.0.229', m[1] === '1' ? '1.0.230' : '1.0.231', 'patch'), {
						sha: heads[m[1]],
					}),
				];
			if (path.includes('/check-runs'))
				return { check_runs: [path.includes(heads[1]) ? run('failure', 100) : run('success', 1)] };
			if (path.startsWith('/issues?state=open')) return [];
			throw new Error(`unexpected ${path}`);
		};
		return { api, writes };
	};
	const steady = make(false);
	const plan = await runWeekly({}, steady.api, NOW);
	assert.deepEqual(
		plan.closes.map((c) => [c.number, c.by]),
		[[1, 2]]
	);
	assert.deepEqual(steady.writes, [
		['POST', '/issues/1/comments'],
		['PATCH', '/pulls/1'],
	]);
	assert.equal(plan.count, 0, 'the closed one is not reported');
	const moved = make(true);
	const skipped = await runWeekly({}, moved.api, NOW);
	assert.equal(skipped.closes[0].skipped, true);
	// Planned again with #1 kept open: it is reported (its ci-ok failing for 100 hours).
	assert.equal(skipped.count, 1);
	assert.match(skipped.issue.body, /#1 bump 1/);
	assert.deepEqual(moved.writes, [['POST', '/issues']]);
});
