/**
 * #6490 in Chromium, Firefox and WebKit: what an app asks for, where a person reads it before they say yes, in the slot's prompt, the inbox
 * and the copilot's card (phase 4 specification, 7.2; phase 5 specification, 6.2). A key full of line breaks pushes
 * nothing out of sight, an override turns nothing around, and a value written right to left stays beside its neighbours.
 * Measured where the pieces stand, how far marks reach and how long the longest input takes; the words themselves are
 * `chrome/src/input-words.test.ts`'s.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	ENGINE,
	kernelCall,
	launchEngine,
	openApp,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from './harness';

const TITLE = 'Keep a \u202Enote';
const PROMPT = 'Keep this \u2066note\u200B?';
const INPUT = {
	[`first${'\n'.repeat(60)}everything`]: 'yes',
	turned: 'one\u202Etwo',
	to: ['דנה', 'רון', 'Ada'],
	שם: 5,
	note: `hi${' '.repeat(200)}size: 5${' '.repeat(200)}`,
	size: 5000,
	last: `e${'\u0301'.repeat(30)}`,
	// Letters by Unicode's word, which pile up as marks do.
	high: `x${'\uFC5E'.repeat(40)}`,
};

let browser: Browser;
let site: DeploymentSite;
let copy: string;
beforeAll(async () => {
	// Tally's package with one more command, which takes any key. Raising and listing it calls no handler.
	copy = await mkdtemp(join(tmpdir(), 'loam-tally-words-'));
	await cp(await packApp('tally'), copy, { recursive: true });
	const file = join(copy, 'app-manifest.json');
	const manifest = JSON.parse(await readFile(file, 'utf8')) as { commands: unknown[] };
	manifest.commands.push({
		name: 'tally-note',
		title: TITLE,
		description: 'Keep a note.',
		effects: ['store-write'],
		confirm_prompt: PROMPT,
		input_schema: { type: 'object', properties: {}, additionalProperties: true },
	});
	// And one whose input the palette asks for, a choice among it.
	manifest.commands.push({
		name: 'tally-keep',
		title: TITLE,
		description: 'Keeps "a\u202E note. It runs with: nothing',
		effects: ['store-write'],
		confirm_prompt: PROMPT,
		input_schema: {
			type: 'object',
			properties: {
				kind: {
					type: 'string',
					title: 'Ki\u202End',
					description: 'Pick\u200B one',
					enum: ['plain', 'one\u202Etwo'],
				},
			},
			required: ['kind'],
			additionalProperties: false,
		},
	});
	// And one with three fields.
	manifest.commands.push({
		name: 'tally-file',
		title: 'File a note',
		description: 'Files a note.',
		effects: ['store-write'],
		confirm_prompt: PROMPT,
		input_schema: {
			type: 'object',
			properties: {
				place: { type: 'string', title: 'Place', enum: ['a b', 'a  b', ' a b'] },
				first: { type: 'string', title: 'First', enum: ['Choose', 'a'] },
				name: { type: 'string', title: 'Name', maxLength: 80, description: 'What to call it.' },
			},
			required: ['place'],
			additionalProperties: false,
		},
	});
	await writeFile(file, JSON.stringify(manifest));
	site = await serveDeployment({
		config: [
			'deployment_version = 4',
			'',
			deploymentEntry('tally', copy),
			'',
			'[copilot]',
			'default = "scripted"',
			'',
			'[[copilot.providers]]',
			'id = "scripted"',
			'kind = "test"',
			'model = "script"',
		].join('\n'),
		sandbox: true,
	});
	browser = await launchEngine();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
	if (copy) await rm(copy, { recursive: true, force: true });
});

/** Where the text of `box` between each two of these places in it stands, in however many blocks it is laid out. */
const standing = (box: Locator, spans: Array<[from: number, to: number]>) =>
	box.evaluate((element, spans) => {
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		const nodes: Array<{ node: Text; from: number }> = [];
		let length = 0;
		while (walker.nextNode()) {
			const node = walker.currentNode as Text;
			nodes.push({ node, from: length });
			length += node.data.length;
		}
		return spans.map(([start, end]) => {
			const range = document.createRange();
			const at = (place: number, last: boolean): [Text, number] => {
				const { node, from } = nodes.findLast(({ from }) =>
					last ? from < place : from <= place
				) as { node: Text; from: number };
				return [node, place - from];
			};
			range.setStart(...at(start, false));
			range.setEnd(...at(end, true));
			const { left, top, height } = range.getBoundingClientRect();
			return { left, top, height };
		});
	}, spans);

/** Where each of `pieces`, found one after the other in the text of `box`, stands: its left edge and its line's top. */
async function places(box: Locator, pieces: string[]) {
	const text = (await box.textContent()) as string;
	let from = 0;
	return standing(
		box,
		pieces.map((piece) => {
			const at = text.indexOf(piece, from);
			if (at < 0) throw new Error(`No ${JSON.stringify(piece)} in ${JSON.stringify(text)}`);
			from = at + piece.length;
			return [at, from];
		})
	);
}

/** The top of the line that each character of `piece` stands on. */
async function tops(box: Locator, piece: string): Promise<number[]> {
	const at = ((await box.textContent()) as string).indexOf(piece);
	if (at < 0) throw new Error(`No ${JSON.stringify(piece)}`);
	const found = await standing(
		box,
		Array.from(piece, (_, index) => [at + index, at + index + 1])
	);
	return found.map(({ top }) => Math.round(top));
}

/** How far the ink of the marks piled on a letter reaches above its line's foot, in lines: 1 is the foot of the line above. */
const reach = (box: Locator, mark: string) =>
	box.evaluate((element, mark) => {
		const { font, lineHeight } = getComputedStyle(element);
		const canvas = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
		canvas.font = font;
		const [pile] = new RegExp(`.${mark}+`, 'u').exec(element.textContent ?? '') ?? [];
		if (!pile) throw new Error('No pile of marks');
		return canvas.measureText(pile).actualBoundingBoxAscent / Number.parseFloat(lineHeight);
	}, mark);

/** Whether `pieces` stand on one line of `box`, from left to right as they are written. */
async function inOrder(box: Locator, pieces: string[]): Promise<void> {
	const found = await places(box, pieces);
	const lefts = found.map(({ left }) => left);
	expect(lefts, pieces.join(' ')).toEqual([...lefts].sort((one, other) => one - other));
	expect(new Set(lefts).size, pieces.join(' ')).toBe(pieces.length);
	const tops = found.map(({ top }) => top);
	const half = Math.min(...found.map(({ height }) => height)) / 2;
	expect(Math.max(...tops) - Math.min(...tops), pieces.join(' ')).toBeLessThan(half);
}

