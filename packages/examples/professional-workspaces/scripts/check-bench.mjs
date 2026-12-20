import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSpecimenBench } from '@lushly-dev/specimen';
import { chromium, firefox, webkit } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const engines = process.argv.includes('--all-browsers') ? [chromium, firefox, webkit] : [chromium];
const cases = [
	{
		id: 'professional-workspaces-property-editor--opacity',
		label: 'Opacity (%)',
		fieldLabel: 'Exact opacity (%)',
		start: 68,
		step: 1,
		exact: 62,
		spoken: '62%',
	},
	{
		id: 'professional-workspaces-property-editor--gain',
		label: 'Gain (dB)',
		fieldLabel: 'Exact gain (dB)',
		start: -6,
		step: 0.5,
		exact: -3.5,
		spoken: '-3.5 dB',
	},
];

const bench = await createSpecimenBench({ root });
try {
	const validation = bench.validate();
	assert.ok(validation.valid, JSON.stringify(validation.issues));
	assert.deepEqual(
		bench
			.list()
			.map((entry) => entry.id)
			.sort(),
		cases.map((c) => c.id).sort()
	);
	const pack = await bench.packCheck();
	assert.ok(pack.valid, JSON.stringify(pack));
	for (const { id } of cases) {
		const { outcome } = await bench.run({ id });
		assert.equal(outcome.status, 'passed', JSON.stringify(outcome.failures));
		assert.equal(outcome.play, 'ran');
		assert.equal(outcome.a11y.status, 'passed');
		assert.equal(outcome.settled?.status, 'passed');
		console.log(`${id} passed play and both accessibility checks`);
	}
	const directory = await mkdtemp(join(tmpdir(), 'workspace-stories-'));
	try {
		const build = await bench.build(directory);
		for (const engine of engines) await checkBuild(build, engine);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
} finally {
	await bench.close();
}

// Real browser defaults (field stepping, Enter, Tab, key repeat) cannot be triggered by
// dispatching synthetic KeyboardEvents in a play function. Exercise them on the built stories.
async function keyboard(page, url, { id, label, fieldLabel, start, step, exact, spoken }) {
	await page.goto(`${url}/specimen.html?id=${id}&frame=1`);
	const slider = page.getByRole('slider', { name: label, exact: true });
	const field = page.getByRole('spinbutton', { name: fieldLabel, exact: true });
	const button = (name) => page.getByRole('button', { name, exact: true });
	const count = async (key) => Number(await page.locator(`[data-count="${key}"]`).textContent());
	async function check(value, edits) {
		assert.equal(await field.inputValue(), String(value));
		assert.equal(await slider.inputValue(), String(value));
		assert.equal(await count('requests'), edits);
		assert.equal(await count('accepted'), edits);
		assert.equal(await count('undo'), edits);
	}
	await slider.focus();
	for (let i = 0; i < 3; i++) await page.keyboard.down('ArrowRight');
	await page.keyboard.up('ArrowRight');
	await check(start + 3 * step, 3);
	await slider.press('Tab');
	assert.ok(await field.evaluate((el) => el.matches(':focus')));
	await page.keyboard.press('ArrowDown');
	await check(start + 2 * step, 4);
	await field.press('Tab');
	await check(start + 2 * step, 4);

	await button('Reset').click();
	await field.fill(String(exact));
	await field.press('Enter');
	await check(exact, 1);
	await field.press('Tab');
	await check(exact, 1);
	// FAST reflects value-text to the native slider in the next render.
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
	assert.equal(await slider.getAttribute('aria-valuetext'), spoken);
	await field.fill(String(start));
	await slider.focus();
	await check(start, 2);

	async function invalidDraft(text) {
		await field.press('Tab');
		await page.getByText(/^Enter .* in steps of /).waitFor({ state: 'visible', timeout: 3000 });
		assert.equal(await field.getAttribute('aria-invalid'), 'true');
		assert.equal(await field.inputValue(), text);
		assert.equal(await slider.inputValue(), String(start));
		assert.equal(await count('requests'), 2);
	}
	for (const text of ['', String(exact + step / 2)]) {
		await field.fill(text);
		await invalidDraft(text);
		// Restore the same invalid draft. Browsers can omit change on the second blur.
		await field.focus();
		await field.press('End');
		await field.press('1');
		await field.press('Backspace');
		await invalidDraft(text);
	}
	await field.fill('1e-15');
	await invalidDraft('1e-15');
	await slider.press('ArrowLeft');
	await check(start - step, 3);
	await field.fill('');
	await field.press('Tab');
	assert.equal(await field.inputValue(), '');
	await field.press('Escape');
	await field.press('Tab');
	await check(start - step, 3);
	await field.fill(String(exact));
	await field.press('Escape');
	await field.press('Tab');
	await check(start - step, 3);

	await button('Reset').click();
	await field.fill(String(exact));
	await field.fill(String(start));
	await field.press('Tab');
	await page.locator('summary').click();
	await button('Fill').click();
	await check(exact, 1);
	await button('Restore').click();
	await check(start, 2);
	await page.getByRole('spinbutton', { name: /Agent/ }).press('Enter');
	await check(exact, 3);
	await slider.press('ArrowLeft');
	await button('Restore').click();
	await check(exact - step, 4);
	assert.match(await page.getByRole('status').textContent(), /Could not restore/);
	await page.evaluate(() => {
		document.documentElement.style.fontSize = '200%';
	});
	assert.ok(
		await page
			.locator('dt')
			.evaluateAll((elements) => elements.every((el) => el.scrollWidth <= el.clientWidth))
	);
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

// A development server can reload the page during a gesture when Vite optimizes a new
// dependency. Route only the files in Specimen's static build, without a listening port.
async function checkBuild({ directory, files }, engine) {
	const origin = 'https://workspaces.invalid';
	const assets = new Map(files.map((name) => [`/${name}`, join(directory, name)]));
	const browser = await engine.launch();
	try {
		for (const fixture of cases) {
			const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
			await page.route('**/*', (route) => {
				const url = new URL(route.request().url());
				const path = url.origin === origin && assets.get(url.pathname);
				return path ? route.fulfill({ path }) : route.abort();
			});
			await keyboard(page, origin, fixture);
			await page.close();
			console.log(
				`${engine.name()} ${fixture.id} passed keyboard, fill, restore and narrow layout checks`
			);
		}
	} finally {
		await browser.close();
	}
}
