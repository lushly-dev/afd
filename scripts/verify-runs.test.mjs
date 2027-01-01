import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CHECK } from './affected/suites.generated.mjs';
import { verifySteps } from './affected.mjs';
import { fixtureEnvironment } from './run-tooling-tests.mjs';
import {
	appendLine,
	failUnlessReported,
	groupCommands,
	MAX_FAILURE_NAME,
	MAX_FAILURES_STEPS,
	MAX_FAILURES_TESTS,
	RECORD_FILE,
	RUN_ID_ENV,
	readGroup,
	readLines,
	recordFailures,
	repositoryOf,
	runGroup,
	runIdFromEnv,
	runPlan,
	runRecorded,
	runStatus,
	runsFolder,
	sanitizeTestName,
	signalExitCode,
	spawnTee,
	startRun,
	stopVerifyChild,
	summaries,
	sweepTemporaryIndexes,
	workingTree,
} from './verify-runs.mjs';

import { localTimeoutRun } from './verify-timeouts.mjs';

const repoRoot = join(import.meta.dirname, '..');
// What no line of a record may hold: it is in a step's output, a file of the tree and a commit
const CANARY = 'CANARY-7f3c9a1e-output-and-contents';
const COMMANDS = ['lint', 'build', 'typecheck', 'test'];

function temporary(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** A sink for a child's output, so a test does not print it. */
function sink() {
	const chunks = [];
	const stream = new Writable({
		write(chunk, _encoding, done) {
			chunks.push(chunk);
			done();
		},
	});
	stream.text = () => Buffer.concat(chunks).toString('utf8');
	return stream;
}

function repository(t) {
	const dir = temporary(t, 'afd-verify-runs-repo-');
	const env = fixtureEnvironment();
	const git = (...args) =>
		execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, stdio: 'pipe' }).trim();
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 'test@example.invalid');
	git('config', 'user.name', 'Test');
	git('config', 'commit.gpgsign', 'false');
	writeFileSync(join(dir, '.gitignore'), 'ignored.txt\n');
	writeFileSync(join(dir, 'tracked.txt'), 'one\n');
	git('add', '.');
	git('commit', '-q', '-m', `chore: ${CANARY}`);
	return { dir, git, env };
}

/** A Lefthook-like group: prints the canary, then a closing summary as Lefthook writes it. */
function groupScript({ fail = false, summary = true } = {}) {
	const lines = [
		`console.log(${JSON.stringify(`${CANARY} in the group's output`)});`,
		summary &&
			`console.log("summary: (done in 3.21 seconds)\\n\\u2714\\ufe0f lint (1.20 seconds)\\n\\u2714\\ufe0f build (0.50 seconds)\\n${fail ? '\\ud83e\\udd4a' : '\\u2714\\ufe0f'} test (1.51 seconds)\\n\\u2714\\ufe0f ${CANARY} (0.01 seconds)");`,
		fail && 'process.exitCode = 1;',
	];
	return lines.filter(Boolean).join('\n');
}

/** What verify's own steps do: a group step reads its summary, any other passes or throws. */
function executor(scripts, out) {
	return async (step) => {
		const ended = await spawnTee(process.execPath, ['-e', scripts[step.name]], {
			stdout: out,
			stderr: out,
		});
		const group = step.group ? readGroup(ended.output, COMMANDS) : undefined;
		if (ended.code !== 0 || ended.signal)
			throw Object.assign(new Error(`${step.name} failed`), { signal: ended.signal, group });
		return group;
	};
}

async function recordRun(t, { scripts, keepGoing = false }) {
	const { dir, git, env } = repository(t);
	// An unstaged edit and an untracked file, both holding the canary, and an ignored file
	writeFileSync(join(dir, 'tracked.txt'), `two ${CANARY}\n`);
	writeFileSync(join(dir, 'untracked.txt'), `${CANARY}\n`);
	writeFileSync(join(dir, 'ignored.txt'), `${CANARY}\n`);
	const folder = join(temporary(t, 'afd-verify-runs-state-'), 'afd', 'verify-runs', 'o', 'n');
	const steps = [
		{
			name: 'check (ci.yml)',
			workflow: 'ci.yml',
			run: 'pnpm check',
			origin: CHECK.origin,
			group: 'check',
		},
		{ name: 'rust.yml: cargo test', workflow: 'rust.yml', run: 'cargo test', origin: null },
		{ name: 'rust.yml: cargo fmt', workflow: 'rust.yml', run: 'cargo fmt', origin: null },
	];
	const tree = workingTree(dir, { env });
	const warnings = [];
	const runs = startRun({
		folder,
		identity: { head: git('rev-parse', 'HEAD'), base: null, clean: false },
		tree,
		scope: { mode: 'affected', packages: ['@lushly-dev/afd-core'] },
		options: { all: false, skipCheck: false, keepGoing, defaultBase: true },
		steps,
		warn: (line) => warnings.push(line),
	});
	const out = sink();
	let reported = null;
	let thrown = null;
	try {
		await runRecorded({
			steps,
			execute: executor(scripts, out),
			runs,
			keepGoing,
			treeAtEnd: () => workingTree(dir, { env }),
			report: (results) => {
				reported = results;
			},
		});
	} catch (error) {
		thrown = error;
		assert.equal(error.results, reported, 'the failure carries the results reported');
	}
	assert.ok(reported, 'the results were reported however the run ended');
	assert.deepEqual(warnings, []);
	assert.match(out.text(), new RegExp(CANARY), 'the output reached its stream');
	const file = join(folder, RECORD_FILE);
	return { file, lines: readLines(file), tree, thrown, git, head: git('rev-parse', 'HEAD') };
}

test('repositoryOf reads a GitHub remote, and nothing else', () => {
	assert.equal(repositoryOf('https://github.com/Lushly-Dev/AFD.git'), 'lushly-dev/afd');
	assert.equal(repositoryOf('git@github.com:lushly-dev/afd.git\n'), 'lushly-dev/afd');
	assert.equal(repositoryOf('ssh://git@github.com/lushly-dev/afd'), 'lushly-dev/afd');
	assert.equal(
		repositoryOf('https://x-access-token:secret@github.com/lushly-dev/afd'),
		'lushly-dev/afd'
	);
	assert.equal(repositoryOf('https://example.com/lushly-dev/afd.git'), null);
	assert.equal(repositoryOf('https://notgithub.com/lushly-dev/afd.git'), null);
	assert.equal(repositoryOf('https://example.org/mirror/github.com/lushly-dev/afd.git'), null);
	assert.equal(repositoryOf('git@github.com.example.org:lushly-dev/afd.git'), null);
	assert.equal(repositoryOf('https://github.com/lushly-dev/afd/extra'), null);
	assert.equal(repositoryOf(''), null);
});

