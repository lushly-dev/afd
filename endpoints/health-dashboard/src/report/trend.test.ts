import { describe, expect, it } from 'vitest';
import { fixture } from './fixtures.test-helper';
import {
	describeTrend,
	formatValue,
	MIN_PLOT_WIDTH,
	measureChoices,
	measureTrend,
	orderReports,
	plotGeometry,
	resolveSelection,
	type TrendSource,
	X_LABEL_SPACING,
} from './trend';
import type { HealthReport } from './types';
import { parseReport } from './validate';

/** The three dated Health CLI fixtures, loaded out of date order as a file picker might. */
const DAYS = ['2026-01-03', '2026-01-01', '2026-01-02'];
const load = (day: string): TrendSource => {
	const source = `trend-${day}.report.json`;
	const result = parseReport(fixture(`reports/${source}`), source);
	if (!result.ok) throw new Error(`${source}: ${result.message}`);
	return { source, report: result.report };
};
const sources = () => DAYS.map(load);

describe('measureTrend over the dated fixtures', () => {
	it('lists each measure once, by key and target, with how many reports carry it', () => {
		expect(measureChoices(sources())).toEqual([
			{
				id: 'files_over_warn',
				key: 'files_over_warn',
				label: 'Files over size warning',
				unit: 'files',
				direction: 'lower_is_better',
				reports: 2,
			},
			{
				id: 'line_coverage@tidy-lib',
				key: 'line_coverage',
				target: 'tidy-lib',
				label: 'Line coverage',
				unit: 'percent',
				direction: 'higher_is_better',
				reports: 3,
			},
		]);
	});

	it('orders the points by generated_at and plots the shared measure in every report', () => {
		const trend = measureTrend(sources(), 'line_coverage@tidy-lib');
		expect(trend?.points).toEqual([
			{ source: 'trend-2026-01-01.report.json', generatedAt: '2026-01-01T06:00:00Z', value: 90 },
			{ source: 'trend-2026-01-02.report.json', generatedAt: '2026-01-02T06:00:00Z', value: 90.75 },
			{ source: 'trend-2026-01-03.report.json', generatedAt: '2026-01-03T06:00:00Z', value: 91.5 },
		]);
		expect(trend?.change).toMatchObject({ delta: 0.75, verdict: 'better' });
		expect(describeTrend(trend as NonNullable<typeof trend>)).toBe(
			'Line coverage is 91.5 percent, up 0.75 since 2026-01-02: better (3 of 3 reports).'
		);
	});

	it('leaves a gap, not a zero, for the report without the measure', () => {
		const trend = measureTrend(sources(), 'files_over_warn');
		expect(trend?.points.map(({ value, gap }) => ({ value, gap }))).toEqual([
			{ value: 4, gap: undefined },
			{ value: null, gap: 'missing' },
			{ value: 2, gap: undefined },
		]);
		// Lower is better, so a fall is an improvement, measured across the gap.
		expect(trend?.change).toMatchObject({ delta: -2, verdict: 'better' });
		const geometry = plotGeometry(trend as NonNullable<typeof trend>);
		expect(geometry.markers).toHaveLength(2);
		expect(geometry.slots).toHaveLength(3);
		// Each side of the gap is a lone point, so no line crosses it.
		expect(geometry.runs).toEqual([]);
	});

	it('is null for a measure no report carries', () => {
		expect(measureTrend(sources(), 'line_coverage')).toBeNull();
	});
});

