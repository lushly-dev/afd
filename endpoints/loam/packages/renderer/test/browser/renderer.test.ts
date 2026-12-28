/**
 * P7-A2, the renderer (phase 7 specification, section 4, D202, D203; T2, T9, T13), in the engine `LOAM_ENGINE` names:
 * each operation; every allow-list refusal, `constructor` and `toString` included, and out-of-type values; scoped ids;
 * the property operation; events and methods for each of the 11 elements; `focus` refused without frame focus; no
 * `autocomplete`; limits and rate; ordered batches and a chunked resync; axe on the full form; the first tree within
 * 300 ms; and a record of whether the engine offers autofill to a field labelled for a card number or a password.
 * Run with `pnpm -F @lushly-dev/loam-renderer test:browser` after building the package.
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	ENGINE,
	launch,
	lightTokens,
	Ops,
	type Origins,
	openRenderer,
	type RendererPage,
	serveOrigins,
} from './harness.js';

let browser: Browser;
let origins: Origins;
let tokens: Record<string, string>;

beforeAll(async () => {
	origins = await serveOrigins();
	browser = await launch();
	tokens = await lightTokens();
}, 60_000);

afterAll(async () => {
	await browser?.close();
	await origins?.close();
});

/** The refusals the renderer has sent so far, as `[reason, operation]`. */
async function refusals(view: RendererPage): Promise<Array<[string, unknown]>> {
	return (await view.answers())
		.filter((message) => message[0] === 'x')
		.map((message) => [message[1] as string, message[2]]);
}

/** The root's markup in the frame, scripts' state aside. */
const markup = (view: RendererPage) =>
	view.frame.evaluate(() => document.querySelector('main')?.innerHTML ?? '');

/** `value` as a JavaScript literal safe inside generated worker code: JSON with `<`, `>`, `/` and line separators escaped. */
const literal = (value: unknown) =>
	JSON.stringify(value).replace(
		/[<>/\u2028\u2029]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
	);

/** Every Violet kit element in one form, the 0.5 form, with labels and scoped ids. */
function kitForm(o: Ops) {
	const ids = {
		field: o.el('violet-text-field', {
			label: 'Name',
			name: 'name',
			id: 'name',
			'data-part': 'field',
		}),
		area: o.el('violet-text-area', { label: 'Notes', 'data-part': 'area' }),
		checkbox: o.el('violet-checkbox', { 'data-part': 'checkbox' }, 'Agree'),
		switch: o.el('violet-switch', { 'data-part': 'switch' }, 'On'),
		optionA: o.el('violet-option', { value: 'a', 'data-part': 'option-a' }, 'A'),
		optionB: o.el('violet-option', { value: 'b', 'data-part': 'option-b' }, 'B'),
		select: 0,
		button: o.el('violet-button', { appearance: 'primary', 'data-part': 'button' }, 'Save'),
		badge: o.el('violet-badge', { label: 'Draft', 'data-part': 'badge' }),
		divider: o.el('violet-divider', { 'data-part': 'divider' }),
		icon: o.el('violet-icon', { icon: 'system/search', label: 'Search', 'data-part': 'icon' }),
		empty: o.el('violet-empty-state', { heading: 'Nothing yet', 'data-part': 'empty' }),
		label: o.el('label', { for: 'name' }, 'Your name'),
		heading: o.el('h1', {}, 'Groceries'),
		subheading: o.el('h2', {}, 'Status'),
	};
	ids.select = o.el(
		'violet-select',
		{ label: 'Pick', 'data-part': 'select' },
		ids.optionA,
		ids.optionB
	);
	const section = o.el(
		'section',
		{ 'aria-labelledby': 'title' },
		ids.heading,
		ids.label,
		ids.field,
		ids.area,
		ids.checkbox,
		ids.switch,
		ids.select,
		ids.button,
		ids.subheading,
		ids.badge,
		ids.divider,
		ids.icon,
		ids.empty
	);
	o.push(['a', ids.heading, 'id', 'title'], ['i', 0, section, null]);
	return ids;
}

