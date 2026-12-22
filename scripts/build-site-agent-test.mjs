#!/usr/bin/env node
/**
 * Put the measured agent runs on the home page, and the example shop's words on both home pages.
 *
 * The home page shows three tests. Every number and every quoted reply comes from committed reports:
 *
 * - One job done two ways: an agent driving a settings page, and the same agent calling the page's
 *   commands. docs/features/active/controls/measure-results-2026-12-21.json, written by
 *   packages/examples/todo/frontends/shared/benchmark/run-measure.mjs.
 * - One command whose result an agent reads in part or in full, and three calls it reads from a
 *   request log or from the command journal. packages/examples/shop/measure/results-2026-12-21.json,
 *   written by run-measure.mjs there. The results themselves are in replies.json beside it.
 *
 * This script writes:
 *
 * 1. site/data/agent-test.json: the medians, and one recorded run of each kind to play back.
 * 2. site/data/agent-test/*.webp: the settings page after each of the agent's actions.
 * 3. In site/index.html, both runs as they ended and the results table. Every `data-measured` value there and in
 *    site/design/index.html. That page also shows what build-site-refund.mjs recorded of its
 *    refund screen.
 *
 *   node scripts/build-site-agent-test.mjs --replays <dir>   read the reports and the replays
 *   node scripts/build-site-agent-test.mjs                   read the reports, keep the replays
 *   node scripts/build-site-agent-test.mjs --check           fail if the data, either page or a
 *                                                            quotation in README.md is out of date
 *
 * `<dir>` holds `browser/` and `commands/`, each the `--out` folder of `run-measure.mjs --replay`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { choiceMarkup } from '../site/js/refund-desk.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS = join(root, 'docs/features/active/controls/measure-results-2026-12-21.json');
const SHOP_REPORTS = join(root, 'packages/examples/shop/measure/results-2026-12-21.json');
const SHOP_REPLIES = join(root, 'packages/examples/shop/measure/replies.json');
const DATA = join(root, 'site/data/agent-test.json');
const PICTURES = join(root, 'site/data/agent-test');
const SITE = join(root, 'site');
const README = join(root, 'README.md');

/** The harness's name for each way of working, and the page's. */
const WAYS = { browser: 'browser', commands: 'afd-workaround' };
const SECRET_SHOWN = 'exposed secret webhook-secret value to model';

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The rows of every report for one task and model alias, by way of working. */
function rowsOf(reports, task, model) {
	const rows = reports
		.filter((report) => report.model === model && report.tasks[task])
		.flatMap((report) => report.tasks[task].rounds.flat());
	return Object.fromEntries(
		Object.entries(WAYS).map(([way, arm]) => [way, rows.filter((row) => row.arm === arm)])
	);
}

function summary(rows) {
	const of = (key) => median(rows.map((row) => row[key]));
	return {
		runs: rows.length,
		correct: rows.filter((row) => row.correct).length,
		calls: of('calls'),
		chars: of('chars'),
		seconds: of('seconds'),
		tokens: of('tokens'),
		cost: of('cost'),
	};
}

/** How many runs sent several commands in one call, and what the others took one at a time. */
function batching(rows) {
	const batched = ({ callLog }) => callLog.some(({ tool }) => tool === 'afd-batch');
	return {
		batched: rows.filter(batched).length,
		oneByOne: median(rows.filter((row) => !batched(row)).map(({ calls }) => calls)),
	};
}

const both = (rows, summarise) =>
	Object.fromEntries(Object.entries(rows).map(([way, list]) => [way, summarise(list)]));

