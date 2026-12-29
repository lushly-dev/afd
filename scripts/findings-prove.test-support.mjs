/** What findings-prove.test.mjs and findings-prove-added.test.mjs share: two files, so their builds run side by side. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './findings.mjs';

export const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
export const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
export const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
/**
 * A test that needs real tools skips without them on a machine that lacks them, but never where
 * `AFD_REQUIRE_TOOLS=1`: ci.yml sets it and installs uv (its runner has cargo), so there a missing
 * tool fails the test instead of passing it unrun (lushly-dev/afd#3260).
 */
const required = process.env.AFD_REQUIRE_TOOLS === '1';
export const needs = (tools) => {
	const missing = Object.entries(tools)
		.filter(([, present]) => !present)
		.map(([name]) => name);
	return missing.length && !required ? `needs ${missing.join(' and ')}` : false;
};
export const assertTools = (tools) => {
	for (const [name, present] of Object.entries(tools))
		assert.ok(
			present,
			`${name} is missing, and AFD_REQUIRE_TOOLS asks for it (ci.yml installs it)`
		);
};
// Every run here, in this process and in the processes it starts, takes its temporary
// directories from one of its own, so that the `afd-proof-*` log folders a proof keeps for a
// person to read are removed with it (#3989).
const ownTemporary = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-prove-test-')));
// A compiler cache daemon can outlive this suite and retain its deleted temp root.
// Empty values also override Cargo config. Keep the real rustc and Cargo proof steps.
process.env.RUSTC_WRAPPER = '';
process.env.RUSTC_WORKSPACE_WRAPPER = '';
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = ownTemporary;
export const temporary = [];
after(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
	rmSync(ownTemporary, { recursive: true, force: true });
});

/** The environment for fixtures: none of the hook's GIT_ variables, and not this runner's context. */
export const environment = Object.fromEntries(
	Object.entries(process.env).filter(
		([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT'
	)
);
export const gitIn =
	(cwd) =>
	(args, { env, input } = {}) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: { ...environment, ...env },
			input,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});

/** Botcore's two commands as the proof calls them, recording each call. */
export function fakeBotcore(root, calls, { onRemove, onRead, keep = false } = {}) {
	return async (args, { input } = {}) => {
		calls.push(args);
		if (args[0] === 'disk-remove-proof') {
			if (args[1] === '--repo')
				return {
					code: 0,
					stdout: JSON.stringify({ success: true, data: { removed: [], kept: [] } }),
				};
			onRemove?.();
			if (keep)
				return {
					code: 1,
					stdout: JSON.stringify({ success: false, error: { code: 'DISK_PROOF_RUNNING' } }),
				};
			gitIn(root)(['worktree', 'remove', '--force', '--force', args[1]]);
			return {
				code: 0,
				stdout: JSON.stringify({ success: true, data: { removed: [{ path: args[1] }] } }),
			};
		}
		if (args[0] === 'failing-tests-read') {
			onRead?.();
			// As Botcore's CLI: --file reads only inside the call's target, so the log comes on stdin.
			if (args.includes('--file') || input === undefined)
				return {
					code: 1,
					stdout: JSON.stringify({
						success: false,
						error: {
							code: 'PATH_OUTSIDE_TARGET',
							message: `Path is outside the selected target: ${args[args.indexOf('--file') + 1]}`,
						},
					}),
				};
			const log = String(input).split(/\r?\n/);
			const tests = [];
			let summary = false;
			let location = null;
			for (const line of log) {
				if (line === '✖ failing tests:') summary = true;
				else if (summary && line.startsWith('test at ')) location = line.slice(8);
				else if (summary && location && line.startsWith('✖ ')) {
					tests.push(`${location}: ${line.slice(2).replace(/ \([\d.]+m?s\)$/, '')}`);
					location = null;
				} else {
					const pytest = /^(?:FAILED|ERROR) (\S+?\.py(?:::.+?)?)(?: - .*)?$/.exec(line);
					if (pytest) tests.push(pytest[1]);
				}
			}
			const code = Number(args[args.indexOf('--exit-code') + 1]);
			const reasons =
				tests.length || code === 0 ? [] : [`the run exited ${code} and named no failing test`];
			return {
				code: 0,
				stdout: JSON.stringify({
					success: true,
					data: { tests, other_failure: reasons.length > 0, reasons, exit_code: code },
				}),
			};
		}
		throw new Error(`unexpected Botcore call ${args.join(' ')}`);
	};
}

export const CANARY = 'CANARY-7f3a';

export function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-')));
	temporary.push(root);
	const git = gitIn(root);
	git(['init', '--quiet', '--initial-branch', 'work']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['config', 'commit.gpgsign', 'false']);
	git(['remote', 'add', 'origin', 'https://github.com/fixture/repo.git']);
	mkdirSync(join(root, 'scripts'));
	// The defect: add subtracts.
	writeFileSync(join(root, 'scripts/add.mjs'), 'export const add = (a, b) => a - b;\n');
	writeFileSync(
		join(root, 'scripts/old.test.mjs'),
		"import test from 'node:test';\ntest('old', () => {});\n"
	);
	git(['add', '.']);
	git(['commit', '--quiet', '-m', 'start']);
	const cli = (argv, input) =>
		run(argv, { git, root, readInput: () => input, now: Date.parse('2030-01-02T00:00:00Z') });
	return { root, git, cli };
}

/** Every file git sees in the working tree (tracked, changed, untracked), hashed. */
export function treeHash(root) {
	const git = gitIn(root);
	const files = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
		.split('\0')
		.filter(Boolean)
		.sort();
	const hash = createHash('sha256');
	for (const file of files) {
		hash.update(file);
		hash.update(existsSync(join(root, file)) ? readFileSync(join(root, file)) : 'gone');
	}
	hash.update(git(['status', '--porcelain=v1', '-z']));
	return hash.digest('hex');
}

export const test = (name, body) => `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from './add.mjs';
// ${CANARY} in the file's contents
test('${name}', () => {
	console.log('${CANARY} in the output');
	${body}
});
`;

/** Records findings on the reviewed (defective) state, then fixes it and writes tests for them. */
export function reviewed(fx, findings) {
	const tree = fx.cli(['snapshot']).out;
	const report = findings
		.map(
			(_, n) =>
				`BLOCKER scripts/add.mjs:1 — finding ${n + 1}. Evidence: read. Fix: plus. Class: logic`
		)
		.join('\n');
	const added = fx.cli(
		[
			'add',
			'--report',
			'-',
			'--reviewer',
			'Claude Opus 5.5',
			'--effort',
			'high',
			'--dispositions',
			findings.map(() => 'valid').join(','),
		],
		report
	);
	assert.equal(added.code, 0, added.out);
	// The fix is made before its tests are written.
	writeFileSync(join(fx.root, 'scripts/add.mjs'), 'export const add = (a, b) => a + b;\n');
	for (const [n, finding] of findings.entries()) {
		for (const [path, content] of Object.entries(finding.files ?? {}))
			writeFileSync(join(fx.root, path), content);
		const amended = fx.cli(['amend', '--finding', String(n + 1), ...finding.amend]);
		assert.equal(amended.code, 0, amended.out);
	}
	return tree;
}
