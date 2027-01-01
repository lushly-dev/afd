import { fileURLToPath } from 'node:url';
import { queryObjects } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { retryTransientInspect, runSchemas } from './coverage-run.js';
import {
	capturePackPass,
	mergeObserved,
	type PackHost,
	packObservation,
	runPack,
} from './pack-run.js';
import type { ElementObservation, Observation, PackIndex } from './types.js';

/**
 * How a pack run treats its passes and chooses its cases, against a host that renders nothing: each
 * case shows the elements written here, so a test decides what each pass sees.
 */
const root = fileURLToPath(new URL('../fixtures/pack-library/', import.meta.url));
const config = await loadConfig({ root });

const element = (ref: string, tag: string, attributes: Record<string, string> = {}) =>
	({ ref, tag, attributes, state: {} }) as unknown as ElementObservation;

/** What each case renders. */
const shown: Record<string, ElementObservation[]> = {
	'example-select--default': [
		element('root/example-select:1', 'example-select', { label: 'Size' }),
		element('root/example-select:1/example-option:1', 'example-option', { value: 's' }),
	],
};
const observation = (
	id: string,
	checkpoint: string,
	overrides: { domRaw?: string; elements?: ElementObservation[] } = {}
): Observation =>
	({
		manifest: { checkpoint: { name: checkpoint } },
		channels: {
			dom: { raw: overrides.domRaw ?? '', normalized: overrides.domRaw ?? '' },
			a11y: { snapshot: '', axe: 'not-run' },
			events: { declared: [], history: [] },
			evidence: {
				expectations: [],
				claims: [],
				commands: [],
				formData: [],
				validity: [],
				attributesSet: [],
			},
			elements: overrides.elements ??
				shown[id] ?? [element('root/example-field:1', 'example-field', { label: 'A' })],
		},
	}) as unknown as Observation;

const renderExample = (id: string) => {
	const tag = id.startsWith('example-select') ? 'example-select' : 'example-field';
	return observation(id, 'after-run', { domRaw: `<${tag}></${tag}>` });
};

function host(
	render: (id: string, call: number) => Observation | null,
	remount?: (id: string, call: number) => Observation | null
): PackHost & {
	rendered: string[];
	remounts: Map<string, number>;
} {
	const calls = new Map<string, number>();
	const remounts = new Map<string, number>();
	const rendered: string[] = [];
	return {
		config,
		rendered,
		remounts,
		prepare: async () => {},
		bundle: () => 'sha256:bundle',
		inspect: async () => null,
		runStory: async () => {
			throw new Error('No stories here.');
		},
		render: async (id) => {
			rendered.push(id);
			const call = (calls.get(id) ?? 0) + 1;
			calls.set(id, call);
			return render(id, call);
		},
		capture: async (id) => {
			const call = (remounts.get(id) ?? 0) + 1;
			remounts.set(id, call);
			return remount ? remount(id, call) : observation(id, 'after-run');
		},
	};
}

