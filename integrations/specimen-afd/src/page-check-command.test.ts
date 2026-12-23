import type { PageCheckPage, PageCheckResult } from '@lushly-dev/specimen/types';
import { describe, expect, it } from 'vitest';
import { executeSpecimenCommand, type SpecimenCommandBench } from './commands.js';

const page = (over: Partial<PageCheckPage> = {}): PageCheckPage => ({
	story: 'Page',
	id: 'draft--page',
	valid: true,
	errors: [],
	undefinedElements: [],
	notChecked: [],
	accessibility: { checked: true, violations: [], undecided: [] },
	screenshot: '/project/.specimen/pages/draft/draft--page.png',
	...over,
});
const wrong = page({ valid: false, undefinedElements: ['demo-buton'] });
const unchecked = { checked: false, reason: 'parameters.a11y off', violations: [], undecided: [] };

/** The command's answer when the check found `stories`, or could not run. */
const answer = (
	stories: PageCheckPage[],
	{ errors = [], fails }: { errors?: PageCheckResult['errors']; fails?: Error } = {}
) =>
	executeSpecimenCommand(
		{
			pageCheck: async () => {
				if (fails) throw fails;
				const valid = !errors.length && stories.every((story) => story.valid);
				return { file: './draft.stories.ts', valid, errors, stories };
			},
		} as Partial<SpecimenCommandBench> as SpecimenCommandBench,
		'specimen-page-check',
		{ file: 'draft.stories.ts' }
	);

describe('specimen-page-check', () => {
	it('says in one sentence what to do about the pages it opened', async () => {
		const undecided = [{ rule: 'color-contrast', impact: null, help: 'Contrast', targets: ['p'] }];
		for (const [stories, reasoning] of [
			[[page()], 'Nothing wrong was found'],
			[[page(), wrong], '1 of 2 needs a fix'],
			[[wrong, wrong], '2 of 2 need a fix'],
			[
				[page({ accessibility: { checked: true, violations: [], undecided } })],
				'Nothing wrong was found; look at the accessibility rules left undecided',
			],
		] as const) {
			const result = await answer([...stories]);
			expect(result).toMatchObject({ success: true, reasoning });
			expect(result.warnings).toBeUndefined();
		}
	});

	it('does not let a page read as clean when something was not checked', async () => {
		const result = await answer([
			page({ accessibility: unchecked, notChecked: ['The dark theme was not applied.'] }),
			// This one has a fault to fix first; the next check tells the rest.
			page({ story: 'Other', valid: false, accessibility: unchecked }),
		]);
		const warning = { code: 'NOT_CHECKED', severity: 'caution' };
		expect(result.warnings).toEqual([
			{ ...warning, message: 'Page: Accessibility was not checked: parameters.a11y off' },
			{ ...warning, message: 'Page: The dark theme was not applied.' },
		]);
		expect((await answer([page({ accessibility: unchecked })])).reasoning).toBe(
			'Nothing wrong was found, but not everything was checked'
		);
	});

	it('succeeds for a file with no page to open, and fails when the check could not run', async () => {
		const errors = [{ kind: 'file' as const, message: './draft.stories.ts exports no story' }];
		expect(await answer([], { errors })).toMatchObject({
			success: true,
			data: { valid: false },
			reasoning: 'No page to open: ./draft.stories.ts exports no story',
		});
		expect(await answer([], { fails: new Error('no host') })).toMatchObject({
			success: false,
			error: { code: 'SPECIMEN_PAGE_CHECK_FAILED', message: 'no host' },
		});
	});

	it('says so when the bench cannot check a page', async () => {
		expect(
			await executeSpecimenCommand({} as SpecimenCommandBench, 'specimen-page-check', { file: 'a' })
		).toMatchObject({ success: false, error: { code: 'SPECIMEN_UNSUPPORTED' } });
	});
});
