/**
 * Checkouts that outlive a stalled GitHub connection (lushly-dev/afd#5395).
 *
 * actions/checkout retries its fetch and nothing else, so file contents must come with the fetch,
 * and the five-minute queue job repeats a checkout only when its first fetch stalled or crawls: it
 * has read all it received, and far less than normal, or nothing, goes on arriving (#5815, #5899).
 * The scope jobs, whose `affected.mjs gate` steps read the diff, fetch enough of it at once (#5398).
 * The queue step runs here as queue.yml holds it, against real Git processes.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateWorkflowYaml } from './ci/check-workflow-yaml.mjs';

const root = join(import.meta.dirname, '..');
const job = (file, name) =>
	validateWorkflowYaml(readFileSync(join(root, '.github/workflows', file), 'utf8')).value.jobs[
		name
	];
const checkouts = ({ steps }) =>
	(steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@'));

/** Every job that asks `affected.mjs gate` what to run, by workflow and job. */
const scopes = Object.fromEntries(
	readdirSync(join(root, '.github/workflows')).flatMap((file) => {
		const { jobs } = validateWorkflowYaml(
			readFileSync(join(root, '.github/workflows', file), 'utf8')
		).value;
		return Object.entries(jobs)
			.filter(([, { steps }]) => steps?.some(({ run }) => run?.includes('affected.mjs gate')))
			.map(([id, scope]) => [`${file} ${id}`, scope]);
	})
);
const SCOPE_JOBS = [
	'conformance.yml scope',
	'fast-af.yml scope',
	'health-dashboard.yml scope',
	'loam-desktop.yml scope',
	'loam-plugins.yml scope',
	'loam.yml scope',
	'specimen.yml scope',
	'umbel.yml scope',
	'violet.yml scope',
];

const queue = job('queue.yml', 'queue');
const first = queue.steps.find((step) => step.id === 'first');
const repeat = checkouts(queue).find((step) => step.if.includes('steps.first'));
const named = (name) => queue.steps.find((step) => step.name === name);
const allow = named('Allow one repeat of a stalled checkout');
const again = named('Say that the repeat failed too');
const confirm = named('Confirm the commit under test');

const git = (cwd, ...args) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();

/** A folder for one test, removed after it, with a workspace and a runner temp folder in it. */
function scratch(t) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-recovery-')));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	for (const name of ['workspace', 'temp', 'other']) mkdirSync(join(base, name));
	return { base, workspace: join(base, 'workspace'), temp: join(base, 'temp') };
}

/** A repository whose second commit changes a file, served with filters as GitHub serves them. */
function upstream(base) {
	const path = join(base, 'upstream');
	mkdirSync(path);
	git(path, 'init', '-q', '-b', 'main');
	git(path, 'config', 'uploadpack.allowFilter', 'true');
	git(path, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
	for (const text of ['old', 'new']) {
		writeFileSync(join(path, 'file.txt'), text);
		git(path, 'add', '.');
		git(path, 'commit', '-q', '-m', text);
	}
	return { url: `file://${path}`, head: git(path, 'rev-parse', 'HEAD'), path };
}

/** Fetches `head` as the action does with these inputs, then checks it out with the remote cut off. */
function offline(base, name, url, head, { 'fetch-depth': depth, filter }) {
	const path = join(base, name);
	mkdirSync(path);
	git(path, 'init', '-q');
	git(path, 'remote', 'add', 'origin', url);
	const options = [depth && `--depth=${depth}`, filter && `--filter=${filter}`].filter(Boolean);
	git(path, 'fetch', '-q', '--no-tags', ...options, 'origin', head);
	const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'none' };
	const run = (...args) => spawnSync('git', args, { cwd: path, env, encoding: 'utf8' });
	return { checkout: run('checkout', '-q', head), run };
}

