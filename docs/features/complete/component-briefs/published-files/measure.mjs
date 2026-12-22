#!/usr/bin/env node
/**
 * Does a component's record help an agent more than its type file does?
 *
 * The earlier tests ran inside this repository, where an agent could also read the components'
 * source. Here it has no shell and no files: its only tools are the lookups below, over MCP, and
 * they return only what the npm package ships. It writes one screen in one reply, and every screen
 * is opened in a browser, used, and scored. There are two screens: refund.mjs, which is easy, and
 * queue.mjs, which has a data grid in it. `try` shows what each check catches.
 *
 *   names   the list of components, with one line about each
 *   types   that list, and each component's type file (`dist/<component>/violet-<component>.d.ts`), with
 *           the files beside it that it takes types from
 *   record  that list, and each component's record (`dist/pack/data`) with the rules it shares
 *   both    that list, and both of those for each component (the queue only)
 *
 *   npm install --prefix <dir> @lushly-dev/violet-elements@0.2.0-preview.8
 *   PACKAGE=<dir>/node_modules/@lushly-dev/violet-elements
 *   node measure.mjs run    --screen queue --package $PACKAGE --model sonnet --runs 15 --out pages.json
 *   node measure.mjs score  --screen queue --package $PACKAGE --pages pages.json --out results.json
 *   node measure.mjs report --screen queue results.json
 *   node measure.mjs try    --screen queue --package $PACKAGE
 *
 * `run` needs the `claude` CLI, signed in. The refund screen needs `pnpm -F @afd/example-shop build`
 * and is scored on the components in site/js/vendor unless `score` is given a package. Results and
 * their limits: ../published-files.md and ../published-files-grid.md.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as queue from './queue.mjs';
import * as refund from './refund.mjs';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const SCREENS = { refund, queue };
const ARMS = queue.ARMS;
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, '\t')}\n`);

const SYSTEM =
	'You are a front-end developer. Look up the components you mean to use before you write. Then reply with one JavaScript code block and nothing else.';

// ── What an agent can look up ───────────────────────────────────────────────

function library(packageDir) {
	const recordsDir = path.join(packageDir, 'dist/pack/data');
	const files = readdirSync(recordsDir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.startsWith('violet-'))
		.map((entry) => path.join(entry.parentPath, entry.name));
	const records = new Map(files.map((file) => [path.basename(file, '.json'), readJson(file)]));
	const { rules } = readJson(path.join(packageDir, 'dist/pack/rules/violet-elements.json'));
	const typeFiles = new Map(
		readdirSync(path.join(packageDir, 'dist'), { recursive: true })
			.filter((file) => /violet-[a-z-]+\.d\.ts$/.test(file))
			.map((file) => [path.basename(file, '.d.ts'), path.join(packageDir, 'dist', file)])
	);
	/** A type file, with the files beside it that it takes types from and that have no record. */
	const typesOf = (file, seen = new Set()) => {
		seen.add(file);
		const text = readFileSync(file, 'utf8');
		const beside = [...text.matchAll(/from "\.\/([\w-]+)"/g)]
			.map(([, name]) => name)
			.filter((name) => !records.has(name) && typeFiles.has(name))
			.map((name) => typeFiles.get(name))
			.filter((each) => !seen.has(each));
		return [
			text,
			...new Set(beside.map((each) => `// ${path.basename(each)}\n${typesOf(each, seen)}`)),
		].join('\n');
	};
	const known = (tag) => {
		if (records.has(tag)) return tag;
		throw new Error(`There is no component called ${tag}. Call component-list to see them all`);
	};
	const types = (tag) => typesOf(typeFiles.get(known(tag)));
	const record = (tag) => {
		const found = records.get(known(tag));
		const shared = rules.filter(({ id }) => found.rules.includes(id));
		return JSON.stringify({ ...found, rules: shared });
	};
	return {
		list: () =>
			[...records.values()]
				.map(({ tag, summary }) => `${tag}: ${summary ?? '(no summary)'}`)
				.sort()
				.join('\n'),
		types,
		record,
		both: (tag) => `${types(tag)}\n${record(tag)}`,
		attributes: () =>
			new Map(
				[...records.values()].map(({ tag, api }) => [
					tag,
					new Set(api.attributes.map(({ name }) => name)),
				])
			),
	};
}

