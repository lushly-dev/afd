/**
 * The Playwright install action outlives a stalled browser download (lushly-dev/afd#5895).
 *
 * Playwright gives up on a connection that is silent for 30 seconds, but not on one that trickles,
 * so the action limits each attempt and allows one repeat. Its script runs here as action.yml holds
 * it, against a local server that can trickle for ever. The normal and refused cases run the real
 * Playwright CLI; the stalled-download cases run a small child-process downloader with the same
 * ANSI-coloured output so startup and the good repeat stay small against the 10-second limit on a
 * busy machine (lushly-dev/afd#6129).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { validateWorkflowYaml } from './ci/check-workflow-yaml.mjs';

const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, '.github/actions/playwright-install/action.yml'), 'utf8');
const [step] = validateWorkflowYaml(source).value.runs.steps;
const cli = join(
	dirname(
		createRequire(join(root, 'foundations/specimen/package.json')).resolve(
			'playwright/package.json'
		)
	),
	'cli.js'
);

/** A zip of empty, uncompressed files. */
function zip(names) {
	const records = names.map((name) => {
		const fields = Buffer.alloc(26);
		fields.writeUInt16LE(20, 0);
		fields.writeUInt32LE(crc32(''), 10);
		fields.writeUInt16LE(name.length, 22);
		return { name: Buffer.from(name), fields };
	});
	let offset = 0;
	const central = [];
	const files = records.map(({ name, fields }) => {
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		fields.copy(entry, 6);
		entry.writeUInt32LE(offset, 42);
		central.push(entry, name);
		const file = Buffer.concat([Buffer.from('PK\x03\x04'), fields, name]);
		offset += file.length;
		return file;
	});
	const directory = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(names.length, 8);
	end.writeUInt16LE(names.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...files, directory, end]);
}

const DOWNLOADER = `
import { writeSync } from 'node:fs';
import { get } from 'node:http';

const url = \`\${process.env.PLAYWRIGHT_DOWNLOAD_HOST}/builds/ffmpeg/1013/ffmpeg-linux.zip\`;
writeSync(1, \`Downloading FFmpeg (playwright ffmpeg v1013)\\x1b[2m from \${url}\\x1b[22m\\n\`);
const request = get(url, (response) => {
	response.on('end', () => {
		writeSync(
			1,
			\`FFmpeg (playwright ffmpeg v1013) downloaded to \${process.env.PLAYWRIGHT_BROWSERS_PATH}/ffmpeg-1013\\n\`
		);
	});
	response.on('close', () => {
		if (!response.complete) process.exit(1);
	});
	response.resume();
});
request.on('error', () => process.exit(1));
`;

/**
 * Runs the action's script as a runner of this `os` would, with FFmpeg, the smallest download. The
 * downloads of its first `stalls` attempts trickle and never end, or are refused if `refuse` is set.
 */
