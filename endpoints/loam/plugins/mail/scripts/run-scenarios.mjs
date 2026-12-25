#!/usr/bin/env node
/**
 * Runs Mail engine JTBD scenario files against a real `loam-mail serve` backed
 * by `loam-mail test-world --seed mail-f-base` (plugin.spec.md, sections 12.4
 * and 18).
 *
 * Usage:
 *   node endpoints/loam/plugins/mail/scripts/run-scenarios.mjs [--bin <path>] [--tag <tag>...] <scenario or folder...>
 *
 * A folder stands for its `*.scenario.yaml` files. With `--tag`, only the files whose top-level `tags:`
 * list names one of the tags run, and none matching is an error. The mail app's scenarios
 * (`docs/scenarios/app/`) are tagged with the pull request from which each must pass (the app's
 * amendment, section 3): `slice` from F7a, then `f7c`, `f7e`, `f7g`, `f7i`, `f7k` and `f7m`, so each of
 * those pull requests adds its tag to the workflow's step.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const TARGET_DIR = process.env.CARGO_TARGET_DIR
	? resolve(process.env.CARGO_TARGET_DIR)
	: join(ROOT, 'endpoints/loam/plugins/mail/engine/target');
const DEFAULT_BIN = join(TARGET_DIR, 'debug/loam-mail');
const DEFAULT_SCENARIO = join(
	ROOT,
	'endpoints/loam/plugins/mail/docs/scenarios/approve-what-was-proposed.scenario.yaml'
);
const AFD_CLI = join(ROOT, 'packages/cli/dist/bin.js');

/** Default seed for scenarios not listed in {@link JOB_SEEDS}. */
export const DEFAULT_SEED = 'mail-f-base';

/**
 * Job-to-seed map (Mail step F9b, batch-review/spec.md section 10): scenario files carry no seed
 * field, so jobs that need a seed other than `mail-f-base` are mapped by their top-level `job:`.
 */
export const JOB_SEEDS = Object.freeze({
	'review-a-batch-in-sends': 'mail-f9-forty',
	'send-the-rest-after-a-break': 'mail-f9-partial',
});

/** Reads a scenario file's top-level `job:` name, or null when absent. */
export function jobOf(text) {
	for (const line of text.split(/\r?\n/)) {
		const match = /^job:\s*(.+?)\s*(#.*)?$/.exec(line);
		if (match) return unquote(match[1] ?? '');
	}
	return null;
}

/** Returns the `loam-mail test-world --seed` name for `scenarioPath`. */
export function seedFor(scenarioPath) {
	const job = jobOf(readFileSync(scenarioPath, 'utf8'));
	return (job && JOB_SEEDS[job]) || DEFAULT_SEED;
}

export function parseArgs(argv) {
	let bin = DEFAULT_BIN;
	const scenarios = [];
	const tags = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--bin' || argv[i] === '--tag') {
			const next = argv[i + 1];
			if (!next) throw new Error(`${argv[i]} requires a value`);
			if (argv[i] === '--bin') bin = resolve(next);
			else tags.push(next);
			i++;
		} else {
			scenarios.push(resolve(argv[i]));
		}
	}
	if (scenarios.length === 0) scenarios.push(DEFAULT_SCENARIO);
	return { bin, scenarios, tags };
}

const unquote = (tag) => tag.trim().replace(/^(['"])(.*)\1$/, '$2');

/**
 * A scenario file's top-level `tags`, written as a flow list (`tags: [slice, mail-app]`) or a block list (`tags:`
 * then `  - slice` lines). Any other form of a top-level `tags:` is refused, so a file is never left out unseen.
 */
export function tagsOf(text) {
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((line) => /^tags:/.test(line));
	if (at === -1) return [];
	const rest = (lines[at] ?? '')
		.slice('tags:'.length)
		.replace(/\s+#.*$/, '')
		.trim();
	if (rest.startsWith('[')) {
		const flow = /^\[([^\]]*)\]$/.exec(rest);
		if (!flow) throw new Error(`tags: a flow list must close on its line: ${lines[at]}`);
		return (flow[1] ?? '')
			.split(',')
			.map(unquote)
			.filter((tag) => tag.length > 0);
	}
	if (rest !== '') throw new Error(`tags: write a list, not a single value: ${lines[at]}`);
	const tags = [];
	for (const line of lines.slice(at + 1)) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		const item = /^\s+-\s+(.+?)\s*(#.*)?$/.exec(line);
		if (!item) break;
		tags.push(unquote(item[1] ?? ''));
	}
	if (tags.length === 0)
		throw new Error('tags: the list after `tags:` is empty or not a block list');
	return tags;
}

/**
 * The files to run: each folder's scenario files, sorted, then only those naming one of `tags`. Each tag asked for
 * must name at least one file, so a mistyped tag beside a right one is refused rather than run as nothing.
 */
export function selectScenarios(paths, tags) {
	const files = [];
	for (const path of paths) {
		if (!existsSync(path)) throw new Error(`scenario file not found at ${path}`);
		if (statSync(path).isDirectory()) {
			for (const name of readdirSync(path).sort()) {
				if (name.endsWith('.scenario.yaml')) files.push(join(path, name));
			}
		} else {
			files.push(path);
		}
	}
	if (tags.length === 0) return files;
	const tagged = files.map((file) => ({ file, tags: tagsOf(readFileSync(file, 'utf8')) }));
	const unmatched = tags.filter((tag) => !tagged.some((each) => each.tags.includes(tag)));
	if (unmatched.length > 0) throw new Error(`no scenario file is tagged ${unmatched.join(', ')}`);
	return tagged
		.filter((each) => each.tags.some((tag) => tags.includes(tag)))
		.map((each) => each.file);
}

function waitForLine(child, stream, matcher, label, timeoutMs = 30_000, mirror = null) {
	return new Promise((resolvePromise, rejectPromise) => {
		let pending = '';
		let transcript = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			stream.off('data', onData);
			rejectPromise(
				new Error(`${label} timed out after ${timeoutMs}ms. Output so far:\n${transcript}`)
			);
		}, timeoutMs);

		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			stream.off('data', onData);
			if (mirror) {
				stream.on('data', (chunk) => mirror.write(chunk));
			} else {
				stream.resume();
			}
			fn(value);
		};

		const onData = (chunk) => {
			const text = chunk.toString('utf8');
			if (mirror) mirror.write(chunk);
			transcript += text;
			pending += text;
			const lines = pending.split(/\r?\n/);
			pending = lines.pop() ?? '';
			for (const line of lines) {
				let matched = null;
				try {
					matched = matcher(line);
				} catch (error) {
					finish(rejectPromise, error);
					return;
				}
				if (matched !== null) {
					finish(resolvePromise, matched);
					return;
				}
			}
		};

		stream.on('data', onData);

		child.once('exit', (code, signal) => {
			finish(
				rejectPromise,
				new Error(`${label} exited early (code=${code}, signal=${signal}). Output:\n${transcript}`)
			);
		});

		child.once('error', (error) => {
			finish(rejectPromise, error);
		});
	});
}

