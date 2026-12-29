import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPage, summarizePage } from './page-check.js';
import type { AxeFinding, StoryRun } from './types.js';
import { undefinedElement } from './undefined-elements.js';

const finding = (id: string, targets: string[], details: string[] = []): AxeFinding => ({
	id,
	impact: 'serious',
	help: `help for ${id}`,
	targets,
	details,
});

const look = (violations: AxeFinding[], incompleteChecks: AxeFinding[] = []) => ({
	status: violations.length ? 'failed' : 'passed',
	violations,
	incompleteChecks,
});

/** A run with the parts a summary reads. */
function run(outcome: object, { errors = [], reasons = [] }: Record<string, string[]> = {}) {
	return {
		outcome: { failures: [], a11y: look([]), ...outcome },
		observation: {
			channels: { console: { errors, warnings: [] }, visual: { path: '/project/page.png' } },
			completeness: { visual: { reasons } },
		},
	} as unknown as StoryRun;
}

const summarize = (of: StoryRun) =>
	summarizePage({ id: 'draft--page', exportName: 'Page' }, of, '/project');

describe('summarizePage', () => {
	it('lists the rules the settled page breaks, in place of their failure message', () => {
		const { valid, errors, accessibility } = summarize(
			run({
				settled: look([
					finding('label', ['#a', '#b', '#c', '#d', '#e', '#f', '#g'], ['Fix\n  this']),
				]),
				failures: [{ category: 'settled-a11y', message: 'label: #a' }],
			})
		);
		expect(errors).toEqual([]);
		expect(valid).toBe(false);
		expect(accessibility).toEqual({
			checked: true,
			violations: [
				{
					rule: 'label',
					impact: 'serious',
					help: 'help for label',
					targets: ['#a', '#b', '#c', '#d', '#e'],
					more: 2,
					detail: 'Fix this',
				},
			],
			undecided: [],
		});
	});

	it('does not fault a page for what it had not yet drawn when its play ended', () => {
		const early = look([finding('button-name', ['button'])], [finding('color-contrast', ['p'])]);
		const failures = [{ category: 'a11y', message: 'button-name: button' }];
		expect(summarize(run({ a11y: early, settled: look([]), failures }))).toMatchObject({
			valid: true,
			accessibility: { checked: true, undecided: [] },
		});
		// Without a settled look, the early one is all there is.
		expect(summarize(run({ a11y: early, failures }))).toMatchObject({ valid: false, errors: [] });
	});

	it('keeps an uncaught error once, though the console repeats it', () => {
		const { errors } = summarize(
			run(
				{ failures: [{ category: 'error', message: 'Uncaught error: late' }] },
				{ errors: ['late', 'at /project/src/draft.ts', 'src', 'src'] }
			)
		);
		expect(errors).toEqual([
			{ kind: 'page', message: 'Uncaught error: late' },
			{ kind: 'console', message: 'at ./src/draft.ts' },
			// Part of another message, but an error of its own.
			{ kind: 'console', message: 'src' },
		]);
	});

	it('does not pass a page whose accessibility check failed without a violation', () => {
		const settled = { ...look([]), status: 'failed', reason: 'axe failed' };
		const failures = [{ category: 'settled-a11y', message: 'axe failed' }];
		expect(summarize(run({ settled, failures }))).toMatchObject({
			valid: false,
			errors: [{ kind: 'accessibility', message: 'axe failed' }],
			accessibility: { checked: false, reason: 'axe failed' },
		});
	});

	it('names only the elements nothing defines among what the capture could not show', () => {
		const reasons = ['A running animation makes this a sample.', undefinedElement('demo-buton')];
		expect(summarize(run({}, { reasons }))).toMatchObject({
			valid: false,
			undefinedElements: ['demo-buton'],
			notChecked: [],
		});
	});

	it('says how many errors it left out', () => {
		const errors = Array.from({ length: 12 }, (_, index) => `error ${index}!`);
		const page = summarize(run({}, { errors }));
		expect([page.errors.length, page.moreErrors]).toEqual([10, 2]);
	});
});

describe('checkPage', () => {
	let parent: string;
	let root: string;
	beforeEach(async () => {
		parent = await realpath(await mkdtemp(join(tmpdir(), 'specimen-page-check-')));
		root = join(parent, 'project');
		await mkdir(root);
	});
	afterEach(() => rm(parent, { recursive: true, force: true, maxRetries: 10 }));

	it('refuses a link that leads out of the project', async () => {
		await writeFile(join(parent, 'outside.stories.ts'), 'export default {};');
		await symlink(join(parent, 'outside.stories.ts'), join(root, 'draft.stories.ts'));
		await expect(checkPage({ file: 'draft.stories.ts' }, { root })).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});

	it('goes without a configuration only when none was named', async () => {
		await expect(
			checkPage({ file: 'draft.stories.ts' }, { root, configFile: 'other.json' })
		).rejects.toMatchObject({ code: 'ENOENT', message: expect.stringContaining('other.json') });
	});

	it('names the configuration it could not read, since the caller named only the page', async () => {
		await writeFile(join(root, 'specimen.config.json'), '{');
		await expect(checkPage({ file: 'draft.stories.ts' }, { root })).rejects.toThrow(
			join(root, 'specimen.config.json')
		);
	});
});