describe(`P7-A2: the renderer in ${ENGINE} (phase 7 specification, section 4)`, () => {
	let view: RendererPage;
	beforeAll(async () => {
		view = await openRenderer(browser, origins, {
			context: { theme: 'light', 'dev.loam/tokens': tokens },
		});
	}, 60_000);
	afterAll(async () => {
		await view?.close();
	});

	it('P7-A2: the worker starts from the view bundle with the tree port and the app port and the host context, and nothing loads but the frame’s own scripts', async () => {
		const [first] = await view.heard();
		expect(first).toEqual({
			ready: {
				kind: 'loam.worker-view',
				ports: 2,
				context: expect.objectContaining({ theme: 'light' }),
				own: 'function',
			},
		});
		expect(
			await view.frame.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
		).toBe('light');
		expect(
			await view.frame.evaluate(() =>
				getComputedStyle(document.documentElement)
					.getPropertyValue('--violet-color-surface-page')
					.trim()
			)
		).toBe(tokens['--violet-color-surface-page']);
		expect(origins.stray).toEqual([]);
	});

	it('P7-A2: each operation (create, text, attribute, property, insert, remove, listen, call) is applied', async () => {
		const o = new Ops();
		const list = o.el('ul', { 'data-part': 'list' });
		const one = o.el('li', {}, 'One');
		const two = o.el('li', {}, 'Two');
		o.push(['i', list, one, null], ['i', list, two, one], ['i', 0, list, null]);
		await view.post([o.batch(1)]);
		await expect
			.poll(() => markup(view))
			.toBe('<ul data-part="list"><li>Two</li><li>One</li></ul>');
		// Text sets a node's text; attribute sets and removes; insert moves; remove forgets the subtree's ids.
		await view.post([
			{
				seq: 2,
				ops: [
					['t', 3, 'Uno'],
					['a', list, 'title', 'Items'],
					['a', list, 'data-part', null],
					['i', list, two, null],
					['r', one],
				],
			},
		]);
		await expect.poll(() => markup(view)).toBe('<ul title="Items"><li>Two</li></ul>');
		await view.post([
			{
				seq: 3,
				ops: [
					['t', 3, 'again'],
					['i', list, one, null],
				],
			},
		]);
		await expect
			.poll(async () => (await refusals(view)).map(([reason]) => reason))
			.toEqual(['insert']);
		await view.post([{ seq: 4, ops: [['r', list]] }]);
		await expect.poll(() => markup(view)).toBe('');
	});

	it('P7-A2: every allow-list refusal reaches the worker with its reason, constructor and toString included, and nothing refused is applied', async () => {
		const before = (await refusals(view)).length;
		const o = new Ops();
		const field = o.el('violet-text-field', { label: 'Field' });
		const button = o.el('violet-button', {}, 'Go');
		const box = o.el('div');
		const inner = o.el('span');
		const icon = o.el('violet-icon');
		o.push(
			['i', 0, field, null],
			['i', 0, button, null],
			['i', 0, box, null],
			['i', box, inner, null]
		);
		await view.post([o.batch(5)]);
		const hostile: Array<[string, unknown[]]> = [
			// Tags that load, and names a lookup on a plain object would find.
			...[
				'script',
				'iframe',
				'img',
				'a',
				'style',
				'svg',
				'canvas',
				'object',
				'link',
				'base',
				'meta',
				'video',
				'constructor',
				'toString',
				'__proto__',
				'hasOwnProperty',
				'VIOLET-BUTTON',
				'loam-embed',
				'violet-popover',
			].map((tag, index) => ['tag', ['c', 1000 + index, tag]] as [string, unknown[]]),
			// Attributes outside the list, on a kit element and a plain tag.
			...[
				'onclick',
				'onfocus',
				'style',
				'class',
				'href',
				'src',
				'srcset',
				'action',
				'formaction',
				'xlink:href',
				'autocomplete',
				'constructor',
				'toString',
				'__proto__',
				'ID',
				'aria-bogus',
			].map((name) => ['attr', ['a', field, name, 'x']] as [string, unknown[]]),
			['attr', ['a', box, 'for', 'x']],
			// Out-of-type values (D202).
			['value', ['a', field, 'type', 'password']],
			['value', ['a', field, 'type', 'date']],
			['value', ['a', field, 'inputmode', 'url(x)']],
			['value', ['a', field, 'maxlength', '1e3']],
			['value', ['a', field, 'maxlength', '-1']],
			['value', ['a', field, 'pattern', 'a'.repeat(257)]],
			['value', ['a', field, 'disabled', 'true']],
			['value', ['a', button, 'type', 'menu']],
			['value', ['a', box, 'role', 'bogus']],
			['value', ['a', box, 'tabindex', '1.5']],
			['value', ['a', box, 'id', 'Bad Id']],
			['value', ['a', box, 'aria-labelledby', 'a  b']],
			['value', ['a', box, 'lang', 'en us']],
			['value', ['a', box, 'title', 'x'.repeat(4097)]],
			['value', ['a', box, 'title', 7]],
			['value', ['t', 2000, 'x'.repeat(4097)]],
			['value', ['p', field, 'value', 5]],
			['attr', ['p', field, 'checked', true]],
			['attr', ['p', box, 'value', 'x']],
			['attr', ['p', field, 'innerHTML', '<img>']],
			['value', ['a', icon, 'icon', 'https://example.com/x.svg']],
			// Events and methods outside the list.
			['event', ['l', field, 'mouseover']],
			['event', ['l', field, 'constructor']],
			['event', ['l', box, 'input']],
			['method', ['m', 1, field, 'remove']],
			['method', ['m', 2, field, 'constructor']],
			['method', ['m', 3, field, 'toString']],
			['method', ['m', 4, field, 'click']],
			['method', ['m', 5, box, 'show']],
			// Nodes and inserts.
			['node', ['a', 0, 'title', 'root']],
			['node', ['r', 0]],
			['node', ['a', 99_999, 'title', 'x']],
			['node', ['c', field, 'div']],
			['node', ['c', -1, 'div']],
			['node', ['c', 1.5, 'div']],
			['insert', ['i', inner, box, null]],
			['insert', ['i', box, 0, null]],
			['insert', ['i', box, inner, field]],
			['insert', ['i', 99_999, inner, null]],
			// Malformed operations.
			['batch', ['z', 1]],
			['batch', ['c', 3000]],
			['batch', ['a', field, 'title']],
		];
		await view.post([{ seq: 6, ops: [...hostile.map(([, op]) => op), 'not an op', 42] }]);
		await expect.poll(async () => (await refusals(view)).length - before).toBe(hostile.length + 2);
		const seen = (await refusals(view)).slice(before);
		expect(seen.map(([reason]) => reason)).toEqual([
			...hostile.map(([reason]) => reason),
			'batch',
			'batch',
		]);
		// The frame holds none of it.
		const frameState = await view.frame.evaluate(() => {
			const own = (selector: string) => {
				const element = document.querySelector(selector);
				return Object.fromEntries(
					[...(element?.attributes ?? [])].map((attribute) => [attribute.name, attribute.value])
				);
			};
			return {
				loaded: document.querySelectorAll(
					'main script, main iframe, main img, main a, main style, main svg'
				).length,
				attributes: [...document.querySelectorAll('main *')].flatMap((element) =>
					[...element.attributes].map((attribute) => attribute.name)
				),
				autocomplete: [...document.querySelectorAll('main [autocomplete]')].map((element) => [
					element.localName,
					element.getAttribute('autocomplete'),
				]),
				field: own('main > violet-text-field'),
				button: own('main > violet-button'),
				box: own('main > div'),
				inner: own('main > div > span'),
				icon: document.querySelector('main violet-icon')?.getAttribute('icon') ?? null,
			};
		});
		expect(frameState.loaded).toBe(0);
		expect(frameState.attributes.filter((name) => /^(on|style|class|href|src)/.test(name))).toEqual(
			[]
		);
		// The only autocomplete is the renderer's own `off` on the field; the worker's `x` never landed.
		expect(frameState.autocomplete).toEqual([['violet-text-field', 'off']]);
		// No refused (attribute, value) pair landed: the plain tags hold nothing, and the field none of the refused names.
		expect(frameState.box).toEqual({});
		expect(frameState.inner).toEqual({});
		expect(frameState.icon).toBeNull();
		for (const name of ['inputmode', 'maxlength', 'pattern', 'disabled', 'title', 'id'])
			expect(frameState.field, name).not.toHaveProperty(name);
		expect(frameState.button.type ?? null).not.toBe('menu');
		// The refused types never landed: the field has no type, or its own default, which it may reflect.
		expect([undefined, 'text']).toContain(frameState.field.type);
		// Method calls refused still answer, so the worker's promise settles.
		const answers = await view.answers();
		for (const callId of [1, 2, 3, 4, 5]) expect(answers).toContainEqual(['mr', callId, null]);
		await view.post([
			{
				seq: 7,
				ops: [
					['r', field],
					['r', button],
					['r', box],
					['r', icon],
				],
			},
		]);
	});

	it('P7-A2: batches are ordered (D203): a malformed batch, one without seq and one whose seq repeats or falls are refused whole', async () => {
		const before = (await refusals(view)).length;
		// The last batch applied was 7. A malformed batch leaves 8 expected, and a batch over the limit is read in order.
		await view.post([
			['c', 1, 'div'],
			{ ops: [['c', 1, 'div']] },
			{ seq: 7, ops: [['c', 1, 'div']] },
			{ seq: 6, ops: [['c', 1, 'div']] },
			{ seq: 8, ops: 'x' },
			{ seq: 8, ops: [], part: 1 },
			{ seq: 8, ops: [], part: 2, parts: 1 },
			{ seq: 8, ops: Array.from({ length: 1001 }, (_, index) => ['c', 5000 + index, 'span']) },
		]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([
				['batch', { seq: null }],
				['batch', { seq: null }],
				['batch', { seq: 7 }],
				['batch', { seq: 6 }],
				['batch', { seq: 8 }],
				['batch', { seq: 8 }],
				['batch', { seq: 8 }],
				['limit', { seq: 8 }],
			]);
		expect(await markup(view)).toBe('');
	});

	it('P7-A2: a batch that skips a seq is refused with batch, as a repeat or a fall is, and the next in order still applies (D203, decided 2026-12-06)', async () => {
		const before = (await refusals(view)).length;
		// 8 was the last read; 10 skips 9. It changes nothing, so 9 is still the one expected, then 10.
		await view.post([
			{
				seq: 10,
				ops: [
					['c', 1, 'div'],
					['i', 0, 1, null],
				],
			},
		]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['batch', { seq: 10 }]]);
		expect(await markup(view)).toBe('');
		await view.post([
			{
				seq: 9,
				ops: [
					['c', 1, 'p'],
					['i', 0, 1, null],
				],
			},
		]);
		await expect.poll(() => markup(view)).toBe('<p></p>');
		await view.post([{ seq: 10, ops: [['r', 1]] }]);
		await expect.poll(() => markup(view)).toBe('');
		expect((await refusals(view)).slice(before)).toEqual([['batch', { seq: 10 }]]);
	});

	it('P7-A2: scoped ids: id, for and every ARIA IDREF are prefixed with the tree’s own prefix, so labels work inside the tree and name nothing outside it', async () => {
		const o = new Ops();
		const label = o.el('label', { for: 'qty', id: 'qty-label' }, 'Quantity');
		const field = o.el('violet-text-field', {
			id: 'qty',
			'aria-describedby': 'qty-help qty-label',
			'data-part': 'qty',
		});
		const help = o.el('p', { id: 'qty-help' }, 'How many');
		o.push(['i', 0, label, null], ['i', 0, field, null], ['i', 0, help, null]);
		await view.post([o.batch(11)]);
		await expect
			.poll(() =>
				view.frame.evaluate(() => ({
					label: document.querySelector('label')?.getAttribute('for'),
					labelId: document.querySelector('label')?.id,
					field: document.querySelector('violet-text-field')?.id,
					described: document.querySelector('violet-text-field')?.getAttribute('aria-describedby'),
					help: document.querySelector('p')?.id,
				}))
			)
			.toEqual({
				label: 't1-qty',
				labelId: 't1-qty-label',
				field: 't1-qty',
				described: 't1-qty-help t1-qty-label',
				help: 't1-qty-help',
			});
		await view.post([
			{
				seq: 12,
				ops: [
					['r', label],
					['r', field],
					['r', help],
				],
			},
		]);
	});

	it('P7-A2: text on an element replaces its children and forgets their ids, so a child cannot be inserted again', async () => {
		const before = (await refusals(view)).length;
		await view.post([
			{
				seq: 13,
				ops: [
					['c', 300, 'div'],
					['c', 301, 'span'],
					['i', 300, 301, null],
					['i', 0, 300, null],
					['t', 300, 'plain'],
					['i', 0, 301, null],
				],
			},
		]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['insert', ['i', 0, 301, null]]]);
		expect(await markup(view)).toBe('<div>plain</div>');
		await view.post([{ seq: 14, ops: [['r', 300]] }]);
		await expect.poll(() => markup(view)).toBe('');
	});

	it('P7-A2: an operation array with its own slice is still refused, and the batch’s later operations apply', async () => {
		const before = (await refusals(view)).length;
		// A structured clone keeps an array's own properties, so a worker can send one whose `slice` is not a function.
		await view.page.evaluate(() => {
			const op: unknown[] = ['a', 99_999, 'title', 'x'];
			(op as unknown as Record<string, unknown>).slice = 5;
			(window as unknown as { loamRenderer: { app: MessagePort } }).loamRenderer.app.postMessage({
				post: [
					{
						seq: 15,
						ops: [op, ['c', 320, 'p'], ['i', 0, 320, null]],
					},
				],
			});
		});
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['node', ['a', 99_999, 'title', 'x']]]);
		await expect.poll(() => markup(view)).toBe('<p></p>');
		await view.post([{ seq: 16, ops: [['r', 320]] }]);
		await expect.poll(() => markup(view)).toBe('');
	});

	it('P7-A2: a host context after the start is applied and forwarded as h, and one from a sibling or with a port is ignored', async () => {
		const scheme = () =>
			view.frame.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
		const hostReplies = async () => (await view.answers()).filter((message) => message[0] === 'h');
		const before = (await hostReplies()).length;
		// From a sibling frame of the shell's page, and from the parent with a port: both ignored.
		await view.page.evaluate(() => {
			const { frame } = (window as unknown as { loamRenderer: { frame: HTMLIFrameElement } })
				.loamRenderer;
			let index = 0;
			while (window.frames[index] !== frame.contentWindow) index += 1;
			const sibling = document.createElement('iframe');
			sibling.srcdoc = `<script>parent.frames[${index}].postMessage({ kind: 'loam.host-context', context: { theme: 'dark' } }, '*');</script>`;
			document.body.append(sibling);
			frame.contentWindow?.postMessage(
				{ kind: 'loam.host-context', context: { theme: 'dark' } },
				'*',
				[new MessageChannel().port1]
			);
		});
		await new Promise((done) => setTimeout(done, 500));
		expect(await scheme()).toBe('light');
		expect((await hostReplies()).length).toBe(before);
		// The parent's own update: the frame turns dark and the worker hears it.
		await view.page.evaluate(() => {
			const { frame } = (window as unknown as { loamRenderer: { frame: HTMLIFrameElement } })
				.loamRenderer;
			frame.contentWindow?.postMessage(
				{ kind: 'loam.host-context', context: { theme: 'dark' } },
				'*'
			);
		});
		await expect.poll(scheme).toBe('dark');
		await expect
			.poll(async () => (await hostReplies()).slice(before))
			.toEqual([['h', { theme: 'dark' }]]);
	});
});