test('runsFolder keeps one folder for each repository under the machine state folder', () => {
	const home = join('fixture', 'home');
	assert.equal(
		runsFolder('lushly-dev/afd', { env: { AFD_VERIFY_RUNS_STATE: '/scratch' }, home }),
		join('/scratch', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
	assert.equal(
		runsFolder('lushly-dev/afd', { env: { XDG_STATE_HOME: '/state' }, platform: 'linux', home }),
		join('/state', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
	assert.equal(
		runsFolder('lushly-dev/afd', { env: {}, platform: 'darwin', home }),
		join(home, '.local', 'state', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
	assert.equal(
		runsFolder('lushly-dev/afd', {
			env: { LOCALAPPDATA: join('fixture', 'Local') },
			platform: 'win32',
			home,
		}),
		join('fixture', 'Local', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
});

test('groupCommands reads a group of lefthook.yml, and the check group verify runs', () => {
	const text = [
		'output:',
		'  - summary',
		'other:',
		'  commands:',
		'    elsewhere:',
		'      run: x',
		'check: # the gate',
		'  parallel: false',
		'  commands:',
		'    lint:',
		'      run: pnpm lint',
		'    # a comment',
		'    tooling-tests:',
		'      run: node t.mjs',
		'      env:',
		'        nested: 1',
		'after:',
		'  commands:',
		'    later:',
		'      run: y',
	].join('\n');
	assert.deepEqual(groupCommands(text, 'check'), ['lint', 'tooling-tests']);
	assert.deepEqual(groupCommands(text, 'missing'), []);
	const real = groupCommands(readFileSync(join(repoRoot, 'lefthook.yml'), 'utf8'), 'check');
	for (const name of ['lint', 'build', 'typecheck', 'test', 'ci-sync', 'tooling-tests'])
		assert.ok(real.includes(name), `check runs ${name}`);
	assert.ok(!real.includes('verified-or-checks'), 'a pre-push command is not one of check');
});

test("readGroup keeps each of the group's commands as the summary ends it", () => {
	const output = [
		'\x1b[32msync hooks: ✔️\x1b[0m',
		'some failure output',
		'summary: (done in 9.87 seconds)',
		'\x1b[32m✔️ lint (1.234 seconds)\x1b[0m',
		'✔ build (2 seconds)',
		'🥊 test',
		`✔️ ${CANARY} (0.10 seconds)`,
		'after the summary',
	].join('\n');
	assert.deepEqual(summaries(output), [
		[
			['lint', 'passed', 1.234],
			['build', 'passed', 2],
			['test', 'failed', null],
			[CANARY, 'passed', 0.1],
		],
	]);
	assert.deepEqual(readGroup(output, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 1.23],
			['build', 'passed', 2],
			['typecheck', 'not-run', null],
			['test', 'failed', null],
		],
	});
});

test('readGroup says when the summary cannot be read, and every command is unknown', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);
	assert.deepEqual(readGroup('lefthook: command not found\n', COMMANDS), {
		status: 'no-summary',
		commands: unknown,
	});
	assert.deepEqual(readGroup('summary: (done in 1 seconds)\nno line follows\n', COMMANDS), {
		status: 'no-summary',
		commands: unknown,
	});
	const twice = 'summary: (done in 1 seconds)\n✔️ lint (1 seconds)\n\n'.repeat(2);
	assert.deepEqual(readGroup(twice, COMMANDS), { status: 'mismatch', commands: unknown });
});

test('readGroup reads captured Lefthook 2.3.2 summaries, durations, colours, fail_text and skips', () => {
	// Captured 2.3.2 passing group with ms/s/<1ms durations, colour escapes, skips and unknown canary
	const passed = [
		'› \x1b[96msync hooks: \x1b[m\x1b[90mno hooks\x1b[m',
		'',
		'\x1b[32m✓ 4 passed\x1b[m · \x1b[90m1 skipped\x1b[m · \x1b[90m1.26s\x1b[m',
		'  \x1b[32m✓\x1b[m \x1b[32mlint\x1b[m      · \x1b[90m62ms\x1b[m   ',
		'  \x1b[32m✓\x1b[m \x1b[32mbuild\x1b[m     · \x1b[90m1.20s\x1b[m  ',
		'  \x1b[32m✓\x1b[m \x1b[32mtest\x1b[m      · \x1b[90m<1ms\x1b[m   ',
		`  \x1b[32m✓\x1b[m \x1b[32m${CANARY}\x1b[m  · \x1b[90m5ms\x1b[m    `,
		'',
	].join('\n');
	assert.deepEqual(summaries(passed), [
		[
			['lint', 'passed', 0.062],
			['build', 'passed', 1.2],
			['test', 'passed', 0],
			[CANARY, 'passed', 0.005],
		],
	]);
	assert.deepEqual(readGroup(passed, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0.06],
			['build', 'passed', 1.2],
			['typecheck', 'not-run', null],
			['test', 'passed', 0],
		],
	});

	// Captured 2.3.2 failing group with skips enabled, fail_text containing '·', and indented failure
	// output holding a nested 2.3.2 summary (indented command output must not create a mismatch)
	const failedWithSkipsAndFailText = [
		'',
		'  ✓ 1 passed · 3ms',
		'    ✓ lint  · 3ms',
		`  ${CANARY}`,
		'  ',
		'✗ 2 failed · 1 passed · 1 skipped · 185.99s',
		'  ○ typecheck  · by condition',
		'  ✓ lint       · 283ms                     ',
		'  ✗ build      · 185.70s · step 1 · step 2 ',
		'  ✗ test       · invalid job configuration ',
		'[ELIFECYCLE] Command failed with exit code 1.',
	].join('\n');
	assert.deepEqual(summaries(failedWithSkipsAndFailText), [
		[
			['lint', 'passed', 0.283],
			['build', 'failed', 185.7],
			['test', 'failed', null],
		],
	]);
	assert.deepEqual(readGroup(failedWithSkipsAndFailText, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0.28],
			['build', 'failed', 185.7],
			['typecheck', 'not-run', null],
			['test', 'failed', null],
		],
	});

	// Command names with spaces and punctuation
	const spaced = [
		'',
		'✗ 1 failed · 1 passed · 10ms',
		'  ✓ check lint  · 4ms',
		'  ✗ run:test.1  · 5ms',
		'',
	].join('\n');
	assert.deepEqual(readGroup(spaced, ['check lint', 'run:test.1', 'other']), {
		status: 'read',
		commands: [
			['check lint', 'passed', 0],
			['run:test.1', 'failed', 0.01],
			['other', 'not-run', null],
		],
	});
});

test('readGroup rejects missing, incomplete or ambiguous Lefthook 2.3 and 2.2 evidence', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);

	// Missing / empty / header-only all-skipped summaries -> no-summary
	for (const output of [
		'\nno hooks\n',
		'✓ 2 passed · 8ms\nno line follows\n',
		'\n○ 2 skipped · <1ms\n',
		'  ✓ 1 passed · 3ms\n    ✓ lint  · 3ms\n', // indented command output only, no outer header
	]) {
		assert.deepEqual(summaries(output), []);
		assert.deepEqual(readGroup(output, COMMANDS), { status: 'no-summary', commands: unknown });
	}

	// Incomplete, count-mismatched, malformed, duplicate, foreign or multiple summaries -> mismatch
	const badCases = [
		// Truncated before failed row: must never silently mark failed command not-run
		'✗ 1 failed · 1 passed · 8ms\n  ✓ lint  · 5ms\n',
		// Extra row past header count
		'✓ 1 passed · 8ms\n  ✓ lint  · 5ms\n  ✓ test  · 3ms\n',
		// Header says failed, rows only show passed
		'✗ 1 failed · 1 passed · 8ms\n  ✓ lint  · 5ms\n  ✓ test  · 3ms\n',
		// Partial skipped rows (header says 2 skipped, body lists only 1)
		'✓ 1 passed · 2 skipped · 8ms\n  ○ build  · by condition\n  ✓ lint   · 5ms\n',
		'○ 2 skipped · <1ms\n  ○ lint  · by condition\n',
		// Unexpected skipped row when header declares none
		'✓ 1 passed · 8ms\n  ○ build  · by condition\n  ✓ lint   · 5ms\n',
		// Malformed passed row missing duration or with trailing separator
		'✓ 1 passed · 8ms\n  ✓ lint\n',
		'✓ 1 passed · 8ms\n  ✓ lint  · banana\n',
		'✗ 1 failed · 8ms\n  ✗ test  ·\n',
		// Duplicate command names in 2.3 and 2.2 (must never let passed overwrite failed)
		'✗ 1 failed · 1 passed · 8ms\n  ✗ lint  · 3ms\n  ✓ lint  · 5ms\n',
		'✓ 1 passed · 1 skipped · 8ms\n  ○ lint  · by condition\n  ✓ lint  · 5ms\n',
		'summary: (done in 2.00 seconds)\n🥊 lint (1.00 seconds)\n✔️ lint (1.00 seconds)\n',
		// Multiple 2.3 summaries (back-to-back and separated)
		'✓ 1 passed · 3ms\n  ✓ lint  · 3ms\n✓ 1 passed · 4ms\n  ✓ lint  · 4ms\n',
		'✓ 1 passed · 3ms\n  ✓ lint  · 3ms\n\n✓ 1 passed · 4ms\n  ✓ test  · 4ms\n',
		// Mixed 2.2 and 2.3 summaries
		'summary: (done in 1.00 seconds)\n✔️ lint (1.00 seconds)\n✓ 1 passed · 4ms\n  ✓ lint  · 4ms\n',
		// Valid 2.3 summary paired with truncated or header-only 2.3 summary
		'✓ 1 passed · 3ms\n  ✓ lint  · 3ms\n✗ 1 failed · 1 passed · 8ms\n  ✓ lint  · 5ms\n',
		'✓ 1 passed · 3ms\n  ✓ lint  · 3ms\n○ 1 skipped · <1ms\n',
		// Valid summary naming none of the group's commands
		'✓ 1 passed · 3ms\n  ✓ foreign  · 3ms\n',
	];
	for (const output of badCases) {
		assert.deepEqual(
			readGroup(output, COMMANDS),
			{ status: 'mismatch', commands: unknown },
			`expected mismatch for ${JSON.stringify(output)}`
		);
	}
});