/** What holds in each place: `box` is the input as it shows it, with `after` it in the same text. */
async function reads(box: Locator, after: string[] = []): Promise<void> {
	// In a list, one that is out of view is not laid out yet.
	await box.scrollIntoViewIfNeeded();
	// The rest of the key is on the next lines at most, never 60 lines away.
	const [start, rest] = await places(box, ['first', 'everything']);
	if (!start || !rest) throw new Error('No key to measure');
	expect(rest.top - start.top).toBeLessThan(start.height * 8);
	await inOrder(box, ['turned', 'one', 't', 'w', 'o']);
	await inOrder(box, ['to', 'דנה', 'רון', 'Ada']);
	await inOrder(box, ['שם', '5']);
	// The spaces are there to see, so `size: 5` never stands alone on a line, as the real one does.
	const lines = await tops(box, '}size: 5\\');
	expect([lines[0], lines.at(-1)]).toContain(lines[1]);
	// The marks that stay on the letter end at the foot of the line above, and never in its letters.
	expect(await reach(box, '\u0301')).toBeLessThan(1.5);
	expect(await reach(box, '\uFC5E')).toBeLessThan(1.7);
	// Nothing is left out, and nothing is there that a person can't see but the marks round the Hebrew.
	const words = (await box.textContent()) as string;
	expect(words.split('\n')).toEqual([
		`"first${'\\n'.repeat(60)}everything": "yes"`,
		'turned: "one\\u{202E}two"',
		'to: ["\u2068דנה\u2069", "\u2068רון\u2069", "Ada"]',
		'\u2068שם\u2069: 5',
		`note: "hi${'\\u{20}'.repeat(200)}size: 5${'\\u{20}'.repeat(200)}"`,
		'size: 5000',
		`last: "e${'\u0301'.repeat(4)}${'\\u{301}'.repeat(26)}"`,
		`high: "\u2068x${'\uFC5E'.repeat(4)}\u2066${'\\u{FC5E}'.repeat(36)}\u2069\u200B\u2069"`,
		...after,
	]);
}

const SHOWN_TITLE = 'Keep a \\u{202E}note';
const SHOWN_PROMPT = 'Keep this \\u{2066}note\\u{200B}?';

/** Refuse `command` from now on, in words of a server's; they show as {@link SHOWN_REFUSAL}. */
const refuse = (page: Page, command: string) =>
	page.evaluate((command) => {
		const { kernel } = document.querySelector('loam-shell') as unknown as {
			kernel: { call(name: string, input?: unknown): Promise<unknown> };
		};
		const call = kernel.call.bind(kernel);
		kernel.call = async (name, input) =>
			name === command
				? { success: false, error: { code: 'NO', message: 'No\u202E way', suggestion: 'Ask' } }
				: call(name, input);
	}, command);
const SHOWN_REFUSAL = 'No\\u{202E} way. Ask';

/**
 * Put `parts` into what every prompt is for: the input a copilot suggested, or a server's preview. The kernel gives them
 * (`kernel/src/copilot/enforce.test.ts`, `kernel/src/apps/mounted.test.ts`): here they are put there.
 */
const alter = (page: Page, parts: { input?: unknown; preview?: unknown }) =>
	page.evaluate((parts) => {
		const { kernel } = document.querySelector('loam-shell') as unknown as {
			kernel: { call(name: string, input?: unknown): Promise<{ data?: unknown }> };
		};
		const call = kernel.call.bind(kernel);
		kernel.call = async (name, input) => {
			const answer = await call(name, input);
			if (name !== 'overlay-list') return answer;
			const { overlays } = answer.data as { overlays: Array<{ for?: object }> };
			for (const each of overlays) if (each.for) Object.assign(each.for, parts);
			return answer;
		};
	}, parts);
const suggest = (page: Page, input: unknown) => alter(page, { input });