describe('measureTrend rules', () => {
	const base = load('2026-01-01').report;
	const at = (
		generated_at: string,
		measures: HealthReport['measures'],
		source = generated_at
	): TrendSource => ({ source, report: { ...base, generated_at, measures } });
	const m = (
		value: number,
		unit = 'files',
		direction: 'lower_is_better' | 'neutral' = 'lower_is_better'
	) => ({
		key: 'k',
		label: 'K',
		value,
		unit,
		direction,
	});

	it('breaks the series at a value recorded in another unit, and takes the newest unit', () => {
		const trend = measureTrend(
			[
				at('2026-01-01T00:00:00Z', [m(1, 'bytes')]),
				at('2026-01-02T00:00:00Z', [m(3)]),
				at('2026-01-03T00:00:00Z', [m(2)]),
			],
			'k'
		);
		expect(trend?.measure.unit).toBe('files');
		expect(trend?.points.map((point) => point.gap)).toEqual(['unit', undefined, undefined]);
	});

	it('calls a rise worse when lower is better, and judges nothing for a neutral measure', () => {
		const worse = measureTrend(
			[at('2026-01-01T00:00:00Z', [m(1)]), at('2026-01-02T00:00:00Z', [m(3)])],
			'k'
		);
		expect(worse?.change?.verdict).toBe('worse');
		const neutral = measureTrend(
			[
				at('2026-01-01T00:00:00Z', [m(1, 'files', 'neutral')]),
				at('2026-01-02T00:00:00Z', [m(3, 'files', 'neutral')]),
			],
			'k'
		);
		expect(neutral?.change?.verdict).toBe('changed');
		expect(describeTrend(neutral as NonNullable<typeof neutral>)).toContain(
			'neither better nor worse'
		);
	});

	it('orders same-second reports by name, and keeps a single point without a change', () => {
		const ordered = orderReports([
			at('2026-01-01T00:00:00Z', [], 'b'),
			at('2026-01-01T00:00:00Z', [], 'a'),
		]);
		expect(ordered.map((entry) => entry.source)).toEqual(['a', 'b']);
		const single = measureTrend([at('2026-01-01T00:00:00Z', [m(5)])], 'k');
		expect(single?.change).toBeUndefined();
		expect(describeTrend(single as NonNullable<typeof single>)).toBe(
			'K is 5 files in the one report that has it (1 of 1 report).'
		);
		expect(plotGeometry(single as NonNullable<typeof single>).markers).toHaveLength(1);
	});

	it('places points in proportion to time and keeps the values inside the y ticks', () => {
		const trend = measureTrend(
			[
				at('2026-01-01T00:00:00Z', [m(10)]),
				at('2026-01-02T00:00:00Z', [m(12)]),
				at('2026-01-05T00:00:00Z', [m(11)]),
			],
			'k'
		);
		const geometry = plotGeometry(trend as NonNullable<typeof trend>);
		const [a, b, c] = geometry.markers.map((marker) => marker.x);
		expect(((b as number) - (a as number)) * 4).toBeCloseTo((c as number) - (a as number), 1);
		expect(geometry.runs).toHaveLength(1);
		const ticks = geometry.yTicks.map((tick) => tick.value);
		expect(Math.min(...ticks)).toBeLessThanOrEqual(10);
		expect(Math.max(...ticks)).toBeGreaterThanOrEqual(12);
		for (const marker of geometry.markers) {
			expect(marker.y).toBeGreaterThanOrEqual(geometry.plot.top);
			expect(marker.y).toBeLessThanOrEqual(geometry.plot.bottom);
		}
	});
});

