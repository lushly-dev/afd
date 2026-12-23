/** The `specimen-page-check` scenarios (`page-check/`), run against the command in a project each. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInProcessExecutor, parseScenarioFile } from '@lushly-dev/afd-testing';
import { executeSpecimenPageCheck } from '@lushly-dev/specimen-afd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCENARIOS = fileURLToPath(new URL('./page-check/', import.meta.url));

let parent: string;
let root: string;
beforeEach(async () => {
	parent = await realpath(await mkdtemp(join(tmpdir(), 'specimen-page-check-')));
	root = join(parent, 'project');
	await mkdir(join(root, 'src'), { recursive: true });
});
afterEach(() => rm(parent, { recursive: true, force: true }));

async function write(path: string, source: string): Promise<void> {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), source);
}

const page = (body: string) => `
customElements.define('demo-button', class extends HTMLElement {
	connectedCallback() { this.innerHTML = '<button type="button">Save</button>'; }
});
export default { title: 'Draft' };
export const Page = {
	render: () => {
		const main = document.createElement('main');
		${body}
		return main;
	},
};
`;

const DRAFT = page(`
		console.error('no settings');
		main.innerHTML = '<h1>Settings</h1><input type="text"><demo-buton></demo-buton>';`);
const FIXED = page(`
		main.innerHTML = '<h1>Settings</h1><label>Name <input type="text"></label><demo-button></demo-button>';`);

interface Job {
	name: string;
	prepare: () => Promise<void>;
	/** What the author does before a step, counted from 0. */
	before?: Record<number, () => Promise<void>>;
}

const jobs: Job[] = [
	{
		name: '01-check-a-draft-and-fix-it',
		prepare: () => write('src/draft.stories.ts', DRAFT),
		before: { 1: () => write('src/draft.stories.ts', FIXED) },
	},
	{
		name: '02-page-that-does-not-load',
		prepare: async () => {
			await write(
				'src/unparsed.stories.ts',
				'export default { title: "Draft" };\nexport const = 1;'
			);
			await write(
				'src/unresolved.stories.ts',
				`import './missing.js';\nexport default { title: 'Draft' };\nexport const Page = { render: () => document.createElement('p') };`
			);
			await write('src/plain.ts', 'export const answer = 42;');
		},
	},
	{
		name: '03-file-outside-the-project',
		prepare: () => write('../other/page.stories.ts', FIXED),
	},
];

describe('specimen-page-check scenarios', () => {
	it.each(jobs)('$name', async ({ name, prepare, before }) => {
		await prepare();
		const parsed = await parseScenarioFile(join(SCENARIOS, `${name}.scenario.yaml`));
		if (!parsed.success) throw new Error(parsed.error);
		let step = 0;
		const run = await createInProcessExecutor({
			handler: async (command, input) => {
				expect(command).toBe('specimen-page-check');
				await before?.[step++]?.();
				return executeSpecimenPageCheck(input, { root });
			},
		}).execute(parsed.scenario);
		const failures = run.stepResults
			.filter(({ outcome }) => outcome !== 'pass')
			.map(({ stepId, error, commandResult }) => ({
				step: stepId,
				error: error?.message,
				got: commandResult,
			}));
		expect(failures).toEqual([]);
		expect(run.outcome).toBe('pass');
	});
});