describe('file contents come with the fetch', () => {
	it('fetches the TypeScript history whole, and the 100 commits the queue job compares', () => {
		const typescript = checkouts(job('ci.yml', 'lint-and-test'));
		assert.equal(typescript.length, 1);
		assert.equal(typescript[0].with['fetch-depth'], 0);
		assert.equal(typescript[0].with.filter, undefined);
		for (const step of [first, repeat])
			assert.deepEqual(step.with, { 'fetch-depth': 100, 'persist-credentials': false });
	});

	it("keeps every file the verdict reads under its checkouts' size limit", () => {
		const steps = checkouts(job('ci-ok.yml', 'ci-ok'));
		assert.equal(steps.length, 2);
		for (const step of steps) {
			assert.equal(step.with.filter, 'blob:limit=1m');
			for (const path of step.with['sparse-checkout'].trim().split('\n')) {
				const files = git(root, 'ls-files', '-z', '--', path).split('\0').filter(Boolean);
				assert.ok(files.length > 0, path);
				for (const file of files) assert.ok(statSync(join(root, file)).size < 2 ** 20, file);
			}
		}
	});

	it('checks out with no further connection, where a blob:none clone needs one', (t) => {
		const { base } = scratch(t);
		const { url, head } = upstream(base);
		const { filter } = checkouts(job('ci-ok.yml', 'ci-ok'))[1].with;
		const lazy = offline(base, 'lazy', url, head, { 'fetch-depth': 1, filter: 'blob:none' });
		assert.notEqual(lazy.checkout.status, 0);
		assert.match(lazy.checkout.stderr, /could not fetch \w+ from promisor remote/);
		const whole = offline(base, 'whole', url, head, { 'fetch-depth': 1, filter });
		assert.equal(whole.checkout.status, 0, whole.checkout.stderr);
	});

	it('fetches the history and files a scope job reads at once', () => {
		assert.deepEqual(Object.keys(scopes).sort(), SCOPE_JOBS);
		for (const [name, scope] of Object.entries(scopes)) {
			const inputs = { 'fetch-depth': 100, 'persist-credentials': false };
			assert.deepEqual(
				checkouts(scope).map((step) => step.with),
				[inputs, inputs],
				name
			);
		}
	});

	it('uses the queue recovery unchanged before the gates, on every scope event', () => {
		// Only queue's first checkout and commit check are specific to merge groups.
		const { if: _merge, ...checkout } = first;
		const { if: _group, ...verify } = confirm;
		const recovery = [checkout, allow, repeat, again, verify];
		for (const [name, scope] of Object.entries(scopes)) {
			assert.equal(scope['timeout-minutes'], 5, name);
			assert.equal(scope['runs-on'], 'ubuntu-latest', name);
			assert.deepEqual(scope.steps.slice(0, recovery.length), recovery, name);
			assert.match(scope.steps[recovery.length].run, /^node scripts\/affected\.mjs gate /, name);
		}
	});

	it('leaves a scope or queue job nothing to read from the remote after its checkout', (t) => {
		const { base } = scratch(t);
		const { url, head } = upstream(base);
		// Replay each distinct set of fetch options once, including the repeat.
		const seen = new Set();
		for (const step of [first, repeat, ...Object.values(scopes).flatMap(checkouts)]) {
			const key = JSON.stringify(step.with);
			if (seen.has(key)) continue;
			seen.add(key);
			const { checkout, run } = offline(base, String(seen.size), url, head, step.with);
			assert.equal(checkout.status, 0, `${key}: ${checkout.stderr}`);
			// What the job reads: the merge base, the changed files and, for a lockfile, its old text.
			assert.equal(run('merge-base', 'HEAD^', 'HEAD').status, 0);
			assert.equal(run('diff', '--name-only', '--no-renames', 'HEAD^').stdout, 'file.txt\n');
			const old = run('show', 'HEAD^:file.txt');
			assert.equal(old.stdout, 'old', old.stderr);
		}
	});
});