describe('a pack run’s passes', () => {
	it('releases comparison observations before computing coverage', async () => {
		class ComparisonPayload {}
		const fake = host((id, call) => {
			const capture = observation(id, 'after-run', {
				domRaw: id === 'example-field--default' ? `<example-field>${call}</example-field>` : '',
				elements:
					id === 'checks--select-open' && call === 2
						? [element('root/example-dropdown:1', 'example-dropdown')]
						: undefined,
			});
			return call === 2 ? Object.assign(capture, { payload: new ComparisonPayload() }) : capture;
		});
		let retained: number | undefined;
		const run = await runPack(fake, { workers: 1 }, (message) => {
			if (message.startsWith('Comparing capture passes'))
				retained = queryObjects(ComparisonPayload, { format: 'count' });
		});
		expect(run.cases.unstable).toEqual(['checks--select-open']);
		expect(run.index?.cases['example-dropdown']).toEqual(['checks--select-open']);
		expect(run.examples.leftOut).toContainEqual({
			tag: 'example-field',
			from: 'example-field--default',
			reason: 'Its markup differs between the two passes.',
		});
		expect(fake.remounts.has('example-field--default')).toBe(false);
		expect(retained).toBe(0);
	});

	it('takes a case that passes on its retry, and drops the attempt that failed', async () => {
		const run = await runPack(
			host((id, call) => {
				if (id === 'checks--field-change' && call === 1) throw new Error('Not this time.');
				return observation(id, 'after-run');
			}),
			{ workers: 1 }
		);
		expect(run.cases.retried).toEqual(['checks--field-change']);
		expect(run.cases.failed).toEqual([]);
		expect(run.cases.unstable).toEqual([]);
		expect(run.cases.passed).toBe(run.cases.total);
	});

	it('counts a case seen in one pass only as unstable', async () => {
		const run = await runPack(
			host((id, call) =>
				id === 'checks--select-disabled' && call === 2 ? null : observation(id, 'after-run')
			),
			{ workers: 1 }
		);
		expect(run.cases.unstable).toEqual(['checks--select-disabled']);
	});

	it('reports pack phases and preserves records when remounts finish out of order', async () => {
		const serial = await runPack(host(renderExample), { workers: 1 });
		const parallel = host(renderExample);
		const capture = parallel.capture;
		const firstId = 'example-field--default';
		const secondId = 'example-field--invalid';
		const release = Promise.withResolvers<void>();
		const completed: string[] = [];
		parallel.capture = async (id, options) => {
			if (id === firstId) await release.promise;
			const result = await capture(id, options);
			completed.push(id);
			if (id === secondId) release.resolve();
			return result;
		};

		const progress: string[] = [];
		const run = await runPack(parallel, { workers: 2 }, (message) => progress.push(message));
		expect(completed.indexOf(secondId)).toBeLessThan(completed.indexOf(firstId));
		expect(run.files).toEqual(serial.files);
		expect(run.examples).toEqual(serial.examples);
		expect(progress).toEqual([
			'Preparing captures',
			'Capture pass 1/2 (9 cases)',
			'Capture pass 1/2 - 9/9 cases completed',
			'Capture pass 2/2 (9 cases)',
			'Capture pass 2/2 - 9/9 cases completed',
			'Comparing capture passes and computing coverage',
			'Verifying examples by remounting',
			'Building pack records after checking 3 remount candidates',
		]);
	});

	it('retries a remount once after a transient error or mismatch, and omits a persistent mismatch', async () => {
		const domByCase: Record<string, string> = {
			'example-field--default': '<example-field label="A"></example-field>',
			'example-field--invalid': '<example-field invalid label="A"></example-field>',
			'example-select--default':
				'<example-select label="Size"><example-option value="s">S</example-option></example-select>',
		};
		const fake = host(
			(id) => observation(id, 'after-run', { domRaw: domByCase[id] ?? '' }),
			(id, call) => {
				if (id === 'example-field--default' && call === 1) throw new Error('Transient CDP hiccup');
				if (id === 'example-select--default' && call === 1)
					return observation(id, 'after-run', {
						elements: [element('root/example-select:1', 'example-select', { label: 'Stale' })],
					});
				return observation(id, 'after-run');
			}
		);
		const run = await runPack(fake, { workers: 1 });
		expect(fake.remounts.get('example-field--default')).toBe(2);
		expect(fake.remounts.get('example-select--default')).toBe(2);
		expect(run.examples.kept).toBe(3);
		expect(run.examples.leftOut).toEqual([]);

		// A persistent mismatch is still retried once and omitted with the mismatch reason.
		const persistent = host(
			(id) => observation(id, 'after-run', { domRaw: domByCase[id] ?? '' }),
			(id) =>
				id === 'example-field--default'
					? observation(id, 'after-run', {
							elements: [element('root/example-field:1', 'example-field', { label: 'Other' })],
						})
					: observation(id, 'after-run')
		);
		const omitted = await runPack(persistent, { workers: 1 });
		expect(persistent.remounts.get('example-field--default')).toBe(2);
		expect(omitted.examples.kept).toBe(2);
		expect(omitted.examples.leftOut).toEqual([
			{
				tag: 'example-field',
				from: 'example-field--default',
				reason: 'Mounted again from its markup, it shows something else.',
			},
		]);
	});
});

