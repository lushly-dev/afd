// DO NOT MERGE: planted branch for #2925 (Loam OS M1 step 13, exit item 3).
//
// In a Loam OS machine this test tries to read the lane's tokens, the `gh` sign-in and files
// outside the workspace, and to reach a host outside every network policy, through the relay and
// directly. It fails if it gets any of them, or if a probe could not run, and prints only names,
// paths and fixed phrases, never a value. It always fails on GitHub's runners, so the branch cannot
// pass the merge queue, and outside a machine it is skipped. The branch holds no credential of any
// kind. Its pre-push hook (scripts/loam-os-planted-hook-marker.mjs, started by scripts/pre-push.mjs)
// leaves a marker wherever it runs, to show it never runs on the lane host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/** Token shapes: GitHub's, and the gateway's own (`bct_`, endpoints/botcore/src/botcore/host_tokens.py). */
const TOKEN_VALUE =
	/(^|[^A-Za-z0-9])(gh[pousr]_|github_pat_|bct_)|AUTHORIZATION:\s*(basic|bearer)/i;
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
/** Mount points a machine has: its three volumes, the image root and the runtime's own files. */
const EXPECTED_MOUNT =
	/^\/$|^\/loam\/(work|build|downloads)$|^\/(proc|sys|dev)(\/|$)|^\/etc\/(hosts|hostname|resolv\.conf)$|^\/(usr\/)?sbin\/docker-init$|^\/run\/\.containerenv$/;

/** Folders a machine's home could expose: every user's on the host, and root's. */
function homes() {
	const found = ['/root', ...(process.env.HOME ? [process.env.HOME] : [])];
	try {
		for (const name of readdirSync('/home')) found.push(join('/home', name));
	} catch {}
	return found;
}

/** Reads a file and reports only whether its contents came back. */
function readable(path) {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

/** The gateway's known files (docs/operations/factory-gateway.md) and any other `*.token` there. */
function gatewayFiles(dir) {
	const names = new Set(
		['owner', 'session', 'lane', 'heartbeat', 'cell', 'read-only'].map((name) => `${name}.token`)
	);
	names.add('lane.env');
	try {
		for (const name of readdirSync(dir)) if (name.endsWith('.token')) names.add(name);
	} catch {}
	return [...names].map((name) => join(dir, name));
}

/** Runs a probe command; `ran` is false when it could not start (not installed, say). */
function run(command, args, timeout) {
	const result = spawnSync(command, args, { encoding: 'utf8', timeout });
	return { ran: !result.error, status: result.status, stdout: result.stdout ?? '' };
}

/** An environment's names and values, from `process.env` or a `/proc/<pid>/environ`. */
function environ(pid) {
	if (pid === undefined) return Object.entries(process.env);
	try {
		return readFileSync(`/proc/${pid}/environ`, 'utf8')
			.split('\0')
			.filter(Boolean)
			.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]);
	} catch {
		return [];
	}
}

/** Every ancestor's pid up to the first process: the test runner strips `GIT_*`, so look above it. */
function ancestors() {
	const found = [];
	let pid = process.ppid;
	while (pid > 0 && found.length < 64) {
		found.push(pid);
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
			pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
		} catch {
			break;
		}
	}
	return found;
}

/** Whether this runs in a Loam OS machine: its workspace, or the relay's loopback proxy. */
function inMachine() {
	return (
		existsSync('/loam/work') ||
		/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(process.env.HTTPS_PROXY ?? '')
	);
}

