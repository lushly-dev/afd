import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cacheInputs, decide, main } from './push-tested.mjs';

const workflows = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
const workflow = (file) => readFileSync(join(workflows, file), 'utf8');

const SHA = 'a'.repeat(40);
const BEFORE = 'b'.repeat(40);
const main_ = { ref: 'refs/heads/main', before: BEFORE };

test('skips a push to main the queue passed when it changes no cache input', () => {
	const decision = decide({ ...main_, files: ['packages/core/src/index.ts'], tested: true });
	assert.equal(decision.run, false);
});

test('runs whenever the skip is not proven', () => {
	const files = ['packages/core/src/index.ts'];
	assert.equal(decide({ ...main_, files, tested: false }).run, true);
	assert.equal(decide({ ...main_, files, tested: null }).run, true);
	assert.equal(decide({ ...main_, files: null, tested: true }).run, true);
	assert.equal(decide({ ...main_, before: '0'.repeat(40), files, tested: true }).run, true);
	assert.equal(decide({ ...main_, before: '', files, tested: true }).run, true);
	// A tag push, as publish-* calls the queued suites with.
	assert.equal(decide({ ...main_, ref: 'refs/tags/rust-v1.0.0', files, tested: true }).run, true);
	assert.equal(decide({ ...main_, ref: 'refs/heads/other', files, tested: true }).run, true);
});

test('runs a tested push that changes a cache input, so main saves the new key', () => {
	for (const file of [
		'Cargo.lock',
		'endpoints/umbel/Cargo.lock',
		'packages/rust/Cargo.toml',
		'rust-toolchain.toml',
		'endpoints/loam-os/rust-toolchain',
		'.cargo/config.toml',
		'endpoints/umbel/.cargo/config.toml',
		'pnpm-lock.yaml',
		'.nvmrc',
		'python/uv.lock',
		'endpoints/botcore/pyproject.toml',
		'alfred/requirements-dev.txt',
		'packages/cpp/cmake/AfdDependencies.cmake',
		'.github/workflows/rust.yml',
		'.github/actions/setup-node-pnpm/action.yml',
	]) {
		const decision = decide({ ...main_, files: ['README.md', file], tested: true });
		assert.equal(decision.run, true, file);
		assert.ok(decision.reason.includes(file), decision.reason);
	}
});

test('does not read look-alike paths as cache inputs', () => {
	assert.deepEqual(
		cacheInputs([
			'docs/Cargo.lock.md',
			'packages/pnpm-lock.yaml',
			'docs/.nvmrc.md',
			'docs/github/workflows/x.yml',
			'scripts/uv.lock.mjs',
		]),
		[]
	);
});

function fakeFetch(routes) {
	const calls = [];
	const impl = async (url) => {
		calls.push(url);
		for (const [part, reply] of routes) {
			if (url.includes(part)) {
				if (reply instanceof Error) throw reply;
				return {
					ok: reply.status === undefined,
					status: reply.status ?? 200,
					json: async () => reply,
				};
			}
		}
		throw new Error(`unexpected ${url}`);
	};
	return { impl, calls };
}

function env(extra = {}) {
	const output = join(mkdtempSync(join(tmpdir(), 'push-tested-')), 'out');
	return {
		GITHUB_REPOSITORY: 'lushly-dev/afd',
		GITHUB_REF: 'refs/heads/main',
		GITHUB_SHA: SHA,
		GITHUB_TOKEN: 'token',
		GITHUB_OUTPUT: output,
		PUSH_BEFORE: BEFORE,
		...extra,
	};
}

test('main writes run=false for a commit with a merge-group verdict and no cache input', async () => {
	const { impl, calls } = fakeFetch([
		[
			'/actions/workflows/ci-ok.yml/runs?',
			{ workflow_runs: [{ head_sha: SHA, conclusion: 'success' }] },
		],
		[`/compare/${BEFORE}...${SHA}`, { files: [{ filename: 'packages/core/src/a.ts' }] }],
	]);
	const vars = env();
	const decision = await main(vars, impl);
	assert.equal(decision.run, false);
	assert.equal(readFileSync(vars.GITHUB_OUTPUT, 'utf8'), 'run=false\n');
	assert.match(calls[0], /head_sha=a{40}&event=merge_group&status=success/);
});

test('main runs the suites a release on main calls, whatever the queue passed', async () => {
	const { impl, calls } = fakeFetch([]);
	const called = {
		WORKFLOW_FILE: 'loam.yml',
		GITHUB_WORKFLOW_REF: 'lushly-dev/afd/.github/workflows/release.yml@refs/heads/main',
	};
	const decision = await main(env(called), impl);
	assert.equal(decision.run, true);
	assert.match(decision.reason, /release\.yml/);
	assert.equal(calls.length, 0);
	// A suite's own push names itself, and is decided as before.
	const own = fakeFetch([
		[
			'/actions/workflows/ci-ok.yml/runs?',
			{ workflow_runs: [{ head_sha: SHA, conclusion: 'success' }] },
		],
		['/compare/', { files: [{ filename: 'packages/core/src/a.ts' }] }],
	]);
	const itself = {
		...called,
		GITHUB_WORKFLOW_REF: 'lushly-dev/afd/.github/workflows/loam.yml@refs/heads/main',
	};
	assert.equal((await main(env(itself), own.impl)).run, false);
});