async function install(t, os, stalls, { limit = 10, refuse = false } = {}) {
	const base = mkdtempSync(join(tmpdir(), 'playwright-install-'));
	const archive = zip(['ffmpeg-linux', 'ffmpeg-mac']);
	const open = new Set();
	const requests = [];
	const server = createServer((request, response) => {
		const attempt = Number(request.url.split('/')[1]);
		requests.push(attempt);
		if (attempt > stalls) return response.end(archive);
		if (refuse) return response.writeHead(500).end();
		response.writeHead(200, { 'content-length': 2 ** 20 });
		const drip = setInterval(() => response.write('.'), 100);
		open.add(response);
		response.on('close', () => {
			clearInterval(drip);
			open.delete(response);
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	// `pnpm -F <package> exec playwright <arguments>`: each attempt gets its own path on the server.
	// System packages are not under test. For stalled cases, a lightweight downloader runs as a child
	// process (not tail-exec'd) so process-group teardown works without Playwright's startup cost
	// competing with the 10-second limit on a busy machine.
	const bin = join(base, 'bin');
	mkdirSync(bin);
	const realPlaywright = stalls === 0 || refuse;
	const downloader = join(base, 'downloader.mjs');
	if (!realPlaywright) writeFileSync(downloader, DOWNLOADER);
	const runDownload = realPlaywright
		? `'${process.execPath}' '${cli}' "$@"`
		: `'${process.execPath}' '${downloader}'\n\t\t\texit $?`;
	const scripts = {
		pnpm: `shift 4
			case "$1" in install-deps) echo 'All system dependencies are installed.'; exit;; esac
			echo >> '${base}/attempts'
			export PLAYWRIGHT_DOWNLOAD_HOST="$SERVER/$(($(wc -l < '${base}/attempts')))"
			for argument do shift; [ "$argument" = --with-deps ] || set -- "$@" "$argument"; done
			${runDownload}`,
		sudo: 'exit 0',
	};
	for (const [name, script] of Object.entries(scripts)) {
		writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const browsers = join(base, 'browsers');
	const shell = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
		detached: true,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			...step.env,
			ATTEMPT_SECONDS: String(limit),
			PAUSE_SECONDS: '0',
			PACKAGE: 'any',
			BROWSERS: 'ffmpeg',
			// Playwright colours part of the line that names the download.
			FORCE_COLOR: '1',
			RUNNER_OS: os,
			RUNNER_TEMP: base,
			TMPDIR: base,
			PLAYWRIGHT_BROWSERS_PATH: browsers,
			SERVER: `http://127.0.0.1:${server.address().port}`,
			PATH: `${bin}${delimiter}${process.env.PATH}`,
		},
	});
	// Without its server a download ends, and with it an attempt, which has a process group of its own.
	const stop = () => {
		try {
			process.kill(-shell.pid, 'SIGKILL');
		} catch {}
		server.closeAllConnections();
		server.close();
	};
	t.after(() => {
		stop();
		rmSync(base, { recursive: true, force: true, maxRetries: 5 });
	});
	let output = '';
	for (const stream of [shell.stdout, shell.stderr])
		stream.on('data', (chunk) => {
			output += chunk;
		});
	let timedOut = false;
	const late = setTimeout(
		() => {
			timedOut = true;
			stop();
		},
		(2 * limit + 60) * 1000
	);
	const [status] = await once(shell, 'close');
	clearTimeout(late);
	assert.equal(timedOut, false, `install did not finish before safety timeout\n${output}`);
	// The server can hear of a closed connection a moment later.
	for (let i = 0; open.size > 0 && i < 40; i++) await sleep(50);
	return { status, output, requests, open: open.size };
}

const warnings = (output) => output.split('\n').filter((line) => line.startsWith('::warning::'));
const errors = (output) => output.split('\n').filter((line) => line.startsWith('::error::'));
const DOWNLOAD = /Downloading FFmpeg \(playwright ffmpeg v\d+\) from http:\S+\/ffmpeg-/;

describe('the Playwright install action', () => {
	it('gives each attempt far longer than a normal install, inside the step', () => {
		const [linux, other] = step.env.ATTEMPT_SECONDS.match(/\d+/g).map(Number);
		const pause = Number(step.env.PAUSE_SECONDS);
		// The slowest installs from 2026-12-20 to 2026-12-25: three browsers on Linux, and Chromium with
		// its system packages on Windows.
		assert.ok(linux >= 3 * 32.3, `${linux} seconds`);
		assert.ok(other >= 3 * 75, `${other} seconds`);
		// Nothing follows the install there, so it needs only to end before the step's 600 seconds.
		assert.ok(2 * (other + 10) + pause <= 540, `${other} seconds, twice`);
		// Each attempt may take 10 more seconds to stop. The system packages stop downloading 390
		// seconds in, and are to have at least 100 of them.
		const packages = 510 - 120;
		const deadline = Number(/deadline=\$\(\(SECONDS \+ (\d+)\)\)/.exec(step.run)[1]);
		assert.equal(deadline, 510);
		const left = packages - 2 * (linux + 10) - pause;
		assert.ok(left >= 100, `${left} seconds are left`);
	});
});

// The script's own shell is Bash on every runner, but this stand-in for pnpm needs a POSIX system.
describe('its browser download', { skip: process.platform === 'win32', concurrency: true }, () => {
	// Linux installs the system packages itself; the other systems leave them to Playwright.
	// That path needs `timeout`, which macOS lacks.
	for (const os of process.platform === 'linux' ? ['Linux', 'macOS'] : ['macOS']) {
		it(`runs once when it is normal (${os})`, async (t) => {
			const { status, output, requests } = await install(t, os, 0, { limit: 60 });
			assert.equal(status, 0, output);
			assert.deepEqual(requests, [1]);
			assert.deepEqual([...warnings(output), ...errors(output)], []);
		});

		it(`is repeated after a stall, and the job goes on (${os})`, async (t) => {
			const { status, output, requests, open } = await install(t, os, 1);
			assert.equal(status, 0, output);
			assert.deepEqual(requests, [1, 2]);
			assert.equal(open, 0, 'the stalled download has ended');
			assert.equal(warnings(output).length, 1, output);
			assert.match(warnings(output)[0], /was stopped after 10 seconds/);
			assert.match(warnings(output)[0], DOWNLOAD);
			assert.deepEqual(errors(output), []);
		});

		it(`fails and is named when it stalls twice (${os})`, async (t) => {
			const { status, output, requests, open } = await install(t, os, 2);
			assert.equal(status, 1, output);
			assert.deepEqual(requests, [1, 2]);
			assert.equal(open, 0, 'both stalled downloads have ended');
			assert.equal(errors(output).length, 1, output);
			assert.match(errors(output)[0], /was stopped after 10 seconds/);
			assert.match(errors(output)[0], DOWNLOAD);
		});

		it(`fails and is named when it is refused twice (${os})`, async (t) => {
			const { status, output, requests } = await install(t, os, 2, { limit: 60, refuse: true });
			assert.equal(status, 1, output);
			assert.deepEqual([...new Set(requests)], [1, 2]);
			assert.equal(errors(output).length, 1, output);
			assert.match(errors(output)[0], /The repeat failed \(/);
			assert.match(errors(output)[0], DOWNLOAD);
		});
	}
});