describe('values at the edge of the schema', () => {
	const base = load('2026-01-01').report;
	const series = (values: number[]): TrendSource[] =>
		values.map((value, index) => ({
			source: `r${index}`,
			report: {
				...base,
				generated_at: `2026-01-0${index + 1}T00:00:00Z`,
				measures: [{ key: 'k', label: 'K', value, unit: 'bytes', direction: 'neutral' }],
			},
		}));

	it.each([
		[2 ** 52, 2 ** 52 + 1],
		[Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
		[-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
	])('plots %d and %d in bounded time with distinct ticks', (a, b) => {
		const trend = measureTrend(series([a, b]), 'k') as NonNullable<ReturnType<typeof measureTrend>>;
		const geometry = plotGeometry(trend);
		const labels = geometry.yTicks.map((tick) => tick.label);
		expect(new Set(labels).size).toBe(labels.length);
		expect(labels.length).toBeLessThanOrEqual(13);
		for (const marker of geometry.markers) expect(Number.isFinite(marker.y)).toBe(true);
	});

	it.each([
		[123456789012345, 123456789012346],
		[123456789012.1, 123456789012.2],
		[1, 1.0000000000001],
		[641763355937.5, 641763355938.1],
		[236374065205.5, 236374065205.7],
		[1234567890127.9, 1234567890128],
		[0.000001234567890123456, 0.000001234567890123457],
		[1000000000001, 1000000000002],
		// One half-way tick survives here, and rounding it moved it far below both values.
		[2 ** 52 - 1, 2 ** 52],
		[2 ** 52, 2 ** 52 + 1],
	])('labels %d and %d exactly and keeps their points off the edges (#6288)', (a, b) => {
		const trend = measureTrend(series([a, b]), 'k') as NonNullable<ReturnType<typeof measureTrend>>;
		const { markers, plot, yTicks, xTicks } = plotGeometry(trend, {
			width: MIN_PLOT_WIDTH,
			height: 240,
		});
		expect(xTicks).toHaveLength(2);
		expect(yTicks.map((tick) => tick.label)).toEqual([String(a), String(b)]);
		// Each label sits at its own point's height, and the lower value is drawn lower.
		expect(yTicks.map((tick) => tick.y)).toEqual(markers.map((marker) => marker.y));
		expect(yTicks[0]?.y).toBeGreaterThan(yTicks[1]?.y as number);
		expect(markers).toHaveLength(2);
		for (const marker of markers) {
			expect(marker.y).toBeGreaterThan(plot.top);
			expect(marker.y).toBeLessThan(plot.bottom);
		}
	});

	it('shows integers exactly and strips subtraction noise from fractions', () => {
		expect(formatValue(123456789012345)).toBe('123456789012345');
		expect(formatValue(0.1 + 0.2)).toBe('0.3');
	});

	it.each([
		[86.81, 86.82, 'up 0.01'],
		[93.36, 93.34, 'down 0.02'],
		[0.1, 0.3, 'up 0.2'],
		[1e-7, 3e-7, 'up 2e-7'],
		[-86.81, -86.82, 'down 0.01'],
		[2 ** 52, 2 ** 52 + 1, 'up 1'],
	])('describes the change from %d to %d as %s', (a, b, way) => {
		const trend = measureTrend(series([a, b]), 'k') as NonNullable<ReturnType<typeof measureTrend>>;
		expect(describeTrend(trend)).toContain(`, ${way} since `);
	});
});

describe('resolveSelection', () => {
	it('keeps the chosen measure while a report carries it, and falls back when it goes', () => {
		const choices = measureChoices(sources());
		expect(resolveSelection(choices, 'line_coverage@tidy-lib')).toBe('line_coverage@tidy-lib');
		expect(resolveSelection(measureChoices(sources().slice(0, 1)), 'files_over_warn')).toBe(
			'files_over_warn'
		);
		// The 2026-01-02 report alone has no files_over_warn, so the choice moves to what it has.
		expect(resolveSelection(measureChoices([load('2026-01-02')]), 'files_over_warn')).toBe(
			'line_coverage@tidy-lib'
		);
		expect(resolveSelection(choices, undefined)).toBe('files_over_warn');
		expect(resolveSelection([], 'files_over_warn')).toBe('');
	});
});

describe('date labels at any width', () => {
	const base = load('2026-01-01').report;
	const days = (dates: string[]): TrendSource[] =>
		dates.map((date) => ({
			source: date,
			report: {
				...base,
				generated_at: `${date}T12:00:00Z`,
				measures: [{ key: 'k', label: 'K', value: 1, unit: 'files', direction: 'neutral' }],
			},
		}));
	const month = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
	const labels = (sources: TrendSource[], width: number) => {
		const trend = measureTrend(sources, 'k') as NonNullable<ReturnType<typeof measureTrend>>;
		return plotGeometry(trend, { width, height: 240 });
	};

	it.each([MIN_PLOT_WIDTH, 309, 640, 1200])(
		'keeps the first and last day and spaces the rest at %d wide',
		(width) => {
			for (const sources of [days(month.slice(0, 3)), days(month)]) {
				const geometry = labels(sources, width);
				const xs = geometry.xTicks.map((tick) => tick.x);
				expect(geometry.xTicks[0]?.label).toBe('2026-11-01');
				expect(geometry.xTicks.at(-1)?.label).toBe(`2026-11-${sources.length === 3 ? '03' : '30'}`);
				for (let i = 1; i < xs.length; i++)
					expect((xs[i] as number) - (xs[i - 1] as number)).toBeGreaterThanOrEqual(X_LABEL_SPACING);
			}
		}
	);

	it('drops a day that sits too close to the last one, not the last', () => {
		const geometry = labels(days(['2026-11-01', '2026-11-29', '2026-11-30']), 640);
		expect(geometry.xTicks.map((tick) => tick.label)).toEqual(['2026-11-01', '2026-11-30']);
	});
});