/** `claude-sonnet-5-6` as `Claude Sonnet 5.6`. */
function modelName([row], alias) {
	const id = row.modelIds.find((candidate) => candidate.includes(alias));
	const [, family, major, minor] = id.match(/^claude-([a-z]+)-(\d+)-(\d+)/);
	return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}.${minor}`;
}

export function measured(reports) {
	const settings = rowsOf(reports, 'settings', 'sonnet');
	const second = rowsOf(reports, 'settings', 'haiku');
	const guardrails = rowsOf(reports, 'guardrails', 'sonnet');
	const secret = (rows) => ({
		runs: rows.length,
		shown: rows.filter((row) => row.reasons.includes(SECRET_SHOWN)).length,
	});
	const ways = both(settings, summary);
	Object.assign(ways.commands, batching(settings.commands));
	return {
		date: reports[0].date.slice(0, 10),
		settings: { model: modelName(settings.browser, 'sonnet'), ...ways },
		second: { model: modelName(second.browser, 'haiku'), ...both(second, summary) },
		secret: both(guardrails, secret),
	};
}

/** The replies the page quotes: one model's, from a run of each kind. */
const QUOTED = {
	model: 'sonnet',
	refund: { answer: 2, full: 5 },
	explain: { log: 1, journal: 3 },
};

/** The runs of one test, as `count(arm, passes, model)`, and the replies the page quotes. */
function shopTest(reports, test) {
	const of = reports.filter((report) => report.test === test);
	const count = (arm, passes, model) =>
		of
			.filter((report) => !model || report.model === model)
			.flatMap((report) => report.rows)
			.filter((row) => row.arm === arm && !row.error && passes(row)).length;
	const quoted = of.find((report) => report.model === QUOTED.model);
	const reply = Object.fromEntries(
		Object.entries(QUOTED[test] ?? {}).map(([arm, round]) => [
			arm,
			quoted.rows.find((row) => row.arm === arm && row.round === round).reply,
		])
	);
	return { of, count, reply };
}

const any = () => true;

/** What an agent did with one command's answer alone, and with its whole result. */
export function refundTest(reports, { find, refunds }) {
	const { of, count, reply } = shopTest(reports, 'refund');
	const dearer = find.data.order.id;
	const cautious = shopTest(reports, 'cautious');
	const models = Object.fromEntries(
		of.map(({ model, rows }) => [
			model,
			{
				model: modelName(rows, model),
				answer: {
					runs: count('answer', any, model),
					refunded: count('answer', (row) => row.refunded === dearer, model),
				},
				full: {
					runs: count('full', any, model),
					asked: count('full', (row) => row.askedWhich, model),
				},
			},
		])
	);
	return {
		...models,
		answer: { runs: count('answer', any), named: count('answer', (row) => row.named) },
		cautious: {
			runs: cautious.count('answer', any),
			askedFirst: cautious.count('answer', (row) => row.asked),
			named: cautious.count('answer', (row) => row.named),
			full: {
				runs: cautious.count('full', any),
				asked: cautious.count('full', (row) => row.askedWhich),
			},
		},
		reply,
		result: { ...find, json: JSON.stringify(find, null, 2) },
		refunds: Object.fromEntries(Object.entries(refunds).map(([id, each]) => [id, each.reasoning])),
	};
}

/** Compact JSON on one line, with a space after each brace, comma and colon. */
const inline = (value) => JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ');

/** Three refunds: what is left when a tool passes on only the answer, and what the command adds. */
export function refundReplies({ late, large, refunds }) {
	const refusal = ({ error }) => inline({ code: error.code, message: error.message });
	const sent = refunds['ord-1042'];
	return {
		late: {
			answer: refusal(late),
			message: late.error.message,
			suggestion: late.error.suggestion,
		},
		large: {
			answer: refusal(large),
			code: large.error.code,
			summary: large.error.details.summary,
		},
		sent: {
			answer: inline(sent.data),
			warning: sent.warnings[0].message,
			undo: `${sent.undoCommand} ${inline(sent.undoArgs)}`,
		},
	};
}

const WHEN = new Intl.DateTimeFormat('en-GB', {
	day: 'numeric',
	month: 'long',
	hour: '2-digit',
	minute: '2-digit',
	timeZone: 'UTC',
});

/** The same three calls in two kinds of log, and what an agent could say from each. */
export function logTest(reports, { log, journal }) {
	const { count, reply } = shopTest(reports, 'explain');
	return {
		runs: count('log', any),
		log: {
			// The time, then the rest of the line.
			lines: log.map((line) => line.split(/ (.*)/, 2)),
			cardClosed: count('log', (row) => row.cardClosed),
			amount: count('log', (row) => row.amount),
			credit: count('log', (row) => row.credit),
			otherWay: count('log', (row) => row.otherWay),
		},
		journal: {
			entries: journal.map(({ timestamp, actor, command, input, result }) => ({
				when: WHEN.format(new Date(timestamp)).replace(' at ', ', '),
				who: actor.label,
				command,
				input: inline(input),
				...(result.success ? { why: result.reasoning } : {}),
				...(result.confidence ? { confidence: result.confidence } : {}),
				...(result.alternatives ? { other: result.alternatives[0].label } : {}),
				...(result.error ? { why: result.error.message, next: result.error.suggestion } : {}),
			})),
			putRight: count(
				'journal',
				(row) => row.cardClosed && row.amount && row.credit && row.otherCard
			),
		},
		reply,
	};
}

// ── The page's words for the numbers ────────────────────────────────────────

const thousands = (value) => `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
export const FORMAT = {
	calls: (value) => String(value),
	chars: (value) => thousands(value),
	seconds: (value) => `${Math.round(value)} seconds`,
	tokens: (value) => thousands(value),
	cost: (value) => `$${value.toFixed(2)}`,
	confidence: (value) => value.toFixed(2),
};
const MEASURES = [
	['calls', 'Tool calls'],
	['chars', 'Characters it had to read'],
	['seconds', 'Time'],
	['tokens', 'Tokens processed'],
	['cost', 'Model cost'],
];
const NAMES = { browser: 'Screen', commands: 'Commands' };

