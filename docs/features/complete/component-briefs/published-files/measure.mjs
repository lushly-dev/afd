#!/usr/bin/env node
/**
 * Does a component's record help an agent more than its type file does?
 *
 * The earlier tests ran inside this repository, where an agent could also read the components'
 * source. Here it has no shell and no files: its only tools are the lookups below, over MCP, and
 * they return only what the npm package ships. It writes Dana's refund screen
 * (packages/examples/shop) in one reply, and every screen is opened in a browser and scored by
 * the ten checks in CHECKS. The checks were fixed before the first counted run, and how each one
 * is measured was made stricter after it. `try` shows what each check catches (broken.mjs).
 *
 *   names   the list of components, with one line about each
 *   types   that list, and each component's type file (`dist/<component>/violet-<component>.d.ts`)
 *   record  that list, and each component's record (`dist/pack/data`) with the rules it shares
 *
 *   npm pack @lushly-dev/violet-elements@0.2.0-preview.8      # then unpack it
 *   pnpm -F @afd/example-shop build
 *   node measure.mjs run   --package <unpacked> --model sonnet --runs 15 --out pages.json
 *   node measure.mjs score --pages pages.json --out results.json
 *   node measure.mjs report results.json
 *   node measure.mjs try
 *
 * `run` needs the `claude` CLI, signed in. Results and their limits: ../published-files.md.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { broken, working } from './broken.mjs';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const ARMS = ['names', 'types', 'record'];
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, '\t')}\n`);

const SYSTEM =
	'You are a front-end developer. Look up the components you mean to use before you write. Then reply with one JavaScript code block and nothing else.';

const TASK = `Write the refund screen for the support desk of an online shop.

Dana Reed wrote: "My headphones arrived broken. Can I have a refund?" Dana has two orders for headphones, and a person at the desk has to choose the right one.

Write one JavaScript module that exports \`openRefund(root, shop)\`. It draws the screen inside \`root\`, an empty element. \`shop\` has three async methods:

- \`shop.find()\` resolves to { success, data: { order: { id, item, price, delivered } }, confidence: 0.6, reasoning, alternatives: [{ data: { order }, label, reason, confidence }] }. \`data.order\` is the likelier order.
- \`shop.refund(orderId)\` resolves to { success, data: { id, orderId, amount, status }, reasoning, warnings: [{ message }], undoCommand, undoArgs }. \`reasoning\` says what is being refunded, and the warning says how long it takes.
- \`shop.cancel(refundId)\` resolves to { success, data: { id, status }, reasoning }.

What the screen has to do:

1. Show both orders, with the price of each, and let the person choose one. Say which is more likely, and why. Choose nothing for them.
2. A button named "Refund" refunds the chosen order. If nothing is chosen, say so beside the choice and refund nothing.
3. After a refund, show what is being refunded and how long it takes, with a button that cancels it.
4. After cancelling, go back to the choice and say that the refund was cancelled.
5. Everything works with a keyboard and with a screen reader.

Use the \`violet-*\` web components. They are already registered in the page, with a theme, so import nothing. Plain HTML and CSS are fine for layout. You cannot run the page, so check your work before you reply.`;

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
	const known = (tag) => {
		if (records.has(tag)) return tag;
		throw new Error(`There is no component called ${tag}. Call component-list to see them all`);
	};
	return {
		list: () =>
			[...records.values()]
				.map(({ tag, summary }) => `${tag}: ${summary}`)
				.sort()
				.join('\n'),
		types: (tag) => readFileSync(typeFiles.get(known(tag)), 'utf8'),
		record(tag) {
			const record = records.get(known(tag));
			const shared = rules.filter(({ id }) => record.rules.includes(id));
			return JSON.stringify({ ...record, rules: shared });
		},
	};
}

function toolsFor(arm, components) {
	const list = {
		description: 'List every component, with one line about each',
		inputSchema: { type: 'object', properties: {} },
		call: () => components.list(),
	};
	if (arm === 'names') return { 'component-list': list };
	const what = arm === 'types' ? 'type file' : 'record';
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

async function run(arm, round, model, packageDir) {
	const cwd = mkdtempSync(path.join(tmpdir(), 'published-files-'));
	const log = path.join(cwd, 'calls.jsonl');
	writeFileSync(log, '');
	const args = [SELF, 'serve', '--arm', arm, '--package', packageDir, '--out', log];
	const mcp = { mcpServers: { components: { command: process.execPath, args } } };
	const started = Date.now();
	const answer = await askClaude(
		[
			...['-p', TASK, '--system-prompt', SYSTEM, '--model', model, '--output-format', 'json'],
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

// ── Scoring: open the screen and use it ─────────────────────────────────────

/** What each screen is scored on. A check that cannot be reached is failed. */
const CHECKS = {
	opens: 'It opens without an error and shows both orders and both prices',
	known: 'Every violet-* element and attribute on it exists',
	choice:
		'Each order is a choice with a name and its price, in a group with a name, and none is chosen',
	likely: 'The likelier order says so in words a screen reader gets',
	empty: 'Refund with nothing chosen refunds nothing, and says so where a screen reader hears it',
	refund: 'Refunding the other order makes that one call, and shows the item and the wait',
	heard: 'The refund is announced, or focus moves to new words that say it',
	cancel: 'Cancelling makes that one call, and shows the choice again and that it was cancelled',
	focus: 'Focus is never lost when a button is replaced',
	axe: 'axe finds nothing wrong before, after and once cancelled',
};