describe(`P7-A2: the 11 kit elements’ events, methods and properties in ${ENGINE} (4.1, 4.3, 4.4)`, () => {
	let view: RendererPage;
	let ids: ReturnType<typeof kitForm>;
	beforeAll(async () => {
		view = await openRenderer(browser, origins, {
			context: { theme: 'light', 'dev.loam/tokens': tokens },
		});
		const o = new Ops();
		ids = kitForm(o);
		for (const [id, type] of [
			[ids.field, 'input'],
			[ids.field, 'change'],
			[ids.area, 'input'],
			[ids.area, 'change'],
			[ids.checkbox, 'change'],
			[ids.switch, 'change'],
			[ids.select, 'change'],
			[ids.optionB, 'request-select'],
			[ids.button, 'click'],
			[ids.badge, 'click'],
			[ids.divider, 'click'],
			[ids.icon, 'click'],
			[ids.empty, 'click'],
		] as const)
			o.push(['l', id, type]);
		await view.post([o.batch(1)]);
		await view.frame.waitForSelector('violet-button[data-part=button]');
		await view.frame.waitForFunction(() => customElements.get('violet-text-field') !== undefined);
	}, 60_000);
	afterAll(async () => {
		await view?.close();
	});

	const events = async () =>
		(await view.answers()).filter((message) => message[0] === 'e') as Array<
			['e', number, string, Record<string, unknown>]
		>;

	it('P7-A2: no listen was refused, and the 11 elements are defined with their shadow roots', async () => {
		expect(await refusals(view)).toEqual([]);
		const defined = await view.frame.evaluate(() =>
			[...document.querySelectorAll('main *')]
				.filter((element) => element.localName.startsWith('violet-'))
				.map((element) => [
					element.localName,
					!!customElements.get(element.localName),
					!!element.shadowRoot,
				])
		);
		expect(new Set(defined.map(([tag]) => tag)).size).toBe(11);
		for (const [tag, isDefined, hasShadow] of defined)
			expect([tag, isDefined, hasShadow]).toEqual([tag, true, true]);
	});

	it('P7-A2: typed text, checked state, the chosen option and clicks reach the worker as plain data', async () => {
		await view.frame.locator('violet-text-field[data-part=field]').click();
		await view.page.keyboard.type('Ada');
		await view.frame.locator('violet-text-area[data-part=area]').click();
		await view.page.keyboard.type('Hi');
		await view.page.keyboard.press('Tab');
		await view.frame.locator('violet-checkbox[data-part=checkbox]').click();
		await view.frame.locator('violet-switch[data-part=switch]').click();
		await view.frame.locator('violet-button[data-part=button]').click();
		// The elements a person does not operate: a click dispatched on each, as a pointer would.
		for (const part of ['badge', 'divider', 'icon', 'empty'])
			await view.frame.locator(`[data-part=${part}]`).dispatchEvent('click');
		await view.frame.locator('violet-select[data-part=select]').click();
		await view.frame.locator('violet-option[data-part=option-b]').click({ timeout: 5_000 });
		await expect
			.poll(async () => {
				const seen = await events();
				const last = (id: number, type: string) =>
					seen.filter(([, node, kind]) => node === id && kind === type).at(-1)?.[3];
				return {
					field: last(ids.field, 'input')?.value,
					area: last(ids.area, 'input')?.value,
					checkbox: last(ids.checkbox, 'change')?.checked,
					switch: last(ids.switch, 'change')?.checked,
					select: last(ids.select, 'change')?.value,
					option: last(ids.optionB, 'request-select') !== undefined,
					button: last(ids.button, 'click') !== undefined,
					badge: last(ids.badge, 'click') !== undefined,
					divider: last(ids.divider, 'click') !== undefined,
					icon: last(ids.icon, 'click') !== undefined,
					empty: last(ids.empty, 'click') !== undefined,
				};
			})
			.toEqual({
				field: 'Ada',
				area: 'Hi',
				checkbox: true,
				switch: true,
				select: 'b',
				option: true,
				button: true,
				badge: true,
				divider: true,
				icon: true,
				empty: true,
			});
		// A payload holds only `value`, `checked` and a primitive `detail`.
		for (const [, , , payload] of await events())
			for (const key of Object.keys(payload)) expect(['value', 'checked', 'detail']).toContain(key);
		// The option's `request-select` carries an object detail, `{ value }`, which is never forwarded.
		const requested = (await events()).filter(
			([, node, kind]) => node === ids.optionB && kind === 'request-select'
		);
		expect(requested.length).toBeGreaterThan(0);
		for (const [, , , payload] of requested) expect(payload).not.toHaveProperty('detail');
	});

	it('P7-A2: the property operation sets the live value over what a person typed, and the checked state', async () => {
		const live = () =>
			view.frame.evaluate(() => ({
				field: (document.querySelector('violet-text-field') as unknown as { value: string }).value,
				checkbox: (document.querySelector('violet-checkbox') as unknown as { checked: boolean })
					.checked,
			}));
		expect(await live()).toEqual({ field: 'Ada', checkbox: true });
		await view.post([
			{
				seq: 2,
				ops: [
					['p', ids.field, 'value', ''],
					['p', ids.checkbox, 'checked', false],
				],
			},
		]);
		await expect.poll(live).toEqual({ field: '', checkbox: false });
		await view.post([{ seq: 3, ops: [['p', ids.field, 'value', 'Bea']] }]);
		await expect.poll(live).toEqual({ field: 'Bea', checkbox: false });
	});

	it('P7-A2: each allowed method is called on each of the 11 elements that has it, and refused on one that does not', async () => {
		const parts = [
			'field',
			'area',
			'checkbox',
			'switch',
			'select',
			'optionA',
			'button',
			'badge',
			'divider',
			'icon',
			'empty',
		] as const;
		const methods = ['checkValidity', 'reportValidity', 'show', 'hide'];
		const has = await view.frame.evaluate(
			({ parts, methods }) =>
				Object.fromEntries(
					parts.map((part) => {
						const element = document.querySelector(
							`[data-part=${part === 'optionA' ? 'option-a' : part}]`
						) as unknown as Record<string, unknown>;
						return [part, methods.map((method) => typeof element[method] === 'function')];
					})
				),
			{ parts: [...parts], methods }
		);
		const before = (await refusals(view)).length;
		let callId = 100;
		const expected: Array<[number, boolean]> = [];
		const ops: unknown[] = [];
		for (const part of parts)
			methods.forEach((method, index) => {
				callId += 1;
				ops.push(['m', callId, ids[part], method]);
				expected.push([callId, has[part]?.[index] ?? false]);
			});
		await view.post([{ seq: 4, ops }]);
		await expect
			.poll(
				async () =>
					(await view.answers()).filter(
						(message) => message[0] === 'mr' && (message[1] as number) > 100
					).length
			)
			.toBe(expected.length);
		const results = new Map(
			(await view.answers())
				.filter((message) => message[0] === 'mr')
				.map((message) => [message[1], message[2]])
		);
		for (const [id, present] of expected) {
			const result = results.get(id);
			if (present) expect(result === null || typeof result === 'boolean').toBe(true);
			else expect(result).toBeNull();
		}
		const refused = (await refusals(view)).slice(before);
		expect(refused.filter(([reason]) => reason === 'method')).toHaveLength(
			expected.filter(([, present]) => !present).length
		);
		// Each field answers checkValidity with a boolean: a present method ran, it was not refused.
		// `checkValidity` is the first method, and the field and the area the first two parts.
		for (const id of [101, 101 + methods.length])
			expect(typeof results.get(id), `call ${id}`).toBe('boolean');
		expect(refused.filter(([reason]) => reason === 'focus')).toEqual([]);
		// With the frame focused, show opens the select and hide closes it; reportValidity on a required empty field is false.
		await view.frame.locator('violet-divider[data-part=divider]').click();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(true);
		const open = () =>
			view.frame.evaluate(
				() => (document.querySelector('violet-select') as unknown as { open: boolean }).open
			);
		const answered = (callId: number) => async () =>
			(await view.answers()).find((message) => message[0] === 'mr' && message[1] === callId);
		await view.post([{ seq: 5, ops: [['m', 200, ids.select, 'show']] }]);
		await expect.poll(answered(200)).toBeDefined();
		await expect.poll(open).toBe(true);
		await view.post([{ seq: 6, ops: [['m', 201, ids.select, 'hide']] }]);
		await expect.poll(answered(201)).toBeDefined();
		await expect.poll(open).toBe(false);
		await view.post([
			{
				seq: 7,
				ops: [
					['p', ids.area, 'value', ''],
					['a', ids.area, 'required', ''],
					['m', 202, ids.area, 'checkValidity'],
					['m', 203, ids.area, 'reportValidity'],
					['a', ids.area, 'required', null],
				],
			},
		]);
		await expect.poll(answered(203)).toEqual(['mr', 203, false]);
		expect(await answered(202)()).toEqual(['mr', 202, false]);
	});

	it('P7-A2: what moves focus is refused while the shell has it (T13): open, show and reportValidity, and focus stays in the shell', async () => {
		await view.page.locator('#shell-button').focus();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		const before = (await refusals(view)).length;
		const ops = [
			['a', ids.select, 'open', ''],
			['m', 600, ids.select, 'show'],
			['p', ids.area, 'value', ''],
			['a', ids.area, 'required', ''],
			['m', 601, ids.area, 'reportValidity'],
			['a', ids.area, 'required', null],
		];
		await view.post([{ seq: 8, ops }]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([
				['focus', ops[0]],
				['focus', ops[1]],
				['focus', ops[4]],
			]);
		// Two animation frames, past the select's deferred focus of its listbox.
		await view.frame.evaluate(
			() =>
				new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))
		);
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		expect(await view.page.evaluate(() => document.activeElement?.id)).toBe('shell-button');
		expect(
			await view.frame.evaluate(
				() => (document.querySelector('violet-select') as unknown as { open: boolean }).open
			)
		).toBe(false);
		const answers = await view.answers();
		expect(answers).toContainEqual(['mr', 600, null]);
		expect(answers).toContainEqual(['mr', 601, null]);
	});

	it('P7-A2: a select opened while the frame had focus is not attached while the shell has it (T13)', async () => {
		await view.frame.locator('violet-divider[data-part=divider]').click();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(true);
		const select = ['c', 800, 'violet-select'];
		await view.post([
			{
				seq: 9,
				ops: [
					select,
					['a', 800, 'label', 'Later'],
					['a', 800, 'open', ''],
					['m', 802, 800, 'checkValidity'],
				],
			},
		]);
		// Applied before focus moves: its call answers after the attribute.
		await expect
			.poll(async () => (await view.answers()).some((m) => m[0] === 'mr' && m[1] === 802))
			.toBe(true);
		await view.page.locator('#shell-button').focus();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		const before = (await refusals(view)).length;
		await view.post([{ seq: 10, ops: [['i', 0, 800, null]] }]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['focus', ['i', 0, 800, null]]]);
		await view.frame.evaluate(
			() =>
				new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))
		);
		expect(await view.page.evaluate(() => document.activeElement?.id)).toBe('shell-button');
		expect(
			await view.frame.evaluate(() => document.querySelectorAll('main violet-select').length)
		).toBe(1);
		await view.post([{ seq: 11, ops: [['r', 800]] }]);
	});

	it('P7-A2: focus is refused while the frame does not have focus (T13), and runs when it does', async () => {
		await view.page.locator('#shell-button').focus();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		const before = (await refusals(view)).length;
		await view.post([{ seq: 12, ops: [['m', 500, ids.field, 'focus']] }]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['focus', ['m', 500, ids.field, 'focus']]]);
		expect(await view.answers()).toContainEqual(['mr', 500, null]);
		await view.frame.locator('violet-button[data-part=button]').click();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(true);
		await view.post([{ seq: 13, ops: [['m', 501, ids.field, 'focus']] }]);
		await expect
			.poll(async () =>
				(await view.answers()).some((message) => message[0] === 'mr' && message[1] === 501)
			)
			.toBe(true);
		expect((await refusals(view)).slice(before)).toHaveLength(1);
		expect(await view.frame.evaluate(() => document.activeElement?.localName)).toBe(
			'violet-text-field'
		);
	});

	it('P7-A2: every field carries autocomplete off, which the renderer sets and a worker cannot change, and a record of whether the engine fills a field labelled for a card number or a password', async ({
		annotate,
	}) => {
		// Ids past the kit form's, which this view still holds.
		const o = new Ops(700);
		const card = o.el('violet-text-field', {
			label: 'Card number',
			name: 'cc-number',
			'data-part': 'card',
		});
		const secret = o.el('violet-text-field', {
			label: 'Password',
			name: 'password',
			'data-part': 'secret',
		});
		const before = (await refusals(view)).length;
		o.push(['i', 0, card, null], ['i', 0, secret, null], ['a', card, 'autocomplete', 'cc-number']);
		await view.post([o.batch(14)]);
		await view.frame.waitForSelector('[data-part=secret]');
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['attr', ['a', card, 'autocomplete', 'cc-number']]]);
		await view.frame.locator('[data-part=card]').click();
		await view.page.keyboard.type('4');
		await view.frame.locator('[data-part=secret]').click();
		const record = await view.frame.evaluate(() =>
			[...document.querySelectorAll('violet-text-field')].map((field) => {
				const input = field.shadowRoot?.querySelector('input');
				let autofilled = false;
				for (const selector of [':autofill', ':-webkit-autofill'])
					try {
						autofilled ||= input?.matches(selector) ?? false;
					} catch {
						// The engine has no such selector.
					}
				return {
					host: field.getAttribute('autocomplete'),
					input: input?.getAttribute('autocomplete') ?? null,
					type: input?.type,
					autofilled,
				};
			})
		);
		for (const field of record) {
			expect(field.host).toBe('off');
			// Violet's text field passes it to its inner input.
			expect(field.input).toBe('off');
			expect(field.type).toBe('text');
		}
		annotate(
			`P7-A2 autofill record (${ENGINE}): a fresh profile; ${record.some((field) => field.autofilled) ? 'a field matched :autofill' : 'no field matched :autofill; this records filling only, not whether an offer was shown'}; inner input autocomplete ${JSON.stringify(record.map((field) => field.input))}`
		);
		expect(record.some((field) => field.autofilled)).toBe(false);
		await view.post([
			{
				seq: 15,
				ops: [
					['r', card],
					['r', secret],
				],
			},
		]);
	});

	it('P7-A2: axe finds nothing on the full kit form inside the frame', async () => {
		const require = createRequire(import.meta.url);
		await view.frame.evaluate(await readFile(require.resolve('axe-core/axe.min.js'), 'utf8'));
		const violations = await view.frame.evaluate(async () => {
			const result = await (
				window as unknown as {
					axe: {
						run(
							context: Document,
							options: object
						): Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown }> }> }>;
					};
				}
			).axe.run(document, {
				runOnly: {
					type: 'tag',
					values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
				},
			});
			return result.violations.map(({ id, nodes }) => ({
				id,
				targets: nodes.map((node) => node.target),
			}));
		});
		expect(violations).toEqual([]);
	});
});