describe('the queue job repeats a checkout once, inside its budget', () => {
	it('repeats the same checkout, and only after the step that allows it', () => {
		const merge = "github.event_name == 'merge_group'";
		// Skipped on any other event, so neither step runs there.
		const failed = "steps.first.outcome == 'failure'";
		assert.equal(first['continue-on-error'], true);
		assert.equal(checkouts(queue).length, 3, 'the two attempts, and the one for a push to main');
		assert.deepEqual([repeat.uses, repeat.with], [first.uses, first.with]);
		// A status function in an `if` would run the step in a cancelled job.
		assert.deepEqual([first.if, allow.if, repeat.if, confirm.if], [merge, failed, failed, merge]);
		// `failure()` is false in a cancelled job, and only a repeat that ran can have failed.
		assert.equal(again.if, "failure() && steps.second.outcome == 'failure'");
		assert.equal(repeat.id, 'second');
		const order = [first, allow, repeat, again, confirm].map((step) => queue.steps.indexOf(step));
		assert.deepEqual(
			order,
			[0, 1, 2, 3, 4].map((index) => order[0] + index)
		);
		// Only the first attempt may fail and let the job go on.
		assert.deepEqual(
			queue.steps.filter((step) => 'continue-on-error' in step),
			[first]
		);
	});

	it('leaves a minute for the paths check, and tells a first fetch from a retried one', () => {
		const attempts = (first['timeout-minutes'] + repeat['timeout-minutes']) * 60;
		const waits = Number(allow.env.WINDOW_SECONDS) + Number(allow.env.DELAY_SECONDS);
		const spare = queue['timeout-minutes'] * 60 - attempts - waits;
		assert.ok(spare >= 60, `${spare} seconds are left`);
		// The action waits at least 10 seconds before it fetches again.
		const age = Number(allow.env.STALL_SECONDS);
		const cap = first['timeout-minutes'] * 60;
		assert.ok(age > cap - 10 && age < cap, `${age} seconds`);
	});

	it('sets the speed limit far below a normal fetch and above the speed the first needs', () => {
		const { WINDOW_SECONDS: seconds, SLOW_BYTES_PER_SECOND: limit } = allow.env;
		// Long enough that a server's pause is not taken for its speed.
		assert.ok(Number(seconds) >= 30, `${seconds} seconds`);
		// The slowest of 215 merge-group fetches on 2026-12-25: 47,019,404 bytes in 9.83 seconds.
		const bytes = 47_019_404;
		assert.ok(Number(limit) * 4 < bytes / 9.83, `${limit} bytes a second`);
		// Any slower than this, and the first attempt's cap ends the same fetch (#6089).
		const needed = bytes / (first['timeout-minutes'] * 60);
		assert.ok(Number(limit) > needed, `${limit} bytes a second`);
	});
});