function stopChild(child) {
	return new Promise((resolvePromise) => {
		if (!child || child.exitCode !== null || child.signalCode !== null) {
			resolvePromise();
			return;
		}
		const killer = setTimeout(() => {
			try {
				child.kill('SIGKILL');
			} catch {
				// already exited
			}
		}, 5_000);
		child.once('exit', () => {
			clearTimeout(killer);
			resolvePromise();
		});
		try {
			child.kill('SIGTERM');
		} catch {
			clearTimeout(killer);
			resolvePromise();
		}
	});
}

function runAfdScenario(scenarioPath, serverUrl, token) {
	return new Promise((resolvePromise, rejectPromise) => {
		let stdout = '';
		const child = spawn(
			process.execPath,
			[
				AFD_CLI,
				'scenario',
				'run',
				scenarioPath,
				'--server',
				serverUrl,
				'--no-color',
				'--fail-on-parse-error',
			],
			{
				cwd: ROOT,
				stdio: ['ignore', 'pipe', 'inherit'],
				env: {
					...process.env,
					AFD_HEADERS: `Authorization: Bearer ${token}`,
				},
			}
		);
		child.stdout.on('data', (chunk) => {
			stdout += chunk.toString('utf8');
			process.stdout.write(chunk);
		});
		child.once('error', rejectPromise);
		child.once('exit', (code, signal) => {
			if (code !== 0) {
				rejectPromise(
					new Error(`scenario ${scenarioPath} failed (code=${code}, signal=${signal})`)
				);
			} else if (!stdout.trim()) {
				rejectPromise(new Error(`scenario ${scenarioPath} produced no output`));
			} else {
				resolvePromise();
			}
		});
	});
}

async function runOneScenario(bin, scenarioPath) {
	const scratch = mkdtempSync(join(tmpdir(), 'loam-mail-scenarios-'));
	const homeDir = join(scratch, 'home');
	const outDir = join(scratch, 'out');
	let worldProc = null;
	let serveProc = null;

	try {
		const seed = seedFor(scenarioPath);
		worldProc = spawn(bin, ['test-world', '--seed', seed, '--home', homeDir, '--out', outDir], {
			cwd: ROOT,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		worldProc.stderr.on('data', (chunk) => process.stderr.write(chunk));

		const worldOutputs = await waitForLine(
			worldProc,
			worldProc.stdout,
			(line) => {
				const trimmed = line.trim();
				if (!trimmed.startsWith('{')) return null;
				return JSON.parse(trimmed);
			},
			'loam-mail test-world'
		);

		serveProc = spawn(bin, ['serve', '--port', '0'], {
			cwd: ROOT,
			stdio: ['ignore', 'ignore', 'pipe'],
			env: {
				...process.env,
				LOAM_MAIL_HOME: worldOutputs.home,
				LOAM_MAIL_TEST_ENDPOINTS: worldOutputs.endpoints,
				LOAM_MAIL_TEST_SECRETS: worldOutputs.secrets,
			},
		});

		const serverUrl = await waitForLine(
			serveProc,
			serveProc.stderr,
			(line) => {
				const match = /serving on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(line);
				return match ? match[1] : null;
			},
			'loam-mail serve',
			30_000,
			process.stderr
		);

		const agentToken = readFileSync(worldOutputs.agentToken, 'utf8').trim();
		if (!agentToken) throw new Error('test-world wrote an empty agent token');

		await runAfdScenario(scenarioPath, serverUrl, agentToken);
	} finally {
		await stopChild(serveProc);
		await stopChild(worldProc);
		rmSync(scratch, { recursive: true, force: true });
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const { bin } = args;
	if (!existsSync(bin)) {
		throw new Error(`loam-mail binary not found at ${bin}`);
	}
	if (!existsSync(AFD_CLI)) {
		throw new Error(`AFD CLI binary not found at ${AFD_CLI}; build @lushly-dev/afd-cli first`);
	}
	const scenarios = selectScenarios(args.scenarios, args.tags);
	console.log(`Running ${scenarios.length} scenario file(s)`);
	for (const scenarioPath of scenarios) {
		await runOneScenario(bin, scenarioPath);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