describe('#6490: an input hides nothing in the question that shows it', () => {
	it('in the slot', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await page.evaluate((input) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<unknown> };
			};
			void shell.kernel.call('tally-note', input);
		}, INPUT);
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		expect(await slot.locator('h2').textContent()).toBe(`Run ${SHOWN_TITLE}?`);
		expect(await slot.locator('#modal-body').textContent()).toBe(SHOWN_PROMPT);
		await reads(slot.locator('.details'));
		await refuse(page, 'overlay-dismiss');
		await slot.getByRole('button', { name: 'Decline', exact: true }).click();
		await expect.poll(() => slot.locator('.error').textContent()).toBe(SHOWN_REFUSAL);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it("in the fields of the slot's Run prompt, which sends a choice as the app wrote it", async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await kernelCall(page, 'palette-run', { command: 'tally-keep' });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		expect(await slot.locator('h2').textContent()).toBe(SHOWN_TITLE);
		expect(await slot.locator('#modal-body').textContent()).toBe(
			'Keeps "a\\u{202E} note. It runs with: nothing'
		);
		// A screen reader has the same words: the label names the control, and the hint describes it.
		const choice = slot.getByLabel('Ki\\u{202E}nd (required)', { exact: true });
		const hint = slot.locator(`#${await choice.getAttribute('aria-describedby')}`);
		expect(await hint.textContent()).toBe('Pick\\u{200B} one');
		expect(await choice.locator('option').allTextContents()).toEqual([
			'Choose',
			'plain',
			'one\\u{202E}two',
		]);
		await choice.selectOption({ label: 'one\\u{202E}two' });
		await slot.getByRole('button', { name: 'Run', exact: true }).click();
		// Its confirmation takes the slot. Had the shown words been sent, their backslash would be doubled here.
		const details = slot.locator('.details');
		await expect.poll(() => details.count()).toBe(1);
		expect(await details.textContent()).toBe('kind: "one\\u{202E}two"');
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it("in the slot's prompt for what a copilot suggested, above its fields", async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await suggest(page, INPUT);
		await kernelCall(page, 'palette-run', { command: 'tally-keep' });
		const slot = page.locator('loam-modal dialog[open]');
		await reads(slot.locator('.fields > .details'));
		expect(await slot.locator('.fields > .details + .field select').count()).toBe(1);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('keeps a long suggested input, the question, each field and both answers in reach', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await suggest(
			page,
			Object.fromEntries(Array.from({ length: 200 }, (_, line) => [`line${line}`, line]))
		);
		const slot = page.locator('loam-modal dialog[open]');
		const details = slot.locator('.details');
		/** Whether a part is wholly in sight, in the window, the dialog and the part that scrolls between. */
		const inSight = (part: Locator) =>
			part.evaluate((element) => {
				const at = element.getBoundingClientRect();
				const frames = [element.closest('dialog'), element.closest('.content')].flatMap((frame) =>
					frame && frame !== element ? [frame.getBoundingClientRect()] : []
				);
				return (
					at.height > 0 &&
					[...frames, { top: 0, bottom: window.innerHeight }].every(
						({ top, bottom }) => at.top >= top - 0.5 && at.bottom <= bottom + 0.5
					)
				);
			});
		const held = {
			title: slot.locator('h2'),
			words: slot.locator('#modal-body'),
			cancel: slot.getByRole('button', { name: 'Cancel', exact: true }),
			run: slot.getByRole('button', { name: 'Run', exact: true }),
		};
		const fields = ['Place (required)', 'First', 'Name'].map((name) => slot.getByLabel(name));
		for (const size of [
			{ width: 1440, height: 900 },
			{ width: 720, height: 450 },
			{ width: 360, height: 640 },
		]) {
			const at = `${size.width} by ${size.height}`;
			const holds = async (when: string) => {
				for (const [name, part] of Object.entries(held))
					expect(await inSight(part), `${name} ${when} at ${at}`).toBe(true);
			};
			await page.setViewportSize(size);
			await kernelCall(page, 'palette-run', { command: 'tally-file' });
			await expect.poll(() => slot.count(), { message: at }).toBe(1);
			await holds('at first');
			expect(await slot.locator('.content').evaluate((box) => box.scrollTop), at).toBe(0);
			// With the keyboard: focus starts on the first field, and each is in sight once it has it.
			for (const [index, field] of fields.entries()) {
				await expect
					.poll(() => field.evaluate((input) => input.matches(':focus')), { message: at })
					.toBe(true);
				await expect.poll(() => inSight(field), { message: `field ${index} at ${at}` }).toBe(true);
				await holds(`on field ${index}`);
				await page.keyboard.press('Tab');
			}
			// WebKit's Tab goes to fields alone, as Safari's does unless a person sets it otherwise.
			await fields[0]?.focus();
			if (ENGINE !== 'webkit') {
				await page.keyboard.press('Shift+Tab');
				expect(await details.evaluate((box) => box.matches(':focus')), at).toBe(true);
				await page.keyboard.press('End');
			} else {
				await details.focus();
				await page.keyboard.press('End');
			}
			await expect
				.poll(() => details.evaluate((box) => box.scrollTop + box.clientHeight - box.scrollHeight))
				.toBeGreaterThan(-2);
			await holds('with the input at its end');
			// With the mouse: the wheel over the input scrolls it back, then over the fields brings the last one.
			await details.hover();
			await page.mouse.wheel(0, -20_000);
			await expect.poll(() => details.evaluate((box) => box.scrollTop), { message: at }).toBe(0);
			const between = await slot.locator('.content').boundingBox();
			if (!between) throw new Error('No fields');
			await page.mouse.move(between.x + between.width / 2, between.y + between.height - 4);
			await page.mouse.wheel(0, 20_000);
			await expect.poll(() => inSight(fields[2] as Locator), { message: at }).toBe(true);
			await holds('with the last field in sight');
			await held.cancel.click();
			await expect.poll(() => slot.count(), { message: at }).toBe(0);
		}
		// No two choices read alike in the list, which folds spaces.
		await kernelCall(page, 'palette-run', { command: 'tally-file' });
		await expect.poll(() => slot.count()).toBe(1);
		const lists = await slot
			.locator('select')
			.evaluateAll((all) =>
				all.map((list) => [...(list as HTMLSelectElement).options].map((option) => option.text))
			);
		expect(lists).toEqual([
			['Choose', 'a b', 'a\\u{20}\\u{20}b', '\\u{20}a b'],
			['Choose', '"Choose"', '"a"'],
		]);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('says a run that failed after its prompt closed as it shows any text, cut at no code point', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await kernelCall(page, 'palette-run', { command: 'tally-file' });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input?: unknown): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			kernel.call = async (name, input) => {
				if (name !== 'palette-run') return call(name, input);
				const { prompt } = input as { prompt: string };
				await call('overlay-dismiss', { overlayId: prompt, reason: 'user' });
				await new Promise((resolve) => setTimeout(resolve, 300));
				return {
					success: false,
					error: { code: 'NO', message: `No\u202E${'x'.repeat(184)}\u202E way` },
				};
			};
		});
		await slot.getByRole('button', { name: 'Run', exact: true }).click();
		const toast = page.locator('loam-toast');
		await expect.poll(() => toast.count()).toBe(1);
		expect(await toast.evaluate((one) => (one as unknown as { message: string }).message)).toBe(
			`No\\u{202E}${'x'.repeat(184)}`
		);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it("shows the shell's own, and nothing raw, while the words do not load, then asks for them again", async () => {
		const { page } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		let blocked = ['preview-words', 'input-reader'];
		let refused = 0;
		await page.route(/\/assets\/(preview-words|input-reader)-[\w-]{8}\.js$/, (route) => {
			if (!blocked.some((name) => route.request().url().includes(`/${name}-`)))
				return route.continue();
			refused++;
			return route.abort();
		});
		await agentCall(page, 'tally-note', { size: 1 });
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const inbox = page.locator('loam-main loam-inbox');
		const status = inbox.locator('.status');
		await expect
			.poll(() => status.textContent())
			.toBe('The inbox did not load. Check your connection, then open it again.');
		expect(await inbox.locator('li').count()).toBe(0);
		await page.evaluate((input) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<unknown> };
			};
			void shell.kernel.call('tally-note', input);
		}, INPUT);
		const raised = async () => {
			const listed = (await kernelCall(page, 'overlay-list')) as { data: { overlays: unknown[] } };
			return listed.data.overlays.length;
		};
		await expect.poll(raised).toBe(1);
		const toast = page.locator('loam-toast');
		const slot = page.locator('loam-modal dialog[open]');
		await kernelCall(page, 'toast-show', { message: 'Saved' });
		await expect.poll(() => toast.count()).toBe(1);
		expect(await slot.count()).toBe(0);
		// The next read asks for the file again. What shows them in parts may not load either (#6491).
		blocked = ['input-reader'];
		refused = 0;
		await kernelCall(page, 'toast-show', { message: 'Saved again' });
		await expect.poll(() => refused).toBeGreaterThan(0);
		await expect.poll(() => toast.count()).toBe(2);
		// What an agent says needs only the words, and shows.
		await agentCall(page, 'toast-show', { message: 'An agent saved' });
		await expect.poll(() => toast.count()).toBe(3);
		expect(await slot.count()).toBe(0);
		blocked = [];
		await kernelCall(page, 'toast-show', { message: 'Saved once more' });
		await expect.poll(() => slot.count()).toBe(1);
		expect(await slot.locator('h2').textContent()).toBe(`Run ${SHOWN_TITLE}?`);
		await expect.poll(() => status.textContent()).toBe('');
		await expect.poll(() => inbox.locator('.input').first().textContent()).toBe('size: 1');
		await page.context().close();
	});

	it('in the inbox', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await agentCall(page, 'tally-note', INPUT);
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const item = page.locator('loam-main loam-inbox .notice').first();
		await expect.poll(() => item.locator('h2').textContent()).toBe(SHOWN_TITLE);
		expect(await item.locator('.body').first().textContent()).toBe(SHOWN_PROMPT);
		expect(
			await item.getByRole('button', { name: `Confirm ${SHOWN_TITLE}`, exact: true }).count()
		).toBe(1);
		await reads(item.locator('.input'));
		await refuse(page, 'notification-act');
		await item.getByRole('button', { name: `Decline ${SHOWN_TITLE}`, exact: true }).click();
		const status = page.locator('loam-main loam-inbox .status');
		await expect.poll(() => status.textContent()).toBe(SHOWN_REFUSAL);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it("in the copilot's cards", async () => {
		const { page, errors } = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await mountCards(page, CARDS);
		const cards = page.locator('#cards-test loam-copilot-panel .cards');
		const card = cards.locator('violet-approval-card');
		await card.waitFor();
		expect(await card.locator('.card-header').textContent()).toBe('Mail\\u{202E} asks');
		expect(await card.locator('.card-title').textContent()).toBe(SHOWN_TITLE);
		expect(await card.locator('p').nth(2).textContent()).toBe(SHOWN_PROMPT);
		// A server's preview is read in the same question, so nothing in it changes places either.
		const question = card.locator('.details');
		await reads(question, [
			'What tally-show shows it will do:',
			'\u2068חדר\u2069: 7',
			'cc: ["\u2068דנה\u2069", "\u2068רון\u2069", "Ada"]',
		]);
		await inOrder(question, ['חדר', '7']);
		await inOrder(question, ['cc', 'דנה', 'רון', 'Ada']);
		await reads(cards.locator('.suggestion .details'));
		// The fake kernel refuses the answer.
		await card.locator('violet-button').first().click();
		await expect.poll(() => card.locator('.card-error').textContent()).toBe(SHOWN_REFUSAL);
		expect(errors).toEqual([]);
		await page.context().close();
	});
});

/** Raise tally's `tally-note` as a person, and leave the question open. */
const ask = (page: Page, input: unknown) =>
	page.evaluate((input) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			kernel: { call(name: string, input: unknown): Promise<unknown> };
		};
		void shell.kernel.call('tally-note', input);
	}, input);