test('readGroup anchors 2.2 summary headers at column 0 against indented command output', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);
	// Indented 2.2 summary + truncated outer 2.3 header must never yield a false pass
	const truncatedOuter = [
		'  summary: (done in 1.00 seconds)',
		'  ✔️ lint (1.00 seconds)',
		'✗ 1 failed ·',
	].join('\n');
	assert.deepEqual(readGroup(truncatedOuter, COMMANDS), {
		status: 'no-summary',
		commands: unknown,
	});

	// Indented 2.2 summary inside 2.3 failure output does not disturb the outer 2.3 summary
	const indented22In23 = [
		'  summary: (done in 1.00 seconds)',
		'  ✔️ lint (1.00 seconds)',
		'✗ 1 failed · 1 passed · 8ms',
		'  ✓ lint  · 5ms',
		'  ✗ test  · 3ms',
	].join('\n');
	assert.deepEqual(readGroup(indented22In23, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0.01],
			['build', 'not-run', null],
			['typecheck', 'not-run', null],
			['test', 'failed', 0],
		],
	});
});

test('readGroup reads uncoloured Lefthook 2.2.4 summaries using ✓ and ✗', () => {
	const uncoloured22 = [
		'',
		'exit status 1',
		'summary: (done in 0.01 seconds)',
		'✓ lint (0.00 seconds)',
		'✗ test (0.00 seconds)',
		'✗ build',
		'',
	].join('\n');
	assert.deepEqual(readGroup(uncoloured22, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0],
			['build', 'failed', null],
			['typecheck', 'not-run', null],
			['test', 'failed', 0],
		],
	});
});

test('readGroup resolves unambiguous 2.2.4 fail_text labels and rejects ambiguous prefixes', () => {
	const withFailText = [
		'summary: (done in 0.01 seconds)',
		'✔️ lint (0.00 seconds)',
		'🥊 build: fix type errors (0.01 seconds)',
		'',
	].join('\n');
	assert.deepEqual(readGroup(withFailText, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0],
			['build', 'failed', 0.01],
			['typecheck', 'not-run', null],
			['test', 'not-run', null],
		],
	});

	const ambiguous = 'summary: (done in 1.00 seconds)\n🥊 build: web: failed (1.00 seconds)\n';
	assert.deepEqual(readGroup(ambiguous, ['build', 'build: web']), {
		status: 'mismatch',
		commands: [
			['build', 'unknown', null],
			['build: web', 'unknown', null],
		],
	});
});

test('readGroup reads 2.3.2 multiline and trailing-dot fail_text diagnostics', () => {
	const multilineFailText = [
		'',
		'✗ 2 failed · 4ms',
		'  ✗ build  · 3ms · line one',
		'      line two         ',
		'  ✗ test   · 1ms           ',
		'',
	].join('\n');
	assert.deepEqual(readGroup(multilineFailText, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'not-run', null],
			['build', 'failed', 0],
			['typecheck', 'not-run', null],
			['test', 'failed', 0],
		],
	});

	const trailingDotFailText = [
		'',
		'✗ 1 failed · 1 passed · 6ms',
		'  ✓ lint  · 2ms              ',
		'  ✗ test  · 4ms · ends with ·',
		'',
	].join('\n');
	assert.deepEqual(readGroup(trailingDotFailText, COMMANDS), {
		status: 'read',
		commands: [
			['lint', 'passed', 0],
			['build', 'not-run', null],
			['typecheck', 'not-run', null],
			['test', 'failed', 0],
		],
	});
});

test('readGroup reads complete named all-skipped 2.3.2 summaries as not-run', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);
	const namedAllSkipped = [
		'',
		'○ 2 skipped · <1ms',
		'  ○ lint  · by condition',
		'  ○ test  · by condition',
		'',
	].join('\n');
	assert.deepEqual(summaries(namedAllSkipped), []);
	assert.deepEqual(readGroup(namedAllSkipped, COMMANDS), {
		status: 'read',
		commands: COMMANDS.map((name) => [name, 'not-run', null]),
	});

	// Foreign-only named skips or mixed with another summary -> mismatch
	assert.deepEqual(readGroup('○ 1 skipped · <1ms\n  ○ foreign  · by condition\n', COMMANDS), {
		status: 'mismatch',
		commands: unknown,
	});
	assert.deepEqual(
		readGroup(
			'✓ 1 passed · 3ms\n  ✓ lint  · 3ms\n○ 1 skipped · <1ms\n  ○ test  · by condition\n',
			COMMANDS
		),
		{ status: 'mismatch', commands: unknown }
	);
});

test('readGroup rejects a truncated 2.3.2 result-prefixed line appended after complete rows', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);
	assert.deepEqual(readGroup('✓ 1 passed · 8ms\n  ✓ lint  · 5ms\n  ✗\n', COMMANDS), {
		status: 'mismatch',
		commands: unknown,
	});
});

test('readGroup rejects finite durations that overflow to Infinity during rounding', () => {
	const unknown = COMMANDS.map((name) => [name, 'unknown', null]);
	const hugeSeconds = '9'.repeat(308);
	assert.deepEqual(readGroup(`✓ 1 passed · 8ms\n  ✓ lint  · ${hugeSeconds}s\n`, COMMANDS), {
		status: 'mismatch',
		commands: unknown,
	});
	assert.deepEqual(
		readGroup(`summary: (done in 1.00 seconds)\n✔️ lint (${hugeSeconds} seconds)\n`, COMMANDS),
		{ status: 'mismatch', commands: unknown }
	);
});

test('workingTree names the tree with every edit, and leaves the index and refs as they were', (t) => {
	const { dir, git, env } = repository(t);
	const committed = git('rev-parse', 'HEAD^{tree}');
	assert.equal(workingTree(dir, { env }), committed);
	const index = readFileSync(join(dir, '.git', 'index'));
	const refs = git('for-each-ref');

	writeFileSync(join(dir, 'ignored.txt'), 'ignored\n');
	assert.equal(workingTree(dir, { env }), committed, 'an ignored file is not in the tree');
	writeFileSync(join(dir, 'tracked.txt'), 'two\n');
	const unstaged = workingTree(dir, { env });
	assert.notEqual(unstaged, committed);
	writeFileSync(join(dir, 'untracked.txt'), 'new\n');
	const untracked = workingTree(dir, { env });
	assert.notEqual(untracked, unstaged);
	assert.equal(git('cat-file', '-t', untracked), 'tree');
	assert.match(git('ls-tree', '--name-only', untracked), /untracked\.txt/);
	assert.doesNotMatch(git('ls-tree', '--name-only', untracked), /ignored\.txt/);

	assert.deepEqual(readFileSync(join(dir, '.git', 'index')), index, 'the real index is untouched');
	assert.equal(git('for-each-ref'), refs, 'no ref was made');
	assert.deepEqual(git('status', '--porcelain', '--untracked-files=all').split('\n').sort(), [
		'?? untracked.txt',
		'M tracked.txt',
	]);
	assert.equal(workingTree(join(dir, 'missing')), null, 'no repository, no tree');
});

test("a passing run's record: its plan, each step, the group's commands and its end", async (t) => {
	const { file, lines, tree, head } = await recordRun(t, {
		scripts: {
			'check (ci.yml)': groupScript(),
			'rust.yml: cargo test': `console.log(${JSON.stringify(CANARY)})`,
			'rust.yml: cargo fmt': `console.error(${JSON.stringify(CANARY)})`,
		},
	});
	assert.deepEqual(
		lines.map((line) => line.kind),
		['plan', 'step', 'step', 'step', 'end']
	);
	const [plan, check, , , end] = lines;
	assert.ok(lines.every((line) => line.v === 1 && line.run === plan.run && line.at));
	assert.match(plan.run, /^[0-9a-f-]{36}$/);
	assert.equal(plan.head, head);
	assert.equal(plan.tree, tree);
	assert.equal(plan.clean, false);
	assert.deepEqual(plan.steps[0], {
		name: 'check (ci.yml)',
		workflow: 'ci.yml',
		run: 'pnpm check',
		cwd: null,
		origin: CHECK.origin,
		group: 'check',
	});
	assert.deepEqual(plan.options, {
		all: false,
		skip_check: false,
		keep_going: false,
		retry_failed: false,
	});
	assert.deepEqual(
		lines.slice(1, 4).map(({ index, result }) => [index, result]),
		[
			[0, 'passed'],
			[1, 'passed'],
			[2, 'passed'],
		]
	);
	assert.deepEqual(check.group, {
		status: 'read',
		commands: [
			['lint', 'passed', 1.2],
			['build', 'passed', 0.5],
			['typecheck', 'not-run', null],
			['test', 'passed', 1.51],
		],
	});
	assert.equal(end.status, 'passed');
	assert.equal(end.tree_at_end, tree, 'nothing changed under the run');
	assert.ok(end.seconds >= 0);
	const text = readFileSync(file, 'utf8');
	assert.ok(!text.includes(CANARY), 'the record holds no output, no file contents, no message');
	assert.ok(!text.includes('CANARY'), 'not even a part of the canary');
});

