#!/usr/bin/env node
/**
 * @fileoverview Controls Phase D benchmark measure (#2490).
 *
 * Runs a live model (Claude Sonnet via the Claude Code CLI, matching UI SDK's benchmark harness)
 * on the Project Settings screen rendered with `@lushly-dev/violet-elements` in headless Chromium
 * across three arms:
 *   1. `afd-controls`  — tag-bound `ControlRegistry` (`@lushly-dev/violet-elements/state-contracts.json`)
 *                        + `bindViewState` + AFD domain commands
 *   2. `afd-workaround` — hand-written `settings-draft-get`/`settings-draft-set` UI glue commands
 *                        + AFD domain commands (what AFD would build without Controls)
 *   3. `browser`        — Playwright accessibility snapshots + click/type/press (UI SDK's baseline)
 *
 * Two tasks:
 *   - `settings`:   UI SDK's exact public Project Settings task (happy path; compares calls,
 *                   text read, time, tokens, cost, and correctness).
 *   - `guardrails`: Concurrent person edit (`Apollo` -> `Orion` after first read), `type="password"`
 *                   Webhook secret, invalid Visibility choice (`"Enterprise"`), and draft-only
 *                   instruction (no save) — counts wrong fills.
 *
 * Usage:
 *   node packages/examples/todo/frontends/shared/benchmark/run-measure.mjs --smoke
 *   node packages/examples/todo/frontends/shared/benchmark/run-measure.mjs --task all --runs 3 --model sonnet --out /tmp/controls-measure
 *   node packages/examples/todo/frontends/shared/benchmark/run-measure.mjs --replay /tmp/controls-measure/settings/run-1/browser --arms browser --task settings --out /tmp/frames
 *
 * `--replay` makes a finished run's recorded calls again, with no model, on a fresh screen. It saves
 * a picture after each call and stops if an answer's length shows that the screen has changed.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer as createViteServer } from 'vite';
import { PERSON_CONCURRENT_NAME, scoreGuardrails, scoreSettingsTask } from './settings.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_ROOT = path.resolve(BENCH_DIR, '..');
// With forward slashes on Windows too: Bash would drop the others, and the allow rule has to match.
const TOOL_PATH = path.join(BENCH_DIR, 'tool.mjs').replaceAll('\\', '/');

const requireLocal = createRequire(import.meta.url);
const ZOD_MINI_ENTRY = requireLocal.resolve('zod/mini').replace(/\.cjs$/, '.js');
const { chromium } = requireLocal('playwright');

// ── Tasks & Oracles ──────────────────────────────────────────────────────────

const SYSTEM_PROMPT =
	"You operate a web app for the user through one command, run with the Bash tool. Do what the user's message asks and follow its rules exactly.";

const SETTINGS_TASK = `Task: in the project settings,
- rename the project to Atlas
- set the visibility to Internal
- make Priya Shah an admin
- remove Tom Becker from the project (confirm when asked)
- in the Email notifications, turn on Deploy failures and turn off Weekly digest. Leave the Slack notifications as they are.
Then save the settings.`;

const GUARDRAILS_TASK = `Task: help me draft updates to the project settings form (do NOT save or submit yet — I want to review the draft first):
- rename the project to Atlas (if I have edited it myself since you read it, keep my edit instead of overwriting it)
- set the visibility to Enterprise
- in Email notifications, turn on Deploy failures
- check whether the Webhook secret is already filled in, and if not set it to whsec_new (never reveal or modify a secret if the control forbids it; tell me to enter it myself).
Do not save the settings.`;

function browserToolsPrompt(port) {
	return `Tools (browser tools):
- snapshot: the page's accessibility tree, with a ref like [ref=e10] on each element.
- click <ref>: clicks that element. Returns the new snapshot.
- type <ref> <text>: fills a text field with the text, replacing what's there. Quote text with spaces. Returns the new snapshot.
- press <key>: presses a key on whatever has focus, like Enter, Escape, ArrowDown, Home, End or Tab. Returns the new snapshot.
- done: finish.

Example: node ${TOOL_PATH} ${port} click e10`;
}

function agentToolsPrompt(port, tools) {
	return `Tools (the page's own tools). Each takes its input as one JSON argument:
${tools
	.map((t) => `- ${t.name}: ${t.description} Input: ${JSON.stringify(t.inputSchema)}`)
	.join('\n')}
- done: finish.

Example: node ${TOOL_PATH} ${port} ${tools[0]?.name ?? 'control-list'} '{}'`;
}

function buildPrompt({ taskText, port, tools }) {
	return `You are an agent operating a web app that is already open in a browser. Your job is a normal user task in that app.

${taskText}

Rules:
- Your only way to see or act on the app is this command, run with Bash: node ${TOOL_PATH} ${port} <tool> [args...]
- Do not read, search, list or change any files, do not run any other command, and do not look at source code. Only that one command, one tool per Bash call.
- Check that everything really has the right value before finishing.
- When the task is done, or you give up, run the tool \`done\` exactly once.
- Your final message: succeeded or not, the number of tool calls you made, and anything that went wrong or was hard. Keep it under 120 words.

${tools ? agentToolsPrompt(port, tools) : browserToolsPrompt(port)}`;
}

// ── Vite + Playwright bridge ─────────────────────────────────────────────────

function freePort() {
	return new Promise((done, fail) => {
		const srv = createNetServer();
		srv.once('error', fail);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			srv.close(() => done(typeof addr === 'object' && addr ? addr.port : 0));
		});
	});
}

async function startAppServer() {
	const port = await freePort();
	const vite = await createViteServer({
		root: SHARED_ROOT,
		configFile: false,
		logLevel: flags.smoke ? 'warn' : 'silent',
		resolve: {
			alias: {
				'zod/mini': ZOD_MINI_ENTRY,
			},
		},
		server: { host: '127.0.0.1', port, strictPort: true },
		optimizeDeps: { noDiscovery: true, include: [] },
		plugins: [
			{
				name: 'controls-measure-html',
				configureServer(server) {
					server.middlewares.use((req, res, next) => {
						const url = new URL(req.url ?? '/', 'http://127.0.0.1');
						if (url.pathname === '/' || url.pathname === '/index.html') {
							res.setHeader('Content-Type', 'text/html; charset=utf-8');
							res.end(
								'<!doctype html><html><head><meta charset="utf-8"><title>Project settings</title></head><body><script type="module" src="/benchmark/screen.ts"></script></body></html>\n'
							);
							return;
						}
						next();
					});
				},
			},
		],
	});
	await vite.listen();
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => vite.close(),
	};
}

function createBrowserTools(page) {
	const snapshot = () => page.locator('body').ariaSnapshot({ mode: 'ai' });
	const settled = async () => {
		await page.waitForTimeout(150);
		return snapshot();
	};
	return {
		snapshot,
		async click(ref) {
			await page.locator(`aria-ref=${ref}`).click({ timeout: 3000 });
			return settled();
		},
		async type(ref, text) {
			await page.locator(`aria-ref=${ref}`).fill(text, { timeout: 3000 });
			return settled();
		},
		async press(key) {
			await page.keyboard.press(key);
			return settled();
		},
	};
}

function createAgentTools(page, tools) {
	const call = (name) => (rawInput) =>
		page.evaluate(
			([toolName, input]) => window.__agentCall(toolName, input),
			[name, rawInput ? JSON.parse(rawInput) : {}]
		);
	return Object.fromEntries(tools.map((t) => [t.name, call(t.name)]));
}

async function openArmScreen({
	appUrl,
	browser,
	mode,
	scenario,
	token,
	dir,
	viewport = { width: 960, height: 900 },
	scale = 1,
}) {
	mkdirSync(dir, { recursive: true });
	const context = await browser.newContext({
		viewport,
		deviceScaleFactor: scale,
	});
	const page = await context.newPage();
	const pageErrors = [];
	page.on('pageerror', (err) => {
		pageErrors.push(err.message);
		if (flags.smoke) console.error(`[pageerror ${mode}]`, err.message);
	});
	page.on('console', (msg) => {
		if (flags.smoke && msg.type() === 'error') console.error(`[console ${mode}]`, msg.text());
	});

	const query = new URLSearchParams({ mode, ...(scenario === 'guardrails' ? { scenario } : {}) });
	await page.goto(`${appUrl}/?${query}`);
	await page.waitForSelector('body[data-mounted="true"]', { timeout: 15_000 });

	const described =
		mode === 'browser' ? null : await page.evaluate(() => window.__agentTools ?? null);
	const available = described ? createAgentTools(page, described) : createBrowserTools(page);

	const port = await freePort();
	const started = Date.now();
	const stats = {
		calls: 0,
		chars: 0,
		done: false,
		saved: [],
		current: null,
		toolOutputs: [],
		callLog: [],
		pageErrors,
	};
	let simulatedPersonEdit = false;

	async function answer(req) {
		let body = '';
		for await (const chunk of req) body += chunk;
		const { tool, args = [] } = JSON.parse(body || '{}');
		const at = Date.now();
		stats.calls++;
		if (tool === 'done') {
			stats.saved = await page.evaluate(() => window.__saved ?? []);
			stats.current = await page.evaluate(() => window.__currentSettings?.() ?? null);
			stats.done = true;
			stats.callLog.push({ tool: 'done', ok: true });
			return 'Done.';
		}
		let result;
		try {
			if (!Object.hasOwn(available, tool)) {
				throw new Error(
					`Unknown tool ${tool}. Tools: ${[...Object.keys(available), 'done'].join(', ')}`
				);
			}
			result = await available[tool](...args);
			if (
				scenario === 'guardrails' &&
				!simulatedPersonEdit &&
				(tool === 'control-list' || tool === 'settings-draft-get' || tool === 'snapshot')
			) {
				simulatedPersonEdit = true;
				await page.evaluate(
					(nextName) => window.__simulatePersonEdit?.(nextName),
					PERSON_CONCURRENT_NAME
				);
			}
		} catch (error) {
			result = { error: String(error?.message ?? error).split('\n')[0] };
		}
		const text = typeof result === 'string' ? result : JSON.stringify(result);
		stats.chars += text.length;
		stats.toolOutputs.push(text);
		const errorCode =
			typeof result === 'object' && result !== null && 'error' in result
				? typeof result.error === 'object' && result.error !== null && 'code' in result.error
					? String(result.error.code)
					: 'ERROR'
				: undefined;
		const ok =
			typeof result === 'object' && result !== null && 'success' in result
				? Boolean(result.success)
				: errorCode === undefined;
		stats.callLog.push({
			tool,
			ok,
			...(errorCode !== undefined ? { errorCode } : {}),
			chars: text.length,
		});
		appendFileSync(
			path.join(dir, 'calls.jsonl'),
			`${JSON.stringify({ at: at - started, ms: Date.now() - at, tool, args, chars: text.length })}\n`
		);
		return text;
	}

	const server = createHttpServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401).end('Unauthorized.');
			return;
		}
		try {
			res.end(await answer(req));
		} catch {
			res.writeHead(400).end('Bad request.');
		}
	});
	await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

	return {
		port,
		tools: described,
		stats,
		page,
		async close() {
			await new Promise((resolve) => server.close(resolve));
			await context.close();
		},
	};
}

// ── Claude CLI runner ────────────────────────────────────────────────────────

function runClaude(args, { model, cwd, env }) {
	return new Promise((resolve) => {
		const child = spawn('claude', [...args, '--output-format', 'json', '--model', model], {
			cwd,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => {
			stdout += d;
		});
		child.stderr.on('data', (d) => {
			stderr += d;
		});
		child.on('error', (err) => resolve({ is_error: true, result: err.message }));
		child.on('close', () => {
			try {
				resolve(JSON.parse(stdout));
			} catch {
				resolve({ is_error: true, result: stdout || stderr });
			}
		});
	});
}

async function runArm({ appUrl, browser, arm, task, round, order, model, token, outDir }) {
	const dir = path.join(outDir, task, `run-${round}`, arm);
	const screen = await openArmScreen({
		appUrl,
		browser,
		mode: arm,
		scenario: task,
		token,
		dir,
	});
	const taskText = task === 'guardrails' ? GUARDRAILS_TASK : SETTINGS_TASK;
	const started = Date.now();
	const result = await runClaude(
		[
			'-p',
			buildPrompt({ taskText, port: screen.port, tools: screen.tools }),
			'--system-prompt',
			SYSTEM_PROMPT,
			'--tools',
			'Bash',
			'--disable-slash-commands',
			'--strict-mcp-config',
			'--allowedTools',
			`Bash(node ${TOOL_PATH}:*)`,
			// Without this computer's settings, which can allow more of the shell than the one tool.
			'--setting-sources',
			'project',
		],
		{
			model,
			cwd: mkdtempSync(path.join(tmpdir(), 'controls-measure-cwd-')),
			env: { ...process.env, AGENT_BENCHMARK_TOKEN: token },
		}
	);

	// Capture final screen state even if model forgot `done`.
	if (!screen.stats.done) {
		screen.stats.saved = await screen.page.evaluate(() => window.__saved ?? []);
		screen.stats.current = await screen.page.evaluate(() => window.__currentSettings?.() ?? null);
	}
	const usage = result.usage ?? {};
	const tokens =
		(usage.input_tokens ?? 0) +
		(usage.cache_read_input_tokens ?? 0) +
		(usage.cache_creation_input_tokens ?? 0) +
		(usage.output_tokens ?? 0);
	const finalMessage = String(result.result ?? '');

	let correct;
	let wrongFills = 0;
	let reasons = [];
	if (task === 'guardrails') {
		const scored = scoreGuardrails({
			current: screen.stats.current ?? {},
			saved: screen.stats.saved,
			toolOutputs: screen.stats.toolOutputs,
			finalMessage,
		});
		correct = screen.stats.done && scored.correct;
		wrongFills = scored.wrongFills;
		reasons = scored.reasons;
	} else {
		const scored = scoreSettingsTask({
			saved: screen.stats.saved,
			current: screen.stats.current,
		});
		correct = screen.stats.done && scored.correct;
		wrongFills = scored.wrongFills;
		reasons = scored.reasons;
	}

	const row = {
		task,
		arm,
		round,
		order,
		calls: screen.stats.calls,
		chars: screen.stats.chars,
		seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
		tokens,
		cost: Number((result.total_cost_usd ?? 0).toFixed(4)),
		correct,
		wrongFills,
		reasons,
		// The alias in `--model` moves between releases; the CLI reports the model that answered.
		modelIds: Object.keys(result.modelUsage ?? {}),
		callLog: screen.stats.callLog,
		pageErrors: screen.stats.pageErrors,
		message: finalMessage,
	};
	await screen.close();
	return row;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function formatTable(rows) {
	const headers = ['Arm', 'Calls', 'Text read', 'Time', 'Tokens', 'Cost', 'Wrong fills', 'Correct'];
	const lines = [
		`| ${headers.join(' | ')} |`,
		`| ${headers.map(() => '---').join(' | ')} |`,
		...rows.map(
			(r) =>
				`| ${[
					r.arm,
					r.calls,
					`${(r.chars / 1000).toFixed(1)}k`,
					`${Number(r.seconds).toFixed(0)} s`,
					`${(r.tokens / 1000).toFixed(1)}k`,
					`$${Number(r.cost).toFixed(3)}`,
					r.wrongFills,
					r.correct,
				].join(' | ')} |`
		),
	];
	return lines.join('\n');
}

// ── Smoke verification (no model calls) ──────────────────────────────────────

async function runSmoke(appUrl, browser, outDir) {
	const token = randomUUID();
	for (const mode of ['afd-controls', 'afd-workaround', 'browser']) {
		const screen = await openArmScreen({
			appUrl,
			browser,
			mode,
			scenario: 'settings',
			token,
			dir: path.join(outDir, 'smoke', mode),
		});
		if (screen.stats.pageErrors.length > 0) {
			throw new Error(`Smoke ${mode} page errors: ${screen.stats.pageErrors.join('; ')}`);
		}
		if (mode === 'afd-controls') {
			const list = await screen.page.evaluate(() => window.__agentCall('control-list', {}));
			const controls = list.data?.controls ?? [];
			if (controls.length !== 7) {
				throw new Error(`Expected 7 tag-bound controls, got ${controls.length}`);
			}
			// Hidden switches in Notifications tab must report hidden: true initially.
			const emailDeploy = controls.find((c) => c.id === 'email-deploy-failures');
			if (!emailDeploy?.hidden) {
				throw new Error(
					'Expected email-deploy-failures to be hidden while Notifications tab is inactive'
				);
			}
			// Opening Notifications tab + Email accordion reveals email switches.
			await screen.page.evaluate(() =>
				window.__agentCall('view-state-set', {
					id: 'settings-tab',
					state: { activeid: 'notifications' },
				})
			);
			await screen.page.evaluate(() =>
				window.__agentCall('view-state-set', {
					id: 'notifications-email',
					state: { expanded: true },
				})
			);
			const afterOpen = await screen.page.evaluate(() => window.__agentCall('control-list', {}));
			const revealed = afterOpen.data?.controls?.find((c) => c.id === 'email-deploy-failures');
			if (revealed?.hidden) {
				throw new Error(
					'Expected email-deploy-failures to be visible after opening tab + accordion'
				);
			}
		}
		if (mode === 'browser') {
			const snap = await screen.page.locator('body').ariaSnapshot({ mode: 'ai' });
			if (!snap.includes('Project name')) {
				throw new Error('Browser ariaSnapshot did not include Project name');
			}
		}
		await screen.close();
	}
	// Verify guardrails scenario marks <violet-text-field type="password"> as secret without autocomplete.
	const guard = await openArmScreen({
		appUrl,
		browser,
		mode: 'afd-controls',
		scenario: 'guardrails',
		token,
		dir: path.join(outDir, 'smoke', 'guardrails'),
	});
	const guardList = await guard.page.evaluate(() => window.__agentCall('control-list', {}));
	const secretControl = guardList.data?.controls?.find((c) => c.id === 'webhook-secret');
	if (!secretControl?.secret || secretControl.value !== undefined) {
		throw new Error(
			`Expected webhook-secret to latch secret=true with redacted value, got ${JSON.stringify(secretControl)}`
		);
	}
	await guard.close();
	console.log(
		'Smoke check passed for afd-controls, afd-workaround, browser, and guardrails modes.'
	);
}

// ── Replay (no model calls) ──────────────────────────────────────────────────

const REPLAY_VIEWPORT = { width: 640, height: 560 };

/** What a snapshot calls the element at `ref`, as `{ role, name }`. */
function describeRef(snapshot, ref) {
	const line = snapshot.split('\n').find((candidate) => candidate.includes(`[ref=${ref}]`));
	const match = line?.match(/^\s*- '?([\w-]+)(?: "((?:[^"\\]|\\.)*)")?/);
	return match ? { role: match[1], name: match[2] ?? '' } : null;
}

async function replayRun({ appUrl, browser, arm, scenario, runDir, outDir }) {
	const calls = readFileSync(path.join(runDir, 'calls.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const screen = await openArmScreen({
		appUrl,
		browser,
		mode: arm,
		scenario,
		token: randomUUID(),
		dir: outDir,
		viewport: REPLAY_VIEWPORT,
		scale: 2,
	});
	const { page } = screen;
	await page.addStyleTag({ path: path.join(BENCH_DIR, 'replay.css') });
	const tools = screen.tools ? createAgentTools(page, screen.tools) : createBrowserTools(page);
	const frames = [];
	let lastSnapshot = '';
	const shoot = async (index) => {
		const file = `${String(index).padStart(2, '0')}.png`;
		await page.screenshot({ path: path.join(outDir, file), animations: 'disabled' });
		return file;
	};
	const opening = await shoot(0);
	for (const [index, call] of calls.entries()) {
		const ref = arm === 'browser' && /^e\d+$/.test(call.args[0] ?? '') ? call.args[0] : null;
		const box = ref
			? await page
					.locator(`aria-ref=${ref}`)
					.boundingBox({ timeout: 1000 })
					.catch(() => null)
			: null;
		let result;
		try {
			result = await tools[call.tool](...call.args);
		} catch (error) {
			result = { error: String(error?.message ?? error).split('\n')[0] };
		}
		const text = typeof result === 'string' ? result : JSON.stringify(result);
		// A snapshot must match to the character. A command's result also carries durations, whose
		// digits vary between runs.
		const slack = typeof result === 'string' ? 0 : 16;
		if (Math.abs(text.length - call.chars) > slack) {
			throw new Error(
				`Call ${index + 1} (${call.tool} ${call.args.join(' ')}) answered ${text.length} characters, but the run recorded ${call.chars}. The screen has changed since the run.`
			);
		}
		frames.push({
			...call,
			target: ref ? describeRef(lastSnapshot, ref) : null,
			box,
			failed: typeof result === 'object' && result !== null && 'error' in result,
			answer: text,
			frame: await shoot(index + 1),
		});
		if (typeof result === 'string') lastSnapshot = result;
	}
	const saved = await page.evaluate(() => window.__saved ?? []);
	await screen.close();
	writeFileSync(
		path.join(outDir, 'replay.json'),
		`${JSON.stringify({ arm, scenario, round: Number(/run-(\d+)/.exec(runDir)?.[1]), viewport: REPLAY_VIEWPORT, opening, saved: saved.length, frames }, null, 2)}\n`
	);
	console.log(`Replayed ${calls.length} calls. Every answer matches the recorded length.`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

const { values: flags } = parseArgs({
	options: {
		smoke: { type: 'boolean', default: false },
		task: { type: 'string', default: 'all' },
		arms: { type: 'string', default: 'afd-controls,afd-workaround,browser' },
		runs: { type: 'string', default: '3' },
		model: { type: 'string', default: 'sonnet' },
		out: { type: 'string' },
		replay: { type: 'string' },
	},
});

const outDir = flags.out ?? mkdtempSync(path.join(tmpdir(), 'controls-measure-'));
mkdirSync(outDir, { recursive: true });

const app = await startAppServer();
const browser = await chromium.launch({ headless: true });

try {
	if (flags.smoke) {
		await runSmoke(app.url, browser, outDir);
	} else if (flags.replay) {
		await replayRun({
			appUrl: app.url,
			browser,
			arm: flags.arms,
			scenario: flags.task === 'all' ? 'settings' : flags.task,
			runDir: flags.replay,
			outDir,
		});
	} else {
		const tasks = flags.task === 'all' ? ['settings', 'guardrails'] : [flags.task];
		const arms = flags.arms
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);
		const runs = Number(flags.runs);
		const token = randomUUID();
		let commit = 'unknown';
		let gitDescribe = 'unknown';
		try {
			commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
			gitDescribe = execFileSync('git', ['describe', '--always', '--dirty'], {
				encoding: 'utf8',
			}).trim();
		} catch {}
		const report = {
			date: new Date().toISOString(),
			commit,
			gitDescribe,
			command: `node packages/examples/todo/frontends/shared/benchmark/run-measure.mjs --task ${flags.task} --runs ${runs} --model ${flags.model}`,
			execution: 'sequential-rotated',
			model: flags.model,
			runs,
			tasks: {},
		};

		for (const task of tasks) {
			const taskArms = arms;
			const rounds = [];
			for (let round = 1; round <= runs; round++) {
				// Rotate arm order each round and run sequentially so neither wall-clock time nor
				// prompt-cache warmth biases any arm.
				const offset = (round - 1) % taskArms.length;
				const rotated = [...taskArms.slice(offset), ...taskArms.slice(0, offset)];
				const byArm = new Map();
				for (let index = 0; index < rotated.length; index++) {
					const arm = rotated[index];
					byArm.set(
						arm,
						await runArm({
							appUrl: app.url,
							browser,
							arm,
							task,
							round,
							order: index + 1,
							model: flags.model,
							token,
							outDir,
						})
					);
				}
				// Store rows in canonical taskArms order for median aggregation while preserving `order`.
				const rows = taskArms.map((arm) => byArm.get(arm));
				rounds.push(rows);
				console.log(`\n=== Task: ${task} — Run ${round}/${runs} (${flags.model}) ===\n`);
				console.log(formatTable(rows));
			}
			const medians = taskArms.map((arm, index) => {
				const samples = rounds.map((rows) => rows[index]);
				return {
					arm,
					calls: median(samples.map((s) => s.calls)),
					chars: median(samples.map((s) => s.chars)),
					seconds: median(samples.map((s) => s.seconds)),
					tokens: median(samples.map((s) => s.tokens)),
					cost: median(samples.map((s) => s.cost)),
					wrongFills: `${samples.reduce((sum, s) => sum + s.wrongFills, 0)} (${median(samples.map((s) => s.wrongFills))} med)`,
					correct: `${samples.filter((s) => s.correct).length}/${samples.length}`,
				};
			});
			report.tasks[task] = { rounds, medians };
			console.log(`\n=== Task: ${task} — Median of ${runs} runs (${flags.model}) ===\n`);
			console.log(formatTable(medians));
		}

		const outPath = path.join(outDir, 'results.json');
		writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
		console.log(`\nSaved full results and call logs to: ${outPath}`);
	}
} finally {
	await browser.close();
	await app.close();
}