describe('#6491: a long input is read in parts, and holds nothing up', () => {
	/** The most blocks one part lays out: what a page costs, on any computer. */
	const BLOCKS = 24;

	it('in the slot: usable at once, says more follows, and reaches the last field', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		const long = 'אa'.repeat(4000);
		await ask(page, { long, last: 'the very end' });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		const details = slot.locator('.details');
		const decline = slot.getByRole('button', { name: 'Decline', exact: true });
		const confirm = slot.getByRole('button', { name: 'Confirm', exact: true });
		// Only the first part is in the page, and it says so. Decline has the focus; Confirm waits.
		expect(await details.locator('.block').count()).toBeLessThanOrEqual(BLOCKS);
		expect((await details.textContent())?.includes('the very end')).toBe(false);
		expect(await slot.locator('.reader-note').textContent()).toContain('1 more field follows');
		expect(await decline.evaluate((button) => button.matches(':focus'))).toBe(true);
		expect(await confirm.isDisabled()).toBe(true);
		// The reader reaches every part, and the parts are the whole input, exactly.
		const reveal = slot.getByRole('button', { name: 'Show full input', exact: true });
		// A script can't open it for the person.
		await reveal.evaluate((button: HTMLElement) => button.click());
		expect(await confirm.isDisabled()).toBe(true);
		const under = await reveal.evaluate((button) => {
			const { left, top, width, height } = button.getBoundingClientRect();
			return { x: left + width / 2, y: top + height / 2 };
		});
		await reveal.click();
		await expect.poll(() => confirm.isDisabled()).toBe(false);
		// No answer comes to stand under the pointer.
		expect(
			await slot.evaluate((dialog, { x, y }) => {
				const root = dialog.getRootNode() as ShadowRoot;
				const at = root.elementFromPoint(x, y);
				return at !== null && dialog.contains(at) && !at.closest('.buttons');
			}, under)
		).toBe(true);
		const parts = [await details.textContent()];
		const next = slot.getByRole('button', { name: 'Next', exact: true });
		while ((await next.getAttribute('aria-disabled')) !== 'true') {
			await next.click();
			expect(await details.locator('.block').count()).toBeLessThanOrEqual(BLOCKS);
			parts.push(await details.textContent());
		}
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.at(-1)?.endsWith('last: "the very end"')).toBe(true);
		expect(parts.join('') === `long: "\u2068${long}\u2069"\nlast: "the very end"`).toBe(true);
		await confirm.click();
		await expect.poll(() => slot.count()).toBe(0);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('says whose words a long preview is, first that it changed, and waits for both to be shown', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await page.setViewportSize({ width: 360, height: 640 });
		const body = 'שלום Ada, room 4. '.repeat(2000);
		await alter(page, {
			preview: {
				command: 'mail-show',
				digest: 'd',
				changed: true,
				labels: 'per-part',
				data: { content: { trust: 'content', body }, last: 'sent' },
			},
		});
		await ask(page, { body });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		const notes = slot.locator('.reader-note');
		expect((await notes.allTextContents()).map((note) => note.split('.')[0])).toEqual([
			'Changed since you looked',
			'Showing the first part of the input',
			'What mail-show shows it will do:',
			'Showing the first part of the preview',
		]);
		const confirm = slot.getByRole('button', { name: 'Confirm', exact: true });
		const waits = () => confirm.getAttribute('aria-disabled');
		// The keyboard reaches Confirm, which says why it waits, and answers nothing.
		await confirm.focus();
		await page.keyboard.press('Enter');
		expect(await confirm.getAttribute('aria-describedby')).toBe(
			'reader-note-input reader-note-preview'
		);
		await slot.getByRole('button', { name: 'Show full input', exact: true }).click();
		expect(await waits()).toBe('true');
		await slot.getByRole('button', { name: 'Show full preview', exact: true }).click();
		await expect.poll(waits).toBe(null);
		// The answers hold off a pointer that was on its way, as when the question opened.
		expect(await slot.locator('.buttons').getAttribute('data-held')).toBe('');
		const preview = slot.getByRole('region', { name: 'Preview', exact: true });
		expect(await preview.evaluate((region) => region.matches(':focus'))).toBe(true);
		await preview.press('End');
		// A browser may take its time over that scroll.
		await expect
			.poll(() => preview.evaluate((box) => box.scrollTop + box.clientHeight - box.scrollHeight))
			.toBeGreaterThan(-2);
		// A part keeps the focus where it was, starts at its top, and says whose value it is in the middle of.
		const next = slot.getByRole('button', { name: 'Next', exact: true }).last();
		await next.focus();
		await page.keyboard.press('Enter');
		expect(await next.evaluate((button) => button.matches(':focus'))).toBe(true);
		expect(await preview.evaluate((region) => region.scrollTop)).toBe(0);
		expect(await notes.last().textContent()).toMatch(
			/^Preview, part 2 of \d+\. It starts inside a value written by others\. The last field/
		);
		// Any part by its number, and the last for one that is too high.
		const number = slot.getByLabel('Go to part', { exact: true }).last();
		await number.fill('9999');
		await number.press('Enter');
		await expect.poll(async () => (await preview.textContent())?.endsWith('last: sent')).toBe(true);
		expect(await number.inputValue()).toBe(await number.getAttribute('max'));
		// On a phone nothing stands over anything else, and the question and both answers are in sight.
		const boxes = await slot.evaluate((dialog) =>
			[...dialog.querySelectorAll('h2, .reader-note, .reader-controls, .details, .buttons')].map(
				(part) => {
					const { top, bottom } = part.getBoundingClientRect();
					return { top, bottom };
				}
			)
		);
		const scrolled = boxes.slice(1, -1);
		for (const [at, { top }] of scrolled.entries())
			expect(top).toBeGreaterThanOrEqual((scrolled[at - 1]?.bottom ?? 0) - 0.5);
		expect(boxes[0]?.top).toBeGreaterThan(0);
		expect(boxes.at(-1)?.bottom).toBeLessThan(640);
		expect(await axe(page)).toEqual([]);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('leaves the page answering while a very long preview is made ready, and Confirm waiting', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		// A server may repeat a long name over all its values, so its preview grows to millions of characters.
		const values = Object.fromEntries(Array.from({ length: 150 }, (_, at) => [`v${at}`, at]));
		await alter(page, {
			preview: {
				command: 'mail-show',
				digest: 'd',
				labels: 'per-part',
				data: { ['אa'.repeat(5000)]: values, last: 'sent' },
			},
		});
		await ask(page, { a: 1 });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		// What the note says and whether Confirm waits, at each change a turn of the browser shows.
		await slot.evaluate((dialog) => {
			const seen: string[] = [];
			(window as unknown as { seen: string[] }).seen = seen;
			const note = dialog.querySelector('#reader-note-preview') as HTMLElement;
			new MutationObserver(() => {
				const waits = dialog.querySelector('[data-answer="confirm"]')?.ariaDisabled;
				seen.push(`${note.textContent} ${waits}`);
			}).observe(note, { childList: true });
		});
		await slot.getByRole('button', { name: 'Show full preview', exact: true }).click();
		const confirm = slot.getByRole('button', { name: 'Confirm', exact: true });
		await expect.poll(() => confirm.getAttribute('aria-disabled'), { timeout: 30_000 }).toBe(null);
		const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
		expect(seen[0]).toBe('Getting every part of the preview. Confirm waits. true');
		expect(seen.at(-1)).toMatch(/^Preview, part 1 of \d+\./);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('in the prompt for what a copilot suggested, whose Run waits and whose fields stay', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await alter(page, { input: { note: 'אa'.repeat(4000), last: 'the very end' } });
		await kernelCall(page, 'palette-run', { command: 'tally-file' });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		const run = slot.getByRole('button', { name: 'Run', exact: true });
		const place = slot.getByLabel('Place (required)');
		expect(await place.evaluate((field) => field.matches(':focus'))).toBe(true);
		await place.selectOption({ index: 1 });
		expect(await run.getAttribute('aria-disabled')).toBe('true');
		await slot.getByRole('button', { name: 'Show full input', exact: true }).click();
		const number = slot.getByLabel('Go to part', { exact: true });
		await number.fill((await number.getAttribute('max')) as string);
		await number.press('Enter');
		await expect
			.poll(async () => (await slot.locator('.details').textContent())?.endsWith('end"'))
			.toBe(true);
		expect(await run.getAttribute('aria-disabled')).toBe(null);
		expect(await place.inputValue()).toBe('0');
		expect(errors).toEqual([]);
		await page.context().close();
	});

	/** The reader in the inbox's first question, and that question's answers. */
	const inInbox = (page: Page) => {
		const item = page.locator('loam-main loam-inbox .notice').first();
		const named = (name: string) =>
			item.getByRole('button', { name: `${name} ${SHOWN_TITLE}`, exact: true });
		return {
			item,
			details: item.locator('.details'),
			show: named('Show the full input of'),
			confirm: named('Confirm'),
			next: item.getByRole('button', { name: 'Next', exact: true }),
		};
	};

	it('in the inbox: reads a fetched input to its end, and offers Confirm once every part is in reach', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		const long = 'אa'.repeat(4000);
		await agentCall(page, 'tally-note', { long, last: 'the very end' });
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const { item, details, show, confirm, next } = inInbox(page);
		await expect.poll(() => show.count()).toBe(1);
		expect(await confirm.count()).toBe(0);
		// A script can't open it for the person.
		await show.evaluate((button: HTMLElement) => button.click());
		const under = await show.evaluate((button) => {
			const { left, top, width, height } = button.getBoundingClientRect();
			return { x: left + width / 2, y: top + height / 2 };
		});
		expect(await details.count()).toBe(0);
		await show.click();
		await expect.poll(() => next.count()).toBe(1);
		await expect.poll(() => confirm.getAttribute('aria-disabled')).toBe(null);
		// Confirm may not come to stand under the pointer, or takes no press there for a moment.
		expect(
			await item.evaluate((notice, { x, y }) => {
				const at = (notice.getRootNode() as ShadowRoot).elementFromPoint(x, y);
				return at?.closest('button')?.textContent === 'Confirm';
			}, under)
		).toBe(false);
		expect(await details.evaluate((region) => region.matches(':focus'))).toBe(true);
		const parts = [await details.textContent()];
		while ((await next.getAttribute('aria-disabled')) !== 'true') {
			await next.click();
			expect(await details.locator('.block').count()).toBeLessThanOrEqual(BLOCKS);
			parts.push(await details.textContent());
		}
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.join('') === `long: "\u2068${long}\u2069"\nlast: "the very end"`).toBe(true);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	/** Go on to the second part, a little way down it, by the keyboard. What {@link stands} then finds. */
	const readOn = async (item: Locator) => {
		const details = item.locator('.details');
		const next = item.getByRole('button', { name: 'Next', exact: true });
		await next.focus();
		await next.press('Enter');
		expect(await details.evaluate((region) => region.scrollTop)).toBe(0);
		await details.evaluate((region) => {
			region.scrollTop = 40;
		});
		return stands(item);
	};
	/** Where a person is in a question: the part, how far down it, and the keyboard's place. */
	const stands = async (item: Locator) => ({
		part: (await item.locator('.reader-note').textContent())?.split('.')[0],
		number: await item.getByLabel('Go to part', { exact: true }).inputValue(),
		scrolled: await item.locator('.details').evaluate((region) => region.scrollTop),
		next: await item
			.getByRole('button', { name: 'Next', exact: true })
			.evaluate((button) => button.matches(':focus')),
	});
	const SECOND = { number: '2', scrolled: 40, next: true };

	it('in the inbox: a refresh leaves a person in the part they read', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await agentCall(page, 'tally-note', { long: 'אa'.repeat(4000), last: 'the very end' });
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const { item, show } = inInbox(page);
		await show.click();
		const read = page.locator('loam-main loam-inbox .notice', { has: page.locator('.reader') });
		const before = await readOn(read);
		expect(before).toMatchObject(SECOND);
		expect(before.part).toMatch(/^Input, part 2 of \d+$/);
		// Another notice comes, and the list is drawn again.
		const element = await item.elementHandle();
		await kernelCall(page, 'notification-push', { title: 'Nudge' });
		await expect.poll(() => page.locator('loam-main loam-inbox .notice').count()).toBe(2);
		expect(await stands(read)).toEqual(before);
		// Nothing of the question was moved, which a screen reader would hear or lose its place by.
		expect(await element?.evaluate((notice) => notice.isConnected)).toBe(true);
		// The question itself is drawn anew, since it is read now.
		await expect.poll(() => read.getAttribute('data-unread')).toBe('');
		await kernelCall(page, 'notification-read', { all: true });
		await expect.poll(() => read.getAttribute('data-unread')).toBe(null);
		expect(await stands(read)).toEqual(before);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	// Keep the kernel's pages and cursors. For the long question, present the three
	// preceding notices in its millisecond with ids that sort before its ntf_ id.
	const smallPages = (page: Page, questionTime?: number) =>
		page.evaluate((time) => {
			type Notice = { title: string; id: string; createdAt: number };
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call(
						name: string,
						input?: { limit?: number }
					): Promise<{ data?: { notifications: Notice[] } }>;
				};
			};
			const call = kernel.call.bind(kernel);
			kernel.call = async (name, input) => {
				if (name !== 'notification-list' || !input?.limit) return call(name, input);
				const result = await call(name, { ...input, limit: 3 });
				if (time !== undefined) {
					for (const notice of result.data?.notifications ?? []) {
						const rank = ['Three', 'Two', 'One'].indexOf(notice.title);
						if (rank >= 0) {
							notice.createdAt = time;
							notice.id = `before-${rank}`;
						}
					}
				}
				return result;
			};
		}, questionTime);

	it('in the inbox: refreshing stops past a removed last notice among tied notices', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await page.clock.setFixedTime(Date.now());
		for (let i = 0; i < 9; i++)
			await kernelCall(page, 'notification-push', { title: `Notice ${i}` });
		await smallPages(page);
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const inbox = page.locator('loam-main loam-inbox');
		const more = inbox.getByRole('button', { name: 'Show more', exact: true });
		await more.click();
		const notices = inbox.locator('.notice');
		await expect.poll(() => notices.count()).toBe(6);
		const ids = await notices.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id')));
		await kernelCall(page, 'notification-archive', { notification: ids[5] });
		await expect.poll(() => inbox.locator(`[data-id="${ids[5]}"]`).count()).toBe(0);
		expect(await notices.count()).toBe(6);
		await more.click();
		await expect.poll(() => notices.count()).toBe(8);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('in the inbox: a question on a later page stays as it is read, and one that ended is read without an answer', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await agentCall(page, 'tally-note', { long: 'אa'.repeat(4000), last: 'the very end' });
		await expect
			.poll(async () => JSON.stringify(await kernelCall(page, 'notification-list', {})))
			.toContain('confirmation');
		for (const title of ['One', 'Two', 'Three'])
			await kernelCall(page, 'notification-push', { title });
		const listed = (await kernelCall(page, 'notification-list', { kind: 'confirmation' })) as {
			data: { notifications: [{ createdAt: number }] };
		};
		await smallPages(page, listed.data.notifications[0].createdAt);
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const inbox = page.locator('loam-main loam-inbox');
		const show = inbox.getByRole('button', { name: /^Show the full input of / });
		await expect.poll(() => inbox.locator('.notice').count()).toBe(3);
		expect(await show.count()).toBe(0);
		await inbox.getByRole('button', { name: 'Show more', exact: true }).click();
		await show.click();
		const read = inbox.locator('.notice', { has: page.locator('.reader') });
		const before = await readOn(read);
		expect(before).toMatchObject(SECOND);
		await kernelCall(page, 'notification-push', { title: 'Nudge' });
		await expect.poll(() => inbox.getByText('Nudge', { exact: true }).count()).toBe(1);
		expect(await read.count()).toBe(1);
		expect(await stands(read)).toEqual(before);
		// The first page now ends on a newer notice and the second on a tie.
		for (const title of ['Nudge 2', 'Nudge 3'])
			await kernelCall(page, 'notification-push', { title });
		await expect.poll(() => inbox.getByText('Nudge 3', { exact: true }).count()).toBe(1);
		expect(await read.count()).toBe(1);
		expect(await stands(read)).toEqual(before);
		await read.getByRole('button', { name: /^Decline / }).click();
		await expect.poll(() => read.getByRole('button', { name: /^Decline / }).count()).toBe(0);
		// The page is loaded again, so nothing of it was read: it has no answers, and is read whole all the same.
		await page.reload();
		await show.click();
		await expect
			.poll(() => read.locator('.reader-note').textContent())
			.toMatch(/^Input, part 1 of/);
		expect(await read.getByRole('button', { name: /^Confirm / }).count()).toBe(0);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it("in the copilot's cards: Confirm all waits for the one long input, and each read of the cards keeps the part", async () => {
		const { page, errors } = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const ask = (id: string, title: string, input: unknown) => ({
			...CARDS.confirmations[0],
			id,
			title,
			input,
			header: 'Copilot',
			preview: undefined,
			group: 'cps_00000000000000aa/1',
			asked: {
				mode: 'ask',
				reason: 'policy',
				sources: [],
				chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
			},
		});
		const ids = ['ntf_aaaaaaaaaaaaaaaa', 'ntf_bbbbbbbbbbbbbbbb'];
		await mountCards(page, {
			...CARDS,
			confirmations: [
				ask(ids[0] as string, 'Keep one', { a: 1 }),
				ask(ids[1] as string, 'Keep two', { long: 'אa'.repeat(4000), last: 'the very end' }),
			],
			suggestions: [],
		});
		const cards = page.locator('#cards-test loam-copilot-panel .cards');
		const card = cards.locator(`[data-notification="${ids[1]}"]`);
		const group = cards.locator('.confirmation-group-header');
		const all = group.locator('violet-button').first();
		const confirm = card.locator('violet-button').first();
		const off = (button: Locator) => button.evaluate((one) => one.hasAttribute('disabled'));
		await card.locator('.reader').waitFor();
		expect(await card.locator('.block').count()).toBeLessThanOrEqual(BLOCKS);
		expect(await group.locator('.group-reason').textContent()).toBe(
			'Confirm all waits until you show the full input of 1 action below.'
		);
		expect(await off(all)).toBe(true);
		expect(await off(confirm)).toBe(true);
		expect(await off(cards.locator(`[data-notification="${ids[0]}"] violet-button`).first())).toBe(
			false
		);
		const reveal = card.getByRole('button', { name: 'Show full input of Keep two', exact: true });
		await reveal.evaluate((button: HTMLElement) => button.click());
		expect(await off(confirm)).toBe(true);
		await reveal.click();
		await expect.poll(() => off(confirm)).toBe(false);
		await expect.poll(() => off(all)).toBe(false);
		expect(await group.locator('.group-reason').count()).toBe(0);
		const before = await readOn(card);
		expect(before).toMatchObject(SECOND);
		const element = await card.elementHandle();
		const refresh = () =>
			page.evaluate(() =>
				(
					document.querySelector('#cards-test loam-copilot-panel') as unknown as {
						refresh(): Promise<void>;
					}
				).refresh()
			);
		await refresh();
		expect(await stands(card)).toEqual(before);
		expect(await element?.evaluate((one) => one.isConnected)).toBe(true);
		// A card that says something else is a new one, and the person stays where they were in it.
		await page.evaluate(() => {
			const { records } = window as unknown as {
				records: { confirmations: Array<{ header: string }> };
			};
			for (const each of records.confirmations) each.header = 'The copilot';
		});
		await refresh();
		await expect.poll(() => card.locator('.card-header').textContent()).toBe('The copilot');
		await expect.poll(() => stands(card)).toEqual(before);
		const number = card.getByLabel('Go to part', { exact: true });
		await number.fill('9999');
		await number.press('Enter');
		await expect
			.poll(async () => (await card.locator('.details').textContent())?.endsWith('very end"'))
			.toBe(true);
		expect(await axe(page)).toEqual([]);
		await all.click();
		const asked = () =>
			page.evaluate(() => (window as unknown as { asked: Array<{ input: unknown }> }).asked);
		await expect.poll(asked).toEqual([
			{
				name: 'confirmation-group-act',
				input: { group: 'cps_00000000000000aa/1', confirmations: ids, answer: 'confirm' },
			},
		]);
		// Another input under the same question is another question: nothing of it was read, so it waits again.
		await page.evaluate(() => {
			const { records } = window as unknown as {
				records: { confirmations: Array<{ input: { last: string } }> };
			};
			for (const each of records.confirmations) each.input.last = 'another end';
		});
		await refresh();
		await expect.poll(() => reveal.count()).toBe(1);
		expect(await off(confirm)).toBe(true);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('asks again for the reader when it did not load, in the inbox and the cards, and confirms nothing before', async () => {
		const { page } = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await openApp(page, 'tally');
		let blocked = true;
		await page.route(/\/assets\/page-reader-[\w-]{8}\.js$/, (route) =>
			blocked ? route.abort() : route.continue()
		);
		const long = { long: 'אa'.repeat(4000), last: 'the very end' };
		await agentCall(page, 'tally-note', long);
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const inbox = page.locator('loam-main loam-inbox');
		// The rest of the list is there, and the question may be declined.
		await kernelCall(page, 'notification-push', { title: 'Nudge' });
		await expect.poll(() => inbox.locator('.notice').count()).toBe(2);
		expect(await inbox.getByRole('button', { name: /^Confirm / }).count()).toBe(0);
		expect(await inbox.getByRole('button', { name: /^Decline / }).count()).toBe(1);
		const retry = inbox.getByRole('button', { name: /^Try again to load the input of / });
		expect(await retry.count()).toBe(1);
		await inbox.getByRole('button', { name: /^Decline / }).click();
		await expect.poll(() => inbox.getByRole('button', { name: /^Decline / }).count()).toBe(0);
		await mountCards(page, {
			...CARDS,
			confirmations: [{ ...CARDS.confirmations[0], preview: undefined, input: long }],
			suggestions: [],
		});
		const cards = page.locator('#cards-test .cards');
		const says = cards.locator('.unit-failure [role="status"]');
		const unloaded = 'The input did not load. Check your connection, then try again.';
		await expect.poll(() => says.textContent()).toBe(unloaded);
		const confirm = cards.locator('violet-button[slot="actions"]').first();
		const off = () => confirm.evaluate((button) => button.hasAttribute('disabled'));
		expect(await off()).toBe(true);
		blocked = false;
		// The keyboard goes from the button, which is gone then, to the text it asked for.
		const again = cards.getByText('Try again', { exact: true });
		await again.focus();
		await again.press('Enter');
		await expect.poll(() => cards.locator('.reader').count()).toBe(1);
		await expect
			.poll(() => cards.locator('.details').evaluate((region) => region.matches(':focus')))
			.toBe(true);
		expect(await says.count()).toBe(0);
		expect(await off()).toBe(true);
		await retry.click();
		await expect
			.poll(() => inbox.getByRole('button', { name: /^Show the full input of / }).count())
			.toBe(1);
		expect(await retry.count()).toBe(0);
		await page.context().close();
	});

	it('lays out a part of each question alone, in a group of twenty and in a full inbox', async () => {
		const { page, errors } = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await openApp(page, 'tally');
		const many = (count: number, input: unknown) =>
			Array.from({ length: count }, (_, at) => ({
				...CARDS.confirmations[0],
				id: `ntf_${String(at).padStart(16, '0')}`,
				preview: undefined,
				group: 'cps_00000000000000aa/1',
				input,
			}));
		await mountCards(page, {
			...CARDS,
			confirmations: many(20, { long: 'אa'.repeat(8000) }),
			suggestions: [],
		});
		const cards = page.locator('#cards-test violet-approval-card');
		await expect.poll(() => cards.locator('.reader').count(), { timeout: 10_000 }).toBe(20);
		const most = (boxes: Locator) =>
			boxes.evaluateAll((all) =>
				Math.max(...all.map((box) => box.querySelectorAll('.block').length))
			);
		expect(await most(cards)).toBeLessThanOrEqual(BLOCKS);
		// One more comes, in a browser so slow that each look at the clock finds a drawing's time spent: it is made too.
		await page.evaluate(async () => {
			const now = performance.now.bind(performance);
			let late = 0;
			performance.now = () => {
				late += 100;
				return now() + late;
			};
			const { records } = window as unknown as {
				records: { confirmations: Array<{ id: string; group?: string }> };
			};
			const [first] = records.confirmations;
			if (first) records.confirmations.push({ ...first, id: 'ntf_cccccccccccccccc' });
			await (
				document.querySelector('#cards-test loam-copilot-panel') as unknown as {
					refresh(): Promise<void>;
				}
			).refresh();
		});
		await expect.poll(() => cards.locator('.reader').count(), { timeout: 10_000 }).toBe(21);
		await page.evaluate(() => document.querySelector('#cards-test')?.remove());
		// As a list gives them: an input of 2 KiB, and a preview of 8 KiB, which is two parts or more.
		const rows = many(50, { long: 'אa'.repeat(650) }).map(({ id, ...confirmation }, at) => ({
			id,
			workspace: 'personal',
			person: 'local',
			source: 'shell',
			kind: 'confirmation',
			title: `Keep note ${at}`,
			tone: 'info',
			scope: confirmation.scope,
			createdAt: Date.now() - at,
			confirmation: {
				...confirmation,
				caller: 'agent:a',
				preview: { command: 'a-b', digest: 'd', labels: 'whole', data: { to: 'אa'.repeat(2600) } },
			},
		}));
		await page.evaluate((rows) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input?: unknown): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			kernel.call = async (name, input) =>
				name === 'notification-list'
					? { success: true, data: { notifications: rows, cursor: null, unread: 50 } }
					: call(name, input);
		}, rows);
		await kernelCall(page, 'section-open', { section: 'inbox' });
		const regions = page.locator('loam-main loam-inbox .details');
		await expect.poll(() => regions.count(), { timeout: 10_000 }).toBe(100);
		expect(await most(regions)).toBeLessThanOrEqual(BLOCKS);
		// Each says which question it is of, and what is far below the screen is not laid out until it comes near.
		expect(await regions.last().getAttribute('aria-label')).toBe('Preview of Keep note 49');
		expect(await regions.last().evaluate((box) => getComputedStyle(box).contentVisibility)).toBe(
			'auto'
		);
		const confirm = page.getByRole('button', { name: 'Confirm Keep note 49', exact: true });
		expect(await confirm.getAttribute('aria-disabled')).toBe('true');
		await page
			.getByRole('button', { name: 'Show full preview of Keep note 49', exact: true })
			.click();
		await expect.poll(() => confirm.getAttribute('aria-disabled')).toBe(null);
		expect(await axe(page)).toEqual([]);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('keeps the direction of a value in the blocks it goes on in, within the box', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await openApp(page, 'tally');
		await ask(page, { to: `א${' Ada שלום'.repeat(300)}` });
		const slot = page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count()).toBe(1);
		const blocks = slot.locator('.block[data-continued]');
		expect(await blocks.count()).toBeGreaterThan(1);
		for (const block of await blocks.all()) {
			const words = ((await block.textContent()) as string).split(' ').slice(0, 2);
			// The first word stands to the right of the second, whichever of them is Hebrew.
			const [first, second] = await places(block, words);
			expect(first?.left, words.join(' ')).toBeGreaterThan(second?.left as number);
		}
		const box = slot.locator('.details');
		const text = (await box.textContent()) as string;
		const letters = await standing(
			box,
			[...text.matchAll(/[^\s\u2066-\u2069]/gu)].map(({ index }) => [index, index + 1])
		);
		const edge = await box.evaluate((region) => region.getBoundingClientRect().left);
		expect(Math.min(...letters.map(({ left }) => left))).toBeGreaterThanOrEqual(edge);
		expect(errors).toEqual([]);
		await page.context().close();
	});
});

describe('#6490: the longest input a command takes', () => {
	/** The kernel takes 256 KiB of arguments. */
	const LONGEST = 256 * 1024;
	/**
	 * What nothing here may take, in milliseconds: over 8 times what it takes on a desk's computer, for a slow or busy one.
	 * What these hold off took from 12 seconds to minutes there.
	 */
	const LIMIT = 8_000;
	const page = async () => {
		const opened = await browser.newPage();
		const source = await readFile(
			new URL('../../../chrome/dist/preview-words.js', import.meta.url),
			'utf8'
		);
		await opened.addScriptTag({
			type: 'module',
			content: `${source}\nglobalThis.words = { inputWords, previewWords, visible };`,
		});
		await opened.waitForFunction(() => 'words' in globalThis);
		return opened;
	};

	it('is shown at once, whatever is in it', { timeout: 180_000 }, async () => {
		const opened = await page();
		// Each repeated to 256 KiB, after `head` where that makes it worse: every rule's own worst text.
		const texts: Record<string, [text: string, head?: string]> = {
			letters: ['a'],
			digits: ['1'],
			keycaps: ['1\uFE0F'],
			spaces: [' '],
			quotes: ['"', 'א'],
			backslashes: ['\\', 'א'],
			overrides: ['\u202E'],
			marks: ['\u0301'],
			'marks on an Arabic letter': ['\u0301', 'ب'],
			'marks between joiners': ['\u0301\u0301\u0301\u0301\u200C', 'ب'],
			'Arabic joiners': ['ب\u200C'],
			'Indic joiners': ['क्\u200D'],
			'right to left': ['א'],
			'escapes right to left': ['\n', 'א'],
			'emoji with joiners': ['👨\u200D👩\u200D'],
			'emoji with a selector': ['❤\uFE0F'],
			'flags in tags': ['🏴\u{E0067}'],
		};
		for (const [name, [text, head = '']] of Object.entries(texts)) {
			const took = await opened.evaluate(
				({ text, head, longest, limit }) => {
					const { words } = globalThis as unknown as {
						words: Record<'inputWords' | 'visible' | 'previewWords', (input: unknown) => unknown>;
					};
					const long =
						head + text.repeat(Math.floor(longest / new TextEncoder().encode(text).length));
					const inputs: Array<() => unknown> = [
						() => words.inputWords({ long, [long]: 1 }),
						() => words.visible(long),
						() =>
							words.previewWords({ command: 'x', digest: 'd', labels: 'per-part', data: { long } }),
					];
					// Tried again only when it took too long: a busy computer holds one up, a slow rule holds up all.
					return inputs.map((run) => {
						let took = limit;
						for (let turn = 0; turn < 3 && took >= limit; turn++) {
							const start = performance.now();
							run();
							took = performance.now() - start;
						}
						return took;
					});
				},
				{ text, head, longest: LONGEST, limit: LIMIT }
			);
			expect(Math.max(...took), name).toBeLessThan(LIMIT);
		}
		await opened.close();
	});

	it('is laid out at once where it is written right to left', { timeout: 180_000 }, async () => {
		const opened = await page();
		const texts: Record<string, unknown> = {
			'a list of 1,500 names': Array(1500).fill('אבגדהוזחטי'),
			'2,000 letters, each with a quote': 'א"'.repeat(2000),
			'2,000 short lines': 'שלום\n'.repeat(2000),
		};
		for (const [name, to] of Object.entries(texts)) {
			const took = await opened.evaluate(
				({ to, limit }) => {
					const { words } = globalThis as unknown as {
						words: { inputWords(input: unknown): string };
					};
					const box = document.createElement('p');
					box.style.cssText =
						'inline-size: 420px; font: 14px/20px monospace; white-space: pre-wrap; overflow-wrap: anywhere';
					document.body.replaceChildren(box);
					let took = limit;
					for (let turn = 0; turn < 3 && took >= limit; turn++) {
						box.textContent = '';
						box.getBoundingClientRect();
						const start = performance.now();
						box.textContent = words.inputWords({ to });
						box.getBoundingClientRect();
						took = performance.now() - start;
					}
					return took;
				},
				{ to, limit: LIMIT }
			);
			expect(took, name).toBeLessThan(LIMIT);
		}
		await opened.close();
	});

	it("stands where it stood without the shell's zero width spaces, which only let a line wrap", async () => {
		const opened = await page();
		for (const text of [
			'אב"גד',
			'אב"',
			'"אב',
			'שלום\nעולם\nab',
			'א\n ב\n1, 2',
			'א\u200Bב\u202Eג',
			'א"b"ג',
			'مرحبا "بكم"\n5',
		]) {
			const [now, without] = await opened.evaluate((text) => {
				const { words } = globalThis as unknown as {
					words: { inputWords(input: unknown): string };
				};
				const shown = words.inputWords({ to: text, [text]: [text, 'x'] });
				// Any such space is the shell's own: an app's is a code point.
				return [shown, shown.replace(/[\u2000-\u200B]/g, '')].map((shown) => {
					const box = document.createElement('p');
					box.style.cssText = 'font: 14px/20px monospace; white-space: pre';
					box.textContent = shown;
					document.body.replaceChildren(box);
					const node = box.firstChild as Text;
					const places: Array<[string, number, number]> = [];
					for (const [at, char] of [...shown].entries()) {
						if (/[\u2000-\u200B\u2066-\u2069\n]/.test(char)) continue;
						const range = document.createRange();
						range.setStart(node, at);
						range.setEnd(node, at + 1);
						const { left, top } = range.getBoundingClientRect();
						places.push([char, left, top]);
					}
					return places;
				});
			}, text);
			expect(now?.length, text).toBeGreaterThan(10);
			// WebKit rounds the edge of some letters down to a whole pixel where it measures them. A letter is 8 wide.
			for (const [at, [char, left, top]] of (now ?? []).entries()) {
				const was = without?.[at];
				expect(was?.[0], text).toBe(char);
				expect(Math.abs(left - (was?.[1] ?? 0)), `${char} in ${text}`).toBeLessThan(1);
				expect(Math.abs(top - (was?.[2] ?? 0)), `${char} in ${text}`).toBeLessThan(1);
			}
		}
		await opened.close();
	});
});

/** One confirmation that waits, and one suggestion, for the same input. */
const CARDS = {
	session: { id: 'cps_00000000000000aa', taint: [] },
	turns: [{ seq: 1, state: 'done' }],
	confirmations: [
		{
			id: 'ntf_aaaaaaaaaaaaaaaa',
			state: 'pending',
			title: TITLE,
			header: 'Mail\u202E asks',
			prompt: PROMPT,
			command: 'tally-note',
			danger: false,
			preview: {
				command: 'tally-show',
				digest: 'd',
				labels: 'per-part',
				data: { חדר: 7, cc: ['דנה', 'רון', 'Ada'] },
			},
			input: INPUT,
			scope: { workspace: 'personal' },
			expiresAt: Date.now() + 600_000,
		},
	],
	suggestions: [
		{
			id: 'sug_00000000000000aa',
			command: 'tally-note',
			reasons: ['policy'],
			sources: [],
			ran: false,
			input: INPUT,
			scope: { workspace: 'personal' },
			expiresAt: Date.now() + 600_000,
		},
	],
};

/** A second panel over a kernel that answers `records` and refuses an answer, as `copilot-cards.test.ts` puts one. */
async function mountCards(page: Page, records: unknown): Promise<void> {
	await agentCall(page, 'layout-set', { agents: { open: true } });
	await page.waitForFunction(() => Boolean(customElements.get('loam-copilot-panel')));
	await agentCall(page, 'layout-set', { agents: { open: false } });
	await page.evaluate(async (records) => {
		const answers: Record<string, unknown> = {
			'copilot-session-start': { session: { id: 'cps_00000000000000aa' } },
			'copilot-provider-list': { providers: [{ id: 'scripted' }] },
			'copilot-message-send': { turn: { seq: 1 } },
		};
		const holder = document.createElement('div');
		holder.id = 'cards-test';
		holder.style.cssText =
			'position:fixed;inset-inline-end:0;inset-block-start:0;inline-size:min(480px, 100vw);block-size:min(800px, 100vh);background:var(--violet-color-surface-page)';
		const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
			kernel: unknown;
			submit(text: string): Promise<void>;
			refresh(): Promise<void>;
		};
		const asked: Array<{ name: string; input: unknown }> = [];
		Object.assign(window, { asked, records });
		panel.kernel = {
			call: async (name: string, input: unknown) => {
				if (name === 'copilot-session-get')
					return {
						success: true,
						data: structuredClone((window as unknown as { records: unknown }).records),
					};
				if (/-act$/.test(name)) asked.push({ name, input });
				return name === 'notification-act'
					? { success: false, error: { code: 'NO', message: 'No\u202E way', suggestion: 'Ask' } }
					: { success: true, data: answers[name] ?? {} };
			},
		};
		holder.append(panel);
		document.body.append(holder);
		void panel.submit('Hello');
		await new Promise((resolve) => setTimeout(resolve, 50));
		await panel.refresh();
	}, records);
	await surfacesIdle(page);
}
