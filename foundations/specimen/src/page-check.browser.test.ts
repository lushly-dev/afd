import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpecimenBench } from './bench.js';
import { hostBinaryPath } from './host.js';
import { checkPage } from './page-check.js';

let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-page-check-')));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function write(path: string, source: string): Promise<void> {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), source);
}

const draft = (render: string, story = '') => `
export default { title: 'Draft' };
export const Page = {
	${story}
	render: () => { const main = document.createElement('main'); ${render} return main; },
};`;

describe('checkPage in a browser', () => {
	it('opens a draft in the preview of a project whose own stories do not load', async () => {
		await write(
			'specimen.config.json',
			'{ "stories": ["src/*.stories.ts"], "preview": "preview.ts", "test": { "include": ["none"] } }'
		);
		await write('preview.ts', `document.documentElement.lang = 'en'; window.library = 'loaded';`);
		await write('src/broken.stories.ts', 'export default {');
		// Neither the tag nor the characters in the name keep it from being checked.
		const file = 'drafts/[new](1).stories.ts';
		await write(
			file,
			draft(
				`if (window.library !== 'loaded') throw new Error('no preview'); main.innerHTML = '<h1>New</h1>';`,
				`tags: ['!test'],`
			)
		);
		const result = await checkPage({ file }, { root });
		expect(result).toMatchObject({ valid: true, errors: [], stories: [{ story: 'Page' }] });
	});

	it('keeps the picture of each draft, and none of a page that no longer draws', async () => {
		await write('one.stories.ts', draft(`main.innerHTML = '<h1>One</h1>';`));
		await write('two.stories.ts', draft(`main.innerHTML = '<h1>Two</h1>';`));
		const picture = async (file: string) =>
			(await checkPage({ file }, { root })).stories[0]?.screenshot ?? null;
		const one = await picture('one.stories.ts');
		const two = await picture('two.stories.ts');
		await Promise.all([one, two].map((path) => access(path as string)));
		expect(one).not.toBe(two);

		await write('one.stories.ts', draft(`throw new Error('gone');`));
		expect(await picture('one.stories.ts')).toBeNull();
		await expect(access(one as string)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('keeps the picture of a story that names its own id among its pictures', async () => {
		await write(
			'src/one.stories.ts',
			draft(`main.innerHTML = '<h1>One</h1>';`, `parameters: { __id: '../../../../out' },`)
		);
		const { stories } = await checkPage({ file: 'src/one.stories.ts' }, { root });
		expect(dirname(stories[0]?.screenshot ?? '')).toBe(
			join(root, '.specimen/pages/src/one.stories')
		);
		expect(await readdir(root)).not.toContain('out.png');
	});

	it('says what it could not look at', async () => {
		await write(
			'closed.stories.ts',
			draft(`
				const host = document.createElement('div');
				host.attachShadow({ mode: 'closed' }).innerHTML = '<input>';
				main.append(host);`)
		);
		const check = async (theme?: 'dark' | 'high-contrast') => {
			const context = theme ? { context: { theme } } : {};
			const { stories } = await checkPage({ file: 'closed.stories.ts', ...context }, { root });
			return stories[0]?.notChecked;
		};
		const closed = expect.stringContaining('Closed shadow content');
		expect(await check()).toEqual([closed]);
		expect(await check('dark')).toEqual([closed, expect.stringContaining('dark theme')]);
		await write('specimen.config.json', '{ "stories": ["*.stories.ts"], "preview": "preview.ts" }');
		await write(
			'preview.ts',
			`export default { globalTypes: { theme: { toolbar: { items: ['light', 'dark'] } } } };`
		);
		expect(await check('dark')).toEqual([closed]);
		expect(await check('high-contrast')).toEqual([
			closed,
			expect.stringContaining('Context mismatch'),
		]);
	});

	it('does not vouch for closed content written as declarative markup', async () => {
		await write(
			'one.stories.ts',
			draft(
				`main.setHTMLUnsafe('<template shadowrootmode="closed"><input><demo-unseen></demo-unseen></template>');`
			)
		);
		const { stories } = await checkPage({ file: 'one.stories.ts' }, { root });
		expect(stories[0]?.notChecked).toEqual([expect.stringContaining('declarative shadow content')]);
	});

	it('finds an undefined element the page adds beside its root', async () => {
		await write(
			'one.stories.ts',
			draft(`document.body.append(document.createElement('demo-dialgo'));`)
		);
		const { stories } = await checkPage({ file: 'one.stories.ts' }, { root });
		expect(stories[0]).toMatchObject({ valid: false, undefinedElements: ['demo-dialgo'] });
	});

	it('fails, rather than faulting the page, when the host dies while it opens', async () => {
		await write('one.stories.ts', draft(`main.innerHTML = '<h1>One</h1>';`));
		const host = join(root, 'host.cjs');
		await writeFile(
			host,
			`#!${process.execPath}
			const real = require('node:child_process').spawn(${JSON.stringify(hostBinaryPath())}, process.argv.slice(2), {
				stdio: ['pipe', 'inherit', 'inherit'],
			});
			real.on('exit', (code) => process.exit(code ?? 1));
			process.stdin.on('end', () => real.stdin.end());
			process.stdin.on('data', (chunk) => {
				if (chunk.includes('"op":"render"')) process.exit(3);
				real.stdin.write(chunk);
			});`,
			{ mode: 0o755 }
		);
		vi.stubEnv('SPECIMEN_HOST_BINARY', host);
		try {
			await expect(checkPage({ file: 'one.stories.ts' }, { root })).rejects.toThrow(
				'Specimen host exited (code 3'
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('fails, rather than faulting the page, without a browser', async () => {
		await write('one.stories.ts', draft(`main.innerHTML = '<h1>One</h1>';`));
		await expect(
			checkPage({ file: 'one.stories.ts' }, { root, executablePath: join(root, 'no-browser') })
		).rejects.toMatchObject({ code: 'BROWSER_UNAVAILABLE' });
		// This one is there, and stops as it starts, after the host has opened.
		const broken = join(root, 'broken-browser');
		await writeFile(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
		await expect(
			checkPage({ file: 'one.stories.ts' }, { root, executablePath: broken })
		).rejects.toMatchObject({
			code: 'BROWSER_UNAVAILABLE',
			message: expect.stringContaining('Chromium did not start'),
		});
	});

	it('checks a draft beside a bench, at the size asked for', async () => {
		await write('specimen.config.json', '{ "stories": ["src/*.stories.ts"] }');
		await write('src/kept.stories.ts', draft(`main.innerHTML = '<h1>Kept</h1>';`));
		await write('drafts/new.stories.ts', draft('console.error(innerWidth);'));
		const bench = await createSpecimenBench({ root });
		try {
			const result = await bench.pageCheck?.({
				file: 'drafts/new.stories.ts',
				context: { viewport: { width: 375, height: 812 } },
			});
			expect(result?.stories[0]?.errors).toEqual([{ kind: 'console', message: '375' }]);
		} finally {
			await bench.close();
		}
	});
});