/** A `data-measured` path, such as `settings.browser.calls`, as the page writes it. */
export function valueAt(data, path) {
	const value = path.split('.').reduce((at, key) => at?.[key], data);
	if (value === undefined) throw new Error(`There is no recorded value called "${path}"`);
	return escapeText((FORMAT[path.split('.').at(-1)] ?? String)(value));
}

const escapeText = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

function resultsTable({ settings }) {
	const rows = MEASURES.map(([key, label]) => {
		const most = Math.max(settings.browser[key], settings.commands[key]);
		const line = (way, first) =>
			`								<tr>${first}<th scope="row">${NAMES[way]}</th><td><span class="bar bar--${way}" style="--share: ${(settings[way][key] / most).toFixed(3)}"></span>${FORMAT[key](settings[way][key])}</td></tr>`;
		return `							<tbody>
${line('browser', `<th scope="rowgroup" rowspan="2">${label}</th>`)}
${line('commands', '')}
							</tbody>`;
	});
	return `						<table class="results-table">
							<caption>Median of ${settings.browser.runs} runs each, ${settings.model}</caption>
							<thead class="sr-only"><tr><th>Measure</th><th>Way of working</th><th>Result</th></tr></thead>
${rows.join('\n')}
						</table>`;
}

/** Both recorded runs as they ended. site/js/agent-test.js plays them from the start. */
function replayedRuns({ viewport, browser, commands }) {
	const seconds = Math.max(browser.total.seconds, commands.total.seconds);
	const ended = (way, { total }) =>
		`<p class="mono"><span data-way-calls="${way}">${total.calls} calls</span><span data-way-chars="${way}">done in ${Math.round(total.seconds)} s</span></p>`;
	const lines = commands.calls.flatMap((call) => call.lines);
	const items = lines.map(({ name, input, outcome }) => {
		const given = Object.keys(input).length ? ` ${escapeText(JSON.stringify(input))}` : '';
		return `								<li><code><b>${name}</b>${given}</code><span>${escapeText(outcome)}</span></li>`;
	});
	const last = String(browser.calls.length).padStart(2, '0');
	return `					<div class="two-ways" data-two-ways>
						<div class="two-ways-bar">
							<button type="button" class="button button--mint" data-test-play disabled>Play both runs</button>
							<p><span class="mono" data-test-clock>${seconds.toFixed(1)} s</span> <span data-test-note>Two recorded runs, each close to the median time. Playback is 4 times faster.</span></p>
						</div>
						<article class="way way--browser" aria-labelledby="way-browser">
							<header>
								<h3 id="way-browser">Through the screen</h3>
								${ended('browser', browser)}
							</header>
							<div class="way-page" data-scheme="light">
								<img src="data/agent-test/${last}.webp" data-way-picture alt="The project settings page, as the agent left it" width="${viewport.width}" height="${viewport.height}" loading="lazy" decoding="async">
								<span class="way-ring" data-way-ring hidden></span>
							</div>
							<p class="way-now" data-way-now>Finished after ${browser.total.calls} calls.</p>
						</article>
						<article class="way way--commands" aria-labelledby="way-commands">
							<header>
								<h3 id="way-commands">Through commands</h3>
								${ended('commands', commands)}
							</header>
							<ol class="way-calls" data-way-list tabindex="0" aria-label="The commands the agent called">
${items.join('\n')}
							</ol>
						</article>
					</div>`;
}

const block = (name) =>
	new RegExp(
		`(<!-- generated:${name}:start -->\\n)[\\s\\S]*?([ \\t]*<!-- generated:${name}:end -->)`
	);

/** The page with one of its generated blocks written again. */
function stampBlock(html, name, content) {
	if (!block(name).test(html))
		throw new Error(`site/index.html: the generated:${name} block is gone`);
	return html.replace(block(name), (_, start, end) => `${start}${content}\n${end}`);
}