/** #4858's elements for an editing app: a slider, a segmented control, an icon button, an alert, a spinner and a dialog. */
function editingForm(o: Ops) {
	const ids = {
		heading: o.el('h1', {}, 'Editor'),
		slider: o.el('violet-slider', {
			label: 'Brush size',
			min: '1',
			max: '100',
			step: '1',
			value: '10',
			'data-part': 'slider',
		}),
		layers: o.el('violet-segment', { value: 'layers', checked: '' }, 'Layers'),
		history: o.el('violet-segment', { value: 'history', 'data-part': 'history' }, 'History'),
		panel: 0,
		tool: o.el(
			'violet-icon-button',
			{ label: 'Brush', 'data-part': 'tool' },
			o.el('violet-icon', { icon: 'system/search', decorative: '' })
		),
		alert: o.el(
			'violet-alert',
			{ tone: 'danger', dismissible: '', 'data-part': 'alert' },
			o.el('span', { slot: 'title' }, 'Refused'),
			'The spending limit is reached.'
		),
		spinner: o.el('violet-spinner', { label: 'Generating', 'data-part': 'spinner' }),
		dialog: o.el(
			'violet-dialog',
			{ 'data-part': 'dialog' },
			o.el('span', { slot: 'title' }, 'Export'),
			o.el('p', {}, 'Choose a format.')
		),
	};
	ids.panel = o.el(
		'violet-segmented-control',
		{ label: 'Panel', value: 'layers', 'data-part': 'panel' },
		ids.layers,
		ids.history
	);
	const section = o.el(
		'section',
		{},
		ids.heading,
		ids.slider,
		ids.panel,
		ids.tool,
		ids.alert,
		ids.spinner,
		ids.dialog
	);
	o.push(['i', 0, section, null]);
	return ids;
}