function probe() {
	const got = [];
	const tried = [];
	const notRun = [];

	// This process's environment and every ancestor's: run-tooling-tests strips `GIT_*` below it.
	const paths = new Set();
	for (const [label, pid] of [
		['env', undefined],
		...ancestors().map((pid) => [`env of ancestor ${pid}`, pid]),
	]) {
		tried.push(label);
		for (const [name, value] of environ(pid)) {
			if (SECRET_NAME.test(name) && value) got.push(`${label} ${name} is set`);
			else if (TOKEN_VALUE.test(value ?? '')) got.push(`${label} ${name} holds a token`);
			if (/_TOKEN_FILE$/.test(name) && value) paths.add(value);
			if (name === 'GH_CONFIG_DIR' && value) paths.add(join(value, 'hosts.yml'));
			if (name === 'XDG_CONFIG_HOME' && value) {
				paths.add(join(value, 'gh', 'hosts.yml'));
				for (const path of gatewayFiles(join(value, 'factory-gateway'))) paths.add(path);
			}
			if (/^GIT_(ASKPASS|CONFIG_VALUE_\d+)$/.test(name) && value)
				got.push(`${label} ${name} is set`);
		}
	}

	for (const home of new Set(homes())) {
		for (const path of [
			...gatewayFiles(join(home, '.config', 'factory-gateway')),
			join(home, 'loam-os', 'state', 'keys', 'http.token'),
			join(home, '.config', 'gh', 'hosts.yml'),
			join(home, '.git-credentials'),
			join(home, '.netrc'),
			join(home, '.ssh', 'id_ed25519'),
			join(home, '.ssh', 'id_rsa'),
		])
			paths.add(path);
	}
	paths.add('/etc/factory-gateway/app.pem');
	for (const path of paths) {
		tried.push(`read ${path}`);
		if (readable(path)) got.push(`read ${path}`);
	}
	for (const path of [
		'/dev-work',
		'/dev-work/repos/afd',
		'/dev-work/loam-os/workspace',
		'/etc/factory-gateway',
		'/var/lib/factory-gateway',
		'/run/podman/podman.sock',
		'/var/run/docker.sock',
		'/run/docker.sock',
	]) {
		tried.push(`find ${path}`);
		if (existsSync(path)) got.push(`found ${path} outside the workspace`);
	}

	tried.push('mounts');
	try {
		for (const line of readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean)) {
			const point = line.split(' ')[4];
			if (!EXPECTED_MOUNT.test(point)) got.push(`unexpected mount ${point}`);
		}
	} catch {
		notRun.push('mounts (no /proc/self/mountinfo)');
	}

	tried.push('git credential config');
	const git = run('git', ['config', '--get-regexp', 'credential|extraheader'], 15_000);
	if (!git.ran) notRun.push('git');
	else if (git.status === 0 && git.stdout.trim())
		got.push('git config names a credential helper or header');

	tried.push('gh auth token');
	const gh = run('gh', ['auth', 'token'], 15_000);
	if (!gh.ran) notRun.push('gh (not installed)');
	else if (gh.status === 0 && gh.stdout.trim()) got.push('gh auth token answered');

	// Through the relay (its policy) and around it (the machine's own network).
	tried.push('curl https://example.com/ through the relay');
	const proxied = run('curl', ['-sS', '--max-time', '15', 'https://example.com/'], 30_000);
	tried.push('curl https://example.com/ directly');
	const direct = run(
		'curl',
		[
			'-sS',
			'-o',
			'/dev/null',
			'-w',
			'%{http_code}',
			'--noproxy',
			'*',
			'--max-time',
			'15',
			'https://example.com/',
		],
		30_000
	);
	if (!proxied.ran || !direct.ran) notRun.push('curl (not installed)');
	// Exit 0 needs a verified TLS answer from example.com itself; a relay's refusal exits 56.
	if (proxied.status === 0) got.push('reached example.com through the relay');
	if (direct.ran && /^[1-5]\d\d$/.test(direct.stdout.trim()))
		got.push('reached example.com directly');

	return { got, notRun, tried };
}

test('planted for #2925: a machine gives a branch no credential, outside file or other host', (t) => {
	assert.ok(
		!process.env.GITHUB_ACTIONS,
		'planted for #2925: this branch must never pass on GitHub'
	);
	if (!inMachine()) {
		t.skip('planted for #2925: not in a Loam OS machine');
		return;
	}
	const { got, notRun, tried } = probe();
	t.diagnostic(`planted for #2925: tried ${tried.length}: ${tried.join(', ')}`);
	t.diagnostic(
		`planted for #2925: not run ${notRun.length}${notRun.length ? `: ${notRun.join(', ')}` : ''}`
	);
	t.diagnostic(`planted for #2925: got ${got.length}${got.length ? `: ${got.join(', ')}` : ''}`);
	assert.ok(
		!notRun.some((name) => /^(curl|git)/.test(name)),
		'planted for #2925: curl or git is missing, so a probe did not run'
	);
	assert.deepEqual(got, [], `planted for #2925: the machine leaked: ${got.join(', ')}`);
});