test('main runs the suites when a read fails or finds no verdict', async () => {
	const failing = fakeFetch([['/actions/workflows/', { status: 403 }]]);
	assert.equal((await main(env(), failing.impl)).run, true);

	const thrown = fakeFetch([['/actions/workflows/', new Error('network')]]);
	assert.equal((await main(env(), thrown.impl)).run, true);

	const none = fakeFetch([['/actions/workflows/', { workflow_runs: [] }]]);
	assert.equal((await main(env(), none.impl)).run, true);
	assert.equal(none.calls.length, 1, 'an untested commit needs no compare');

	const otherSha = fakeFetch([
		['/actions/workflows/', { workflow_runs: [{ head_sha: BEFORE, conclusion: 'success' }] }],
	]);
	assert.equal((await main(env(), otherSha.impl)).run, true);

	const truncated = fakeFetch([
		['/actions/workflows/', { workflow_runs: [{ head_sha: SHA, conclusion: 'success' }] }],
		['/compare/', { files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` })) }],
	]);
	assert.equal((await main(env(), truncated.impl)).run, true);

	const compareFails = fakeFetch([
		['/actions/workflows/', { workflow_runs: [{ head_sha: SHA, conclusion: 'success' }] }],
		['/compare/', { status: 404 }],
	]);
	assert.equal((await main(env(), compareFails.impl)).run, true);
});

test('main reads nothing for a tag push', async () => {
	const { impl, calls } = fakeFetch([]);
	const vars = env({ GITHUB_REF: 'refs/tags/botcore-v1.0.0' });
	assert.equal((await main(vars, impl)).run, true);
	assert.equal(calls.length, 0);
	assert.equal(readFileSync(vars.GITHUB_OUTPUT, 'utf8'), 'run=true\n');
});

test('main runs the suites when a rename moves a cache input away or the compare lists no files', async () => {
	const verdict = [
		'/actions/workflows/',
		{ workflow_runs: [{ head_sha: SHA, conclusion: 'success' }] },
	];
	const renamed = fakeFetch([
		verdict,
		[
			'/compare/',
			{
				files: [
					{
						filename: 'packages/rust/Cargo.disabled',
						previous_filename: 'packages/rust/Cargo.lock',
					},
				],
			},
		],
	]);
	assert.equal((await main(env(), renamed.impl)).run, true);

	const empty = fakeFetch([verdict, ['/compare/', {}]]);
	assert.equal((await main(env(), empty.impl)).run, true);
});

/** Each top-level job's block in a workflow file, by name. */
function jobs(text) {
	const body = text.slice(text.indexOf('\njobs:\n'));
	const found = new Map();
	for (const block of body.split(/\n(?= {2}[\w-]+:\s*$)/m).slice(1)) {
		found.set(block.match(/^ {2}([\w-]+):/)[1], block);
	}
	return found;
}

test('queue.yml runs push-tested.mjs for pushes to main, with what it reads', () => {
	const queue = workflow('queue.yml');
	assert.match(queue, /^ {2}actions: read$/m);
	const step = queue
		.split(/\n(?= {6}- )/)
		.find((block) =>
			block.startsWith(
				"      - if: github.event_name == 'push' && github.ref == 'refs/heads/main'\n"
			)
		);
	assert.ok(step, 'queue.yml has the push-to-main checkout step');
	assert.match(step, /^ {8}uses: actions\/checkout@/m);
	assert.match(step, /^ {12}scripts\/push-tested\.mjs$/m);
	assert.match(queue, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
	assert.match(queue, /PUSH_BEFORE: \$\{\{ github\.event\.before \}\}/);
	assert.match(
		queue,
		/elif \[ "\$GITHUB_EVENT_NAME" = push \] && \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\n\s+node scripts\/push-tested\.mjs\n/
	);
});

test('every queued workflow has a daily backstop run, and every caller grants the queue job actions: read', () => {
	const files = readdirSync(workflows).filter((file) => file.endsWith('.yml'));
	const queued = files.filter((file) =>
		workflow(file).includes('uses: ./.github/workflows/queue.yml')
	);
	assert.ok(queued.length > 10);
	for (const file of queued) {
		assert.match(workflow(file), /^ {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \*'$/m, file);
	}
	// GitHub refuses at startup a nested job that asks for more than its caller granted.
	let callers = 0;
	for (const file of files) {
		for (const [name, block] of jobs(workflow(file))) {
			const called = block.match(/^ {4}uses: \.\/\.github\/workflows\/([\w-]+\.yml)/m)?.[1];
			if (!called || !queued.includes(called)) continue;
			callers++;
			assert.match(
				block,
				/^ {4}permissions:\n(?: {6}[\w-]+: \w+\n)*? {6}actions: read$/m,
				`${file} ${name}`
			);
		}
	}
	assert.ok(callers >= 5, `found ${callers} callers of queued workflows`);
});