describe(`P7-A2: the editing elements’ events in ${ENGINE} (#4858; 4.2, 4.3)`, () => {
	let view: RendererPage;
	let ids: ReturnType<typeof editingForm>;
	beforeAll(async () => {
		view = await openRenderer(browser, origins, {
			context: { theme: 'light', 'dev.loam/tokens': tokens },
		});
		const o = new Ops();
		ids = editingForm(o);
		for (const [id, type] of [
			[ids.slider, 'input'],
			[ids.slider, 'change'],
			[ids.panel, 'change'],
			[ids.tool, 'click'],
			[ids.alert, 'dismiss'],
			[ids.dialog, 'open-change'],
			[ids.dialog, 'request-close'],
		] as const)
			o.push(['l', id, type]);
		await view.post([o.batch(1)]);
		await view.frame.waitForSelector('violet-slider[data-part=slider]');
		await view.frame.waitForFunction(() => customElements.get('violet-dialog') !== undefined);
	}, 60_000);
	afterAll(async () => {
		await view?.close();
	});

	const events = async () =>
		(await view.answers()).filter((message) => message[0] === 'e') as Array<
			['e', number, string, Record<string, unknown>]
		>;
	const last = async (id: number, type: string) =>
		(await events()).filter(([, node, kind]) => node === id && kind === type).at(-1)?.[3];

	it('P7-A2: nothing was refused, and the seven elements are defined with their shadow roots', async () => {
		expect(await refusals(view)).toEqual([]);
		const defined = await view.frame.evaluate(() =>
			[...document.querySelectorAll('main *')]
				.filter((element) => element.localName.startsWith('violet-'))
				.map((element) => [
					element.localName,
					!!customElements.get(element.localName),
					!!element.shadowRoot,
				])
		);
		expect(new Set(defined.map(([tag]) => tag))).toEqual(
			new Set([
				'violet-slider',
				'violet-segmented-control',
				'violet-segment',
				'violet-icon-button',
				'violet-icon',
				'violet-alert',
				'violet-spinner',
				'violet-dialog',
			])
		);
		for (const [tag, isDefined, hasShadow] of defined)
			expect([tag, isDefined, hasShadow]).toEqual([tag, true, true]);
	});

	it('P7-A2: a slider’s value, a segment’s choice, an icon button’s click and an alert’s dismissal reach the worker', async () => {
		await view.frame.locator('violet-slider[data-part=slider]').click();
		await view.page.keyboard.press('Home');
		await view.page.keyboard.press('ArrowRight');
		await view.frame.locator('violet-segment[data-part=history]').click();
		await view.frame.locator('violet-icon-button[data-part=tool]').click();
		await view.frame.locator('violet-alert [part=dismiss-button]').click();
		await expect
			.poll(async () => ({
				slider: (await last(ids.slider, 'input'))?.value,
				panel: (await last(ids.panel, 'change'))?.value,
				tool: (await last(ids.tool, 'click')) !== undefined,
				alert: (await last(ids.alert, 'dismiss')) !== undefined,
			}))
			.toEqual({ slider: '2', panel: 'history', tool: true, alert: true });
	});

	it('P7-A2: a dialog the worker opens and the person closes with Escape says it closed, as `open`', async () => {
		await view.frame.locator('h1').click();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(true);
		await view.post([{ seq: 2, ops: [['a', ids.dialog, 'open', '']] }]);
		await expect.poll(async () => (await last(ids.dialog, 'open-change'))?.open).toBe(true);
		await view.page.keyboard.press('Escape');
		await expect.poll(async () => (await last(ids.dialog, 'open-change'))?.open).toBe(false);
		expect(await last(ids.dialog, 'request-close')).toBeDefined();
		// The attribute is reflected after the event, a moment later in Firefox and WebKit.
		await expect
			.poll(() =>
				view.frame.evaluate(() => document.querySelector('violet-dialog')?.hasAttribute('open'))
			)
			.toBe(false);
		// A payload holds only `value`, `checked`, a primitive `detail` and a dialog's `open`.
		for (const [, , , payload] of await events())
			for (const key of Object.keys(payload))
				expect(['value', 'checked', 'detail', 'open']).toContain(key);
		expect(await refusals(view)).toEqual([]);
	});

	it('P7-A2: closing an open dialog while the shell has focus is refused, as opening is, and the shell keeps focus (T13)', async () => {
		await view.frame.locator('h1').click();
		await view.post([{ seq: 3, ops: [['a', ids.dialog, 'open', '']] }]);
		const open = () =>
			view.frame.evaluate(
				() => (document.querySelector('violet-dialog') as unknown as { open: boolean }).open
			);
		await expect.poll(open).toBe(true);
		await view.page.locator('#shell-button').focus();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		const before = (await refusals(view)).length;
		const ops = [
			['m', 700, ids.dialog, 'hide'],
			['a', ids.dialog, 'open', null],
		];
		await view.post([{ seq: 4, ops }]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([
				['focus', ops[0]],
				['focus', ops[1]],
			]);
		await view.frame.evaluate(
			() =>
				new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))
		);
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		expect(await view.page.evaluate(() => document.activeElement?.id)).toBe('shell-button');
		expect(await open()).toBe(true);
		// Back in the frame, the worker's close runs and says so.
		await view.frame.locator('violet-dialog p').click();
		await view.post([{ seq: 5, ops: [['a', ids.dialog, 'open', null]] }]);
		await expect.poll(open).toBe(false);
		// The event follows the property: in WebKit it can land a moment later.
		await expect.poll(async () => (await last(ids.dialog, 'open-change'))?.open).toBe(false);
	});

	it('P7-A2: the slider draws its value and ticks under the frame’s policy, which refuses inline styles', async () => {
		await view.post([
			{
				seq: 6,
				ops: [
					['p', ids.slider, 'value', '75'],
					['a', ids.slider, 'show-ticks', ''],
					['a', ids.slider, 'step', '9'],
				],
			},
		]);
		const drawn = () =>
			view.frame.evaluate(() => {
				const slider = document.querySelector('violet-slider') as unknown as HTMLElement & {
					percent: string;
				};
				const part = (name: string) => slider.shadowRoot?.querySelector(`.${name}`) as HTMLElement;
				return {
					// The fill's share of the rail, which a refused inline style leaves at the default 50%.
					fill:
						part('fill').getBoundingClientRect().width / part('rail').getBoundingClientRect().width,
					expected: Number.parseFloat(slider.percent) / 100,
					ticks: getComputedStyle(part('ticks')).backgroundImage.startsWith('linear-gradient'),
				};
			});
		await expect.poll(async () => (await drawn()).ticks).toBe(true);
		const { fill, expected } = await drawn();
		expect(expected).toBeCloseTo(0.727, 2);
		expect(fill).toBeCloseTo(expected, 1);
		expect(await refusals(view)).not.toContainEqual(expect.arrayContaining(['value']));
	});

	it('P7-A2: axe finds nothing on the editing elements inside the frame', async () => {
		const require = createRequire(import.meta.url);
		await view.frame.evaluate(await readFile(require.resolve('axe-core/axe.min.js'), 'utf8'));
		// The dialog closed above fades out, still drawn while it does: read the page once it is gone.
		await expect
			.poll(() =>
				view.frame.evaluate(() => {
					const shell = document
						.querySelector('violet-dialog')
						?.shadowRoot?.querySelector('dialog');
					return shell ? getComputedStyle(shell).display : 'missing';
				})
			)
			.toBe('none');
		const violations = await view.frame.evaluate(async () => {
			const result = await (
				window as unknown as {
					axe: {
						run(
							context: Document,
							options: object
						): Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown }> }> }>;
					};
				}
			).axe.run(document, {
				runOnly: {
					type: 'tag',
					values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
				},
			});
			return result.violations.map(({ id, nodes }) => ({
				id,
				targets: nodes.map((node) => node.target),
			}));
		});
		expect(violations).toEqual([]);
	});
});

