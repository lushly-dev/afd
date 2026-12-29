import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSpecimenBench, type SpecimenBench } from './bench.js';
import { contractRunSchema } from './schema.js';
import { STATE_SUGGESTIONS } from './state-contract.js';
import type { ContractRun } from './types.js';

// `component-state@1` on real plays (spec section 4.3): each failing element breaks one rule and
// fails on its code alone, and the passing elements hold every rule, including the cases the
// specification names: a child's event stopped inside the shadow tree, an echo a task later and
// a commit `change` after edits.
const root = resolve(import.meta.dirname, '../fixtures/state');
const STATE_CODES = new Set(Object.keys(STATE_SUGGESTIONS));

describe('component-state@1', () => {
	let bench: SpecimenBench;
	let run: ContractRun;
	const stateOf = (tag: string) =>
		run.findings.filter(
			(finding) => finding.file === `./src/${tag}.stories.ts` && STATE_CODES.has(finding.code)
		);
	const codesOf = (tag: string) => stateOf(tag).map((finding) => finding.code);
	beforeAll(async () => {
		bench = await createSpecimenBench({ root });
		run = await bench.contract();
	}, 180_000);
	afterAll(async () => {
		await bench.close();
	});

	it('runs every play', () => {
		expect(run.cases.failed).toEqual([]);
		expect(run.rules).toEqual(['fastbot-parity@1', 'component-state@1']);
		expect(contractRunSchema.parse(run)).toBeTruthy();
	});

	it.each([
		['s-good'],
		['s-stateless'],
		['s-stops-child'],
		['s-form-good'],
		['s-form-patched'],
		['s-form-entries'],
		['s-commit'],
		['s-overlay-good'],
	])('finds nothing wrong with %s', (tag) => {
		expect(codesOf(tag)).toEqual([]);
	});

	it.each([
		['s-undeclared', 'MISSING_STATE_DECLARATION'],
		['s-no-person', 'MISSING_PERSON_EVIDENCE'],
		['s-no-script', 'MISSING_SCRIPT_EVIDENCE'],
		['s-no-claim', 'MISSING_SCRIPT_EVIDENCE'],
		['s-not-applied', 'STATE_NOT_APPLIED'],
		['s-form-stale', 'STATE_NOT_APPLIED'],
		['s-not-announced', 'STATE_NOT_ANNOUNCED'],
		['s-overlay-quiet', 'STATE_NOT_ANNOUNCED'],
		['s-twice', 'STATE_ANNOUNCED_TWICE'],
		['s-leaks-child', 'STATE_ANNOUNCED_TWICE'],
		['s-overlay-twice', 'STATE_ANNOUNCED_TWICE'],
		['s-detail', 'STATE_DETAIL_MISMATCH'],
		['s-range', 'STATE_DETAIL_MISMATCH'],
		['s-overlay-reason-echo', 'STATE_DETAIL_MISMATCH'],
		['s-overlay-no-reason', 'STATE_DETAIL_MISMATCH'],
		['s-unchanged', 'STATE_ANNOUNCED_UNCHANGED'],
		['s-overlay-echo-unchanged', 'STATE_ANNOUNCED_UNCHANGED'],
		['s-noisy', 'STATE_WRITE_NOT_QUIET'],
		['s-overlay-extra', 'STATE_WRITE_NOT_QUIET'],
	])('flags %s as only %s', (tag, code) => {
		expect(codesOf(tag)).toEqual([code]);
	});

	it('asks a tag with no module, and so no story file, to declare its state', () => {
		expect(
			run.findings
				.filter((finding) => finding.component === 's-pathless')
				.map(({ code, file }) => ({ code, file }))
		).toEqual([{ code: 'MISSING_STATE_DECLARATION', file: undefined }]);
	});

	it('names the component, the property and the story, with a suggestion', () => {
		const [finding] = stateOf('s-twice');
		expect(finding).toMatchObject({
			component: 's-twice',
			property: 'value',
			story: 'state-s-twice--default',
			suggestion: STATE_SUGGESTIONS.STATE_ANNOUNCED_TWICE,
		});
		expect(finding?.message).toBe(
			"One person's action on <s-twice>'s value emitted 'change' 2 times."
		);
	});

	it('holds a tag on the error list at error, and the rest at the default warning', () => {
		expect(stateOf('s-not-announced').map((finding) => finding.severity)).toEqual(['error']);
		expect(stateOf('s-twice').map((finding) => finding.severity)).toEqual(['warning']);
	});

	it('keeps the state channel only in contract and coverage runs', async () => {
		const story = await bench.run({ id: 'state-s-good--default' });
		expect('outcome' in story ? story.outcome.status : null).toBe('passed');
		expect('observation' in story && story.observation?.channels.evidence).toBeTruthy();
		if ('observation' in story) expect(story.observation?.channels.evidence.state).toBeUndefined();
	}, 60_000);
});

