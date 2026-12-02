/**
 * P2-E8 (phase 2 specification, section 15), its units: `parseRoute` and `formatRoute` over each shape of
 * 6.1, round trips, and hostile paths, each `not-found` or literal text.
 */
import { describe, expect, it } from 'vitest';
import { formatRoute } from './route-format.js';
import { createRouter, parseRoute, type RouteV1, STATE_INFO } from './router.js';

const ORIGIN = 'http://127.0.0.1:4173';

describe.each([`${ORIGIN}/`, `${ORIGIN}/loam/`])('P2-E8: the URL scheme under %s', (base) => {
	const at = (path: string) => new URL(path, base).href;

	const SHAPES: Array<[string, RouteV1]> = [
		['', { kind: 'root' }],
		['acme', { kind: 'workspace', workspace: 'acme' }],
		['acme/~/projects', { kind: 'section', workspace: 'acme', section: 'projects', rest: [] }],
		[
			'acme/~/documents/doc_1234567890',
			{ kind: 'section', workspace: 'acme', section: 'documents', rest: ['doc_1234567890'] },
		],
		['acme/p/atlas', { kind: 'project', workspace: 'acme', project: 'atlas' }],
		[
			'acme/p/atlas/~/projects',
			{ kind: 'section', workspace: 'acme', project: 'atlas', section: 'projects', rest: [] },
		],
		[
			'acme/p/atlas/hello/items/42',
			{
				kind: 'app',
				workspace: 'acme',
				project: 'atlas',
				instance: 'hello',
				rest: ['items', '42'],
			},
		],
		['acme/hello', { kind: 'app', workspace: 'acme', instance: 'hello', rest: [] }],
		[
			'acme/hello/a%20b/c%3Fd/%C3%A9',
			{ kind: 'app', workspace: 'acme', instance: 'hello', rest: ['a b', 'c?d', 'é'] },
		],
	];

	it.each(SHAPES)('P2-E8: parses /%s', (path, route) => {
		expect(parseRoute(at(path), base)).toEqual(route);
	});

	it.each(SHAPES)('P2-E8: formats /%s back to the same URL', (path) => {
		expect(formatRoute(parseRoute(at(path), base), base)).toBe(at(path));
	});

	it('P3-E7: reads the account section at the workspace, its tab as the rest, and never under a project (5.1)', () => {
		expect(parseRoute(at('acme/~/account/passkeys'), base)).toEqual({
			kind: 'section',
			workspace: 'acme',
			section: 'account',
			rest: ['passkeys'],
		});
		expect(parseRoute(at('acme/p/atlas/~/account'), base)).toEqual({ kind: 'not-found' });
		// The join and recovery pages sit at the root, outside every workspace: the shell's router never takes them.
		expect(parseRoute(at('~/join'), base)).toEqual({ kind: 'not-found' });
	});

	it("P4-E1: reads the settings section, at a section and at a key, the key as the fragment (phase 4's 3.5)", () => {
		expect(parseRoute(at('acme/p/atlas/~/settings/hello.general#greeting'), base)).toEqual({
			kind: 'section',
			workspace: 'acme',
			project: 'atlas',
			section: 'settings',
			rest: ['hello.general', 'greeting'],
		});
		expect(parseRoute(at('acme/~/settings'), base)).toEqual({
			kind: 'section',
			workspace: 'acme',
			section: 'settings',
			rest: [],
		});
		// A fragment names a key only under a section: elsewhere it is no part of the route.
		expect(parseRoute(at('acme/~/settings#greeting'), base)).toMatchObject({ rest: [] });
		expect(parseRoute(at('acme/hello#greeting'), base)).toMatchObject({ rest: [] });
		for (const path of [
			'acme/p/atlas/~/settings/hello.general#greeting',
			'acme/~/settings/loam.appearance',
			'acme/~/settings/hello.general#a%20b',
		]) {
			expect(formatRoute(parseRoute(at(path), base), base)).toBe(at(path));
		}
	});

	it('P2-E8: reads /index.html as the root, and a relative URL against the base', () => {
		expect(parseRoute(at('index.html'), base)).toEqual({ kind: 'root' });
		expect(parseRoute('acme', base)).toEqual({ kind: 'workspace', workspace: 'acme' });
	});

	it.each([
		// Elsewhere: another origin, outside the base, a reserved or malformed name.
		['http://evil.example/acme', 'another origin'],
		['//evil.example/acme', 'a scheme-relative URL'],
		['\\\\evil.example\\acme', 'backslashes'],
		['apps', 'a reserved workspace'],
		['assets', 'a reserved workspace'],
		['assets/index-a1.js', "one of the deployment's files"],
		['apps/hello/app-manifest.json', "one of the deployment's files"],
		['mounts/hello/mcp', 'a reserved workspace'],
		['sandbox/proxy.html', 'a reserved workspace'],
		['p', 'a reserved workspace'],
		['~', 'a reserved workspace'],
		['deployment.json', "one of the deployment's files"],
		['404.html', "one of the deployment's files"],
		['Acme', 'an upper-case workspace'],
		['%61cme', 'a percent-encoded workspace, never decoded'],
		['acme//hello', 'an empty segment'],
		['acme/p', 'a project marker with no slug'],
		['acme/p/-atlas', 'a slug off its pattern'],
		['acme/p/__proto__', 'a slug off its pattern'],
		['acme/__proto__', 'an instance off its pattern'],
		['acme/p/atlas/p', 'an instance of `p`'],
		['acme/~', 'a section marker with no section'],
		['acme/~/preferences', 'an unknown section'],
		['acme/~/settings/hello.general#%2E%2E', "a setting's key that decodes to a dot segment"],
		['acme/hello/a%2Fb', 'an encoded slash in the rest'],
		['acme/hello/a%5Cb%2F..', 'an encoded slash and dot segment'],
		['acme/hello/%2E%2E%2F', 'a segment that decodes to ../, which the URL parser keeps'],
		['acme/hello/%E0%A4%A', 'a segment that does not decode'],
		[`acme/hello/${'a'.repeat(10_000)}`, 'a 10,000-character segment'],
		[`acme/hello/${'a'.repeat(600)}/${'b'.repeat(424)}`, 'a rest of 1,025 characters'],
		[`acme/${'a'.repeat(10_000)}`, 'a 10,000-character instance'],
		// A trailing slash, in every shape, and an empty segment anywhere (6.1).
		['acme/', 'a trailing slash'],
		['acme/p/', 'an empty slug'],
		['acme/p/atlas/', 'a trailing slash'],
		['acme/~/projects/', 'a trailing slash'],
		['acme/hello/', 'a trailing slash'],
		['acme/hello/a//b', 'an empty segment in the rest'],
	])('P2-E8: %s is not-found (%s)', (url, _why) => {
		const route = parseRoute(url.startsWith('http') || url.startsWith('/') ? url : at(url), base);
		expect(route).toEqual({ kind: 'not-found' });
	});

	it('P2-E8: holds a rest of exactly 1,024 characters', () => {
		const route = parseRoute(at(`acme/hello/${'a'.repeat(600)}/${'b'.repeat(423)}`), base);
		expect(route).toMatchObject({ kind: 'app', rest: ['a'.repeat(600), 'b'.repeat(423)] });
	});

	it('P2-E8: reads a name that only fits an instance as one, as text', () => {
		expect(parseRoute(at('acme/constructor/x'), base)).toEqual({
			kind: 'app',
			workspace: 'acme',
			instance: 'constructor',
			rest: ['x'],
		});
	});

	it('P2-E8: an encoded dot segment is walked by the URL parser before routing ever sees it', () => {
		// WHATWG resolves `%2E%2E` as `..`, so this names the app `x`, as `/acme/x` does.
		expect(parseRoute(at('acme/hello/%2E%2E/x'), base)).toEqual({
			kind: 'app',
			workspace: 'acme',
			instance: 'x',
			rest: [],
		});
	});

	it('P2-E8: the base without its trailing slash is outside it', () => {
		const root = new URL(base).href;
		if (root.endsWith('/loam/')) expect(parseRoute(root.slice(0, -1), base).kind).toBe('not-found');
	});

	it('P2-E8: holds __proto__ in the rest as literal text, and never as a key', () => {
		const route = parseRoute(at('acme/hello/__proto__'), base);
		expect(route).toEqual({
			kind: 'app',
			workspace: 'acme',
			instance: 'hello',
			rest: ['__proto__'],
		});
		expect(Object.getPrototypeOf(route)).toBe(Object.prototype);
	});

	it('P2-E8: refuses a dot segment, and a not-found route, when formatting', () => {
		const app = { kind: 'app', workspace: 'acme', instance: 'hello' } as const;
		for (const rest of [['..'], ['.'], ['a', '..', 'b'], ['a/b'], ['a', '']]) {
			expect(() => formatRoute({ ...app, rest }, base)).toThrow(TypeError);
		}
		expect(() =>
			formatRoute({ kind: 'section', workspace: '..', section: 'projects', rest: [] }, base)
		).toThrow(TypeError);
		expect(() => formatRoute({ kind: 'not-found' }, base)).toThrow(TypeError);
	});

	it('P2-E8: resolves dot segments before routing, so one cannot climb out of the base', () => {
		const climbed = parseRoute(`${new URL(base).href}../acme`, base);
		expect(climbed).toEqual(
			new URL(base).pathname === '/'
				? { kind: 'workspace', workspace: 'acme' }
				: { kind: 'not-found' }
		);
	});

	it('P2-E8: never leaves the base, whatever a segment holds', () => {
		for (const workspace of ['', '/', '//evil.example', 'a/../../b']) {
			expect(() => formatRoute({ kind: 'workspace', workspace }, base)).toThrow(TypeError);
		}
		for (const workspace of ['https:', '%2e%2e', '?x', '#x', '\\evil.example']) {
			const url = new URL(formatRoute({ kind: 'workspace', workspace }, base));
			expect(url.origin).toBe(ORIGIN);
			expect(url.pathname.startsWith(new URL(base).pathname)).toBe(true);
			expect(url.search + url.hash).toBe('');
		}
	});
});