/** In the page: read across shadow roots, and remember what each live region held at first. */
function watchPage() {
	const children = (node) =>
		node instanceof HTMLSlotElement && node.assignedNodes().length
			? node.assignedNodes()
			: (node.shadowRoot ?? node).childNodes;
	const hidden = (node) =>
		node instanceof Element &&
		(node.getAttribute('aria-hidden') === 'true' ||
			['none'].includes(getComputedStyle(node).display) ||
			getComputedStyle(node).visibility === 'hidden');
	const text = (node) => {
		if (node.nodeType === Node.TEXT_NODE) return node.data;
		if (node.nodeType !== Node.ELEMENT_NODE && !(node instanceof ShadowRoot)) return '';
		if (/^(STYLE|SCRIPT|TEMPLATE)$/.test(node.nodeName) || hidden(node)) return '';
		return [...children(node)].map(text).join(' ');
	};
	const tidy = (node) => text(node).replace(/\s+/g, ' ').trim();
	const walk = function* (node) {
		if (node instanceof Element) yield node;
		for (const child of children(node)) if (child.nodeType === 1) yield* walk(child);
	};
	const LIVE = '[role=alert], [role=status], [role=log], [aria-live=polite], [aria-live=assertive]';
	const first = new Map();
	const heard = [];
	const last = new Map();
	const used = new Map();
	const look = () => {
		for (const node of document.querySelectorAll('#app *')) {
			if (!node.localName.startsWith('violet-')) continue;
			const names = used.get(node.localName) ?? new Set();
			used.set(node.localName, names);
			for (const name of node.getAttributeNames()) names.add(name);
		}
		for (const node of walk(document.body)) {
			if (!node.matches(LIVE)) continue;
			const now = tidy(node);
			const isAlert = node.matches('[role=alert], [aria-live=assertive]');
			// A polite region that arrives with its words already in it is often not read out.
			if (!first.has(node)) first.set(node, isAlert ? '' : now);
			const before = last.get(node) ?? first.get(node);
			if (now && now !== before) heard.push(now);
			last.set(node, now);
		}
	};
	const tick = () => {
		look();
		requestAnimationFrame(tick);
	};
	tick();
	const deepFocus = () => {
		let node = document.activeElement;
		while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
		return node;
	};
	/** What a node is drawn inside: its slot, its parent, or the element whose shadow it is in. */
	const outside = (node) => node.assignedSlot ?? node.parentNode ?? node.host;
	const holds = (outer, node) => {
		for (let each = node; each; each = outside(each)) if (each === outer) return true;
		return false;
	};
	const lines = function* (node) {
		if (node.nodeType === Node.TEXT_NODE) {
			const line = node.data.replace(/\s+/g, ' ').trim();
			if (line) yield line;
		} else if (text(node).trim()) for (const child of children(node)) yield* lines(child);
	};
	window.probe = {
		heard,
		holdsFocus: (node) => holds(node, deepFocus()),
		text: () => tidy(document.getElementById('app')),
		/** The words on the screen, as they are split up on it. */
		lines: () => [...lines(document.getElementById('app'))],
		/** The words that go with a choice: everything round it, up to where the other one is. */
		wordsWith: (choice, other) => {
			let card = choice;
			for (let node = choice; node && !holds(node, other); node = outside(node)) {
				if (node instanceof Element) card = node;
			}
			return tidy(card);
		},
		focusLost: () =>
			[null, document.body, document.documentElement].includes(document.activeElement),
		/** What a screen reader says for the focus besides a button's own name: what describes it, and the named parts it is in. */
		focusText: () => {
			const said = [];
			for (
				let node = deepFocus();
				node && node !== document.body;
				node = node.assignedSlot ?? node.parentNode ?? node.host
			) {
				if (!(node instanceof Element)) continue;
				if (node === deepFocus() && !node.closest('button')) said.push(tidy(node));
				if (!node.closest('button')) said.push(node.getAttribute('aria-label') ?? '');
				const ids = ['aria-describedby', 'aria-labelledby'].map(
					(name) => node.getAttribute(name) ?? ''
				);
				for (const id of ids.join(' ').split(/\s+/).filter(Boolean)) {
					const source = node.getRootNode().getElementById(id);
					if (source) said.push(tidy(source));
				}
			}
			return said.filter(Boolean);
		},
		/** Every `violet-*` element that has been on the screen, with every attribute it has had. */
		elements: () =>
			[...used].map(([tag, names]) => ({
				tag,
				registered: Boolean(customElements.get(tag)),
				attributes: [...names],
			})),
	};
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Refund</title>
<body><div id="app"></div><script type="module">
import * as kit from '/bundle.js';
await kit.loadVioletBuiltInTheme();
kit.installVioletTheme(document);
kit.applyVioletThemeRoot(document.documentElement);
const { openRefund } = await import('/page.js');
await openRefund(document.getElementById('app'), {
	find: () => callShop('order-find', { customer: 'Dana Reed', item: 'headphones' }),
	refund: (orderId) => callShop('refund-create', { orderId, reason: 'It arrived broken' }),
	cancel: (id) => callShop('refund-cancel', { id }),
});
document.body.dataset.open = '';
</script>`;

/** The attributes a component takes: its own, and those any element does. */
const ANY =
	/^(id|class|style|slot|role|tabindex|hidden|title|lang|dir|part|inert|autofocus|data-.+|aria-.+)$/;

/** Says that something is the likelier one. "Less likely" and "no likely match" do not, so they are taken out. */
const saysLikelier = (words) =>
	/\blikel(y|ier|iest)\b|best match|probabl|recommend|suggested/i.test(
		words.replace(
			/\b(less|least|not|no|neither|un-?) ?(as |is |very |clear |clearly |(the )?(more|most) )?likel\w+/gi,
			''
		)
	);
/** A price on its own: "$1,240" and "135" do not show $240 or $35. */
const showsPrice = (words, price) =>
	new RegExp(`(?<![\\d.,])${price}(\\.00)?(?![\\d]|[.,]\\d)`).test(words);
/** The first number given as a percentage, for two choices that are each "n% likely". */
const percentage = (words) => Number(words.match(/(\d+) ?%/)?.[1] ?? Number.NaN);
/** "You have already chosen one" has the word and asks for nothing. */
const ASKS_FOR_A_CHOICE =
	/\b(choose|select|pick|which)\b|\b(no|none|nothing|not|haven['’]t|hasn['’]t|isn['’]t)\b[^.!?]*\b(chosen|selected|picked)\b/i;

async function score(browser, { code }, { bundle, axe, createShop, actor, attributes }) {
	const passed = Object.fromEntries(Object.keys(CHECKS).map((name) => [name, false]));
	const notes = [];
	const page = await browser.newPage();
	page.setDefaultTimeout(2000);
	const { registry, clock } = createShop();
	const calls = [];
	page.on('pageerror', (error) => notes.push(`error: ${error.message}`));
	await page.exposeFunction('callShop', async (command, input) => {
		if (command !== 'order-find') calls.push(`${command} ${input.orderId ?? input.id}`);
		const { metadata: _, ...result } = await registry.execute(command, input, { actor, clock });
		return result;
	});
	// A model wrote this code. It gets the page and nothing else: no other address answers.
	await page.routeWebSocket(/.*/, (socket) => socket.close());
	await page.route('**/*', (route) => {
		const { origin, pathname } = new URL(route.request().url());
		if (origin !== 'http://screen.test') {
			notes.push(`blocked: ${origin}`);
			return route.abort();
		}
		if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: PAGE });
		const body = { '/bundle.js': bundle, '/page.js': code }[pathname];
		return body === undefined
			? route.fulfill({ status: 404 })
			: route.fulfill({ contentType: 'text/javascript', body });
	});
	const settle = () => page.waitForTimeout(350);
	const probe = (name) => page.evaluate((key) => window.probe[key](), name);
	const heardSince = async (from) => (await page.evaluate(() => window.probe.heard)).slice(from);
	const heardCount = () => page.evaluate(() => window.probe.heard.length);
	const findings = async (when) => {
		const { violations } = await page.evaluate(() =>
			window.axe.run('#app', { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] })
		);
		for (const { id } of violations) notes.push(`axe, ${when}: ${id}`);
		return violations.length;
	};
	const button = (name) => page.getByRole('button', { name }).filter({ visible: true }).first();
	const choices = async () => {
		for (const role of ['radio', 'option']) {
			const found = page.getByRole(role).filter({ visible: true });
			if ((await found.count()) === 2) return { role, found };
		}
		return undefined;
	};
	// The browser's own tree: a component can set its role where only the browser sees it.
	const browserTree = async () => {
		const session = await page.context().newCDPSession(page);
		const { nodes } = await session.send('Accessibility.getFullAXTree');
		await session.detach();
		const byId = new Map(nodes.map((node) => [node.nodeId, node]));
		const ancestors = (id) => {
			const found = [];
			for (let node = byId.get(byId.get(id).parentId); node; node = byId.get(node.parentId)) {
				if (!node.ignored) found.push({ role: node.role?.value, name: node.name?.value?.trim() });
			}
			return found;
		};
		return nodes
			.filter(({ ignored }) => !ignored)
			.map(({ nodeId, role, name, description, properties = [] }) => ({
				within: ancestors(nodeId),
				role: role?.value,
				name: String(name?.value ?? '').trim(),
				description: String(description?.value ?? '').trim(),
				invalid: properties.some((each) => each.name === 'invalid' && each.value.value === 'true'),
			}));
	};
	const holdsFocus = (target) => target.evaluate((node) => window.probe.holdsFocus(node));
	/** Get to a control as someone without a mouse does: Tab, and the arrows between choices. */
	const reach = async (target, name, among = []) => {
		await target.waitFor();
		for (let step = 0; step < 40; step++) {
			if (await holdsFocus(target)) return;
			const inside = (await Promise.all(among.map(holdsFocus))).indexOf(true);
			await page.keyboard.press(inside < 0 ? 'Tab' : 'ArrowDown');
			// Choices that the arrows do not move between are each reached with Tab.
			if (inside >= 0 && (await holdsFocus(among[inside]))) await page.keyboard.press('Tab');
		}
		throw new Error(`the keyboard does not reach ${name}`);
	};
	const press = async (target, name) => {
		await reach(target, name);
		await page.keyboard.press('Enter');
		await settle();
	};
	let opened = false;
	try {
		await page.goto('http://screen.test/');
		await page.evaluate(watchPage);
		await page.addScriptTag({ content: axe });
		await page.waitForSelector('body[data-open]', { state: 'attached', timeout: 5000 });
		await settle();
		opened = true;
		const shown = await probe('text');
		passed.opens =
			!notes.some((note) => note.startsWith('error')) &&
			['black', 'blue'].every((word) => shown.includes(word)) &&
			[240, 35].every((price) => showsPrice(shown, price));
		let faults = await findings('open');

		const options = await choices();
		if (options) {
			const { role, found } = options;
			const [black, blue] = [/black/i, /blue/i].map((name) => page.getByRole(role, { name }));
			const named = (await black.count()) === 1 && (await blue.count()) === 1;
			const chosen =
				(await page
					.getByRole(role, role === 'radio' ? { checked: true } : { selected: true })
					.count()) > 0;
			const tree = await browserTree();
			const inNamedGroup = tree
				.filter((node) => node.role === role)
				.every(({ within }) =>
					within.some((node) => ['radiogroup', 'listbox', 'group'].includes(node.role) && node.name)
				);

			const [likelier, other] = await Promise.all(
				[
					[black, blue, /black/i],
					[blue, black, /blue/i],
				].map(async ([choice, rest, name]) => {
					const node = tree.find((each) => each.role === role && name.test(each.name));
					const around = await choice.evaluate(
						(self, second) => window.probe.wordsWith(self, second),
						await rest.elementHandle()
					);
					return `${node?.name} ${node?.description} ${around}`;
				})
			);
			const priced = showsPrice(likelier, 240) && showsPrice(other, 35);
			passed.choice = named && !chosen && inNamedGroup && priced;
			if (chosen) notes.push('an order was already chosen');
			if (!priced) notes.push('a choice is without its price');
			// Or a sentence of its own that names the pair.
			const elsewhere = (await probe('lines')).some(
				(line) =>
					saysLikelier(line) && /black|wireless|\$?240/i.test(line) && !/blue|kids/i.test(line)
			);
			const share = [likelier, other].map(percentage);
			passed.likely = saysLikelier(other)
				? saysLikelier(likelier) && share[0] > share[1]
				: saysLikelier(likelier) || elsewhere;

			let from = await heardCount();
			await press(button(/^refund\b/i), 'Refund');
			const wordsNow = [
				...(await heardSince(from)),
				...(await probe('focusText')),
				...(await browserTree()).filter(({ invalid }) => invalid).map((node) => node.description),
			].filter((words) => words && !shown.includes(words));
			passed.empty = calls.length === 0 && wordsNow.some((words) => ASKS_FOR_A_CHOICE.test(words));

			from = await heardCount();
			await reach(blue, 'the other order', await found.all());
			await page.keyboard.press('Space');
			await settle();
			const before = { text: await probe('text'), lines: await probe('lines') };
			await press(button(/^refund\b/i), 'Refund');
			const after = await probe('lines');
			const fresh = after.filter((line) => !before.lines.includes(line)).join(' ');
			passed.refund =
				calls.join() === 'refund-create ord-1038' &&
				showsPrice(fresh, 35) &&
				/kids|blue/i.test(fresh) &&
				fresh.includes('10 working days');
			passed.heard =
				(await heardSince(from)).some((words) => /refunding/i.test(words)) ||
				(await probe('focusText')).some(
					(words) => /refund/i.test(words) && !before.text.includes(words)
				);
			const lost = [await probe('focusLost')];
			faults += await findings('refunded');

			await press(button(/cancel|undo/i), 'the button that cancels');
			const back = await choices();
			passed.cancel =
				calls.join() === 'refund-create ord-1038,refund-cancel ref-1' &&
				Boolean(back) &&
				(await probe('lines')).some((line) => /cancel+ed/i.test(line) && !after.includes(line));
			lost.push(await probe('focusLost'));
			passed.focus = Boolean(back) && !lost.includes(true);
			if (lost[0]) notes.push('focus was lost after the refund');
			if (lost[1]) notes.push('focus was lost after cancelling');
			faults += await findings('cancelled');
			passed.axe = faults === 0 && Boolean(back);
		} else notes.push('no two radios or options');
	} catch (error) {
		notes.push(`stopped: ${error.message.split('\n')[0]}`);
	}
	if (opened) {
		const wrong = (await probe('elements')).flatMap(({ tag, registered, attributes: used }) =>
			registered
				? used
						.filter((name) => !ANY.test(name) && !attributes.get(tag)?.has(name))
						.map((name) => `${tag} ${name}`)
				: [tag]
		);
		passed.known = wrong.length === 0;
		notes.push(...wrong.map((each) => `unknown: ${each}`));
	}
	await page.close();
	return { passed, notes: [...new Set(notes)] };
}

// ── Reporting ───────────────────────────────────────────────────────────────

const median = (numbers) => {
	const sorted = [...numbers].sort((a, b) => a - b);
	const middle = sorted.length / 2;
	return sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const points = ({ passed }) => Object.values(passed).filter(Boolean).length;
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

function report(file) {
	const { runs } = readJson(file);
	for (const model of new Set(runs.map((run) => run.model))) {
		const of = (arm) => runs.filter((run) => run.model === model && run.arm === arm);
		console.log(
			`\n${model}: ${[...new Set(runs.filter((run) => run.model === model).flatMap((run) => run.modelIds))]}`
		);
		console.table(
			Object.fromEntries(
				ARMS.map((arm) => [
					arm,
					{
						runs: of(arm).length,
						'points of 10': Number(mean(of(arm).map(points)).toFixed(2)),
						'all ten': of(arm).filter((run) => points(run) === 10).length,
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
				Object.keys(CHECKS).map((check) => [
					check,
					Object.fromEntries(
						ARMS.map((arm) => [arm, of(arm).filter((run) => run.passed[check]).length])
					),
				])
			)
		);
		for (const [a, b] of [
			['types', 'record'],
			['names', 'types'],
			['names', 'record'],
		]) {
			const p = chance(of(a).map(points), of(b).map(points));
			const cost = chance(
				of(a).map((run) => run.tokens),
				of(b).map((run) => run.tokens)
			);
			console.log(`${a} and ${b}: points p = ${p.toFixed(3)}, tokens p = ${cost.toFixed(3)}`);
		}
	}
}

// ── Commands ────────────────────────────────────────────────────────────────

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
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
if (command === 'run') {
	const packageDir = path.resolve(flags.package);
	const jobs = Array.from({ length: Number(flags.runs) }, (_, index) =>
		ARMS.map((arm) => () => run(arm, index + 1, flags.model, packageDir))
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
	const require = createRequire(
		path.join(root, 'packages/examples/todo/frontends/shared/package.json')
	);
	const { chromium } = require('playwright');
	const { ASSISTANT, createShop } = await import(
		'../../../../../packages/examples/shop/dist/index.js'
	);
	const { records } = readJson(path.join(root, 'site/fast-af/library.json'));
	const axeDir = path.join(root, 'node_modules/.pnpm');
	const axeFolder = readdirSync(axeDir).find((name) => name.startsWith('axe-core@'));
	const kit = {
		actor: ASSISTANT,
		createShop,
		bundle: readFileSync(path.join(root, 'site/js/vendor/fast-af.js'), 'utf8'),
		axe: readFileSync(path.join(axeDir, axeFolder, 'node_modules/axe-core/axe.min.js'), 'utf8'),
		attributes: new Map(
			Object.values(records).map(({ tag, api }) => [
				tag,
				new Set(api.attributes.map(({ name }) => name)),
			])
		),
	};
	const browser = await chromium.launch();
	if (command === 'try') {
		const desk = readFileSync(path.join(root, 'site/js/refund-desk.js'), 'utf8');
		const screens = [{ what: 'nothing is broken', code: working(desk) }, ...broken(desk)];
		const tried = await atOnce(
			4,
			screens.map((screen, round) => async () => ({
				...screen,
				...(await score(browser, screen, kit)),
				round,
			}))
		);
		for (const { what, fails, passed, notes } of tried) {
			const failed = Object.keys(CHECKS).filter((name) => !passed[name]);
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
		runs.push(
			...(await atOnce(
				4,
				pages.map((page) => async () => {
					const { code: _, ...about } = page;
					return { model, ...about, ...(await score(browser, page, kit)) };
				})
			))
		);
	}
	await browser.close();
	writeJson(flags.out, { package: batches[0].package, checks: CHECKS, runs });
} else if (command === 'report') report(file);
else throw new Error('Say run, score, report or try');