test("a failing run's record: the step that failed, the steps not run, and how it ended", async (t) => {
	const { file, lines, thrown } = await recordRun(t, {
		scripts: {
			'check (ci.yml)': groupScript({ fail: true }),
			'rust.yml: cargo test': 'process.exitCode = 3',
			'rust.yml: cargo fmt': 'process.exitCode = 0',
		},
	});
	assert.match(thrown.message, /check \(ci\.yml\) failed/);
	assert.deepEqual(
		lines.map((line) => line.kind),
		['plan', 'step', 'end'],
		'verify stopped at the first failure; the steps after it have no line'
	);
	assert.equal(lines[1].result, 'failed');
	assert.deepEqual(lines[1].group.commands.at(-1), ['test', 'failed', 1.51]);
	assert.equal(lines[2].status, 'failed');
	assert.ok(!readFileSync(file, 'utf8').includes('CANARY'));
});

test('with --keep-going every step runs, and a summary that cannot be read leaves its commands unknown', async (t) => {
	const { file, lines } = await recordRun(t, {
		keepGoing: true,
		scripts: {
			'check (ci.yml)': groupScript({ fail: true, summary: false }),
			'rust.yml: cargo test': 'process.exitCode = 3',
			'rust.yml: cargo fmt': '',
		},
	});
	assert.deepEqual(
		lines.map((line) => line.result ?? line.status ?? line.kind),
		['plan', 'failed', 'failed', 'passed', 'failed']
	);
	assert.deepEqual(lines[1].group, {
		status: 'no-summary',
		commands: COMMANDS.map((name) => [name, 'unknown', null]),
	});
	assert.ok(!readFileSync(file, 'utf8').includes('CANARY'));
});

test('a step a signal ended is stopped, and so is its run', {
	skip: process.platform === 'win32',
}, async (t) => {
	const { lines } = await recordRun(t, {
		scripts: {
			'check (ci.yml)': `process.stdout.write(${JSON.stringify(`${CANARY}\n`)}, () => process.kill(process.pid, 'SIGTERM'))`,
			'rust.yml: cargo test': '',
			'rust.yml: cargo fmt': '',
		},
	});
	assert.equal(lines[1].result, 'stopped');
	assert.deepEqual(lines[1].group.commands[0], ['lint', 'unknown', null]);
	assert.equal(lines.at(-1).status, 'stopped');
});

test('runStatus: a signal, then a failure or a step not run, else passed', () => {
	const passed = { result: 'passed' };
	assert.equal(runStatus([passed, passed], 2), 'passed');
	assert.equal(runStatus([passed], 2), 'failed');
	assert.equal(runStatus([passed, { result: 'failed' }], 2), 'failed');
	assert.equal(runStatus([{ result: 'failed' }, { result: 'stopped' }], 2), 'stopped');
});

test('appendLine ends a line an interrupted write left unfinished, so it alone is unreadable', (t) => {
	const file = join(temporary(t, 'afd-verify-runs-append-'), RECORD_FILE);
	appendLine(file, { a: 1 });
	writeFileSync(file, `${readFileSync(file, 'utf8')}{"cut":`);
	appendLine(file, { b: 2 });
	assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n{"cut":\n{"b":2}\n');
	assert.deepEqual(readLines(file), [{ a: 1 }, { b: 2 }]);
});

test('a run with nowhere to record writes nothing, and a failed write never fails verify', (t) => {
	const warnings = [];
	const base = {
		identity: { head: 'h', base: null, clean: true },
		tree: null,
		scope: { mode: 'all', packages: [] },
		options: { all: true, skipCheck: true, keepGoing: false, defaultBase: true },
		steps: [],
		warn: (line) => warnings.push(line),
	};
	const none = startRun({ ...base, folder: null, reason: 'origin names no GitHub repository' });
	none.end({ status: 'passed', treeAtEnd: null });
	assert.equal(none.file, null);
	assert.deepEqual(warnings, ['no run record: origin names no GitHub repository']);

	const dir = temporary(t, 'afd-verify-runs-blocked-');
	writeFileSync(join(dir, 'afd'), 'a file where the folder would be');
	warnings.length = 0;
	const blocked = startRun({
		...base,
		steps: [{ name: 'check (ci.yml)', workflow: 'ci.yml', run: 'pnpm check' }],
		folder: join(dir, 'afd', 'verify-runs'),
	});
	blocked.step(0, { result: 'passed', seconds: 1 });
	blocked.end({ status: 'passed', treeAtEnd: null });
	assert.equal(blocked.file, null);
	assert.equal(warnings.length, 1, 'warned once');
	assert.match(warnings[0], /could not write the run record/);
});

test('verifySteps names pnpm check by its ci.yml step, then each planned step by its origin', () => {
	const suite = { workflow: 'rust.yml' };
	const origin = { job: 'Rust', leg: 'Rust', step: 'Format' };
	const plan = [
		{ suite, step: { run: 'cargo fmt --check', cwd: 'packages/rust', origin } },
		{ suite, step: { run: 'pnpm local-only' } },
	];
	const steps = verifySteps(plan, { all: true });
	assert.deepEqual(
		steps.map(({ name, workflow, origin: from, group }) => [name, workflow, from, group]),
		[
			['check (ci.yml)', 'ci.yml', CHECK.origin, 'check'],
			['rust.yml: cargo fmt --check', 'rust.yml', origin, undefined],
			['rust.yml: pnpm local-only', 'rust.yml', undefined, undefined],
		]
	);
	assert.equal(steps[0].all, true);
	assert.deepEqual(
		verifySteps(plan, { skipCheck: true }).map(({ name }) => name),
		['rust.yml: cargo fmt --check', 'rust.yml: pnpm local-only']
	);
});

test('workingTree sees a staged edit, and one made in the second the index was written', (t) => {
	const { dir, git, env } = repository(t);
	// Compare only what checkStat=minimal compares (size and whole seconds), as a fast edit can leave
	git('config', 'core.trustctime', 'false');
	git('config', 'core.checkStat', 'minimal');
	const file = join(dir, 'tracked.txt');
	const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 100_000);
	writeFileSync(file, 'abc\n');
	utimesSync(file, past, past);
	git('add', 'tracked.txt');
	git('commit', '-q', '-m', 'chore: an older time');
	const committed = git('rev-parse', 'HEAD^{tree}');
	// The same size, at the time the index has for it, in the second the index was written
	writeFileSync(file, 'xyz\n');
	utimesSync(file, past, past);
	const index = join(dir, '.git', 'index');
	utimesSync(index, past, past);
	assert.equal(git('diff', '--name-only'), 'tracked.txt', 'git itself sees the edit');
	const racy = workingTree(dir, { env });
	assert.notEqual(racy, committed, 'the copy keeps the index time, so git rereads the file');
	assert.equal(statSync(index).mtimeMs, past.getTime(), 'the real index keeps its time');

	git('add', 'tracked.txt');
	writeFileSync(file, 'abc\n');
	const staged = workingTree(dir, { env });
	assert.equal(staged, committed, 'a staged edit undone in the tree is the tree as it stands');
	writeFileSync(join(dir, 'new.txt'), 'n\n');
	git('add', 'new.txt');
	assert.notEqual(workingTree(dir, { env }), committed, 'a staged new file is in it');
});

test('workingTree works in a linked worktree and leaves no temporary index behind', (t) => {
	const { dir, git, env } = repository(t);
	const linked = join(temporary(t, 'afd-verify-runs-linked-'), 'linked');
	git('worktree', 'add', '-q', '-b', 'linked', linked);
	writeFileSync(join(linked, 'only-here.txt'), 'x\n');
	const tree = workingTree(linked, { env });
	assert.match(git('ls-tree', '--name-only', tree), /only-here\.txt/);
	assert.equal(
		workingTree(dir, { env }),
		git('rev-parse', 'HEAD^{tree}'),
		'the main tree is apart'
	);
	const leftovers = (folder) => readdirSync(folder).filter((name) => name.includes('afd-verify'));
	assert.deepEqual(leftovers(join(dir, '.git')), []);
	assert.deepEqual(leftovers(join(dir, '.git', 'worktrees', 'linked')), []);
});

test('sweepTemporaryIndexes removes what a cut-off run left, and not what a live run holds', (t) => {
	const dir = temporary(t, 'afd-verify-runs-sweep-');
	const index = join(dir, 'index');
	const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
	const names = {
		ended: `index.afd-verify-111-${uuid}`,
		endedLock: `index.afd-verify-111-${uuid}.lock`,
		live: `index.afd-verify-222-${uuid}`,
		other: 'index.lock',
	};
	for (const name of Object.values(names)) writeFileSync(join(dir, name), '');
	sweepTemporaryIndexes(index, { isAlive: (pid) => pid === 222 });
	assert.deepEqual(readdirSync(dir).sort(), [names.live, names.other].sort());
});

