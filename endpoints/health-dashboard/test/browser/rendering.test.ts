// biome-ignore-all lint/performance/useDomNodeTextContent: innerText() here is Playwright's locator method, which reads the rendered text the tests assert

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATUSES } from '../../src/report/types';
import { STATUS_PRESENTATION } from '../../src/report/view';
import { ARTIFACTS, DIST, fixturePath, loadFiles, open, type StaticServer, serve } from './harness';

let browser: Browser;
let server: StaticServer;

beforeAll(async () => {
	browser = await chromium.launch();
	server = await serve();
	mkdirSync(ARTIFACTS, { recursive: true });
});
afterAll(async () => {
	await browser?.close();
	await server?.close();
});

async function fresh(url = pathToFileURL(DIST).href, viewport = { width: 1400, height: 1000 }) {
	const context = await browser.newContext({ viewport });
	return { context, ...(await open(context, url)) };
}

describe('report rendering (Chromium, file://)', () => {
	it('shows the empty state and makes no request beyond the page itself', async () => {
		const { context, page, requests, errors, cspViolations } = await fresh();
		await expect(page.locator('violet-empty-state').getAttribute('heading')).resolves.toBe(
			'No reports loaded'
		);
		expect(requests).toEqual([pathToFileURL(DIST).href]);
		expect(errors).toEqual([]);
		expect(cspViolations).toEqual([]);
		await context.close();
	});

	it('renders all seven statuses distinctly, with text, and a non-passing verdict', async () => {
		const { context, page, requests, errors, cspViolations } = await fresh();
		await loadFiles(page, [fixturePath('reports/mixed-status.report.json')]);
		const report = page.locator('section.report');
		await expect(report.count()).resolves.toBe(1);
		await expect(report.locator('h2').innerText()).resolves.toBe('mixed-status.report.json');
		const generated = report.locator('.report-meta time');
		await expect(generated.getAttribute('datetime')).resolves.toBe('2026-01-01T00:00:00Z');
		await expect(generated.innerText()).resolves.toBe('2026-01-01 00:00:00 UTC');
		await expect(report.locator('.verdict-label').innerText()).resolves.toBe(
			'Overall: Not passing'
		);
		await expect(report.locator('.verdict').getAttribute('data-passed')).resolves.toBe('false');

		const summary = await report.locator('.summary-item').evaluateAll((items) =>
			items.map((item) => ({
				status: item.getAttribute('data-status'),
				label: item.querySelector('violet-badge')?.textContent?.trim(),
				count: item.querySelector('.summary-count')?.textContent?.trim(),
			}))
		);
		expect(summary).toEqual([
			{ status: 'passed', label: 'Passed', count: '3' },
			{ status: 'failed', label: 'Failed', count: '8' },
			{ status: 'warn', label: 'Warning', count: '1' },
			{ status: 'skipped', label: 'Skipped', count: '2' },
			{ status: 'disabled', label: 'Disabled', count: '3' },
			{ status: 'unavailable', label: 'Unavailable', count: '3' },
			{ status: 'error', label: 'Error', count: '1' },
		]);

		const rows = report.locator('table.checks tbody tr');
		await expect(rows.count()).resolves.toBe(21);
		// Each status renders its own words, icon and color/fill in the table.
		const looks = await report.locator('table.checks violet-badge').evaluateAll((badges) =>
			badges.map((badge) => ({
				status: badge.getAttribute('data-status') ?? '',
				text: badge.textContent?.trim(),
				icon: badge.getAttribute('icon'),
				look: `${badge.getAttribute('color')}/${badge.getAttribute('appearance')}`,
				background: getComputedStyle(badge.shadowRoot?.querySelector('.badge') ?? badge)
					.backgroundColor,
			}))
		);
		const byStatus = new Map(looks.map((look) => [look.status, look]));
		expect([...byStatus.keys()].sort()).toEqual([...STATUSES].sort());
		for (const status of STATUSES) {
			const look = byStatus.get(status);
			expect(look?.text).toBe(STATUS_PRESENTATION[status].label);
			expect(look?.icon).toBe(`health/${status}`);
		}
		expect(new Set(looks.map((look) => look.look)).size).toBe(7);
		expect(new Set([...byStatus.values()].map((look) => look.background)).size).toBeGreaterThan(3);
		// Icons resolve to registered shapes, not the registry's fallback glyph.
		const shapes = await report
			.locator('table.checks violet-badge')
			.evaluateAll((badges) =>
				badges.map(
					(badge) => badge.shadowRoot?.querySelector('violet-icon')?.shadowRoot?.innerHTML ?? ''
				)
			);
		expect(new Set(shapes).size).toBe(7);

		const errorRow = report.locator('tr[data-status="error"]');
		await expect(errorRow.innerText()).resolves.toContain('JSONDecodeError');
		await expect(errorRow.innerText()).resolves.toContain('Validate configuration syntax');
		const targets = report.locator('table.targets tbody tr');
		await expect(targets.count()).resolves.toBe(3);
		await expect(targets.first().innerText()).resolves.toContain('<fixture>/web-app');

		await page.screenshot({ path: join(ARTIFACTS, 'mixed-status.png'), fullPage: true });
		expect(requests).toEqual([pathToFileURL(DIST).href]);
		expect(errors).toEqual([]);
		expect(cspViolations).toEqual([]);
		await context.close();
	});

	it.each([
		['all-passed.report.json', 'Overall: Passing', 'true'],
		['advisory-only.report.json', 'Overall: Not passing: no required checks', 'false'],
		['empty-plan.report.json', 'Overall: Not passing: no required checks', 'false'],
	])('derives the verdict for %s', async (name, label, passed) => {
		const { context, page } = await fresh();
		await loadFiles(page, [fixturePath(`reports/${name}`)]);
		await expect(page.locator('.verdict-label').innerText()).resolves.toBe(label);
		await expect(page.locator('.verdict').getAttribute('data-passed')).resolves.toBe(passed);
		await context.close();
	});

	it('shows an actionable error for every invalid file and renders none of them', async () => {
		const { context, page, errors } = await fresh();
		const invalid = [
			'not-json.json',
			'not-a-report.json',
			'unsupported-version.json',
			'schema-violation.json',
			'inconsistent-summary.json',
		];
		await loadFiles(page, [
			...invalid.map((name) => fixturePath(`invalid/${name}`)),
			fixturePath('reports/all-passed.report.json'),
		]);
		const alerts = page.locator('violet-alert.load-failure');
		await expect(alerts.count()).resolves.toBe(5);
		const kinds = await alerts.evaluateAll((items) =>
			items.map((item) => [item.getAttribute('data-source'), item.getAttribute('data-kind')])
		);
		expect(kinds).toEqual([
			['not-json.json', 'not-json'],
			['not-a-report.json', 'not-a-report'],
			['unsupported-version.json', 'unsupported-version'],
			['schema-violation.json', 'schema-mismatch'],
			['inconsistent-summary.json', 'inconsistent'],
		]);
		for (const text of await alerts.allInnerTexts()) expect(text).toMatch(/Write|Select/);
		await expect(page.locator('section.report').count()).resolves.toBe(1);
		await expect(page.locator('section.report h2').innerText()).resolves.toBe(
			'all-passed.report.json'
		);
		await expect(page.locator('.status-line').innerText()).resolves.toBe(
			"Showing 1 report. 5 files can't be shown."
		);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('shrinks the load panel once a report shows, keeping focus and restoring it when emptied', async () => {
		const { context, page } = await fresh();
		const height = () =>
			page.locator('violet-file-upload').evaluate((el) => {
				const surface = el.shadowRoot?.querySelector('[part="surface"]');
				return surface ? surface.getBoundingClientRect().height : 0;
			});
		const empty = await height();
		expect(empty).toBeGreaterThan(0);
		const browse = page.locator('violet-file-upload .browse-button');
		await browse.focus();
		await loadFiles(page, [fixturePath('reports/all-passed.report.json')]);
		const loaded = await page.locator('section.report').count();
		expect(loaded).toBe(1);
		await expect(
			browse.evaluate((button) => (button.getRootNode() as ShadowRoot).activeElement === button)
		).resolves.toBe(true);
		await expect(height()).resolves.toBeLessThan(empty);
		await page.locator('violet-file-upload violet-icon-button').first().click();
		await page.waitForFunction(() => document.querySelectorAll('section.report').length === 0);
		await expect(
			page.locator('violet-file-upload').getAttribute('data-compact')
		).resolves.toBeNull();
		await context.close();
	});

	it('keeps target ids on one line and only says guidance is missing when it could matter', async () => {
		const { context, page } = await fresh();
		await loadFiles(page, [fixturePath('reports/all-passed.report.json')]);
		const row = page.locator('.checks tbody tr').first();
		await expect(row.locator('td').nth(5).innerText()).resolves.toBe('None needed');
		await expect(
			row
				.locator('td')
				.nth(1)
				.evaluate((cell) => getComputedStyle(cell).whiteSpace)
		).resolves.toBe('nowrap');
		await context.close();
	});

	it('removes a report when its file is removed', async () => {
		const { context, page } = await fresh();
		await loadFiles(page, [
			fixturePath('reports/all-passed.report.json'),
			fixturePath('reports/mixed-status.report.json'),
		]);
		await expect(page.locator('section.report').count()).resolves.toBe(2);
		await page.locator('violet-file-upload violet-icon-button').first().click();
		await page.waitForFunction(() => document.querySelectorAll('section.report').length === 1);
		await expect(page.locator('section.report h2').innerText()).resolves.toBe(
			'mixed-status.report.json'
		);
		await context.close();
	});

	it('accepts dropped files', async () => {
		const { context, page } = await fresh();
		const text = (await import('node:fs')).readFileSync(
			fixturePath('reports/all-passed.report.json'),
			'utf8'
		);
		await page.evaluate((body) => {
			const transfer = new DataTransfer();
			transfer.items.add(new File([body], 'dropped.json', { type: 'application/json' }));
			const surface = document
				.querySelector('violet-file-upload')
				?.shadowRoot?.querySelector('.surface');
			for (const type of ['dragenter', 'dragover', 'drop'])
				surface?.dispatchEvent(
					new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true })
				);
		}, text);
		await page.waitForSelector('section.report');
		await expect(page.locator('section.report h2').innerText()).resolves.toBe('dropped.json');
		await context.close();
	});
});