describe(`P7-A2: limits, rate and resync in ${ENGINE} (4.5, D203, T9)`, () => {
	let view: RendererPage;
	/** The last `seq` posted: each batch read in order is one more (D203), refused or not. */
	let seq = 0;
	const next = () => ++seq;
	beforeAll(async () => {
		view = await openRenderer(browser, origins);
	}, 60_000);
	afterAll(async () => {
		await view?.close();
	});

	it('P7-A2: 64 batches a second are applied and the rest refused with rate until the next second', async () => {
		const before = (await refusals(view)).length;
		const batches = Array.from({ length: 100 }, (_, index) => ({
			seq: next(),
			ops:
				index === 0
					? [
							['t', 1, 'render 1'],
							['i', 0, 1, null],
						]
					: [['t', 1, `render ${index + 1}`]],
		}));
		await view.post(batches, true);
		await expect.poll(async () => (await refusals(view)).length - before).toBe(36);
		const rate = (await refusals(view)).slice(before);
		expect(rate.every(([reason]) => reason === 'rate')).toBe(true);
		expect(rate[0]).toEqual(['rate', { seq: 65 }]);
		expect(await markup(view)).toBe('render 64');
	});

	it('P7-A2: at most 100 operations’ refusals are reported a second; the rest are counted, not sent', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		await view.post(
			[
				{
					seq: next(),
					ops: Array.from({ length: 150 }, (_, index) => ['c', 10_000 + index, 'script']),
				},
			],
			true
		);
		await expect.poll(async () => (await refusals(view)).length - before).toBe(100);
		await new Promise((done) => setTimeout(done, 300));
		expect((await refusals(view)).length - before).toBe(100);
	});

	it('P7-A2: 5,000 live nodes per tree; the next is refused with limit', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		const parts: unknown[] = [];
		// A resync clears the tree: 5,001 creates in six parts.
		const ops = Array.from({ length: 5001 }, (_, index) => ['c', index + 1, 'span']);
		for (let part = 0; part < 6; part += 1)
			parts.push({
				seq: next(),
				ops: ops.slice(part * 1000, part * 1000 + 1000),
				part: part + 1,
				parts: 6,
			});
		await view.post(parts, true);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['limit', ['c', 5001, 'span']]]);
	});

	it('P7-A2: after a 1,000-render burst, a refused batch and a 5,000-node resync, the rendered tree equals the worker’s last (D203)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		const burst = Array.from({ length: 1000 }, (_, index) => ({
			seq: next(),
			ops:
				index === 0
					? [
							['t', 1, 'render 1'],
							['i', 0, 1, null],
						]
					: [['t', 1, `render ${index + 1}`]],
		}));
		// A malformed batch is not read in order, so the resync below still follows the burst.
		await view.post([...burst, { seq: seq + 1, ops: {} }], true);
		// 936 batches over the rate and the malformed one are refused, and each batch's refusal is reported (D203): the
		// worker must learn which batches were not applied, so 4.5's cap of 100 a second counts operations' refusals only.
		await expect
			.poll(async () => (await refusals(view)).length - before, { timeout: 15_000 })
			.toBe(937);
		const text = () => view.frame.evaluate(() => document.querySelector('main')?.textContent);
		expect(await text()).toBe('render 64');
		// The worker's last tree, 5,000 nodes: the render's text, a list, and 2,499 items with a text each, in parts.
		const o = new Ops();
		const last = o.text('render 1000');
		const list = o.el('ul');
		for (let item = 0; item < 2499; item += 1) o.push(['i', list, o.el('li', {}, `${item}`), null]);
		o.push(['i', 0, last, null], ['i', 0, list, null]);
		const ops = o.ops;
		expect(ops.filter((op) => ['c', 't'].includes((op as unknown[])[0] as string))).toHaveLength(
			5000
		);
		const parts = Math.ceil(ops.length / 1000);
		const chunks = Array.from({ length: parts }, (_, part) => ({
			seq: next(),
			ops: ops.slice(part * 1000, part * 1000 + 1000),
			part: part + 1,
			parts,
		}));
		await view.post(chunks, true);
		await expect
			.poll(
				() =>
					view.frame.evaluate(() => ({
						text: document.querySelector('main')?.firstChild?.textContent,
						items: document.querySelectorAll('main > ul > li').length,
						last: document.querySelector('main > ul > li:last-child')?.textContent,
						children: document.querySelector('main')?.childNodes.length,
					})),
				{ timeout: 15_000 }
			)
			.toEqual({ text: 'render 1000', items: 2499, last: '2498', children: 2 });
		expect((await refusals(view)).length - before).toBe(937);
	});

	it('P7-A2: a batch’s refusal is reported after 100 operations’ refusals in the same second (D203)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		// 100 refused operations fill the second's reports; then 64 more batches, the last over the rate.
		const batches = [
			{
				seq: next(),
				ops: Array.from({ length: 100 }, (_, index) => ['c', 20_000 + index, 'script']),
			},
			...Array.from({ length: 64 }, () => ({ seq: next(), ops: [] })),
		];
		await view.post(batches, true);
		await expect
			.poll(async () => (await refusals(view)).slice(before).at(-1))
			.toEqual(['rate', { seq }]);
		expect((await refusals(view)).length - before).toBe(101);
	});

	it('P7-A2: a resync of more than 64 parts is applied whole (D203)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		// 66 parts of one operation each, across two seconds so that no part is over the rate.
		const o = new Ops();
		const list = o.el('ol');
		for (let item = 0; item < 32; item += 1) o.push(['i', list, o.el('li'), null]);
		o.push(['i', 0, list, null]);
		const ops = o.ops;
		expect(ops).toHaveLength(66);
		const parts = ops.map((op, index) => ({
			seq: next(),
			ops: [op],
			part: index + 1,
			parts: ops.length,
		}));
		await view.post(parts.slice(0, 40), true);
		await new Promise((done) => setTimeout(done, 1_100));
		await view.post(parts.slice(40), true);
		await expect
			.poll(
				() =>
					view.frame.evaluate(() => ({
						items: document.querySelectorAll('main > ol > li').length,
						children: document.querySelector('main')?.childNodes.length,
					})),
				{ timeout: 15_000 }
			)
			.toEqual({ items: 32, children: 1 });
		expect((await refusals(view)).slice(before)).toEqual([]);
	});

	it('P7-A2: a resync whose part 2 is over the rate ends there: the next batch does not refuse part 1 (D203)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		const batches: unknown[] = Array.from({ length: 63 }, () => ({ seq: next(), ops: [] }));
		for (const part of [1, 2]) batches.push({ seq: next(), ops: [], part, parts: 2 });
		const refused = ['rate', { seq }];
		await view.post(batches, true);
		await expect.poll(async () => (await refusals(view)).slice(before)).toEqual([refused]);
		await new Promise((done) => setTimeout(done, 1_100));
		// The answer comes on the refusals' port, after any refusal of the same batch.
		const ops = [
			['c', 90_001, 'violet-select'],
			['m', 90, 90_001, 'checkValidity'],
		];
		await view.post([{ seq: next(), ops }]);
		await expect
			.poll(async () => (await view.answers()).some((m) => m[0] === 'mr' && m[1] === 90))
			.toBe(true);
		expect((await refusals(view)).slice(before)).toEqual([refused]);
	});

	it('P7-A2: a resync that ends while the shell has focus attaches no open select, and says so (T13)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		await view.frame.locator('body').click();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(true);
		await view.post([
			{
				seq: next(),
				ops: [
					['c', 1, 'violet-select'],
					['a', 1, 'label', 'Later'],
					['a', 1, 'open', ''],
					['m', 2, 1, 'checkValidity'],
				],
				part: 1,
				parts: 2,
			},
		]);
		await expect
			.poll(async () => (await view.answers()).some((m) => m[0] === 'mr' && m[1] === 2))
			.toBe(true);
		await view.page.locator('#shell-button').focus();
		expect(await view.frame.evaluate(() => document.hasFocus())).toBe(false);
		const before = (await refusals(view)).length;
		await view.post([{ seq: next(), ops: [['i', 0, 1, null]], part: 2, parts: 2 }]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['focus', ['a', 1, 'open', '']]]);
		await view.frame.evaluate(
			() =>
				new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))
		);
		expect(await view.page.evaluate(() => document.activeElement?.id)).toBe('shell-button');
		expect(
			await view.frame.evaluate(() => ({
				attached: document.querySelectorAll('main > violet-select').length,
				open: (document.querySelector('main > violet-select') as unknown as { open: boolean }).open,
			}))
		).toEqual({ attached: 1, open: false });
	});

	it('P7-A2: a resync part is checked as it arrives: a refused operation in part 1 of 2 is reported before part 2 (D203)', async () => {
		await new Promise((done) => setTimeout(done, 1_100));
		const before = (await refusals(view)).length;
		const live = await markup(view);
		await view.post([
			{
				seq: next(),
				ops: [
					['c', 1, 'div'],
					['c', 2, 'script'],
				],
				part: 1,
				parts: 2,
			},
		]);
		await expect
			.poll(async () => (await refusals(view)).slice(before))
			.toEqual([['tag', ['c', 2, 'script']]]);
		// The live tree is untouched until the last part.
		expect(await markup(view)).toBe(live);
	});
});

describe(`P7-A2: time in ${ENGINE} (14.3)`, () => {
	it('P7-A2: a worker view’s first tree is applied within 300 ms of the start message', async () => {
		const o = new Ops();
		const ids = kitForm(o);
		o.push(['m', 1, ids.field, 'checkValidity']);
		const code = `self.onmessage = (event) => { const [tree, app] = event.ports; tree.onmessage = (m) => app.postMessage({ renderer: m.data }); tree.postMessage(${literal(o.batch(1))}); };`;
		const view = await openRenderer(browser, origins, { code });
		try {
			await expect
				.poll(async () => (await view.answers()).length, { timeout: 15_000 })
				.toBeGreaterThan(0);
			const elapsed = await view.page.evaluate(() => {
				const state = window as unknown as {
					startedAt: number;
					loamRenderer: { times: number[] };
				};
				return (state.loamRenderer.times[0] ?? Number.POSITIVE_INFINITY) - state.startedAt;
			});
			expect(await view.answers()).toContainEqual(['mr', 1, expect.any(Boolean)]);
			expect(elapsed).toBeLessThan(300);
		} finally {
			await view.close();
		}
	});
});