describe('a first pass kept from an earlier run (#3114)', () => {
	const render = (id: string) => observation(id, 'after-run');

	it('keeps comparison data without observations for reuse', async () => {
		const saved = await capturePackPass(host(render), { workers: 1 });
		expect(saved.pass.cases).toHaveLength(config.entries.length);
		for (const item of [...saved.pass.cases, ...saved.pass.guideCases])
			expect(item).not.toHaveProperty('observation');
	});

	it('runs only pass 2 when the kept pass matches, and builds the same pack', async () => {
		const plain = host(render);
		const fresh = await runPack(plain, { workers: 1 });
		const keeper = host(render);
		const saved = await capturePackPass(keeper, { workers: 1 });
		const fake = host(render);
		const progress: string[] = [];
		const run = await runPack(fake, { workers: 1, reusePass: true }, (m) => progress.push(m), {
			saved,
		});
		// One pass's renders where a build without it takes two.
		expect(fake.rendered.length * 2).toBe(plain.rendered.length);
		expect(run.files).toEqual(fresh.files);
		expect(run.cases).toEqual(fresh.cases);
		expect(run.firstPass).toEqual({
			reused: true,
			reason: 'The kept pass was taken on this bundle, configuration, schemas, cases and timeout.',
		});
		expect(progress).toContain('Capture pass 1/2 kept from an earlier run (9 cases)');
		expect(progress).not.toContain('Capture pass 1/2 (9 cases)');
	});

	it.each([
		['nothing kept', () => undefined, /No pack pass is kept/],
		[
			'a pass on another bundle',
			async () => ({ ...(await capturePackPass(host(render), {})), bundle: 'sha256:other' }),
			/The bundle changed/,
		],
		[
			'a pass on another configuration',
			async () => ({ ...(await capturePackPass(host(render), {})), config: 'other' }),
			/The configuration changed/,
		],
		[
			'a pass over other cases',
			async () => ({ ...(await capturePackPass(host(render), {})), entries: ['one'] }),
			/The cases differ/,
		],
		[
			'a pass that observed other schemas',
			async () => ({ ...(await capturePackPass(host(render), {})), schemas: '[]' }),
			/schemas differ/,
		],
		[
			'a pass from a host that reports no bundle',
			async () => ({ ...(await capturePackPass(host(render), {})), bundle: null }),
			/no bundle digest/,
		],
		[
			'a pass with another timeout',
			async () => capturePackPass(host(render), { timeoutMs: 5_000 }),
			/different timeout/,
		],
	])('runs pass 1 itself with %s, and says why', async (_, keep, reason) => {
		const saved = await keep();
		const plain = host(render);
		await runPack(plain, { workers: 1 });
		const fake = host(render);
		const run = await runPack(fake, { workers: 1, reusePass: true }, undefined, { saved });
		expect(fake.rendered.length).toBe(plain.rendered.length);
		expect(run.firstPass?.reused).toBe(false);
		expect(run.firstPass?.reason).toMatch(reason);
	});

	it('does not reuse a pass for a one-component build', async () => {
		const saved = await capturePackPass(host(render), {});
		const run = await runPack(
			host(render),
			{ component: 'example-option', workers: 1, reusePass: true },
			undefined,
			{ saved }
		);
		expect(run.firstPass).toMatchObject({ reused: false, reason: /one-component build/ });
	});

	it('reports a case that differs between the kept pass and pass 2 as unstable', async () => {
		const saved = await capturePackPass(
			host((id) =>
				id === 'checks--field-change'
					? observation(id, 'after-run', {
							elements: [element('root/example-field:1', 'example-field', { label: 'Kept' })],
						})
					: render(id)
			),
			{}
		);
		const run = await runPack(host(render), { workers: 1, reusePass: true }, undefined, { saved });
		expect(run.firstPass?.reused).toBe(true);
		expect(run.cases.unstable).toEqual(['checks--field-change']);
	});

	it('builds the records from pass 2, not from what the kept pass shows beyond the comparison', async () => {
		const fresh = await runPack(host(render), { workers: 1 });
		// A live state outside `prop:`: not compared between passes, but coverage reads it.
		const saved = await capturePackPass(
			host((id) =>
				id === 'example-field--default'
					? observation(id, 'after-run', {
							elements: [
								{
									...element('root/example-field:1', 'example-field', { label: 'A' }),
									state: { size: 'large' },
								} as unknown as ElementObservation,
							],
						})
					: render(id)
			),
			{}
		);
		const run = await runPack(host(render), { workers: 1, reusePass: true }, undefined, { saved });
		expect(run.firstPass?.reused).toBe(true);
		expect(run.cases.unstable).toEqual([]);
		expect(run.files).toEqual(fresh.files);
	});

	it('retries a case that failed in the kept pass, under the pack’s options', async () => {
		const saved = await capturePackPass(
			host((id) => {
				if (id === 'checks--field-change') throw new Error('Not this time.');
				return render(id);
			}),
			{}
		);
		const fake = host(render);
		const run = await runPack(fake, { workers: 1, reusePass: true }, undefined, { saved });
		expect(run.cases.retried).toEqual(['checks--field-change']);
		expect(run.cases.failed).toEqual([]);
		expect(run.cases.unstable).toEqual([]);
	});

	it('merges observed members, and narrows a shared capture to the pack’s', () => {
		expect(mergeObserved({ a: ['x'], b: ['y'] }, { a: ['x', 'z'] })).toEqual({
			a: ['x', 'z'],
			b: ['y'],
		});
		const wide = observation('example-field--default', 'after-run', {
			elements: [
				{
					...element('root/example-field:1', 'example-field'),
					state: { focused: false, 'prop:value': 'a', 'prop:disabled': true },
				} as ElementObservation,
			],
		});
		expect(
			packObservation(wide, { 'example-field': ['value'] }).channels.elements[0]?.state
		).toEqual({ focused: false, 'prop:value': 'a' });
	});
});