describe('?report= loading (Chromium, loopback server)', () => {
	it('loads relative paths from the serving origin only', async () => {
		const context = await browser.newContext();
		const absolute = encodeURIComponent('https://example.com/report.json');
		const url = `${server.origin}/dist/index.html?report=../fixtures/reports/mixed-status.report.json&report=${absolute}`;
		const { page, requests, cspViolations } = await open(context, url);
		await expect(page.locator('section.report h2').innerText()).resolves.toBe(
			'../fixtures/reports/mixed-status.report.json'
		);
		await expect(page.locator('violet-alert.load-failure').getAttribute('data-kind')).resolves.toBe(
			'not-relative'
		);
		expect(requests.every((request) => request.startsWith(server.origin))).toBe(true);
		expect(requests).toHaveLength(2);
		expect(cspViolations).toEqual([]);
		await context.close();
	});

	it('explains that ?report= needs a server when opened from a file', async () => {
		const context = await browser.newContext();
		const { page, requests } = await open(context, `${pathToFileURL(DIST).href}?report=a.json`);
		await expect(page.locator('violet-alert.load-failure').getAttribute('data-kind')).resolves.toBe(
			'needs-server'
		);
		expect(requests).toHaveLength(1);
		await context.close();
	});

	it('explains a missing report path', async () => {
		const context = await browser.newContext();
		const { page } = await open(context, `${server.origin}/dist/index.html?report=missing.json`);
		await expect(page.locator('violet-alert.load-failure').getAttribute('data-kind')).resolves.toBe(
			'unreachable'
		);
		await context.close();
	});
});