// Regression (#5637): a State story whose component updates its DOM on an animation frame must pass
// under both `bench.contract()` (state recorder installed) and `bench.run()` (no recorder).
describe('State story timing across runners (#5637)', () => {
	let tempRoot: string;
	let bench: SpecimenBench;

	beforeAll(async () => {
		tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'specimen-state-timing-')));
		const write = async (path: string, content: string) => {
			const target = join(tempRoot, path);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, content);
		};
		const evidenceImport = JSON.stringify(
			resolve(import.meta.dirname, 'evidence.ts').replaceAll('\\', '/')
		);

		await write(
			'specimen.config.json',
			JSON.stringify({
				stories: ['src/*.stories.ts'],
				manifest: './custom-elements.json',
				guides: ['src/*.guide.json'],
				contract: { state: { default: 'error' } },
			})
		);
		await write(
			'custom-elements.json',
			JSON.stringify({
				schemaVersion: '1.0.0',
				modules: [
					{
						kind: 'javascript-module',
						path: 'src/s-async-draw.ts',
						declarations: [
							{
								kind: 'class',
								name: 'SAsyncDraw',
								customElement: true,
								tagName: 's-async-draw',
								members: [
									{ kind: 'field', name: 'value', type: { text: 'string' } },
									{ kind: 'field', name: 'open', type: { text: 'boolean' } },
								],
								events: [{ name: 'change' }, { name: 'open-change' }],
							},
						],
					},
				],
			})
		);
		await write(
			'src/s-async-draw.guide.json',
			JSON.stringify({
				tag: 's-async-draw',
				state: [
					{ binds: 'control', property: 'value', event: 'change', kind: 'text' },
					{
						binds: 'view',
						property: 'open',
						event: 'open-change',
						lifecycle: true,
						reasons: ['dismiss'],
					},
				],
			})
		);
		await write(
			'src/s-async-draw.ts',
			`
class SAsyncDraw extends HTMLElement {
	#value = 'a';
	#open = false;
	#renderQueued = false;
	#openQueued = false;

	connectedCallback(): void {
		if (this.shadowRoot) return;
		const root = this.attachShadow({ mode: 'open' });
		root.innerHTML =
			'<button type="button" data-pick="b">Pick B</button>' +
			'<button type="button" data-dismiss>Dismiss</button>' +
			'<output></output>';
		root.querySelector('[data-pick="b"]')?.addEventListener('click', () => {
			if (this.#value === 'b') return;
			this.#value = 'b';
			this.#scheduleValueDraw();
			this.dispatchEvent(
				new CustomEvent('change', { detail: { value: this.#value }, bubbles: true, composed: true })
			);
		});
		root.querySelector('[data-dismiss]')?.addEventListener('click', () => {
			if (!this.#open) return;
			this.#open = false;
			this.#scheduleOpenDraw();
			this.dispatchEvent(
				new CustomEvent('open-change', {
					detail: { open: false, reason: 'dismiss' },
					bubbles: true,
					composed: true,
				})
			);
		});
		const output = root.querySelector('output');
		if (output) output.textContent = this.#value;
	}

	get value(): string {
		return this.#value;
	}
	set value(next: string) {
		this.#value = String(next);
		this.#scheduleValueDraw();
	}

	get open(): boolean {
		return this.#open;
	}
	set open(next: boolean) {
		const normalized = Boolean(next);
		if (normalized === this.#open) return;
		this.#open = normalized;
		this.#scheduleOpenDraw();
		this.dispatchEvent(
			new CustomEvent('open-change', {
				detail: { open: this.#open },
				bubbles: true,
				composed: true,
			})
		);
	}

	#scheduleValueDraw(): void {
		if (this.#renderQueued) return;
		this.#renderQueued = true;
		requestAnimationFrame(() => {
			this.#renderQueued = false;
			const output = this.shadowRoot?.querySelector('output');
			if (output) output.textContent = this.#value;
		});
	}

	#scheduleOpenDraw(): void {
		if (this.#openQueued) return;
		this.#openQueued = true;
		queueMicrotask(() => {
			requestAnimationFrame(() => {
				this.#openQueued = false;
				this.toggleAttribute('open', this.#open);
			});
		});
	}
}

if (!customElements.get('s-async-draw')) customElements.define('s-async-draw', SAsyncDraw);
`
		);
		await write(
			'src/s-async-draw.stories.ts',
			`
import { claim, person, script } from ${evidenceImport};
import './s-async-draw.ts';

const assertEqual = (actual: unknown, expected: unknown, label: string) => {
	if (actual !== expected)
		throw new Error(\`\${label}: expected \${JSON.stringify(actual)} to be \${JSON.stringify(expected)}\`);
};

const meta = {
	title: 'State/s-async-draw',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'Async-rendering component-state@1 fixture.' } } },
};
export default meta;

export const State = {
	render: () => document.createElement('s-async-draw'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-async-draw') as HTMLElement & {
			value: string;
			open: boolean;
		};
		const pickB = element.shadowRoot?.querySelector('[data-pick="b"]') as HTMLElement;
		const dismiss = element.shadowRoot?.querySelector('[data-dismiss]') as HTMLElement;
		const output = element.shadowRoot?.querySelector('output') as HTMLElement;

		await person(element, 'value', () => pickB.click());
		assertEqual(output.textContent, 'b', 'after person(value)');

		await script(element, 'value', 'a');
		await claim(element, 'state:value', 'shows-a', () =>
			assertEqual(output.textContent, 'a', 'after script(value)')
		);

		await script(element, 'open', true);
		assertEqual(element.hasAttribute('open'), true, 'after script(open, true)');

		await person(element, 'open', () => dismiss.click());
		assertEqual(element.hasAttribute('open'), false, 'after person(open)');

		await script(element, 'open', true);
		await script(element, 'open', false);
		await claim(element, 'state:open', 'reflects-open', () =>
			assertEqual(element.hasAttribute('open'), false, 'after script(open, false)')
		);
	},
};
`
		);

		bench = await createSpecimenBench({ root: tempRoot });
	}, 60_000);

	afterAll(async () => {
		await bench?.close();
		if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 10 });
	});

	it('passes the same synthetic State story under both bench.contract() and bench.run()', async () => {
		const contract = await bench.contract();
		expect(contract.cases.failed).toEqual([]);
		expect(contract.findings.filter((finding) => STATE_CODES.has(finding.code))).toEqual([]);

		const single = await bench.run({ id: 'state-s-async-draw--state' });
		expect('outcome' in single ? single.outcome.status : null).toBe('passed');
		expect('observation' in single && single.observation?.channels.evidence).toBeTruthy();
		if ('observation' in single)
			expect(single.observation?.channels.evidence.state).toBeUndefined();
	}, 60_000);
});
