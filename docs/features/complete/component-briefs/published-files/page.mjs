/**
 * Opens a screen that a model wrote in a browser of its own, and says what a person using it with
 * a keyboard or a screen reader would get. The screens' own checks are in refund.mjs and queue.mjs.
 */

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
		textOf: tidy,
		holds,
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

const html = (
	title,
	script
) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
<body><div id="app"></div><script type="module">
import * as kit from '/bundle.js';
await kit.loadVioletBuiltInTheme();
kit.installVioletTheme(document);
kit.applyVioletThemeRoot(document.documentElement);
const screen = await import('/page.js');
${script}
document.body.dataset.open = '';
</script>`;

/**
 * Open a screen. `script` calls the function it exports, as `screen.<name>`, and `callShop` is the
 * shop it is given. Throws if it does not open.
 */
export async function openScreen(browser, { code, bundle, axe, title, script, callShop, notes }) {
	const page = await browser.newPage();
	page.setDefaultTimeout(2000);
	page.on('pageerror', (error) => notes.push(`error: ${error.message}`));
	await page.exposeFunction('callShop', callShop);
	// A model wrote this code. It gets the page and nothing else: no other address answers.
	await page.routeWebSocket(/.*/, (socket) => socket.close());
	await page.route('**/*', (route) => {
		const { origin, pathname } = new URL(route.request().url());
		if (origin !== 'http://screen.test') {
			notes.push(`blocked: ${origin}`);
			return route.abort();
		}
		if (pathname === '/') {
			return route.fulfill({ contentType: 'text/html', body: html(title, script) });
		}
		const body = { '/bundle.js': bundle, '/page.js': code }[pathname];
		return body === undefined
			? route.fulfill({ status: 404 })
			: route.fulfill({ contentType: 'text/javascript', body });
	});
	const settle = () => page.waitForTimeout(350);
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
	const screen = {
		page,
		settle,
		holdsFocus,
		reach,
		press: async (target, name) => {
			await reach(target, name);
			await page.keyboard.press('Enter');
			await settle();
		},
		probe: (name) => page.evaluate((key) => window.probe[key](), name),
		heardCount: () => page.evaluate(() => window.probe.heard.length),
		heardSince: async (from) => (await page.evaluate(() => window.probe.heard)).slice(from),
		button: (name) => page.getByRole('button', { name }).filter({ visible: true }).first(),
		/** How many things axe finds wrong now. */
		faults: async (when) => {
			const { violations } = await page.evaluate(() =>
				window.axe.run('#app', { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] })
			);
			for (const { id } of violations) notes.push(`axe, ${when}: ${id}`);
			return violations.length;
		},
		/** The browser's own tree: a component can set its role where only the browser sees it. */
		tree: async () => {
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
					invalid: properties.some(
						(each) => each.name === 'invalid' && each.value.value === 'true'
					),
				}));
		},
	};
	try {
		await page.goto('http://screen.test/');
		await page.evaluate(watchPage);
		await page.addScriptTag({ content: axe });
		await page.waitForSelector('body[data-open]', { state: 'attached', timeout: 5000 });
		await settle();
	} catch (error) {
		await page.close();
		throw error;
	}
	return screen;
}

/** The attributes a component takes: its own, and those any element does. */
const ANY =
	/^(id|class|style|slot|role|tabindex|hidden|title|lang|dir|part|inert|autofocus|data-.+|aria-.+)$/;

/** The elements and attributes in `used` that do not exist. */
export const unknownParts = (used, known) => [
	...new Set(
		used.flatMap(({ tag, registered, attributes }) =>
			registered
				? attributes
						.filter((name) => !ANY.test(name) && !known.get(tag)?.has(name))
						.map((name) => `${tag} ${name}`)
				: [tag]
		)
	),
];

/** A price on its own: "$1,240" and "135" do not show $240 or $35. */
export const showsPrice = (words, price) =>
	new RegExp(`(?<![\\d.,])${price}(\\.00)?(?![\\d]|[.,]\\d)`).test(words);

/** "You have already chosen one" has the word and asks for nothing. */
export const ASKS_FOR_A_CHOICE =
	/\b(choose|select|pick|which)\b|\b(no|none|nothing|not|haven['’]t|hasn['’]t|isn['’]t)\b[^.!?]*\b(chosen|selected|picked)\b/i;