test('appends from several processes at once each keep their lines whole', async (t) => {
	const file = join(temporary(t, 'afd-verify-runs-concurrent-'), RECORD_FILE);
	const module = new URL('./verify-runs.mjs', import.meta.url).href;
	const writers = 6;
	const each = 40;
	const script = `import { appendLine } from ${JSON.stringify(module)};
for (let n = 0; n < ${each}; n++) appendLine(process.argv[1], { w: Number(process.argv[2]), n, pad: 'x'.repeat(3000) });`;
	await Promise.all(
		Array.from(
			{ length: writers },
			(_, w) =>
				new Promise((resolve, reject) => {
					const child = spawn(
						process.execPath,
						['--input-type=module', '-e', script, file, String(w)],
						{
							stdio: 'inherit',
						}
					);
					child.on('error', reject);
					child.on('close', (code) =>
						code === 0 ? resolve() : reject(new Error(`writer ${w}: ${code}`))
					);
				})
		)
	);
	const lines = readLines(file);
	assert.equal(lines.length, writers * each, 'every line is whole and readable');
	for (let w = 0; w < writers; w++)
		assert.deepEqual(
			lines.filter((line) => line.w === w).map((line) => line.n),
			Array.from({ length: each }, (_, n) => n),
			`writer ${w}'s lines are all there, in its order`
		);
});

const LEFTHOOK = join(repoRoot, 'node_modules', '.bin', 'lefthook');

test("runGroup reads a real Lefthook group's summary through the pipe, and passes its output on", {
	skip: process.platform === 'win32' || !existsSync(LEFTHOOK),
}, async (t) => {
	const { dir, env } = repository(t);
	writeFileSync(
		join(dir, 'lefthook.yml'),
		[
			'output:',
			'  - summary',
			'  - failure',
			'good:',
			'  parallel: false',
			'  commands:',
			'    lint:',
			`      run: echo ${CANARY}`,
			'    test:',
			'      run: "true"',
			'    skipped:',
			'      skip: true',
			'      run: "true"',
			'bad:',
			'  parallel: false',
			'  commands:',
			'    lint:',
			'      run: "true"',
			'    test:',
			`      run: echo ${CANARY}; exit 3`,
			'',
		].join('\n')
	);
	const commands = (text, group) => groupCommands(text, group);
	const text = readFileSync(join(dir, 'lefthook.yml'), 'utf8');
	const out = sink();
	const options = { cwd: dir, env, stdout: out, stderr: out };
	const good = await runGroup(LEFTHOOK, ['run', 'good'], {
		...options,
		commands: commands(text, 'good'),
	});
	assert.equal(good.status, 'read');
	assert.deepEqual(
		good.commands.map(([name, end]) => [name, end]),
		[
			['lint', 'passed'],
			['test', 'passed'],
			['skipped', 'not-run'],
		]
	);
	assert.ok(good.commands.slice(0, 2).every(([, , seconds]) => typeof seconds === 'number'));

	const bad = await runGroup(LEFTHOOK, ['run', 'bad'], {
		...options,
		commands: commands(text, 'bad'),
	}).then(
		() => assert.fail('a failing group throws'),
		(error) => error
	);
	assert.ok(bad.status > 0, 'it fails with the exit code lefthook gave');
	assert.deepEqual(
		bad.group.commands.map(([name, end]) => [name, end]),
		[
			['lint', 'passed'],
			['test', 'failed'],
		]
	);
	assert.match(out.text(), new RegExp(CANARY), "the failing command's output was passed on");
	assert.ok(!JSON.stringify([good, bad.group]).includes('CANARY'));

	const missing = await runGroup(join(dir, 'no-such-lefthook'), ['run', 'good'], {
		...options,
		commands: ['lint'],
	}).then(
		() => assert.fail('a group that cannot start throws'),
		(error) => error
	);
	assert.match(missing.message, /could not start/);
	assert.deepEqual(missing.group, { status: 'no-summary', commands: [['lint', 'unknown', null]] });
});

test('a run that plans no step writes nothing', (t) => {
	const folder = join(temporary(t, 'afd-verify-runs-empty-'), 'runs');
	const runs = startRun({
		folder,
		identity: { head: 'h', base: null, clean: true },
		tree: null,
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: true, keepGoing: false, defaultBase: true },
		steps: [],
	});
	runs.end({ status: 'passed', treeAtEnd: null });
	assert.equal(runs.file, null);
	assert.equal(existsSync(folder), false);
});

test('the plan line names the runtime a matrix leg is read from', async (t) => {
	const { lines } = await recordRun(t, {
		scripts: {
			'check (ci.yml)': groupScript(),
			'rust.yml: cargo test': '',
			'rust.yml: cargo fmt': '',
		},
	});
	assert.deepEqual(lines[0].runtime, {
		node: process.version,
		platform: process.platform,
		arch: process.arch,
	});
});

test('pre-push, which may let a push through on the pass record, never reaches the run record', () => {
	// What it imports, followed through the repository's own modules
	const seen = new Set();
	const visit = (file) => {
		if (seen.has(file)) return;
		seen.add(file);
		const text = readFileSync(file, 'utf8');
		for (const [, spec] of text.matchAll(
			/^\s*(?:import|export)\b[^'"]*?from\s+['"](\.[^'"]+)['"]/gm
		))
			visit(join(file, '..', spec));
	};
	visit(join(repoRoot, 'scripts', 'pre-push.mjs'));
	assert.ok(seen.size > 1, 'pre-push imports modules of its own');
	assert.ok(
		![...seen].some((file) => file.endsWith('verify-runs.mjs') || file.endsWith('affected.mjs')),
		[...seen].join('\n')
	);
});

test('a verify that ends before it reports fails, however it ended (#3475)', async (t) => {
	// In process: an exit with code 0 before `reported()` is turned into 1, with a line saying so;
	// after it, or with a code already set, nothing changes.
	const { EventEmitter } = await import('node:events');
	const proc = Object.assign(new EventEmitter(), { exitCode: undefined });
	const lines = [];
	failUnlessReported({ proc, log: (line) => lines.push(line) });
	proc.emit('exit', 0);
	assert.equal(proc.exitCode, 1);
	assert.match(lines.join('\n'), /ended before it reported/);

	const kept = Object.assign(new EventEmitter(), { exitCode: undefined });
	failUnlessReported({ proc: kept, log: () => {} });
	kept.emit('exit', 2);
	assert.equal(kept.exitCode, undefined, 'a failing exit is left as it is');

	const done = Object.assign(new EventEmitter(), { exitCode: undefined });
	const guard = failUnlessReported({ proc: done, log: () => {} });
	guard.reported();
	done.emit('exit', 0);
	assert.equal(done.exitCode, undefined, 'a verify that reported keeps its exit');

	// A real process: `process.exit(0)` before the report exits 1.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-guard-')));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'early.mjs');
	const runsModule = pathToFileURL(join(import.meta.dirname, 'verify-runs.mjs')).href;
	writeFileSync(
		file,
		`import { failUnlessReported } from ${JSON.stringify(runsModule)};\nfailUnlessReported();\nprocess.exit(0);\n`
	);
	const run = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30_000 });
	assert.equal(run.status, 1, run.stderr);
	assert.match(run.stderr, /ended before it reported/);
});

test('runIdFromEnv accepts a valid UUID (normalized lowercase) and ignores invalid values', () => {
	const upper = '123E4567-E89B-12D3-A456-426614174000';
	assert.equal(runIdFromEnv({ [RUN_ID_ENV]: `  ${upper}  ` }), upper.toLowerCase());
	assert.equal(runIdFromEnv({}), null);
	assert.equal(runIdFromEnv({ [RUN_ID_ENV]: '' }), null);
	assert.equal(runIdFromEnv({ [RUN_ID_ENV]: 'not-a-uuid' }), null);
	assert.equal(runIdFromEnv({ [RUN_ID_ENV]: `${upper}-extra` }), null);
});

test('startRun binds to AFD_VERIFY_RUN_ID when valid and falls back to random UUID otherwise', (t) => {
	const folder = join(temporary(t, 'afd-verify-runs-envid-'), 'runs');
	const expected = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
	const bound = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: null,
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: false, keepGoing: false, defaultBase: true },
		steps: [{ name: 'check (ci.yml)', workflow: 'ci.yml', run: 'pnpm check' }],
		env: { [RUN_ID_ENV]: expected.toUpperCase() },
	});
	assert.equal(bound.id, expected);

	const fallback = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: null,
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: false, keepGoing: false, defaultBase: true },
		steps: [{ name: 'check (ci.yml)', workflow: 'ci.yml', run: 'pnpm check' }],
		env: { [RUN_ID_ENV]: 'bogus' },
	});
	assert.notEqual(fallback.id, 'bogus');
	assert.match(fallback.id, /^[0-9a-f-]{36}$/);

	const lines = readLines(join(folder, RECORD_FILE));
	assert.equal(lines[0].run, expected);
	assert.equal(lines[1].run, fallback.id);
});