describe('P2-E8: what the router intercepts', () => {
	const BASE = `${ORIGIN}/loam/`;

	/** A page with the Navigation API, and a navigation as the browser dispatches it. */
	function routed() {
		const navigation = new EventTarget();
		const view = { location: new URL(`${BASE}acme`), navigation } as unknown as Window;
		const seen: RouteV1[] = [];
		const router = createRouter(view, BASE, (route) => {
			seen.push(route);
		});
		const navigate = (url: string, extra: Record<string, unknown> = {}) => {
			let options: { handler(): unknown; focusReset?: string } | undefined;
			const event = Object.assign(new Event('navigate'), {
				canIntercept: true,
				hashChange: false,
				downloadRequest: null,
				formData: null,
				navigationType: 'push',
				destination: { url },
				intercept(given: typeof options) {
					options = given;
				},
				...extra,
			});
			navigation.dispatchEvent(event);
			return options;
		};
		return { router, seen, navigate };
	}

	it("P2-E8: intercepts a shape under the base, and gives the person's navigation to onRoute", async () => {
		const { router, seen, navigate } = routed();
		const options = navigate(`${BASE}acme/hello/x`);
		expect(options?.focusReset).toBeUndefined();
		await options?.handler();
		expect(seen).toEqual([{ kind: 'app', workspace: 'acme', instance: 'hello', rest: ['x'] }]);
		expect(router.route).toEqual(seen[0]);
	});

	it("P2-E8: intercepts the shell's own write, keeps focus, and gives it to no one", async () => {
		const { router, seen, navigate } = routed();
		const options = navigate(`${BASE}acme/p/atlas`, { info: STATE_INFO });
		expect(options?.focusReset).toBe('manual');
		await options?.handler();
		expect(seen).toEqual([]);
		expect(router.route).toEqual({ kind: 'project', workspace: 'acme', project: 'atlas' });
	});

	it("P2-E8: intercepts Back or Forward to this document's not-found entry, so main shows Nothing here", async () => {
		const { seen, navigate } = routed();
		const options = navigate(`${BASE}acme/`, { navigationType: 'traverse' });
		await options?.handler();
		expect(seen).toEqual([{ kind: 'not-found' }]);
	});

	it("P2-E8: intercepts the shell's own write even where the route is not-found, and never reloads for it", async () => {
		const { seen, navigate } = routed();
		const options = navigate(`${BASE}acme/hello/${'x'.repeat(1100)}`, { info: STATE_INFO });
		expect(options?.focusReset).toBe('manual');
		await options?.handler();
		expect(seen).toEqual([]);
	});

	it.each([
		['another origin', 'http://evil.example/loam/acme', {}],
		['outside the base', `${ORIGIN}/acme`, {}],
		["the deployment's assets", `${BASE}assets/index-a1.js`, {}],
		["an app's package", `${BASE}apps/hello/app-manifest.json`, {}],
		['the projection', `${BASE}deployment.json`, {}],
		['404.html', `${BASE}404.html`, {}],
		['the sandbox', `${BASE}sandbox/proxy.html`, {}],
		['a malformed route', `${BASE}acme/hello/`, {}],
		['a form submission', `${BASE}acme/hello`, { formData: {} }],
		['a reload', `${BASE}acme`, { navigationType: 'reload' }],
		['a hash change', `${BASE}acme#x`, { hashChange: true }],
		['a download', `${BASE}acme/hello`, { downloadRequest: 'file.txt' }],
		['what the browser does not let it', `${BASE}acme/hello`, { canIntercept: false }],
	])('P2-E8: leaves %s to the browser', (_name, url, extra) => {
		const { seen, navigate } = routed();
		expect(navigate(url, extra)).toBeUndefined();
		expect(seen).toEqual([]);
	});
});