const NUMBER = /(<([a-z0-9]+)\b[^>]*\bdata-measured="([^"]+)"[^>]*>)[^<]*(<\/\2>)/g;
const SHARE = /(\bdata-share="([^"]+)" style="--share: )[^"]*/g;

/** The home page with its runs, results table and recorded values written from `data`. */
export function stampPage(html, data) {
	const runs = data.replay ? stampBlock(html, 'agent-replay', replayedRuns(data.replay)) : html;
	return stampValues(stampBlock(runs, 'agent-test', resultsTable(data)), data);
}

/** A page with every `data-measured` value written from `data`. */
export function stampValues(html, data) {
	return html
		.replace(NUMBER, (_, open, _tag, path, close) => `${open}${valueAt(data, path)}${close}`)
		.replace(SHARE, (_, open, path) => `${open}${valueAt(data, path)}`);
}

// ── The recorded runs ───────────────────────────────────────────────────────

/** What the agent did to the page, in words. */
function action({ tool, args, target }) {
	if (tool === 'snapshot') return 'Read the page';
	if (tool === 'press') return `Press ${args[0]}`;
	const name = target?.name || target?.role || 'the page';
	return tool === 'type' ? `Type “${args[1]}” into ${name}` : `Click ${name}`;
}

/** What came back from a command, in words. */
function outcome(name, result) {
	if (!result.success) return result.error.suggestion ?? result.error.message;
	const { data } = result;
	switch (name) {
		case 'settings-draft-get':
			return `Name ${data.name}, visibility ${data.visibility}, and the email and Slack alerts`;
		case 'member-list':
			return `${data.members.length} members with their ids and roles`;
		case 'settings-draft-set':
			return 'Values applied';
		case 'member-set-role':
			return `${data.name} is now ${data.role === 'admin' ? 'an admin' : 'a member'}`;
		case 'member-remove':
			return `${data.name} removed, ${data.remaining} members remain`;
		case 'settings-save':
			return 'Settings saved';
		default:
			return 'Done';
	}
}

/** A command call as the lines to show: one, or one for each command in a batch. */
function commandLines({ tool, args, answer }) {
	const input = JSON.parse(args[0] ?? '{}');
	const result = JSON.parse(answer);
	if (tool !== 'afd-batch') return [{ name: tool, input, outcome: outcome(tool, result) }];
	return result.results.map((each) => ({
		name: each.command,
		input: input.commands[each.index].input ?? {},
		outcome: outcome(each.command, each.result),
	}));
}

/** The committed row a replay came from. The agent's last call, `done`, is not replayed. */
function rowFor(rows, { round, frames }) {
	const chars = frames.reduce((sum, frame) => sum + frame.chars, 0);
	const row = rows.find((candidate) => candidate.round === round);
	if (row?.chars !== chars || row.calls !== frames.length + 1)
		throw new Error('The replayed run is not in the committed reports.');
	return row;
}

async function readReplays(dir, reports) {
	const rows = rowsOf(reports, 'settings', 'sonnet');
	const [screen, commands] = ['browser', 'commands'].map((way) =>
		JSON.parse(readFileSync(join(dir, way, 'replay.json'), 'utf8'))
	);
	rmSync(PICTURES, { recursive: true, force: true });
	mkdirSync(PICTURES, { recursive: true });
	const files = [screen.opening, ...screen.frames.map((frame) => frame.frame)];
	await toWebp(
		files.map((file) => join(dir, 'browser', file)),
		PICTURES
	);
	const time = ({ at, ms, chars }) => ({ at, ms, chars });
	const { width, height } = screen.viewport;
	const inView = (box) =>
		box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
	const total = (row) => ({ calls: row.calls, chars: row.chars, seconds: row.seconds });
	return {
		viewport: screen.viewport,
		browser: {
			total: total(rowFor(rows.browser, screen)),
			calls: screen.frames.map((frame) => ({
				...time(frame),
				action: action(frame),
				...(inView(frame.box)
					? { box: [frame.box.x, frame.box.y, frame.box.width, frame.box.height].map(Math.round) }
					: {}),
			})),
		},
		commands: {
			total: total(rowFor(rows.commands, commands)),
			calls: commands.frames.map((frame) => ({ ...time(frame), lines: commandLines(frame) })),
		},
	};
}

/** Playwright writes PNG; the page serves WebP, a fifth of the size. */
async function toWebp(files, outDir) {
	const require = createRequire(join(root, 'packages/examples/todo/frontends/shared/package.json'));
	const browser = await require('playwright').chromium.launch();
	const page = await browser.newPage();
	for (const [index, file] of files.entries()) {
		const webp = await page.evaluate(async (png) => {
			const image = new Image();
			image.src = `data:image/png;base64,${png}`;
			await image.decode();
			const canvas = Object.assign(document.createElement('canvas'), {
				width: image.width,
				height: image.height,
			});
			canvas.getContext('2d').drawImage(image, 0, 0);
			return canvas.toDataURL('image/webp', 0.86).split(',')[1];
		}, readFileSync(file).toString('base64'));
		writeFileSync(join(outDir, `${String(index).padStart(2, '0')}.webp`), webp, 'base64');
	}
	await browser.close();
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** What build-site-refund.mjs recorded of the refund screen, and the markup that draws it. */
function refundScreen(siteDir, { refund }) {
	const record = (file) => readJson(join(siteDir, 'design/refund', file));
	const { total, changed } = record('looks.json');
	return {
		total,
		changed,
		heard: record('captures/heard.json'),
		markup: choiceMarkup(refund.result, { bare: true }),
	};
}

/** Each home page under `siteDir`, as it is and as its recorded values say it should be. */
export function homePages(siteDir, data) {
	const stamps = {
		'index.html': (html) => stampPage(html, data),
		'design/index.html': (html) =>
			stampValues(html, { ...data, screen: refundScreen(siteDir, data) }),
	};
	return Object.entries(stamps).flatMap(([page, stamp]) => {
		const file = join(siteDir, page);
		const html = existsSync(file) ? readFileSync(file, 'utf8') : '';
		return /\bdata-measured=/.test(html) ? [{ page, file, html, stamped: stamp(html) }] : [];
	});
}

/** Everything the pages show, worked out from the committed reports. The replays are kept apart. */
export function recordedValues() {
	const replies = readJson(SHOP_REPLIES);
	const shop = readJson(SHOP_REPORTS).reports;
	return {
		...measured(readJson(REPORTS).reports),
		refund: refundTest(shop, replies),
		refunds: refundReplies(replies),
		described: replies.described,
		trace: logTest(shop, replies),
	};
}

/** Whether site/data/agent-test.json still holds what the reports say, apart from the replays. */
export function matchesReports({ replay: _, ...data }, values) {
	return isDeepStrictEqual(data, JSON.parse(JSON.stringify(values)));
}

/** What README.md quotes from the shop's commands and is not in it word for word. */
export function missingQuotes(readme, { refund, refunds, trace }) {
	const [failed] = trace.journal.entries.slice(-1);
	const quotes = [
		refund.result.reasoning,
		refund.result.alternatives[0].label,
		refund.result.alternatives[0].reason,
		refunds.late.message,
		refunds.late.suggestion,
		refunds.large.summary,
		refunds.sent.warning,
		trace.log.lines.at(-1).join(' '),
		failed.why,
		failed.next,
	];
	return quotes.filter((quote) => !readme.includes(quote));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values: flags } = parseArgs({
		options: { check: { type: 'boolean', default: false }, replays: { type: 'string' } },
	});
	const values = recordedValues();
	if (flags.check) {
		const data = readJson(DATA);
		const stale = homePages(SITE, data).filter(({ html, stamped }) => html !== stamped);
		const quotes = missingQuotes(readFileSync(README, 'utf8'), values);
		for (const quote of quotes) console.error(`README.md no longer quotes the shop: "${quote}"`);
		if (!matchesReports(data, values)) {
			stale.push({ page: 'data/agent-test.json' });
		}
		for (const { page } of stale) {
			console.error(
				`site/${page} does not show the recorded values. Run: node scripts/build-site-agent-test.mjs`
			);
		}
		if (stale.length + quotes.length > 0) process.exit(1);
		console.log('✓ the home pages and README.md agree with the recorded tests');
	} else {
		const replay = flags.replays
			? await readReplays(resolve(flags.replays), readJson(REPORTS).reports)
			: readJson(DATA).replay;
		const data = { ...values, replay };
		if (!existsSync(dirname(DATA))) mkdirSync(dirname(DATA), { recursive: true });
		writeFileSync(DATA, `${JSON.stringify(data, null, '\t')}\n`);
		for (const { file, stamped } of homePages(SITE, data)) writeFileSync(file, stamped);
		console.log(
			`Wrote site/data/agent-test.json, ${readdirSync(PICTURES).length} pictures and both home pages`
		);
	}
}