test('recordFailures writes bounded sanitized failures lines and handles invalid/unwritable inputs non-fatally', (t) => {
	const dir = temporary(t, 'afd-verify-runs-failures-');
	const folder = join(dir, 'runs');
	const runId = '11111111-2222-3333-4444-555555555555';

	assert.equal(sanitizeTestName('  a\nb\tc\x00d  '), 'a b c d');
	assert.equal(sanitizeTestName('   \n\t  '), null);
	assert.equal(sanitizeTestName('x'.repeat(MAX_FAILURE_NAME + 50)).length, MAX_FAILURE_NAME);

	// Invalid run id or empty test list writes nothing
	assert.equal(recordFailures({ folder, run: 'bad', tests: ['t1'] }), null);
	assert.equal(recordFailures({ folder, run: runId, tests: ['  ', ''] }), null);
	assert.equal(existsSync(folder), false);

	const many = Array.from({ length: MAX_FAILURES_TESTS + 25 }, (_, i) => `suite/test-${i}`);
	const written = recordFailures({
		folder,
		run: runId.toUpperCase(),
		tests: ['pkg/a.test.ts > fails\nwith newline', 'pkg/a.test.ts > fails\nwith newline', ...many],
		byStep: {
			'check (ci.yml)': ['pkg/a.test.ts > fails\nwith newline'],
			'botcore.yml: pytest': ['tests/test_a.py::test_one'],
		},
		now: () => Date.UTC(2026, 10, 30, 8, 0, 0),
	});
	assert.ok(written);
	assert.equal(written.kind, 'failures');
	assert.equal(written.run, runId);
	assert.equal(written.tests.length, MAX_FAILURES_TESTS);
	assert.equal(written.tests[0], 'pkg/a.test.ts > fails with newline');
	assert.equal(written.total, MAX_FAILURES_TESTS + 27);
	assert.deepEqual(
		{ ...written.by_step },
		{
			'check (ci.yml)': ['pkg/a.test.ts > fails with newline'],
			'botcore.yml: pytest': ['tests/test_a.py::test_one'],
		}
	);

	const lines = readLines(join(folder, RECORD_FILE));
	assert.equal(lines.length, 1);
	assert.deepEqual(lines[0], { ...written, by_step: { ...written.by_step } });

	// Unwritable path warns and returns null rather than throwing
	const blocker = join(dir, 'file-as-dir');
	writeFileSync(blocker, 'x');
	const warnings = [];
	const failed = recordFailures({
		folder: join(blocker, 'nested'),
		run: runId,
		tests: ['pkg/a.test.ts > fails'],
		warn: (msg) => warnings.push(msg),
	});
	assert.equal(failed, null);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /could not write the failures record/);
});

test('runsFolder treats empty XDG_STATE_HOME and LOCALAPPDATA as unset', () => {
	const home = 'fixture-home';
	assert.equal(
		runsFolder('lushly-dev/afd', { env: { XDG_STATE_HOME: '' }, platform: 'linux', home }),
		join(home, '.local', 'state', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
	assert.equal(
		runsFolder('lushly-dev/afd', { env: { LOCALAPPDATA: '' }, platform: 'win32', home }),
		join(home, 'AppData', 'Local', 'afd', 'verify-runs', 'lushly-dev', 'afd')
	);
});

test('fixtureEnvironment strips AFD_VERIFY_RUN_ID so child tests never inherit the lane id', () => {
	const cleaned = fixtureEnvironment({
		PATH: '/usr/bin',
		AFD_VERIFY_RUN_ID: '123e4567-e89b-12d3-a456-426614174000',
		GIT_DIR: '/tmp/git',
	});
	assert.equal('AFD_VERIFY_RUN_ID' in cleaned, false);
	assert.equal('GIT_DIR' in cleaned, false);
	assert.equal(cleaned.PATH, '/usr/bin');
});

test('recordFailures strips Unicode line breaks, handles __proto__ and step collisions, and caps total by_step names', (t) => {
	const folder = join(temporary(t, 'afd-verify-runs-edge-'), 'runs');
	const runId = '22222222-3333-4444-5555-666666666666';

	assert.equal(sanitizeTestName('a\u2028b\u2029c\u0085d'), 'a b c d');

	const protoKey = '__proto__';
	const byStep = Object.create(null);
	byStep[protoKey] = ['proto/a.test.ts > safe'];
	byStep['step\na'] = ['s/one.test.ts > first'];
	byStep['step\ta'] = ['s/two.test.ts > second', 's/one.test.ts > first'];
	const written = recordFailures({
		folder,
		run: runId,
		tests: ['pkg/u.test.ts > line\u2028break\u2029here\u0085end'],
		byStep,
	});
	assert.ok(written);
	assert.equal(written.tests[0], 'pkg/u.test.ts > line break here end');
	assert.equal(Object.hasOwn(written.by_step, protoKey), true);
	assert.deepEqual(written.by_step[protoKey], ['proto/a.test.ts > safe']);
	assert.deepEqual(written.by_step['step a'], ['s/one.test.ts > first', 's/two.test.ts > second']);
	const raw = readFileSync(join(folder, RECORD_FILE), 'utf8');
	assert.equal(/[\u0085\u2028\u2029]/.test(raw), false);

	// Total cap across all by_step entries is MAX_FAILURES_TESTS, while total counts every unique name
	// including steps past MAX_FAILURES_STEPS.
	const wideSteps = {};
	for (let i = 0; i < MAX_FAILURES_STEPS + 5; i += 1) {
		wideSteps[`step-${i}`] = Array.from({ length: 10 }, (_, j) => `step-${i}/t-${j}.test.ts`);
	}
	const capped = recordFailures({ folder, run: runId, tests: [], byStep: wideSteps });
	assert.ok(capped);
	const totalByStep = Object.values(capped.by_step).reduce((sum, list) => sum + list.length, 0);
	assert.equal(totalByStep, MAX_FAILURES_TESTS);
	assert.equal(capped.total, (MAX_FAILURES_STEPS + 5) * 10);
});

test('failUnlessReported records an end row on early exit, resists broken stderr, and handles Windows signals (#3461)', async (t) => {
	const { EventEmitter } = await import('node:events');
	const folder = join(temporary(t, 'afd-verify-early-end-'), 'runs');
	const mkRun = () =>
		startRun({
			folder,
			identity: { head: 'h', base: 'b', clean: true },
			tree: 't1',
			scope: { mode: 'affected', packages: [] },
			options: { all: false, skipCheck: false, keepGoing: true, defaultBase: true },
			steps: [{ name: 'check (ci.yml)', workflow: 'ci.yml', run: 'pnpm check' }],
		});

	// Early exit 0 sets exitCode = 1 and writes an end row even if stderr throws EPIPE.
	const proc0 = Object.assign(new EventEmitter(), { exitCode: undefined });
	const run0 = mkRun();
	const guard0 = failUnlessReported({
		proc: proc0,
		runs: run0,
		log: () => {
			throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
		},
	});
	proc0.emit('exit', 0);
	assert.equal(proc0.exitCode, 1);
	// Calling end again is idempotent (only one end line written).
	run0.end({ status: 'passed', treeAtEnd: 't2' });
	guard0.reported();

	// Early non-zero exit preserves its exit code and still writes an end row.
	const proc1 = Object.assign(new EventEmitter(), { exitCode: undefined });
	const run1 = mkRun();
	failUnlessReported({ proc: proc1, runs: run1, log: () => {} });
	proc1.emit('exit', 2);
	assert.equal(proc1.exitCode, undefined);

	const lines = readLines(join(folder, RECORD_FILE));
	const end0 = lines.filter((line) => line.run === run0.id && line.kind === 'end');
	assert.equal(end0.length, 1);
	assert.equal(end0[0].status, 'stopped');
	assert.equal(end0[0].interrupted, 'early-exit:0');
	assert.equal(end0[0].tree_at_end, null);

	const end1 = lines.filter((line) => line.run === run1.id && line.kind === 'end');
	assert.equal(end1.length, 1);
	assert.equal(end1[0].status, 'stopped');
	assert.equal(end1[0].interrupted, 'early-exit:2');

	// Windows signal guard listens on SIGBREAK and force-exits on a second signal after writing end.
	let forcedExit = null;
	const procWin = Object.assign(new EventEmitter(), {
		exitCode: undefined,
		exit: (code) => {
			forcedExit = code;
		},
	});
	const runWin = mkRun();
	const seenSignals = [];
	const guardWin = failUnlessReported({
		proc: procWin,
		runs: runWin,
		platform: 'win32',
		log: () => {},
		onSignal: (sig) => seenSignals.push(sig),
	});
	procWin.emit('SIGBREAK', 'SIGBREAK');
	assert.deepEqual(seenSignals, ['SIGBREAK']);
	assert.equal(guardWin.interrupted(), 'SIGBREAK');
	assert.equal(forcedExit, null);
	procWin.emit('SIGBREAK', 'SIGBREAK');
	assert.equal(forcedExit, signalExitCode('SIGBREAK'));
	guardWin.reported();
	const endWin = readLines(join(folder, RECORD_FILE)).filter(
		(line) => line.run === runWin.id && line.kind === 'end'
	);
	assert.equal(endWin.length, 1);
	assert.equal(endWin[0].interrupted, 'SIGBREAK');
});

test('stopVerifyChild uses taskkill /T /F on Windows and falls back to child.kill on failure (#3461)', () => {
	const calls = [];
	const killed = [];
	const sysRoot = ['C:', 'Windows'].join('\\');
	const expectedTaskkill = ['C:', 'Windows', 'System32', 'taskkill.exe'].join('\\');
	stopVerifyChild({ pid: 4321, kill: (sig) => killed.push(sig) }, 'SIGTERM', {
		platform: 'win32',
		env: { SystemRoot: sysRoot },
		runSync: (cmd, args) => {
			calls.push([cmd, args]);
			return { status: 0 };
		},
	});
	assert.deepEqual(calls, [[expectedTaskkill, ['/T', '/F', '/PID', '4321']]]);
	assert.deepEqual(killed, []);

	stopVerifyChild({ pid: 9999, kill: (sig) => killed.push(sig) }, 'SIGTERM', {
		platform: 'win32',
		env: {},
		runSync: () => ({ status: 1 }),
	});
	assert.deepEqual(killed, ['SIGTERM']);
});

test('runPlan stops immediately on interruption even under --keep-going (#3461)', async (t) => {
	const folder = join(temporary(t, 'afd-verify-interrupted-plan-'), 'runs');
	const steps = [
		{ name: 'step-1', workflow: 'ci.yml', run: 'echo 1' },
		{ name: 'step-2', workflow: 'ci.yml', run: 'echo 2' },
	];
	const runs = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: 't1',
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: false, keepGoing: true, defaultBase: true },
		steps,
	});
	let signal = null;
	const executed = [];
	await assert.rejects(
		runPlan({
			steps,
			runs,
			keepGoing: true,
			isInterrupted: () => signal,
			execute: async (step) => {
				executed.push(step.name);
				// Signal arrives right after step-1 finishes, before step-2 starts.
				signal = 'SIGTERM';
			},
		}),
		(err) => err.signal === 'SIGTERM' && err.status === signalExitCode('SIGTERM')
	);
	assert.deepEqual(executed, ['step-1'], 'step-2 must not start after interruption');
});

