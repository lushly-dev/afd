import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CopyTargetV1, lineFor, told } from './reference.js';

const SHOP = { slug: 'winter-shop', name: 'Winter shop' };
const HOME = { active: null, section: 'projects', path: '' };

/** The line `what` gets where main shows `main`, in Winter shop unless `project` says otherwise. */
function line(
	what: CopyTargetV1 | undefined,
	main: { active?: string; section?: string | null; path?: string } = {},
	{ project = SHOP as object | null, title = 'Launch post', name = 'Winter shop', ...shell } = {}
) {
	const answers: Record<string, unknown> = {
		'scope-get': { project },
		'section-get': { ...HOME, ...main },
		'project-get': { ...SHOP, name, parts: [{ id: 'prt_1', title: 'Home page' }] },
		'document-get': title && { title },
	};
	const call = vi.fn(async (command: string, _input?: unknown) => ({ data: answers[command] }));
	const host = {
		appList: [{ instance: 'icons', title: 'Icon Kit' }],
		route: 'home',
		shadowRoot: null,
		...shell,
	};
	return lineFor(host as never, call as never, what);
}
const open = (main: Parameters<typeof line>[1], shell?: object) =>
	line(undefined, main, shell as never);

afterEach(() => vi.unstubAllGlobals());

describe('a line to copy for an agent (D262)', () => {
	it('says what a thing is, and the call that finds it', async () => {
		expect(await line({ document: 'doc_1' })).toBe(
			'“Launch post”, a document in Loam: document-get {"document":"doc_1"}'
		);
		expect(await line({ project: 'winter-shop' })).toBe(
			'“Winter shop”, a project in Loam: project-get {"project":"winter-shop"}'
		);
		expect(await line({ project: 'winter-shop', part: 'prt_1' })).toBe(
			'“Home page”, the part prt_1 of the project “Winter shop” in Loam: project-get {"project":"winter-shop"}'
		);
	});

	it('keeps a name on one line, inside its quotes, short, and all of it to be seen', async () => {
		const named = async (name: string) =>
			(await line({ project: 'winter-shop' }, {}, { name })).split(', a project')[0];
		expect(await named('One\n two” then “three')).toBe('“One two" then "three”');
		// A next line, a line separator, an escape, a right-to-left override and a letter written in invisible tags.
		expect(await named('a\u0085b\u2028c\u001b[201~d\u202ee\u{e0041}f\u200bg')).toBe(
			'“a b c [201~defg”'
		);
		// The joiner that makes a family of two, and Persian's, stay.
		expect(await named('👩\u200d👧 می\u200cخواهم')).toBe('“👩\u200d👧 می\u200cخواهم”');
		expect(await named('🌸'.repeat(100))).toBe(`“${'🌸'.repeat(80)}”`);
	});

	it('names what main shows: an app, a document or the project', async () => {
		expect(await open({ active: 'icons', path: 'sets/one' })).toBe(
			'“Icon Kit”, an app in the project “Winter shop” (winter-shop) in Loam, open at sets/one: app-get {"instance":"icons"}'
		);
		// The whole of where it is open, on one line.
		const long = `sets/${'a'.repeat(900)}`;
		expect(await open({ active: 'icons', path: `${long}\u2028 “b”/detail` })).toContain(
			`open at ${long}%E2%80%A8%20%E2%80%9Cb%E2%80%9D/detail:`
		);
		expect(await open({ active: 'icons' }, { project: null })).toBe(
			'“Icon Kit”, an app in Loam: app-get {"instance":"icons"}'
		);
		expect(await open({ section: 'documents', path: 'doc_1' })).toContain('“Launch post”');
		for (const section of [null, 'projects', 'documents'])
			expect(await open({ section }), `${section}`).toContain('“Winter shop”, a project');
	});

	it('names nothing where main shows none of them', async () => {
		const first = 'open a project, a document or an app first';
		for (const main of [
			// A page is not the project, whichever one is active.
			{ section: 'inbox', path: 'ntf_1' },
			{ section: 'account' },
			{ section: 'settings' },
		])
			await expect(open(main), JSON.stringify(main)).rejects.toThrow(first);
		for (const section of [null, 'documents'])
			await expect(open({ section }, { project: null }), `${section}`).rejects.toThrow(first);
		// "Nothing here", and a mounted server's view, are over what the kernel has open.
		const opened = { section: 'documents', path: 'doc_1' };
		await expect(open(opened, { route: 'not-found' })).rejects.toThrow(first);
		const covered = { querySelector: () => ({}) };
		await expect(open(opened, { shadowRoot: covered })).rejects.toThrow(first);
	});

	it('names nothing the presser may not read', async () => {
		const refused = async () => ({ error: { code: 'NOT_FOUND' } });
		for (const what of [{ document: 'doc_1' }, { project: 'winter-shop' }, undefined])
			await expect(
				lineFor({ appList: [], route: 'home', shadowRoot: null }, refused as never, what),
				JSON.stringify(what)
			).rejects.toThrow('it cannot be read');
		// Also when it is what main shows, and when the part has gone.
		await expect(open({ section: 'documents', path: 'doc_1' }, { title: '' })).rejects.toThrow(
			'it cannot be read'
		);
		await expect(line({ project: 'winter-shop', part: 'prt_2' })).rejects.toThrow();
	});

	it('asks what main shows as the presser, not of the page, which may be somebody else’s by then', async () => {
		const page = {
			appList: [],
			route: 'home' as const,
			shadowRoot: null,
			readState: async () => ({ ...HOME, project: { slug: 'meadow', name: 'Meadow' } }),
		};
		const refused = async () => ({ error: { code: 'NOT_SIGNED_IN' } });
		await expect(lineFor(page, refused as never, {})).rejects.toThrow('it cannot be read');
	});

	it('says that it was copied, or why nothing was', async () => {
		vi.stubGlobal('navigator', { clipboard: {} });
		const settled = async (write: Promise<unknown>, given: Promise<unknown>) => {
			const [written, line] = await Promise.allSettled([write, given]);
			return told(written, line);
		};
		const refused = () => Promise.reject(new Error('denied'));
		// Without the name, since the toast may outlast who may read it.
		expect(await settled(Promise.resolve(), Promise.resolve())).toEqual({
			message: 'Copied. Paste it to an agent to show it what you mean',
			tone: 'success',
		});
		const why = async (given: Promise<unknown>) => (await settled(refused(), given)).message;
		expect(await why(open({ section: 'inbox' }))).toBe(
			'Nothing was copied: open a project, a document or an app first'
		);
		// Its own words, never those of a fault.
		expect(await why(refused())).toBe('Nothing was copied: it cannot be read');
		expect(await why(Promise.resolve())).toContain('allow this page to use the clipboard');
		// A page that is not served securely has no clipboard to allow.
		vi.stubGlobal('navigator', {});
		expect(await why(Promise.resolve())).toContain('HTTPS');
	});
});