describe('trend across reports (Chromium, file://)', () => {
	const TREND = ['2026-01-03', '2026-01-01', '2026-01-02'].map((day) =>
		fixturePath(`reports/trend-${day}.report.json`)
	);

	it('plots the chosen measure in date order with its unit, direction and a gap', async () => {
		const { context, page, errors, cspViolations } = await fresh();
		await loadFiles(page, TREND);
		const trend = page.locator('section.trend');
		await expect(trend.count()).resolves.toBe(1);
		// The first measure by label: files over the size warning, lower is better.
		await expect(trend.locator('.trend-unit-text').innerText()).resolves.toBe('files');
		await expect(trend.locator('.trend-direction').innerText()).resolves.toBe('Lower is better');
		await expect(trend.locator('.trend-summary').innerText()).resolves.toBe(
			'Files over size warning is 2 files, down 2 since 2026-01-01: better (2 of 3 reports).'
		);
		const rows = await trend
			.locator('table.trend-points tbody tr')
			.evaluateAll((items) =>
				items.map((row) => [...row.children].map((cell) => cell.textContent?.trim()))
			);
		expect(rows).toEqual([
			['2026-01-01 06:00:00 UTC', 'trend-2026-01-01.report.json', '4 files'],
			['2026-01-02 06:00:00 UTC', 'trend-2026-01-02.report.json', 'Not in this report'],
			['2026-01-03 06:00:00 UTC', 'trend-2026-01-03.report.json', '2 files'],
		]);
		const plot = trend.locator('health-trend-plot svg');
		await expect(plot.getAttribute('role')).resolves.toBe('img');
		await expect(plot.getAttribute('aria-label')).resolves.toContain('Files over size warning');
		await expect(plot.locator('circle.trend-marker').count()).resolves.toBe(2);
		await expect(plot.locator('line.trend-gap').count()).resolves.toBe(1);
		// The two points sit either side of the gap, so no line joins them.
		await expect(plot.locator('path.trend-line').count()).resolves.toBe(0);

		await page.evaluate(() => {
			const dashboard = document.querySelector('health-dashboard') as unknown as {
				trend: { select(id: string): void };
			};
			dashboard.trend.select('line_coverage@tidy-lib');
		});
		await page.waitForFunction(
			() => document.querySelector('.trend-direction')?.textContent?.trim() === 'Higher is better'
		);
		await expect(plot.locator('circle.trend-marker').count()).resolves.toBe(3);
		await expect(trend.locator('health-trend-plot path.trend-line').count()).resolves.toBe(1);

		// Pointing at the plot reads out the nearest report's value.
		const box = await trend.locator('health-trend-plot svg').boundingBox();
		if (!box) throw new Error('The plot has no box');
		await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
		await expect(trend.locator('.trend-readout').innerText()).resolves.toBe(
			'2026-01-03 06:00:00 UTC: 91.5 percent (trend-2026-01-03.report.json)'
		);
		await page.screenshot({ path: join(ARTIFACTS, 'trend.png'), fullPage: true });
		expect(errors).toEqual([]);
		expect(cspViolations).toEqual([]);
		await context.close();
	});

	it.each([375, 768, 1400])(
		'draws the plot at %d px wide with 12 px labels inside it and apart',
		async (width) => {
			const { context, page, errors, cspViolations } = await fresh(undefined, {
				width,
				height: 900,
			});
			await loadFiles(page, TREND);
			const svg = page.locator('section.trend health-trend-plot svg');
			await svg.waitFor();
			const read = await svg.evaluate((element) => {
				const plot = element as SVGSVGElement;
				const box = plot.getBoundingClientRect();
				// Client rects include the unit label's rotation, unlike getBBox.
				const labels = [...plot.querySelectorAll('text')].map((text) => ({
					text: text.textContent,
					size: Number.parseFloat(getComputedStyle(text).fontSize),
					rect: text.getBoundingClientRect(),
				}));
				const overlaps: string[] = [];
				for (const [i, a] of labels.entries())
					for (const b of labels.slice(i + 1))
						if (
							a.rect.left < b.rect.right &&
							b.rect.left < a.rect.right &&
							a.rect.top < b.rect.bottom &&
							b.rect.top < a.rect.bottom
						)
							overlaps.push(`${a.text} / ${b.text}`);
				return {
					scale: box.width / plot.viewBox.baseVal.width,
					sizes: labels.map((label) => label.size),
					outside: labels
						.filter(
							(label) =>
								label.rect.left < box.left - 0.5 ||
								label.rect.right > box.right + 0.5 ||
								label.rect.top < box.top - 0.5 ||
								label.rect.bottom > box.bottom + 0.5
						)
						.map((label) => label.text),
					overlaps,
				};
			});
			// One SVG unit is one CSS pixel, so a 12 px label renders at 12 px.
			expect(read.scale).toBeCloseTo(1, 2);
			expect(Math.min(...read.sizes)).toBeGreaterThanOrEqual(12);
			expect(read.outside).toEqual([]);
			expect(read.overlaps).toEqual([]);
			if (width === 375)
				await page.locator('section.trend').screenshot({ path: join(ARTIFACTS, 'trend-375.png') });
			expect(errors).toEqual([]);
			expect(cspViolations).toEqual([]);
			await context.close();
		}
	);

	it('redraws at the new width when the page is resized', async () => {
		const { context, page, errors } = await fresh();
		// A ResizeObserver loop error reaches window's error event, not pageerror or the console.
		await page.evaluate(() => {
			const seen: string[] = [];
			(window as unknown as { seenErrors: string[] }).seenErrors = seen;
			window.addEventListener('error', (event) => seen.push(event.message));
		});
		await loadFiles(page, TREND);
		const svg = page.locator('section.trend health-trend-plot svg');
		await svg.waitFor();
		const wide = await svg.evaluate((element) => (element as SVGSVGElement).viewBox.baseVal.width);
		await page.setViewportSize({ width: 375, height: 900 });
		await page.waitForFunction(
			(before) =>
				(document.querySelector('health-trend-plot svg') as SVGSVGElement | null)?.viewBox.baseVal
					.width !== before,
			wide
		);
		const narrow = await svg.evaluate((element) => {
			const plot = element as SVGSVGElement;
			return { view: plot.viewBox.baseVal.width, box: plot.getBoundingClientRect().width };
		});
		expect(narrow.view).toBeLessThan(wide);
		expect(narrow.box / narrow.view).toBeCloseTo(1, 2);
		await page.setViewportSize({ width: 1000, height: 900 });
		await page.waitForFunction(
			(before) =>
				(document.querySelector('health-trend-plot svg') as SVGSVGElement | null)?.viewBox.baseVal
					.width !== before,
			narrow.view
		);
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
		await expect(
			page.evaluate(() => (window as unknown as { seenErrors: string[] }).seenErrors)
		).resolves.toEqual([]);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('shows no trend for reports without measures', async () => {
		const { context, page } = await fresh();
		await loadFiles(page, [fixturePath('reports/mixed-status.report.json')]);
		await expect(page.locator('section.trend').count()).resolves.toBe(0);
		await context.close();
	});
});