test('a signalled verify running spawnStep with --keep-going exits non-zero and writes a stopped end row (#3461)', async (t) => {
	if (process.platform === 'win32') return;
	const dir = temporary(t, 'afd-verify-signal-e2e-');
	const folder = join(dir, 'runs');
	const ready = join(dir, 'ready');
	const step2Ran = join(dir, 'step2-ran');
	const script = join(dir, 'runner.mjs');
	const runsModule = pathToFileURL(join(import.meta.dirname, 'verify-runs.mjs')).href;
	writeFileSync(
		script,
		[
			`import { writeFileSync } from 'node:fs';`,
			`import { failUnlessReported, runRecorded, spawnStep, startRun, stopVerifyChild } from ${JSON.stringify(runsModule)};`,
			`let active = null;`,
			`const steps = [`,
			`  { name: 'slow-step', workflow: 'ci.yml', run: 'sleep' },`,
			`  { name: 'after-step', workflow: 'ci.yml', run: 'touch' },`,
			`];`,
			`const guard = failUnlessReported({ onSignal: (sig) => stopVerifyChild(active, sig) });`,
			`const runs = startRun({`,
			`  folder: ${JSON.stringify(folder)},`,
			`  identity: { head: 'h', base: 'b', clean: true },`,
			`  tree: 't1',`,
			`  scope: { mode: 'affected', packages: [] },`,
			`  options: { all: false, skipCheck: false, keepGoing: true, defaultBase: true },`,
			`  steps,`,
			`});`,
			`guard.attachRuns(runs);`,
			`try {`,
			`  await runRecorded({`,
			`    steps,`,
			`    runs,`,
			`    keepGoing: true,`,
			`    interrupted: guard.interrupted,`,
			`    treeAtEnd: () => 't1',`,
			`    report: () => guard.reported(),`,
			`    execute: async (step) => {`,
			`      if (step.name === 'slow-step') {`,
			`        await spawnStep(process.execPath, ['-e', ${JSON.stringify(
				`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`
			)}], { onChild: (c) => { active = c; } });`,
			`      } else {`,
			`        writeFileSync(${JSON.stringify(step2Ran)}, 'ran');`,
			`      }`,
			`    },`,
			`  });`,
			`} catch (error) {`,
			`  process.exitCode = error.status || 1;`,
			`}`,
			``,
		].join('\n')
	);
	const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
	try {
		const deadline = Date.now() + 10_000;
		while (!existsSync(ready) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(existsSync(ready), true, 'child step started');
		child.kill('SIGTERM');
		let timer;
		const exit = await Promise.race([
			new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal }))),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error('timed out waiting for signalled verify to exit')),
					10_000
				);
				timer.unref();
			}),
		]);
		clearTimeout(timer);
		assert.equal(exit.code, signalExitCode('SIGTERM'));
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
	}
	assert.equal(existsSync(step2Ran), false, 'step 2 did not run under --keep-going after SIGTERM');
	const lines = readLines(join(folder, RECORD_FILE));
	const stepLine = lines.find((line) => line.kind === 'step');
	const endLine = lines.find((line) => line.kind === 'end');
	assert.equal(stepLine?.result, 'stopped');
	assert.equal(endLine?.status, 'stopped');
	assert.equal(endLine?.interrupted, 'SIGTERM');
	assert.equal(endLine?.tree_at_end, null);
});

