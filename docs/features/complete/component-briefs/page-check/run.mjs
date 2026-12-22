#!/usr/bin/env node
/**
 * The page-check trial's sessions (#5569): phase 0's tasks (../prototype/tasks.json) with the arms of
 * arms.json. Each session runs in a worktree of `--repo`, a repository holding one commit: `--base`'s
 * tree without docs/features/complete/component-briefs, so no session can read the tasks or what is
 * counted. Each worktree has had `pnpm install` and one brief run in it.
 *
 *   node run.mjs --repo <snapshot repo> --base <commit> --work <dir with w1..wN> --out <dir>
 *                --renderer <built violet-elements checkout> --tool <dir holding check-page.mjs>
 *                --model <id> --cap <dollars> [--slots 5] [--runs 5] [--arms none,brief,check]
 *                [--only t2:check:1,...]
 *
 * A session starts only when what everything under `--out` has cost, plus the most each running
 * session may spend, stays under `--cap`. That does not stop ../prototype/review.mjs, which runs
 * afterwards and has no cap: leave room for it (18 cents a page on 2026-12-22). A job whose
 * meta.json exists is skipped, so a stopped run resumes.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
	copyFileSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

const TIMEOUT_MS = 20 * 60 * 1000;
const names = ['repo', 'base', 'work', 'out', 'renderer', 'tool', 'model', 'cap', 'only', 'arms'];
const { values: option } = parseArgs({
	options: {
		...Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
		slots: { type: 'string', default: '5' },
		runs: { type: 'string', default: '5' },
		// The most one session may spend; the CLI stops it there.
		each: { type: 'string', default: '1' },
	},
});
const [repo, work, out, renderer, tool] = ['repo', 'work', 'out', 'renderer', 'tool'].map((name) =>
	resolve(option[name])
);
const cap = Number(option.cap);
const each = Number(option.each);
if (!(cap > 0) || !(each > 0)) throw new Error('--cap and --each are amounts in dollars');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const { preamble, tasks } = readJson(join(import.meta.dirname, '../prototype/tasks.json'));
const { arms } = readJson(join(import.meta.dirname, 'arms.json'));

/** What every session and review under `--out` has cost. One that recorded no cost counts as `each`. */
function spent() {
	if (!existsSync(out)) return 0;
	return readdirSync(out, { recursive: true })
		.filter((path) => /(^|\/)(meta|review)\.json$/.test(path))
		.reduce((sum, path) => sum + (readJson(join(out, path)).costUsd ?? each), 0);
}

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** A slot's worktree at the base commit. Ignored files stay: its install, and the CLI's build. */
function worktree(slot) {
	const path = join(work, `w${slot}`);
	const top = git(path, 'rev-parse', '--show-toplevel').stdout.trim();
	const registered = git(repo, 'worktree', 'list', '--porcelain').stdout.split('\n');
	if (!top || realpathSync(top) !== realpathSync(path) || !registered.includes(`worktree ${top}`))
		throw new Error(`${path} is not a worktree of ${repo}; refusing to reset it`);
	for (const args of [
		['reset', '--hard', '-q', option.base],
		['clean', '-fdq'],
	]) {
		const done = git(path, ...args);
		if (done.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${done.stderr}`);
	}
	return path;
}

/** One `claude -p` session: its events, its exit code and what it wrote to stderr. */
async function session(args, { cwd, env, prompt, log }) {
	const child = spawn('claude', args, { cwd, env });
	const closed = once(child, 'close');
	const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
	child.stdin.end(prompt);
	child.stdout.pipe(createWriteStream(log));
	const events = [];
	const read = (async () => {
		for await (const line of createInterface({ input: child.stdout }))
			if (line.startsWith('{')) events.push(JSON.parse(line));
	})();
	const [stderr] = await Promise.all([text(child.stderr), read]);
	const [code] = await closed;
	clearTimeout(timer);
	return { events, code, stderr };
}

/** The environment of a session: none of what this session's own harness set. */
const environment = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !/^CLAUDE_?CODE|^FACTORY_|^T3/.test(name))
);

/** What each check answered, in order. */
function checksIn(log) {
	if (!existsSync(log)) return [];
	const lines = readFileSync(log, 'utf8').trim().split('\n');
	return lines
		.map((line) => JSON.parse(line))
		.map(({ ok, error, stories }) => ({
			ok,
			error,
			errors: stories.flatMap((story) => story.errors.map((message) => message.slice(0, 200))),
			neverDefined: stories.flatMap((story) => story.neverDefined),
			rules: stories.flatMap((story) => story.accessibility.map(({ rule }) => rule)),
		}));
}

const BASH = ['node', 'ls', 'cat', 'grep', 'rg', 'find', 'head', 'tail', 'wc', 'sed', 'git', 'cd'];

async function runJob({ task, arm, run }, slot) {
	const directory = join(out, option.model, task, arm, String(run));
	const checks = join(directory, 'checks');
	mkdirSync(checks, { recursive: true });
	const cwd = worktree(slot);
	const checking = arm === 'check';
	const args = [
		...['-p', '--model', option.model, '--effort', 'medium', '--max-budget-usd', String(each)],
		...['--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
		...['--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'acceptEdits'],
		...['--disallowedTools', 'Agent', 'Task', 'WebFetch', 'WebSearch', 'Workflow'],
		...['--allowedTools', 'Read', 'Glob', 'Grep', 'Write', 'Edit'],
		...BASH.map((command) => `Bash(${command}:*)`),
		...(checking ? ['--add-dir', tool, checks] : []),
	];
	const started = Date.now();
	const { events, code, stderr } = await session(args, {
		cwd,
		env: checking
			? { ...environment, PAGE_CHECK_ROOT: renderer, PAGE_CHECK_OUT: checks }
			: environment,
		prompt: [preamble, tasks[task].text, arms[arm].replaceAll('{dir}', tool)]
			.filter(Boolean)
			.join('\n\n'),
		log: join(directory, 'stream.jsonl'),
	});
	const elapsedMs = Date.now() - started;

	const result = events.findLast(({ type }) => type === 'result');
	const uses = events
		.filter(({ type }) => type === 'assistant')
		.flatMap(({ message }) => message.content.filter(({ type }) => type === 'tool_use'));
	const produced = join(cwd, tasks[task].file);
	const wrote = existsSync(produced);
	if (wrote) copyFileSync(produced, join(directory, 'page.stories.ts'));
	const { output_tokens: output = 0, ...sent } = result?.usage ?? {};
	const input = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce(
		(sum, kind) => sum + (sent[kind] ?? 0),
		0
	);
	const meta = {
		...{ task, arm, run, exit: code, wrote, elapsedMs },
		model: events.find(({ subtype }) => subtype === 'init')?.model,
		otherChanges: git(cwd, 'status', '--porcelain')
			.stdout.split('\n')
			.filter((line) => line && !line.includes('src/phase0/')),
		turns: result?.num_turns,
		tokens: { input, output, total: input + output },
		costUsd: result?.total_cost_usd,
		toolCallCount: uses.length,
		toolCalls: Object.fromEntries(
			[...Map.groupBy(uses, ({ name }) => name)].map(([name, calls]) => [name, calls.length])
		),
		briefs: uses.filter(({ input }) => input.command?.includes('components-brief.mjs')).length,
		screenshotsRead: uses.filter(({ input }) => input.file_path?.endsWith('.png')).length,
		checks: checksIn(join(checks, 'checks.jsonl')),
		denied: (result?.permission_denials ?? []).map(
			({ tool_name, tool_input }) => `${tool_name} ${JSON.stringify(tool_input).slice(0, 160)}`
		),
		final: result?.result?.slice(0, 600),
		error: result?.is_error ? result.subtype : result ? undefined : stderr.slice(0, 600),
	};
	writeFileSync(join(directory, 'meta.json'), JSON.stringify(meta, null, '\t'));
	console.log(
		`${task}:${arm}:${run} exit ${code} wrote ${wrote} tokens ${meta.tokens.total} calls ${uses.length} briefs ${meta.briefs} checks ${meta.checks.length} $${meta.costUsd?.toFixed(3)} ${Math.round(elapsedMs / 1000)}s`
	);
}

// Interleaved so no arm runs all at one time: run by run, task by task, arm by arm.
const jobs = [];
for (let run = 1; run <= Number(option.runs); run++)
	for (const task of Object.keys(tasks))
		for (const arm of option.arms?.split(',') ?? Object.keys(arms)) jobs.push({ task, arm, run });
const only = option.only?.split(',');
const wanted = jobs.filter(
	({ task, arm, run }) =>
		(!only || only.includes(`${task}:${arm}:${run}`)) &&
		!existsSync(join(out, option.model, task, arm, String(run), 'meta.json'))
);
const slots = Math.min(Number(option.slots), wanted.length);
console.log(`${wanted.length} jobs to run, ${slots} at a time, $${spent().toFixed(2)} spent`);

let next = 0;
let running = 0;
await Promise.all(
	Array.from({ length: slots }, async (_, slot) => {
		while (next < wanted.length) {
			if (spent() + (running + 1) * each > cap) {
				// Another session may finish well under its limit and make room.
				if (running === 0) return;
				await new Promise((wake) => setTimeout(wake, 1000));
				continue;
			}
			running += 1;
			await runJob(wanted[next++], slot + 1);
			running -= 1;
		}
	})
);
console.log(`${wanted.length - next} jobs left, $${spent().toFixed(2)} of $${cap} spent`);