describe('P6-D3: fragment routing on loam: documents (#3863)', () => {
	const LOAM_BASE = 'loam://localhost/';

	it.each<[string, RouteV1]>([
		['', { kind: 'root' }],
		['#/', { kind: 'root' }],
		['index.html', { kind: 'root' }],
		['index.html#/', { kind: 'root' }],
		['#/personal', { kind: 'workspace', workspace: 'personal' }],
		['#/personal/p/atlas', { kind: 'project', workspace: 'personal', project: 'atlas' }],
		[
			'#/personal/~/projects',
			{ kind: 'section', workspace: 'personal', section: 'projects', rest: [] },
		],
		[
			'#/personal/p/atlas/~/documents/doc_1',
			{
				kind: 'section',
				workspace: 'personal',
				project: 'atlas',
				section: 'documents',
				rest: ['doc_1'],
			},
		],
		[
			'#/personal/p/atlas/~/settings/hello.general#greeting',
			{
				kind: 'section',
				workspace: 'personal',
				project: 'atlas',
				section: 'settings',
				rest: ['hello.general', 'greeting'],
			},
		],
		[
			'#/personal/hello/a%20b/c%23d',
			{
				kind: 'app',
				workspace: 'personal',
				instance: 'hello',
				rest: ['a b', 'c#d'],
			},
		],
	])('parses %s on loam://localhost/', (suffix, expected) => {
		expect(parseRoute(`${LOAM_BASE}${suffix}`, LOAM_BASE)).toEqual(expected);
	});

	it('formats routes into document-relative #/... fragments and preserves index.html and query', () => {
		const cases: Array<[RouteV1, string]> = [
			[{ kind: 'root' }, '#/'],
			[{ kind: 'workspace', workspace: 'personal' }, '#/personal'],
			[{ kind: 'project', workspace: 'personal', project: 'atlas' }, '#/personal/p/atlas'],
			[
				{ kind: 'section', workspace: 'personal', section: 'projects', rest: [] },
				'#/personal/~/projects',
			],
			[
				{
					kind: 'section',
					workspace: 'personal',
					project: 'atlas',
					section: 'settings',
					rest: ['hello.general', 'greeting'],
				},
				'#/personal/p/atlas/~/settings/hello.general#greeting',
			],
			[
				{ kind: 'app', workspace: 'personal', instance: 'hello', rest: ['a b', 'c#d'] },
				'#/personal/hello/a%20b/c%23d',
			],
		];
		for (const [route, expectedHash] of cases) {
			const formatted = formatRoute(route, LOAM_BASE);
			expect(formatted).toBe(expectedHash);
			expect(parseRoute(formatted, LOAM_BASE)).toEqual(route);
			// Resolving against `index.html?x=1` preserves the document pathname and query.
			const resolved = new URL(formatted, 'loam://localhost/index.html?x=1');
			expect(resolved.pathname).toBe('/index.html');
			expect(resolved.search).toBe('?x=1');
			expect(parseRoute(resolved.href, LOAM_BASE)).toEqual(route);
		}
	});

	it.each([
		['a non-route anchor fragment', 'loam://localhost/#section-heading'],
		[
			'another custom scheme (opaque origin collision check)',
			'loam-sandbox://localhost/#/personal',
		],
		['an authority-less opaque-path loam: URL', 'loam:localhost/#/personal'],
		['another host on loam:', 'loam://evil/#/personal'],
		['an http origin', 'http://localhost/#/personal'],
		['a non-root path on loam:', 'loam://localhost/personal/hello'],
		['encoded slash in fragment', 'loam://localhost/#/personal/hello/a%2Fb'],
		['bad percent-encoding in fragment', 'loam://localhost/#/personal/hello/%E0%A4%A'],
		['trailing slash in fragment', 'loam://localhost/#/personal/hello/'],
		['double slash in fragment', 'loam://localhost/#///evil.com/personal'],
		['leading dot-segment traversal in fragment', 'loam://localhost/#/../personal'],
		['encoded leading dot-segment in fragment', 'loam://localhost/#/%2e%2e/personal'],
		['literal dot-segment inside app rest', 'loam://localhost/#/personal/hello/../x'],
		['encoded dot-segment inside app rest', 'loam://localhost/#/personal/hello/%2E%2E/x'],
		['dot-segment in project slug', 'loam://localhost/#/personal/p/../atlas'],
	])('refuses %s as not-found on loam:', (_name, url) => {
		expect(parseRoute(url, LOAM_BASE)).toEqual({ kind: 'not-found' });
	});

	it('refuses dot segments inside the fragment under a sub-path base too', () => {
		expect(parseRoute('loam://localhost/loam/#/../personal', 'loam://localhost/loam/')).toEqual({
			kind: 'not-found',
		});
	});

	it('intercepts #/... navigations (including malformed ones) on loam:, and leaves ordinary anchors untouched on push and traverse', async () => {
		const navigation = new EventTarget();
		const view = { location: new URL(LOAM_BASE), navigation } as unknown as Window;
		const seen: RouteV1[] = [];
		const router = createRouter(view, LOAM_BASE, (route) => {
			seen.push(route);
		});
		const dispatch = (url: string, extra: Record<string, unknown> = {}) => {
			let options: { handler(): unknown; focusReset?: string } | undefined;
			const event = Object.assign(new Event('navigate'), {
				canIntercept: true,
				hashChange: true,
				downloadRequest: null,
				formData: null,
				navigationType: 'push',
				destination: { url },
				intercept(given: typeof options) {
					options = given;
				},
				...extra,
			});
			navigation.dispatchEvent(event);
			return options;
		};

		// A person clicking a shell link (e.g. "All projects" or start page `#/`).
		const linkOpt = dispatch('loam://localhost/#/personal/~/projects');
		expect(linkOpt).toBeDefined();
		expect(linkOpt?.focusReset).toBeUndefined();
		await linkOpt?.handler();
		expect(seen).toEqual([
			{ kind: 'section', workspace: 'personal', section: 'projects', rest: [] },
		]);
		expect(router.route).toEqual(seen[0]);

		// Malformed shell fragment delivers not-found instead of leaving the previous screen active.
		const badOpt = dispatch('loam://localhost/#/personal/INVALID');
		expect(badOpt).toBeDefined();
		await badOpt?.handler();
		expect(seen.at(-1)).toEqual({ kind: 'not-found' });
		expect(router.route).toEqual({ kind: 'not-found' });

		// The shell's own state write keeps focus and does not re-notify onRoute.
		const ownOpt = dispatch('loam://localhost/#/personal/hello', { info: STATE_INFO });
		expect(ownOpt?.focusReset).toBe('manual');
		await ownOpt?.handler();
		expect(seen).toHaveLength(2);
		expect(router.route).toEqual({
			kind: 'app',
			workspace: 'personal',
			instance: 'hello',
			rest: [],
		});

		// Start page link (`#/`) stays in-page.
		const homeOpt = dispatch('loam://localhost/#/');
		await homeOpt?.handler();
		expect(seen.at(-1)).toEqual({ kind: 'root' });

		// Ordinary anchor fragments are left alone on BOTH push and traverse (never turned into not-found).
		const countBefore = seen.length;
		expect(dispatch('loam://localhost/#density', { navigationType: 'push' })).toBeUndefined();
		expect(dispatch('loam://localhost/#density', { navigationType: 'traverse' })).toBeUndefined();
		expect(seen).toHaveLength(countBefore);
		router.dispose();
	});

	it('falls back to hashchange in createRouter when Navigation API is absent, preserving index.html and cleaning up on dispose', () => {
		const target = new EventTarget();
		const location = {
			href: 'loam://localhost/index.html',
			hash: '',
		};
		const view = Object.assign(target, { location }) as unknown as Window;
		const seen: RouteV1[] = [];
		const router = createRouter(view, LOAM_BASE, (route) => {
			seen.push(route);
		});
		expect(router.route).toEqual({ kind: 'root' });

		// Hash change before stage B updates router.route and notifies onRoute.
		location.hash = '#/personal/~/projects';
		location.href = `loam://localhost/index.html${location.hash}`;
		target.dispatchEvent(new Event('hashchange'));
		expect(router.route).toEqual({
			kind: 'section',
			workspace: 'personal',
			section: 'projects',
			rest: [],
		});
		expect(seen).toEqual([router.route]);

		// Non-route anchor hashchange is ignored.
		location.hash = '#density';
		location.href = `loam://localhost/index.html${location.hash}`;
		target.dispatchEvent(new Event('hashchange'));
		expect(seen).toHaveLength(1);

		// Disposing removes the listener so remounts never fire stale handlers.
		router.dispose();
		location.hash = '#/personal/hello';
		location.href = `loam://localhost/index.html${location.hash}`;
		target.dispatchEvent(new Event('hashchange'));
		expect(seen).toHaveLength(1);
	});
});