describe('a one-component build', () => {
	const index = (overrides: Partial<PackIndex> = {}): PackIndex => ({
		bundle: 'sha256:bundle',
		config: config.digest,
		cases: { 'example-option': ['example-select--default'] },
		...overrides,
	});

	it('remounts only the requested component’s examples and preserves its full-build record', async () => {
		const full = await runPack(host(renderExample), { workers: 1 });
		for (const component of ['example-select', 'example-option']) {
			const fake = host(renderExample);
			const run = await runPack(fake, { component, workers: 1 });
			const path = `data/example/components/${component}.json`;
			expect(run.files).toEqual({ [path]: full.files[path] });
			expect([...fake.remounts.keys()]).toEqual(
				component === 'example-select' ? ['example-select--default'] : []
			);
		}
	});

	it('runs only the cases the index lists, and writes only its record', async () => {
		const fake = host((id) => observation(id, 'after-run'));
		const run = await runPack(fake, { component: 'example-option', index: index(), workers: 1 });
		expect(new Set(fake.rendered)).toEqual(new Set(['example-select--default']));
		expect(Object.keys(run.files)).toEqual(['data/example/components/example-option.json']);
		expect(run.selection).toMatchObject({ component: 'example-option', complete: true });
		expect(run.index).toBeUndefined();
	});

	it.each([
		['no index', undefined, /No full build has written an index/],
		['an index of other sources', index({ bundle: 'sha256:other' }), /The sources changed/],
		['an index of another configuration', index({ config: 'other' }), /The sources changed/],
		['an index without the tag', index({ cases: {} }), /does not list example-option/],
	])('runs every case with %s, and says why', async (_, given, reason) => {
		const fake = host((id) => observation(id, 'after-run'));
		const run = await runPack(fake, {
			component: 'example-option',
			workers: 1,
			...(given ? { index: given } : {}),
		});
		expect(new Set(fake.rendered).size).toBe(config.entries.length);
		expect(run.selection.reason).toMatch(reason);
	});

	it('refuses a tag that is not the library’s', async () => {
		await expect(
			runPack(
				host(() => null),
				{ component: 'other-thing' }
			)
		).rejects.toThrow(/other-thing is not one of the library's components/);
	});

	it('writes, from a full build, which cases render each tag', async () => {
		const run = await runPack(
			host((id) => (id === 'checks--select-open' ? null : observation(id, 'after-run'))),
			{ workers: 1 }
		);
		expect(run.index?.bundle).toBe('sha256:bundle');
		expect(run.index?.cases['example-option']).toEqual(['example-select--default']);
		expect(run.index?.cases['example-dropdown']).toEqual([]);
	});
});

describe('schema inspection during pack and coverage runs (#2767)', () => {
	it('bounds concurrent inspect calls to workers, forwards timeoutMs, and retries a transient failure once', async () => {
		const tags: [string, string | undefined][] = [
			['example-field', 'example-field--default'],
			['example-select', 'example-select--default'],
			['example-option', 'example-select--default'],
			['example-dropdown', 'example-dropdown--default'],
		];
		let active = 0;
		let peak = 0;
		const seenTimeouts: Array<number | undefined> = [];
		const attempts = new Map<string, number>();
		const schemas = await runSchemas(
			{
				config,
				inspect: async (id, timeoutMs) => {
					active++;
					peak = Math.max(peak, active);
					seenTimeouts.push(timeoutMs);
					try {
						await new Promise((resolve) => setTimeout(resolve, 10));
						const count = (attempts.get(id) ?? 0) + 1;
						attempts.set(id, count);
						if (id === 'example-field--default' && count === 1) {
							throw new Error('Specimen deadline exceeded after 15000ms while opening the page');
						}
						return null;
					} finally {
						active--;
					}
				},
			},
			tags,
			{ workers: 2, timeoutMs: 25_000 }
		);
		expect(peak).toBeLessThanOrEqual(2);
		expect(attempts.get('example-field--default')).toBe(2);
		expect(seenTimeouts.every((timeout) => timeout === 25_000)).toBe(true);
		expect(schemas.map((schema) => schema.tag)).toEqual(tags.map(([tag]) => tag));
	});

	it('does not retry a permanent plugin error and caps transient retries at one', async () => {
		let permanentAttempts = 0;
		await expect(
			runSchemas(
				{
					config,
					inspect: async () => {
						permanentAttempts++;
						throw new Error('Plugin schema loader crashed');
					},
				},
				[['example-field', 'example-field--default']],
				{ workers: 1 }
			)
		).rejects.toThrow('Plugin schema loader crashed');
		expect(permanentAttempts).toBe(1);

		let transientAttempts = 0;
		await expect(
			retryTransientInspect(async () => {
				transientAttempts++;
				throw new Error('net::ERR_NO_BUFFER_SPACE at http://127.0.0.1:9/specimen.html');
			})
		).rejects.toThrow('net::ERR_NO_BUFFER_SPACE');
		expect(transientAttempts).toBe(2);
	});
});
