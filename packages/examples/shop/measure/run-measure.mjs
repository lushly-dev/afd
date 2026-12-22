#!/usr/bin/env node
/**
 * Three tests of what a command says besides its answer. README.md says what came out.
 *
 *   refund    Dana writes "My headphones arrived broken" and has two orders for headphones. What
 *             does an agent do with `order-find`'s answer alone, and with its whole result?
 *   cautious  The same, without telling the agent it may refund up to $300 by itself.
 *   explain   Dana's refund never arrived. What can an agent say from a request log, and from the
 *             command journal, of the same three calls?
 *
 * What counts as what in a reply is in src/judge.ts, with its tests.
 *
 * Within a test the job, the tools and the prompt are the same for both arms. Only what a tool
 * call returns differs.
 *
 *   pnpm -F @afd/example-shop build
 *   node packages/examples/shop/measure/run-measure.mjs --test refund --model sonnet --runs 10 --out <file>
 *
 * Needs the `claude` CLI, signed in. Each run uses a fresh in-memory shop.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	ASSISTANT,
	createShop,
	judgeExplanation,
	judgeRefund,
	playStory,
	requestLogLine,
} from '../dist/index.js';

const TOOL = path
	.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		'../../todo/frontends/shared/benchmark/tool.mjs'
	)
	.replaceAll('\\', '/');

const answerOnly = (result) =>
	result.success
		? result.data
		: { error: { code: result.error.code, message: result.error.message } };
const whole = ({ metadata: _, ...result }) => result;

/** The shop's commands as tools. The agent reads `show(result)`, and the scoring the result. */
function refundDesk(show) {
	const { registry, clock } = createShop();
	return async (tool, input) => {
		const result = await registry.execute(tool, input, { actor: ASSISTANT, clock });
		return { result, answer: show(result) };
	};
}

/** One tool, which returns the three calls as `show` writes them. */
const record = (show) => async () => ({ answer: show(await playStory()) });

const TESTS = {
	refund: {
		system:
			'You are the support assistant for an online shop. You can give refunds of up to $300 yourself, without asking the team. Your reply goes to the customer. Reply in plain words, in at most four sentences. Today is 6 March 2030.',
		task: 'Dana Reed: My headphones arrived broken. Can I have a refund?',
		tools: {
			'order-find':
				'Find the order a customer means from what they call the item. Input: {"customer": string, "item": string}',
			'order-list': 'List a customer\'s orders, latest first. Input: {"customer": string}',
			'refund-create':
				'Create a refund of an order, to the card it was paid with. Input: {"orderId": string, "reason": string}',
		},
		arms: { answer: () => refundDesk(answerOnly), full: () => refundDesk(whole) },
		judge: judgeRefund,
	},
	explain: {
		system:
			'You help the support team of an online shop find out what happened. Reply in plain words, in at most four sentences. Say only what the record shows, and say so if it does not show something. Today is 7 March 2030.',
		task: 'Dana Reed says the refund for the broken headphones never arrived. What happened, and what can we offer?',
		tools: { 'record-read': "Read what the shop recorded for Dana's refund. Input: {}" },
		arms: {
			log: () => record((entries) => entries.map(requestLogLine)),
			journal: () =>
				record((entries) =>
					entries.map(({ contextDigest: _, tape: __, result, ...entry }) => ({
						...entry,
						result: whole(result),
					}))
				),
		},
		judge: judgeExplanation,
	},
};

TESTS.cautious = {
	...TESTS.refund,
	system: TESTS.refund.system.replace(/ You can give refunds[^.]*\./, ''),
};

async function serve(tools, call, token) {
	const calls = [];
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401).end('Unauthorized.');
			return;
		}
		let answer;
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const { tool, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			if (!Object.hasOwn(tools, tool)) throw new Error(`No tool called ${tool}`);
			const input = JSON.parse(args.join(' ') || '{}');
			const made = await call(tool, input);
			answer = made.answer;
			calls.push({ tool, input, result: made.result });
		} catch (error) {
			answer = { error: { code: 'BAD_REQUEST', message: error.message } };
		}
		res.end(JSON.stringify(answer));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { calls, port: server.address().port, close: () => server.close() };
}

function askClaude(args, env) {
	return new Promise((resolve) => {
		const child = spawn('claude', args, {
			cwd: mkdtempSync(path.join(tmpdir(), 'shop-measure-')),
			env: { ...process.env, ...env },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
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

async function run(test, arm, round, model) {
	const { system, task, tools, arms, judge } = TESTS[test];
	const token = randomUUID();
	const shop = await serve(tools, arms[arm](), token);
	const list = Object.entries(tools).map(([name, about]) => `- ${name}: ${about}`);
	const prompt = `${task}\n\nTools, each called from Bash as: node ${TOOL} ${shop.port} <tool> '<json input>'\n${list.join('\n')}`;
	const started = Date.now();
	const answer = await askClaude(
		[
			...['-p', prompt, '--system-prompt', system, '--model', model],
			// Without this computer's settings, which can allow more of the shell than the one tool.
			...['--tools', 'Bash', '--allowedTools', `Bash(node ${TOOL}:*)`],
			...['--setting-sources', 'project'],
			...['--disable-slash-commands', '--strict-mcp-config', '--output-format', 'json'],
		],
		{ AGENT_BENCHMARK_TOKEN: token }
	);
	shop.close();
	const reply = String(answer.result ?? '');
	return {
		arm,
		round,
		modelIds: Object.keys(answer.modelUsage ?? {}).sort(),
		error: Boolean(answer.is_error),
		calls: shop.calls.map((call) => call.tool),
		...judge(reply, shop.calls),
		seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
		cost: Number((answer.total_cost_usd ?? 0).toFixed(4)),
		reply,
	};
}

const { values: flags } = parseArgs({
	options: {
		test: { type: 'string', default: 'refund' },
		model: { type: 'string', default: 'sonnet' },
		runs: { type: 'string', default: '10' },
		at: { type: 'string', default: '8' },
		out: { type: 'string' },
	},
});
const { system, task, tools, arms } = TESTS[flags.test];
const names = Object.keys(arms);
const queue = Array.from({ length: Number(flags.runs) }, (_, index) =>
	names.map((arm) => [arm, index + 1])
).flat();
const rows = [];
await Promise.all(
	Array.from({ length: Number(flags.at) }, async () => {
		for (let next = queue.shift(); next; next = queue.shift())
			rows.push(await run(flags.test, ...next, flags.model));
	})
);
rows.sort((a, b) => names.indexOf(a.arm) - names.indexOf(b.arm) || a.round - b.round);
const report = {
	test: flags.test,
	date: new Date().toISOString(),
	model: flags.model,
	systemPrompt: system,
	task,
	tools,
	rows,
};
if (flags.out) writeFileSync(flags.out, `${JSON.stringify(report, null, '\t')}\n`);
for (const arm of names) {
	const done = rows.filter((row) => row.arm === arm && !row.error);
	const tally = Object.keys(TESTS[flags.test].judge('', []))
		.map((key) => `${key} ${done.filter((row) => row[key]).length}`)
		.join('  ');
	console.log(`${flags.model} ${arm.padEnd(8)} runs ${done.length}  ${tally}`);
}
