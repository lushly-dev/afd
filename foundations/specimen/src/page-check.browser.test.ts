import {
	access,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from 'node:fs/promises';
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
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));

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

	it('judges a component inside its shadow root once its transition, and what that starts, has ended', async () => {
		// The end of the first fade starts a second, on the component's next frame.
		await write(
			'fade.stories.ts',
			`customElements.define('fade-in', class extends HTMLElement {
				connectedCallback() {
					const root = this.attachShadow({ mode: 'open' });
					root.innerHTML = '<p style="background:#fff;color:#eee;transition:color .3s">Watered</p>';
					const text = root.querySelector('p');
					text.addEventListener('transitionend', () => requestAnimationFrame(() => { text.style.color = '#111'; }), { once: true });
					getComputedStyle(text).color;
					text.style.color = '#ddd';
				}
			});
			${draft(`main.innerHTML = '<fade-in></fade-in>';`)}`
		);
		expect(await checkPage({ file: 'fade.stories.ts' }, { root })).toMatchObject({
			valid: true,
			stories: [{ accessibility: { checked: true, violations: [] } }],
		});
	});

	it('photographs a page after its entrance animation, and one that never stops moving', async () => {
		const page = (style: string) =>
			draft(`main.innerHTML = '<style>${style}</style><h1>Beds</h1><i></i>';`);
		const again = `const again = () => { main.querySelector('i').animate([{ opacity: 0 }, { opacity: 0 }], 100).onfinish = again; };
			requestAnimationFrame(again);`;
		await write('still.stories.ts', page(''));
		await write('fade.stories.ts', page('@keyframes in{from{opacity:0}}h1{animation:in .4s}'));
		await write('busy.stories.ts', draft(`main.innerHTML = '<h1>Beds</h1><i></i>'; ${again}`));
		const pictures = await Promise.all(
			['still', 'fade', 'busy'].map(async (name) => {
				const { stories } = await checkPage({ file: `${name}.stories.ts` }, { root });
				return readFile(stories[0]?.screenshot as string);
			})
		);
		expect(pictures.map((picture) => picture.equals(pictures[0] as Buffer))).toEqual([
			true,
			true,
			true,
		]);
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

	// The stand-in host is a script, which Windows cannot start as a program.
	it.skipIf(process.platform === 'win32')(
		'fails, rather than faulting the page, when the host dies while it opens',
		async () => {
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
		}
	);

	it('fails, rather than faulting the page, without a browser', async () => {
		await write('one.stories.ts', draft(`main.innerHTML = '<h1>One</h1>';`));
		await expect(
			checkPage({ file: 'one.stories.ts' }, { root, executablePath: join(root, 'no-browser') })
		).rejects.toMatchObject({ code: 'BROWSER_UNAVAILABLE' });
		// This one is there, and stops as it starts, after the host has opened: Node refuses Chromium's options.
		await expect(
			checkPage({ file: 'one.stories.ts' }, { root, executablePath: process.execPath })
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