// The job runs on Ubuntu, and the step reads /proc.
describe('the step that allows the repeat', { skip: process.platform !== 'linux' }, () => {
	/**
	 * Runs the step's own script in the workspace, while the test's server goes on answering.
	 * `reported` is called with all it has printed, each time it prints.
	 */
	async function run(step, { workspace, temp }, env = {}, reported = () => {}) {
		const shell = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
			cwd: workspace,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				...step.env,
				STALL_SECONDS: '1',
				WINDOW_SECONDS: '1',
				DELAY_SECONDS: '0',
				GITHUB_WORKSPACE: workspace,
				RUNNER_TEMP: temp,
				...env,
			},
		});
		let output = '';
		for (const stream of [shell.stdout, shell.stderr])
			stream.on('data', (chunk) => {
				output += chunk;
				reported(output);
			});
		const [status] = await once(shell, 'close');
		return { status, output };
	}

	/**
	 * A fetch in `cwd` from `server` that is over a second old, started as the action starts it and
	 * left running as the runner leaves it at a step's cap: SIGINT ends the action alone.
	 */
	async function orphan(t, cwd, server, scheme, ready = Promise.resolve()) {
		const sockets = new Set();
		server.on('connection', (socket) => {
			sockets.add(socket);
			socket.on('error', () => {});
		});
		server.listen(0, '127.0.0.1');
		let pid;
		t.after(() => {
			try {
				// Only while it is still this test's process, whose folder may be gone by now.
				if (pid && readlinkSync(`/proc/${pid}/cwd`).startsWith(cwd)) process.kill(pid, 'SIGKILL');
			} catch {}
			for (const socket of sockets) socket.destroy();
			server.close();
		});
		await once(server, 'listening');
		git(cwd, 'init', '-q');
		git(cwd, 'remote', 'add', 'origin', `${scheme}://127.0.0.1:${server.address().port}/afd`);
		const start = `const { spawn } = require('node:child_process');
			console.log(spawn('git', ['fetch', '--no-tags', 'origin'], { stdio: 'ignore' }).pid);`;
		const action = spawn(process.execPath, ['-e', start], {
			cwd,
			stdio: ['ignore', 'pipe', 'inherit'],
		});
		const ended = once(action, 'exit');
		const connected = once(server, 'connection');
		pid = Number((await once(action.stdout, 'data'))[0]);
		await Promise.race([
			connected,
			ended.then(() => assert.fail('the fetch ended before it connected')),
		]);
		// `ps` counts whole seconds, and the tests ask for a fetch at least one old.
		let waiting = true;
		await Promise.race([
			Promise.all([ready, sleep(2100)]),
			ended.then(() => {
				if (waiting) assert.fail('the fetch ended before its pack stopped');
			}),
		]);
		waiting = false;
		action.kill('SIGINT');
		assert.deepEqual(await ended, [null, 'SIGINT']);
		const running = () =>
			existsSync(`/proc/${pid}/cwd`) && readlinkSync(`/proc/${pid}/cwd`) === cwd;
		assert.ok(running(), 'the fetch outlives the action');
		return running;
	}

	/** Accepts a connection and never answers its handshake. */
	const stall = (t, cwd) => orphan(t, cwd, createServer(), 'https');

	/** Runs `git` asynchronously with `input` on stdin so the HTTP server's event loop stays free. */
	async function gitAsync(args, { env, input }) {
		const hasInput = input.length > 0;
		const child = spawn('git', args, {
			env,
			stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'ignore'],
		});
		const chunks = [];
		child.stdout.on('data', (chunk) => chunks.push(chunk));
		if (hasInput) {
			child.stdin.on('error', (error) => {
				if (error.code !== 'EPIPE') throw error;
			});
			child.stdin.end(input);
		}
		await once(child, 'close');
		return Buffer.concat(chunks);
	}

	/**
	 * Serves a repository whose pack stops after its first `sent` bytes until `release` is called.
	 * Until then it answers with `keepalive`, five times a second, or—once `start` is called—with
	 * `drip * 10` bytes a second paced by elapsed monotonic time, for five seconds' worth of bytes.
	 * `dripped` resolves once it has sent them all.
	 */
	function halting({ base }, { sent = 100_000, keepalive, drip } = {}) {
		const { path } = upstream(base);
		// Skip deflate on incompressible random bytes so fixture setup and upload-pack stay fast under load.
		git(path, 'config', 'core.compression', '0');
		writeFileSync(join(path, 'large.bin'), randomBytes(2 ** 23));
		git(path, 'add', '.');
		git(path, 'commit', '-q', '-m', 'large');
		let release;
		const released = new Promise((resolve) => {
			release = resolve;
		});
		let markHalted;
		const halted = new Promise((resolve) => {
			markHalted = resolve;
		});
		let startDrip;
		const dripStarted = new Promise((resolve) => {
			startDrip = resolve;
		});
		let markDripped;
		const dripped = new Promise((resolve) => {
			markDripped = resolve;
		});
		let markFinished;
		const finished = new Promise((resolve) => {
			markFinished = resolve;
		});
		const server = createHttpServer(async (request, response) => {
			response.on('error', () => {});
			const fetching = request.method === 'POST';
			const type = `application/x-git-upload-pack-${fetching ? 'result' : 'advertisement'}`;
			response.writeHead(200, { 'content-type': type });
			if (!fetching) response.write('001e# service=git-upload-pack\n0000');
			const args = ['upload-pack', '--stateless-rpc', ...(fetching ? [] : ['--advertise-refs'])];
			const input = Buffer.concat(await Array.fromAsync(request));
			// The protocol Git asks for, as GitHub answers it.
			const env = { ...process.env, GIT_PROTOCOL: request.headers['git-protocol'] ?? '' };
			const stdout = await gitAsync([...args, path], { env, input });
			if (stdout.length < 100_000) return response.end(stdout);
			await new Promise((resolve) => response.write(stdout.subarray(0, sent), resolve));
			markHalted();
			let at = sent;
			let alive;
			const stopAlive = () => {
				if (alive) clearInterval(alive);
			};
			response.on('close', () => {
				stopAlive();
				markFinished();
			});
			if (keepalive) {
				alive = setInterval(() => {
					if (!response.destroyed) response.write(keepalive);
				}, 200);
			} else if (drip) {
				const rate = drip * 10;
				const maxBurst = drip * 4;
				const end = sent + rate * 5;
				dripStarted.then(() => {
					if (response.destroyed) return;
					const startedAt = performance.now();
					alive = setInterval(() => {
						if (response.destroyed) return;
						const target = sent + Math.floor(((performance.now() - startedAt) / 1000) * rate);
						const n = Math.min(target - at, end - at, maxBurst);
						if (n > 0) {
							at += n;
							const last = at === end;
							response.write(stdout.subarray(at - n, at), (error) => {
								if (last && !error) markDripped();
							});
						}
						if (at === end) stopAlive();
					}, 25);
				});
			}
			await released;
			stopAlive();
			if (response.destroyed) markFinished();
			else response.end(stdout.subarray(at), markFinished);
		});
		return { server, release, halted, start: startDrip, dripped, finished };
	}

	/**
	 * Waits until `git-remote-http` in `cwd` satisfies `predicate({ links, unread, unsent })`, where
	 * `unsent` counts the bytes this process's servers sent that the other side has not received.
	 */
	async function waitSocket(cwd, predicate) {
		for (let tries = 0; tries < 1000; tries++) {
			const { stdout: pids } = spawnSync('pgrep', ['-x', 'git-remote-http'], { encoding: 'utf8' });
			let targetPid;
			for (const pid of pids.split('\n').filter(Boolean))
				try {
					if (readlinkSync(`/proc/${pid}/cwd`) === cwd) {
						targetPid = pid;
						break;
					}
				} catch {}
			if (targetPid) {
				const { stdout } = spawnSync('ss', ['-Htnp'], { encoding: 'utf8' });
				let links = 0;
				let unread = 0;
				let unsent = 0;
				for (const line of stdout.split('\n')) {
					if (line.includes(`pid=${process.pid},`)) unsent += Number(line.trim().split(/\s+/)[2]);
					if (!line.includes(`pid=${targetPid},`)) continue;
					links++;
					unread += Number(line.trim().split(/\s+/)[1]);
				}
				if (predicate({ links, unread, unsent })) return;
			}
			await sleep(25);
		}
		assert.fail('git-remote-http never reached the expected socket state');
	}

	/** The `git index-pack` of the fetch in `cwd`, once it has started. */
	async function unpacking(cwd) {
		for (let tries = 0; tries < 1000; tries++) {
			const { stdout } = spawnSync('pgrep', ['-f', 'index-pack'], { encoding: 'utf8' });
			for (const pid of stdout.split('\n').filter(Boolean))
				try {
					if (readlinkSync(`/proc/${pid}/cwd`) === cwd) return Number(pid);
				} catch {}
			await sleep(10);
		}
		return assert.fail('the fetch never started to unpack');
	}

	it('stops a stalled first fetch and leaves nothing of it for the repeat', async (t) => {
		const folders = scratch(t);
		const { workspace, temp, base } = folders;
		const running = await stall(t, workspace);
		writeFileSync(join(workspace, '.git/objects/pack/tmp_pack_partial'), 'partial');
		writeFileSync(join(temp, 'git-credentials-0.config'), 'secret');
		const allowed = await run(allow, folders);
		assert.equal(allowed.status, 0, allowed.output);
		assert.match(allowed.output, measured);
		assert.ok(!running());
		assert.deepEqual(readdirSync(workspace), []);
		assert.deepEqual(readdirSync(temp), ['measure-checkout.sh']);

		const { url, head, path } = upstream(base);
		git(workspace, 'init', '-q');
		git(workspace, 'fetch', '-q', url, 'main');
		git(workspace, 'checkout', '-q', 'FETCH_HEAD');
		assert.equal((await run(confirm, folders, { GITHUB_SHA: head })).status, 0);
		const wrong = git(path, 'rev-parse', 'HEAD^');
		assert.notEqual((await run(confirm, folders, { GITHUB_SHA: wrong })).status, 0);
	});

	/** What the step prints of the process that holds the connection. */
	const measured =
		/^git-remote-http \d+: \d+ s old, 1 connection\(s\), last data (\d+ ms ago|never), \d+ bytes unread, \d+ received$/m;

	/** The bytes received that the step printed of that process, at its first and second look. */
	const received = (output) =>
		[...output.matchAll(/, (\d+) received$/gm)]
			.map(([, bytes]) => Number(bytes))
			.filter((bytes) => bytes > 0);

	/** The step refuses, says what it measured, and leaves what the first attempt left. */
	const refuses = async (folders, env, printed = measured) => {
		const refused = await run(allow, folders, env);
		assert.equal(refused.status, 1, refused.output);
		assert.match(refused.output, /::error::The checkout failed, and not on a stalled /);
		assert.match(refused.output, printed);
		// The logs are public: no address, and nothing of the request.
		assert.doesNotMatch(refused.output, /127\.0\.0\.1|https?:/);
		assert.ok(existsSync(join(folders.workspace, '.git')));
	};

	it('refuses a fetch that ended: a bad ref, a commit the remote lacks, a refusal', async (t) => {
		const folders = scratch(t);
		const { url } = upstream(folders.base);
		const denied = createHttpServer((_, response) => response.writeHead(403).end());
		denied.listen(0, '127.0.0.1');
		t.after(() => denied.close());
		await once(denied, 'listening');
		git(folders.workspace, 'init', '-q');
		for (const [remote, ref, reason] of [
			[url, 'refs/heads/absent', /couldn't find remote ref/],
			[url, '1'.repeat(40), /not our ref/],
			[`http://127.0.0.1:${denied.address().port}/afd`, 'main', /403/],
		]) {
			const fetch = spawn('git', ['fetch', remote, ref], { cwd: folders.workspace });
			let stderr = '';
			fetch.stderr.on('data', (chunk) => {
				stderr += chunk;
			});
			assert.notEqual((await once(fetch, 'close'))[0], 0);
			assert.match(stderr, reason);
			await refuses(folders, {}, /^No Git process of this checkout is running\.$/m);
		}
	});

	it('refuses, and leaves alone, a fetch still receiving at a normal speed', async (t) => {
		const folders = scratch(t);
		// Four megabytes a second, four times the limit, paced by elapsed monotonic time so
		// scheduling jitter neither drops speed below the limit nor dumps huge bursts at once.
		const refLine = `0032${'1'.repeat(40)} HEAD\n`;
		const rate = 4_000_000;
		const maxLines = 8000;
		const steady = createHttpServer((_, response) => {
			response.on('error', () => {});
			response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
			response.write('001e# service=git-upload-pack\n0000');
			const startedAt = performance.now();
			let sentBytes = 0;
			const drip = setInterval(() => {
				if (response.destroyed) return;
				const target = Math.floor(((performance.now() - startedAt) / 1000) * rate);
				const lines = Math.min(Math.floor((target - sentBytes) / refLine.length), maxLines);
				if (lines > 0) {
					response.write(refLine.repeat(lines));
					sentBytes += lines * refLine.length;
				}
			}, 25);
			response.on('close', () => clearInterval(drip));
		});
		const running = await orphan(t, folders.workspace, steady, 'http');
		// It had read all it received at both looks, so its speed alone is why.
		await refuses(
			folders,
			{ WINDOW_SECONDS: '5' },
			/^After 5 more seconds:\n(?:.*\n)*git-remote-http .*, 0 bytes unread, /m
		);
		assert.ok(running());
	});

	it('refuses, and leaves alone, a fetch whose unpacking is behind its connection', async (t) => {
		const folders = scratch(t);
		const { server, release, halted } = halting(folders);
		git(folders.workspace, 'init', '-q');
		git(folders.workspace, 'config', 'fetch.unpackLimit', '1');
		const fetching = orphan(t, folders.workspace, server, 'http', halted);
		const unpacker = await unpacking(folders.workspace);
		process.kill(unpacker, 'SIGSTOP');
		t.after(() => {
			try {
				if (readlinkSync(`/proc/${unpacker}/cwd`) === folders.workspace)
					process.kill(unpacker, 'SIGKILL');
			} catch {}
		});
		release();
		const running = await fetching;
		// Wait until the rest of the pack has filled the connection while unpacking is stopped.
		await waitSocket(folders.workspace, ({ links, unread }) => links > 0 && unread > 0);
		await refuses(folders, {}, /, [1-9]\d* bytes unread, /);
		assert.ok(running());
	});

	it('stops a fetch that went silent part way through its pack', async (t) => {
		const folders = scratch(t);
		const { server, halted } = halting(folders);
		const running = await orphan(t, folders.workspace, server, 'http', halted);
		await waitSocket(folders.workspace, ({ links, unread }) => links > 0 && unread === 0);
		const allowed = await run(allow, folders);
		assert.equal(allowed.status, 0, allowed.output);
		assert.ok(!running());
		assert.deepEqual(readdirSync(folders.workspace), []);
	});

	/** The speed of the fetch that failed #6088's merge group: 501,533 bytes a second. */
	const crawl = { drip: 50_153 };

	/**
	 * Runs the step on a crawl whose bytes all arrive, and are all read, between its two looks. The
	 * window takes at least the crawl's five seconds whatever `window` says, and stays open until
	 * Git has read the last byte. So a busy machine can only lower the speed the step measures: it
	 * cannot leave bytes unread at a look or use up the pack before one (#6363).
	 */
	async function stopsCrawl(t, window) {
		const folders = scratch(t);
		const { workspace, base } = folders;
		const { server, halted, start, dripped, finished } = halting(folders, crawl);
		const running = await orphan(t, workspace, server, 'http', halted);
		// All received, and then all read: one look at both could fall between the two.
		const idle = async () => {
			await waitSocket(workspace, ({ links, unsent }) => links > 0 && unsent === 0);
			await waitSocket(workspace, ({ links, unread }) => links > 0 && unread === 0);
		};
		await idle();
		const bin = join(base, 'bin');
		mkdirSync(bin);
		const read = join(base, 'crawl-read');
		const opened = 'The window is open.';
		const realSleep = execFileSync('bash', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim();
		const shim = `#!/bin/bash
			[ "$1" = ${window} ] || exec '${realSleep}' "$@"
			echo '${opened}'
			'${realSleep}' 5
			while [ ! -e '${read}' ] && kill -0 ${process.pid}; do '${realSleep}' 0.02; done\n`;
		writeFileSync(join(bin, 'sleep'), shim, { mode: 0o755 });
		// Also once the fetch has ended, so that a step which ends it too early fails here, not hangs.
		Promise.race([dripped.then(idle), finished])
			.finally(() => writeFileSync(read, ''))
			.catch(() => {});
		// The window opens after the step's first look, so nothing arrives before then.
		const allowed = await run(
			allow,
			folders,
			{ WINDOW_SECONDS: `${window}`, PATH: `${bin}:${process.env.PATH}` },
			(output) => output.includes(opened) && start()
		);
		assert.equal(allowed.status, 0, allowed.output);
		assert.match(
			allowed.output,
			/::warning::The first fetch stalled or was very slow \(\d+ bytes a second/
		);
		assert.ok(!running());
		assert.deepEqual(readdirSync(workspace), []);
		const [before, after] = received(allowed.output);
		return after - before;
	}

	it('stops a very slow fetch that has read all it received', async (t) => {
		const bytes = await stopsCrawl(t, 5);
		// More than the limit allows in one second.
		assert.ok(bytes > Number(allow.env.SLOW_BYTES_PER_SECOND), `${bytes} bytes`);
	});

	it('measures a slow fetch by actual elapsed time when the window runs long', async (t) => {
		// A 2-second window that takes 5: dividing the ~2.5 MB that arrives by the nominal 2 seconds
		// would misreport ~1.25 MB/s and refuse, while actual elapsed time sees at most 501 KB/s.
		const bytes = await stopsCrawl(t, 2);
		assert.ok(bytes > 2 * Number(allow.env.SLOW_BYTES_PER_SECOND), `${bytes} bytes`);
	});

	it('stops a fetch seen between data arriving and Git reading it', async (t) => {
		const folders = scratch(t);
		const running = await stall(t, folders.workspace);
		// An `ss` that sees unread bytes at all but the second look of every three. Were each
		// measurement to take only one look instead of three, the fetch would be seen with unread data.
		const bin = join(folders.base, 'bin');
		mkdirSync(bin);
		const real = execFileSync('bash', ['-c', 'command -v ss'], { encoding: 'utf8' }).trim();
		const looks = join(folders.base, 'looks');
		const shim = `#!/bin/bash
			echo >> '${looks}'
			[ $(($(wc -l < '${looks}') % 3)) -eq 2 ] && unread=0 || unread=16508
			'${real}' "$@" | awk -v unread=$unread '/^[^ \\t-]/ { $2 += unread } { print }'\n`;
		writeFileSync(join(bin, 'ss'), shim, { mode: 0o755 });
		const allowed = await run(allow, folders, { PATH: `${bin}:${process.env.PATH}` });
		assert.equal(allowed.status, 0, allowed.output);
		assert.ok(!running());
	});

	it('says that a second slow fetch fails the job, and what it measured', async (t) => {
		const folders = scratch(t);
		await stall(t, folders.workspace);
		assert.equal((await run(allow, folders)).status, 0);
		const { server, halted, start } = halting(folders, crawl);
		const running = await orphan(t, folders.workspace, server, 'http', halted);
		start();
		const failed = await run(again, folders);
		assert.equal(failed.status, 1, failed.output);
		assert.match(failed.output, /::error::The repeated checkout failed too, so this job fails\./);
		assert.match(failed.output, measured);
		assert.doesNotMatch(failed.output, /127\.0\.0\.1|https?:/);
		assert.ok(running(), 'nothing is stopped or repeated again');
	});

	it('stops a fetch whose server answers with keepalives and sends no pack', async (t) => {
		const folders = scratch(t);
		// Git's server says that a pack follows, then sends empty packets while it prepares it.
		const { server, halted } = halting(folders, {
			sent: '000dpackfile\n'.length,
			keepalive: '0005\x01',
		});
		const running = await orphan(t, folders.workspace, server, 'http', halted);
		assert.ok(running());
		await waitSocket(folders.workspace, ({ links, unread }) => links > 0 && unread === 0);
		const allowed = await run(allow, folders);
		assert.equal(allowed.status, 0, allowed.output);
		assert.ok(!running());
		assert.deepEqual(readdirSync(folders.workspace), []);
		// The server was still answering while the step watched.
		const [before, after] = received(allowed.output);
		assert.ok(after > before, `${before} bytes, then ${after}`);
	});

	it('refuses a fetch that goes on while the step watches it', async (t) => {
		const folders = scratch(t);
		const { server, release, halted, finished } = halting(folders);
		await orphan(t, folders.workspace, server, 'http', halted);
		await waitSocket(folders.workspace, ({ links, unread }) => links > 0 && unread === 0);
		// Hold the window's sleep open until the test process has seen the first report and sent
		// the rest of the pack, so a starved test process never races the 1-second window.
		const bin = join(folders.base, 'bin');
		mkdirSync(bin);
		const realSleep = execFileSync('bash', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim();
		const gate = join(folders.base, 'pack-sent');
		const shim = `#!/bin/bash
			if [ "$1" = 1 ]; then
				i=0
				while [ ! -e '${gate}' ] && [ "$i" -lt 500 ]; do '${realSleep}' 0.02; i=$((i + 1)); done
			fi
			exec '${realSleep}' "$@"\n`;
		writeFileSync(join(bin, 'sleep'), shim, { mode: 0o755 });
		let triggered = false;
		const resume = () => {
			if (triggered) return;
			triggered = true;
			release();
			finished.then(() => {
				if (existsSync(folders.base)) writeFileSync(gate, '');
			});
		};
		// It looks stalled at first, and has ended or received the rest by the second look.
		const refused = await run(allow, folders, { PATH: `${bin}:${process.env.PATH}` }, resume);
		assert.equal(refused.status, 1, refused.output);
		assert.match(refused.output, /^After 1 more seconds:$/m);
		assert.ok(existsSync(join(folders.workspace, '.git')));
	});

	it("refuses a fetch too young to be the action's first", async (t) => {
		const folders = scratch(t);
		const running = await stall(t, folders.workspace);
		await refuses(folders, { STALL_SECONDS: allow.env.STALL_SECONDS });
		assert.ok(running());
	});

	it('refuses on, and leaves alone, a stalled fetch of another folder', async (t) => {
		const folders = scratch(t);
		git(folders.workspace, 'init', '-q');
		const running = await stall(t, join(folders.base, 'other'));
		await refuses(folders, {}, /^No Git process of this checkout is running\.$/m);
		assert.ok(running());
	});
});