function toolsFor(arm, components) {
	const list = {
		description: 'List every component, with one line about each',
		inputSchema: { type: 'object', properties: {} },
		call: () => components.list(),
	};
	if (arm === 'names') return { 'component-list': list };
	const what = { types: 'type file', record: 'record', both: 'type file and record' }[arm];
	return {
		'component-list': list,
		'component-read': {
			description: `Read a component's ${what}`,
			inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
			call: ({ tag }) => components[arm](tag),
		},
	};
}

/** The agent's only tools: an MCP server on this process's input and output. */
function serveTools(tools, log) {
	const methods = {
		initialize: ({ protocolVersion }) => ({
			protocolVersion,
			capabilities: { tools: {} },
			serverInfo: { name: 'components', version: '1.0.0' },
		}),
		'tools/list': () => ({
			tools: Object.entries(tools).map(([name, { call: _, ...about }]) => ({ name, ...about })),
		}),
		'tools/call': ({ name, arguments: input = {} }) => {
			try {
				const text = tools[name].call(input);
				appendFileSync(log, `${JSON.stringify({ name, tag: input.tag })}\n`);
				return { content: [{ type: 'text', text }] };
			} catch (error) {
				return { content: [{ type: 'text', text: error.message }], isError: true };
			}
		},
	};
	createInterface({ input: process.stdin }).on('line', (line) => {
		const { id, method, params } = JSON.parse(line);
		if (id === undefined) return;
		const answer = methods[method]
			? { result: methods[method](params ?? {}) }
			: { error: { code: -32601, message: `No method called ${method}` } };
		process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...answer })}\n`);
	});
}

// ── One run ─────────────────────────────────────────────────────────────────

function askClaude(args, cwd) {
	return new Promise((resolve) => {
		const env = { ...process.env, ENABLE_TOOL_SEARCH: 'false' };
		const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
		const output = [];
		child.stdout.on('data', (chunk) => output.push(chunk));
		child.on('error', (error) => resolve({ is_error: true, result: error.message }));
		child.on('close', () => {
			const text = Buffer.concat(output).toString('utf8');
			try {
				resolve(JSON.parse(text));
			} catch {
				resolve({ is_error: true, result: text });
			}
		});
	});
}

/** The module in a reply: its longest code block. */
function moduleIn(reply) {
	const blocks = [...reply.matchAll(/```(?:js|javascript|mjs)?\s*\n([\s\S]*?)```/g)];
	return blocks.map(([, code]) => code).sort((a, b) => b.length - a.length)[0] ?? '';
}

async function run(task, arm, round, model, packageDir) {
	const cwd = mkdtempSync(path.join(tmpdir(), 'published-files-'));
	const log = path.join(cwd, 'calls.jsonl');
	writeFileSync(log, '');
	const args = [SELF, 'serve', '--arm', arm, '--package', packageDir, '--out', log];
	const mcp = { mcpServers: { components: { command: process.execPath, args } } };
	const started = Date.now();
	const answer = await askClaude(
		[
			...['-p', task, '--system-prompt', SYSTEM, '--model', model, '--output-format', 'json'],
			// No shell and no files, and none of this computer's own settings.
			...['--tools', '', '--setting-sources', 'project', '--disable-slash-commands'],
			...['--strict-mcp-config', '--mcp-config', JSON.stringify(mcp)],
			...['--allowedTools', 'mcp__components'],
		],
		cwd
	);
	const calls = readFileSync(log, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const usage = answer.usage ?? {};
	return {
		arm,
		round,
		modelIds: Object.keys(answer.modelUsage ?? {}).sort(),
		error: Boolean(answer.is_error),
		denied: (answer.permission_denials ?? []).length,
		lookups: calls.filter(({ tag }) => tag).map(({ tag }) => tag),
		tokens:
			(usage.input_tokens ?? 0) +
			(usage.cache_creation_input_tokens ?? 0) +
			(usage.cache_read_input_tokens ?? 0) +
			(usage.output_tokens ?? 0),
		seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
		cost: Number((answer.total_cost_usd ?? 0).toFixed(4)),
		code: moduleIn(String(answer.result ?? '')),
	};
}

async function atOnce(limit, jobs) {
	const queue = [...jobs];
	const done = [];
	await Promise.all(
		Array.from({ length: limit }, async () => {
			for (let job = queue.shift(); job; job = queue.shift()) done.push(await job());
		})
	);
	return done.sort((a, b) => ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm) || a.round - b.round);
}

// ── Reporting ───────────────────────────────────────────────────────────────

const median = (numbers) => {
	const sorted = [...numbers].sort((a, b) => a - b);
	const middle = sorted.length / 2;
	return sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const points = ({ passed }) => Object.values(passed).filter(Boolean).length;
const within = ({ passed }, names) => names.filter((name) => passed[name]).length;
const mean = (numbers) => numbers.reduce((sum, each) => sum + each, 0) / numbers.length;

/** How often a random split of the same runs differs in its means by at least this much. */
function chance(a, b, rounds = 20_000) {
	const all = [...a, ...b];
	const gap = Math.abs(mean(a) - mean(b));
	let seed = 1;
	const random = () => {
		seed = (seed * 48_271) % 2_147_483_647;
		return seed / 2_147_483_647;
	};
	let as = 0;
	for (let round = 0; round < rounds; round++) {
		for (let i = all.length - 1; i > 0; i--) {
			const j = Math.floor(random() * (i + 1));
			[all[i], all[j]] = [all[j], all[i]];
		}
		if (Math.abs(mean(all.slice(0, a.length)) - mean(all.slice(a.length))) >= gap - 1e-9) as++;
	}
	return as / rounds;
}

function report(file, { ARMS: arms, PARTS = {} }) {
	const { checks, runs } = readJson(file);
	const total = Object.keys(checks).length;
	for (const model of new Set(runs.map((run) => run.model))) {
		const of = (arm) => runs.filter((run) => run.model === model && run.arm === arm);
		console.log(
			`\n${model}: ${[...new Set(runs.filter((run) => run.model === model).flatMap((run) => run.modelIds))]}`
		);
		console.table(
			Object.fromEntries(
				arms.map((arm) => [
					arm,
					{
						runs: of(arm).length,
						[`points of ${total}`]: Number(mean(of(arm).map(points)).toFixed(2)),
						'every point': of(arm).filter((run) => points(run) === total).length,
						...Object.fromEntries(
							Object.entries(PARTS).map(([part, names]) => [
								`${part}, of ${names.length}`,
								Number(mean(of(arm).map((run) => within(run, names))).toFixed(2)),
							])
						),
						lookups: median(of(arm).map((run) => run.lookups.length)),
						tokens: median(of(arm).map((run) => run.tokens)),
						cost: Number(
							of(arm)
								.reduce((sum, run) => sum + run.cost, 0)
								.toFixed(2)
						),
					},
				])
			)
		);
		console.table(
			Object.fromEntries(
				Object.keys(checks).map((check) => [
					check,
					Object.fromEntries(
						arms.map((arm) => [arm, of(arm).filter((run) => run.passed[check]).length])
					),
				])
			)
		);
		for (const [index, a] of arms.entries()) {
			for (const b of arms.slice(index + 1)) {
				const p = (value) => chance(of(a).map(value), of(b).map(value)).toFixed(3);
				const parts = Object.entries(PARTS).map(
					([part, names]) => `${part} p = ${p((run) => within(run, names))}, `
				);
				console.log(
					`${a} and ${b}: points p = ${p(points)}, ${parts.join('')}tokens p = ${p((run) => run.tokens)}`
				);
			}
		}
	}
}

// ── Commands ────────────────────────────────────────────────────────────────

/** The one folder pnpm keeps a dependency of this repository in. */
function dependency(name) {
	const store = path.join(root, 'node_modules/.pnpm');
	const folder = readdirSync(store).findLast((each) => each.startsWith(`${name}@`));
	return path.join(store, folder, 'node_modules', name);
}

/** What the screens run on: the package's own components, or afd.dev's copy of them. */
async function components(packageDir) {
	if (!packageDir) {
		const { records } = readJson(path.join(root, 'site/fast-af/library.json'));
		return {
			bundle: readFileSync(path.join(root, 'site/js/vendor/fast-af.js'), 'utf8'),
			attributes: new Map(
				Object.values(records).map(({ tag, api }) => [
					tag,
					new Set(api.attributes.map(({ name }) => name)),
				])
			),
		};
	}
	const { build } = createRequire(import.meta.url)(dependency('esbuild'));
	const { outputFiles } = await build({
		entryPoints: [path.join(packageDir, 'dist/index.js')],
		...{ bundle: true, format: 'esm', minify: true, write: false },
	});
	return { bundle: outputFiles[0].text, attributes: library(packageDir).attributes() };
}

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		screen: { type: 'string', default: 'refund' },
		package: { type: 'string' },
		arm: { type: 'string' },
		model: { type: 'string', default: 'sonnet' },
		runs: { type: 'string', default: '15' },
		at: { type: 'string', default: '8' },
		pages: { type: 'string', multiple: true },
		out: { type: 'string' },
		notes: { type: 'boolean' },
	},
});
const [command, file] = positionals;
const screen = SCREENS[flags.screen];
if (command === 'run') {
	const packageDir = path.resolve(flags.package);
	const jobs = Array.from({ length: Number(flags.runs) }, (_, index) =>
		screen.ARMS.map((arm) => () => run(screen.TASK, arm, index + 1, flags.model, packageDir))
	).flat();
	const runs = await atOnce(Number(flags.at), jobs);
	writeJson(flags.out, {
		package: readJson(path.join(flags.package, 'package.json')).version,
		model: flags.model,
		runs,
	});
} else if (command === 'serve') {
	serveTools(toolsFor(flags.arm, library(flags.package)), flags.out);
} else if (command === 'score' || command === 'try') {
	const { chromium } = createRequire(
		path.join(root, 'packages/examples/todo/frontends/shared/package.json')
	)('playwright');
	const { tries, ...kit } = {
		...(await components(flags.package)),
		...(await screen.prepare(root)),
		axe: readFileSync(path.join(dependency('axe-core'), 'axe.min.js'), 'utf8'),
	};
	const browser = await chromium.launch();
	const scoreAll = (pages) =>
		atOnce(
			Number(flags.at),
			pages.map(({ code, ...about }) => async () => ({
				...about,
				...(await screen.score(browser, { code }, kit)),
			}))
		);
	if (command === 'try') {
		const tried = await scoreAll(tries().map((each, round) => ({ ...each, round })));
		for (const { what, fails, passed, notes } of tried) {
			const failed = Object.keys(screen.CHECKS).filter((name) => !passed[name]);
			const asExpected = fails ? failed.includes(fails) : failed.length === 0;
			if (!asExpected) process.exitCode = 1;
			console.log(`${asExpected ? 'ok   ' : 'WRONG'} ${what}: ${failed.join(', ') || 'all pass'}`);
			if (!asExpected || flags.notes) console.log(`      ${notes.join('; ')}`);
		}
		await browser.close();
		process.exit();
	}
	const batches = flags.pages.map(readJson);
	const runs = [];
	for (const { model, runs: pages } of batches) {
		runs.push(...(await scoreAll(pages.map((page) => ({ model, ...page })))));
	}
	await browser.close();
	writeJson(flags.out, { package: batches[0].package, checks: screen.CHECKS, runs });
} else if (command === 'report') report(file, screen);
else throw new Error('Say run, score, report or try');