test('POSIX stopVerifyChild signals the process group so shell descendants die on SIGTERM (review pass 1)', async (t) => {
	// Unit check: POSIX calls killGroup(-pid) first, falling back to child.kill on error.
	const groups = [];
	const fallback = [];
	stopVerifyChild({ pid: 555, kill: (sig) => fallback.push(sig) }, 'SIGTERM', {
		platform: 'linux',
		killGroup: (pid, sig) => groups.push([pid, sig]),
	});
	assert.deepEqual(groups, [[555, 'SIGTERM']]);
	assert.deepEqual(fallback, []);

	if (process.platform === 'win32') return;
	// End-to-end: shell: true spawns a Node grandchild; stopVerifyChild kills the whole group.
	const dir = temporary(t, 'afd-verify-pgroup-');
	const pidFile = join(dir, 'grandchild.pid');
	const { spawnStep } = await import('./verify-runs.mjs');
	let active = null;
	const grandchildCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
		`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n'); setInterval(() => {}, 1000);`
	)}`;
	const running = spawnStep(grandchildCmd, null, {
		shell: true,
		onChild: (c) => {
			active = c;
		},
	});
	let grandchildPid = 0;
	let timer;
	try {
		const deadline = Date.now() + 10_000;
		let pidText = '';
		while (!/^\d+\n$/.test(pidText) && Date.now() < deadline) {
			if (existsSync(pidFile)) pidText = readFileSync(pidFile, 'utf8');
			if (!/^\d+\n$/.test(pidText)) await new Promise((r) => setTimeout(r, 25));
		}
		assert.match(pidText, /^\d+\n$/, 'grandchild wrote newline-terminated pid');
		grandchildPid = Number(pidText.trim());
		assert.ok(grandchildPid > 0, 'grandchild pid is positive');
		stopVerifyChild(active, 'SIGTERM');
		await Promise.race([
			assert.rejects(running, (err) => err.signal === 'SIGTERM' || err.status !== 0),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('spawnStep hung')), 10_000);
				timer.unref();
			}),
		]);
		clearTimeout(timer);
		const waitDead = Date.now() + 5_000;
		let alive = true;
		while (alive && Date.now() < waitDead) {
			try {
				process.kill(grandchildPid, 0);
				await new Promise((r) => setTimeout(r, 25));
			} catch {
				alive = false;
			}
		}
		assert.equal(alive, false, 'grandchild process exited when process group was signalled');
	} finally {
		clearTimeout(timer);
		if (active) stopVerifyChild(active, 'SIGKILL');
		if (grandchildPid > 0) {
			try {
				process.kill(grandchildPid, 'SIGKILL');
			} catch {}
		}
	}
});

test('closing a run removes interrupted package reports and leaves another run intact', (t) => {
	const dir = temporary(t, 'afd-package-');
	const run = localTimeoutRun({ TMPDIR: dir, TMP: dir, TEMP: dir });
	const other = localTimeoutRun({});
	t.after(() => other.close());
	t.after(() => run.close());
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
	// Stop the package process at the pnpm boundary, before its finally can run.
	const stub = join(dir, 'stop.cjs');
	writeFileSync(
		stub,
		`
		require('node:child_process').spawnSync = (...args) => {
			const { env } = args.at(-1);
			require('node:fs').writeFileSync('path', env.AFD_VITEST_REPORT);
			process.exit(143);
		};
		require('node:module').syncBuiltinESMExports();
	`
	);
	const child = spawnSync(
		process.execPath,
		['--require', stub, join(import.meta.dirname, 'verify-timeouts.mjs')],
		{
			cwd: dir,
			env: { ...process.env, ...run.env },
		}
	);
	assert.equal(child.status, 143, child.stderr?.toString());
	const report = dirname(readFileSync(join(dir, 'path'), 'utf8'));
	assert.ok(existsSync(report));
	run.close();
	assert.equal(existsSync(report), false);
	assert.ok(existsSync(join(other.env.AFD_TIMEOUT_RUN, 'request.json')));
});

test('runPlan stops on direct child signal under --keep-going and on interruption during --retry-failed (review pass 1)', async (t) => {
	const folder = join(temporary(t, 'afd-verify-direct-signal-'), 'runs');
	// Direct child signal stops later steps under --keep-going and records interrupted in end.
	const directSteps = [
		{ name: 'killed-step', workflow: 'ci.yml', run: 'echo 1' },
		{ name: 'later-step', workflow: 'ci.yml', run: 'echo 2' },
	];
	const directRuns = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: 't1',
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: false, keepGoing: true, defaultBase: true },
		steps: directSteps,
	});
	const ranDirect = [];
	const directResults = await runRecorded({
		steps: directSteps,
		runs: directRuns,
		keepGoing: true,
		treeAtEnd: () => 't1',
		execute: async (step) => {
			ranDirect.push(step.name);
			throw Object.assign(new Error('killed'), {
				signal: 'SIGTERM',
				status: 143,
				group: { timeoutFiles: [{ file: 'slow.test.ts' }] },
			});
		},
	});
	assert.deepEqual(ranDirect, ['killed-step'], 'later-step must not start after direct SIGTERM');
	assert.equal(directResults.length, 1);
	assert.equal(directResults[0].result, 'stopped');
	const directEnd = readLines(join(folder, RECORD_FILE)).find(
		(line) => line.run === directRuns.id && line.kind === 'end'
	);
	assert.equal(directEnd?.status, 'stopped');
	assert.equal(directEnd?.interrupted, 'SIGTERM');

	// Interruption mid-retry under --retry-failed records stopped retry, skips later retries, and rejects.
	const retrySteps = [
		{ name: 'flaky-a', workflow: 'ci.yml', run: 'echo a' },
		{ name: 'flaky-b', workflow: 'ci.yml', run: 'echo b' },
	];
	const retryRuns = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: 't1',
		scope: { mode: 'affected', packages: [] },
		options: {
			all: false,
			skipCheck: false,
			keepGoing: false,
			retryFailed: true,
			defaultBase: true,
		},
		steps: retrySteps,
	});
	const counts = {};
	let signal = null;
	await assert.rejects(
		runPlan({
			steps: retrySteps,
			runs: retryRuns,
			retryFailed: true,
			isInterrupted: () => signal,
			log: () => {},
			execute: async (step) => {
				counts[step.name] = (counts[step.name] ?? 0) + 1;
				if (step.name === 'flaky-a' && counts[step.name] === 2) {
					signal = 'SIGTERM';
					throw Object.assign(new Error('interrupted retry'), { signal: 'SIGTERM', status: 143 });
				}
				throw new Error('first attempt failed');
			},
		}),
		(err) => err.signal === 'SIGTERM' && err.status === signalExitCode('SIGTERM')
	);
	assert.deepEqual(
		counts,
		{ 'flaky-a': 2, 'flaky-b': 1 },
		'flaky-b is not retried after interruption'
	);
	const retryLines = readLines(join(folder, RECORD_FILE)).filter(
		(line) => line.run === retryRuns.id && line.kind === 'retry'
	);
	assert.equal(retryLines.length, 1);
	assert.equal(retryLines[0].result, 'stopped');
});

test('writeSummary rejects on closed stderr pipe so runRecorded records stopped and fails non-zero (review pass 1)', async (t) => {
	const { writeSummary } = await import('./verify-runs.mjs');
	assert.equal(typeof writeSummary, 'function', 'writeSummary must be exported');
	const folder = join(temporary(t, 'afd-verify-epipe-'), 'runs');
	const steps = [{ name: 'ok-step', workflow: 'ci.yml', run: 'echo ok' }];
	const runs = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: 't1',
		scope: { mode: 'affected', packages: [] },
		options: { all: false, skipCheck: false, keepGoing: false, defaultBase: true },
		steps,
	});
	const brokenStream = new Writable({
		write(_chunk, _enc, cb) {
			queueMicrotask(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
		},
	});
	let markedReported = false;
	await assert.rejects(
		runRecorded({
			steps,
			runs,
			treeAtEnd: () => 't1',
			execute: async () => {},
			report: async (ran) => {
				await writeSummary(
					ran.map((r) => r.name),
					{ stream: brokenStream }
				);
				markedReported = true;
			},
		}),
		(err) => err.code === 'EPIPE' && err.status === 1
	);
	assert.equal(markedReported, false, 'guard is never marked reported when summary write fails');
	const endLine = readLines(join(folder, RECORD_FILE)).find(
		(line) => line.run === runs.id && line.kind === 'end'
	);
	assert.equal(endLine?.status, 'stopped');
	assert.equal(endLine?.interrupted, 'summary-write:EPIPE');
	assert.equal(endLine?.tree_at_end, null);
});

test('failUnlessReported escalates a second signal to SIGKILL before force-exiting (review pass 1)', async () => {
	const { EventEmitter } = await import('node:events');
	const seenSignals = [];
	let exitCode = null;
	const proc = Object.assign(new EventEmitter(), {
		exitCode: undefined,
		exit: (code) => {
			exitCode = code;
		},
	});
	const guard = failUnlessReported({
		proc,
		log: () => {},
		onSignal: (sig) => seenSignals.push(sig),
	});
	proc.emit('SIGTERM', 'SIGTERM');
	proc.emit('SIGTERM', 'SIGTERM');
	assert.deepEqual(seenSignals, ['SIGTERM', 'SIGKILL']);
	assert.equal(exitCode, signalExitCode('SIGTERM'));
	guard.reported();
});

test('writeStderrBestEffort absorbs async EPIPE and direct signal on retry records interrupted (review pass 3)', async (t) => {
	const { writeStderrBestEffort } = await import('./verify-runs.mjs');
	assert.equal(typeof writeStderrBestEffort, 'function', 'writeStderrBestEffort must be exported');
	const broken = new Writable({
		write(_chunk, _enc, cb) {
			queueMicrotask(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
		},
	});
	writeStderrBestEffort('[verify] run recorded', broken);
	await new Promise((resolve) => setTimeout(resolve, 20));

	// A retry directly killed by a signal records interrupted and tree_at_end: null in end.
	const folder = join(temporary(t, 'afd-verify-retry-direct-signal-'), 'runs');
	const steps = [{ name: 'flaky', workflow: 'ci.yml', run: 'echo flaky' }];
	const runs = startRun({
		folder,
		identity: { head: 'h', base: 'b', clean: true },
		tree: 't1',
		scope: { mode: 'affected', packages: [] },
		options: {
			all: false,
			skipCheck: false,
			keepGoing: false,
			retryFailed: true,
			defaultBase: true,
		},
		steps,
	});
	let attempts = 0;
	let treeAtEndCalled = false;
	await runRecorded({
		steps,
		runs,
		retryFailed: true,
		treeAtEnd: () => {
			treeAtEndCalled = true;
			return 't1';
		},
		execute: async () => {
			attempts += 1;
			if (attempts === 1) throw new Error('first fail');
			throw Object.assign(new Error('killed on retry'), { signal: 'SIGKILL', status: 137 });
		},
	});
	assert.equal(treeAtEndCalled, false, 'treeAtEnd is skipped when retry was killed by a signal');
	const endLine = readLines(join(folder, RECORD_FILE)).find(
		(line) => line.run === runs.id && line.kind === 'end'
	);
	assert.equal(endLine?.status, 'stopped');
	assert.equal(endLine?.interrupted, 'SIGKILL');
	assert.equal(endLine?.tree_at_end, null);
});
