/**
 * P2-E8 (phase 2 specification, section 15), its units: the URL to the state and back (6.3), against a
 * kernel that records each call and a page with the Navigation API's `navigate`. A route runs journaled
 * commands only where the state differs; the URL holds only what the state names, and never a project the
 * actor may not see.
 */
import type { AppSummary, KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRouter, type RouterV1, type RouteV1 } from './router.js';
import { createUrlSync, type MainStateV1, routeOf, type UrlHostV1 } from './url-sync.js';

// The projects and settings sections' chunks, which state to URL loads once main shows them: a page's own.
const sections = vi.hoisted(() => ({ syncSection: vi.fn(async () => {}) }));
vi.mock('./sections/sections.js', () => sections);
vi.mock('./sections/documents.js', () => ({ syncDocuments: vi.fn(async () => {}) }));
vi.mock('./editor/editor.js', () => ({ syncEditor: vi.fn() }));
const settingsSection = vi.hoisted(() => ({ syncSettings: vi.fn(async () => {}) }));
vi.mock('./settings/settings.js', () => settingsSection);

const BASE = 'http://127.0.0.1:4173/loam/';
const ATLAS = { id: 'prj_atlas', slug: 'atlas' };
const BEACON = { id: 'prj_beacon', slug: 'beacon' };
const PROJECTS: Record<string, { id: string; slug: string }> = {
	atlas: ATLAS,
	prj_atlas: ATLAS,
	beacon: BEACON,
	prj_beacon: BEACON,
};

/** What the queue reported: nothing, in every test. Node has no `reportError`. */
const reported: unknown[] = [];
vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
afterEach(async () => {
	// A replace after a navigation waits for a timer: let each one run in its own test.
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(reported.splice(0)).toEqual([]);
});

/** Wait for an async state/URL side effect without fixed-sleep races under CPU load (#5192). */
const waitFor = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 5_000, interval: 10 });

const app = (
	instance: string,
	scopeLevels: AppSummary['scopeLevels'],
	state: AppSummary['state'] = 'ready'
) => ({ instance, scopeLevels, state }) as AppSummary;

interface FixtureOptions {
	/** `loam.scope`'s project id, which `view-state-get` answers. */
	record?: string | null;
	/** Slugs or ids `scope-set` refuses as it does a project the actor may not enter. */
	refused?: string[];
	/** Run the boot first, and forget what it did, as a page after stage B. Default true. */
	booted?: boolean;
	route?: RouteV1;
	lateFailure?: boolean;
	/** Stage B's own boot of the chunk was tried already: this instance starts late. */
	urlBooted?: boolean;
	/** Instances `scope-set { app }` refuses, as `canOpen` does one that does not list the project. */
	unopenable?: string[];
	/** What `document-open` is refused with. */
	unread?: { code: string; message: string; suggestion: string; details?: object };
	/** The page's origin, `http://127.0.0.1:4173` by default. */
	origin?: string;
}

/** A shell and a kernel holding `state`; `scope-set` fails for a slug it does not hold. */
async function fixture(
	path = '',
	initial: Partial<MainStateV1> = {},
	options: FixtureOptions = {}
) {
	const calls: Array<[string, unknown]> = [];
	const moves: Array<[string, string]> = [];
	let state: MainStateV1 = {
		scope: {},
		workspace: { id: 'acme' },
		project: null,
		section: null,
		path: '',
		active: null,
		...initial,
	};
	const origin = options.origin ?? 'http://127.0.0.1:4173';
	const protocol = `${origin.split(':')[0]}:`;
	const isCustom = !/^https?:$/.test(protocol);
	const base = isCustom ? `${origin}/` : BASE;
	const location = {
		origin: isCustom ? 'null' : origin,
		protocol,
		pathname: isCustom ? (path === 'index.html' ? '/index.html' : '/') : `/loam/${path}`,
		hash: isCustom && path && path !== 'index.html' ? `#/${path}` : '',
	};
	const kernel = {
		appsReady: Promise.resolve(),
		lateFailure: options.lateFailure ? { code: 'LATE_COMMANDS_UNAVAILABLE' } : undefined,
		async call(name: string, input: Record<string, unknown> = {}) {
			calls.push([name, input]);
			if (name === 'view-state-get') {
				return {
					success: true,
					data: { id: 'loam.scope', state: { project: options.record ?? null } },
				};
			}
			if (name === 'scope-set') {
				const project = input.project === null ? undefined : PROJECTS[input.project as string];
				if (
					(input.project !== null && !project) ||
					options.refused?.includes(input.project as string)
				) {
					return { success: false, error: { code: 'PROJECT_NOT_FOUND' } };
				}
				if (options.unopenable?.includes(input.app as string)) {
					return { success: false, error: { code: 'SCOPE_PROJECT_REQUIRED' } };
				}
				state = {
					...state,
					scope: project ? { project: project.id } : {},
					project: project ?? null,
					path: '',
					pending: false,
					...(input.app !== undefined ? { active: input.app as string, section: null } : {}),
				};
			}
			if (name === 'document-open' && options.unread)
				return { success: false, error: options.unread };
			if (name === 'app-open') state = { ...state, active: input.instance as string, path: '' };
			if (name === 'app-close') state = { ...state, active: null, section: null, path: '' };
			if (name === 'app-route-set') state = { ...state, path: input.path as string };
			if (name === 'section-open') {
				state = {
					...state,
					active: null,
					section: input.section as string,
					path: input.path as string,
				};
			}
			return { success: true, data: {} };
		},
	};
	const readState = vi.fn(async () => structuredClone(state));
	const host: UrlHostV1 = {
		kernel: kernel as unknown as LoamKernel,
		base,
		ownerDocument: {
			defaultView: {
				location,
				navigation: {
					navigate(url: string, given: { history: string; info: unknown }) {
						expect(given.info).toBe('loam-state');
						moves.push([given.history, url]);
						const parsed = new URL(
							url,
							`${base}${location.pathname.slice(new URL(base).pathname.length)}`
						);
						location.pathname = parsed.pathname;
						location.hash = parsed.hash;
					},
				},
			},
		} as unknown as Document,
		router: { route: options.route ?? { kind: 'root' }, dispose() {} } as RouterV1,
		appList: [
			app('hello', ['workspace', 'project']),
			app('counter', ['workspace']),
			app('off', ['workspace', 'project'], 'disabled'),
			app('broken', ['workspace', 'project'], 'failed'),
			// A mounted instance that lists a project, which only the kernel knows (N4).
			app('work', ['project']),
		],
		readState,
		route: 'home',
		...(options.urlBooted ? { urlBooted: true } : {}),
	};
	const sync = createUrlSync(host);
	if (options.booted !== false) {
		await sync.boot();
		calls.length = 0;
		moves.length = 0;
	}
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	/** What ran but the unjournaled reads. */
	const commands = () => calls.filter(([name]) => !/^(scope|section)-get$/.test(name));
	return { calls, commands, flush, host, kernel, moves, readState, sync };
}

const event = (extra: Partial<KernelEvent>): KernelEvent =>
	({
		command: 'scope-set',
		interface: 'agent',
		success: true,
		mutation: true,
		...extra,
	}) as KernelEvent;

describe('P6-D3: the desktop on a custom scheme (#3863)', () => {
	it('P6-D3: carries the shell route in document-relative #/... fragments on loam: (preserving index.html)', async () => {
		const { moves, sync, host } = await fixture('index.html', {}, { origin: 'loam://localhost' });
		await host.kernel?.call('app-open', { instance: 'hello' });
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves).toEqual([['push', '#/acme/hello']]);
		});
		expect(host.ownerDocument.defaultView?.location.pathname).toBe('/index.html');
		expect(host.route).toBe('home');

		// Closing main returns to `#/` in-page rather than dropping the fragment (which would reload).
		await host.kernel?.call('app-close');
		sync.changed(event({ command: 'app-close', mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves).toEqual([
				['push', '#/acme/hello'],
				['push', '#/'],
			]);
		});
		expect(host.ownerDocument.defaultView?.location.pathname).toBe('/index.html');
		expect(host.route).toBe('home');

		// A settings section with a key encodes `#<key>` after the fragment route.
		await host.kernel?.call('section-open', {
			section: 'settings',
			path: 'hello.general/greeting',
		});
		sync.changed(event({ command: 'section-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves.at(-1)).toEqual(['push', '#/acme/~/settings/hello.general#greeting']);
		});
	});

	it('P6-D3: handles hashchange links through createRouter on loam: when Navigation API is absent, preserving index.html and cleaning up on dispose', async () => {
		sections.syncSection.mockClear();
		const target = new EventTarget();
		const location = {
			origin: 'null',
			protocol: 'loam:',
			pathname: '/index.html',
			hash: '',
			get href() {
				return `loam://localhost${this.pathname}${this.hash}`;
			},
		};
		const calls: Array<[string, unknown]> = [];
		const replaced: string[] = [];
		const routed: RouteV1[] = [];
		let state: MainStateV1 = {
			scope: {},
			workspace: { id: 'acme' },
			project: null,
			section: null,
			path: '',
			active: null,
		};
		const kernel = {
			appsReady: Promise.resolve(),
			async call(name: string, input: Record<string, unknown> = {}) {
				calls.push([name, input]);
				if (name === 'section-open') {
					state = {
						...state,
						active: null,
						section: input.section as string,
						path: input.path as string,
					};
				}
				if (name === 'app-close') state = { ...state, active: null, section: null, path: '' };
				return { success: true, data: {} };
			},
		};
		const view = Object.assign(target, {
			location,
			history: {
				replaceState(_d: unknown, _t: string, url: string) {
					replaced.push(url);
					const parsed = new URL(url, location.href);
					expect(parsed.pathname).toBe('/index.html');
					location.hash = parsed.hash;
				},
			},
		}) as unknown as Window;
		let onRoute: (route: RouteV1) => unknown = () => {};
		const router = createRouter(view, 'loam://localhost/', (route) => onRoute(route));
		const host: UrlHostV1 = {
			kernel: kernel as unknown as LoamKernel,
			base: 'loam://localhost/',
			ownerDocument: { defaultView: view } as unknown as Document,
			router,
			appList: [app('hello', ['workspace', 'project'])],
			readState: async () => structuredClone(state),
			route: 'home',
		};
		const sync = createUrlSync(host);
		onRoute = (route) => {
			routed.push(route);
			return sync.navigated(route);
		};
		await sync.boot();
		calls.length = 0;

		// Clicking "All projects" changes location.hash and fires hashchange without reloading.
		// Wait for both the command and the deferred `follow('replace')` (`syncSection`) so the
		// next hashchange cannot race the settled URL check (#5192).
		location.hash = '#/acme/~/projects';
		target.dispatchEvent(new Event('hashchange'));
		await waitFor(() => {
			expect(calls).toEqual([['section-open', { section: 'projects', path: '' }]]);
			expect(sections.syncSection).toHaveBeenCalledTimes(1);
		});

		// Non-route anchor hashchange is ignored synchronously by `onHash`.
		location.hash = '#local-anchor';
		target.dispatchEvent(new Event('hashchange'));
		expect(routed).toHaveLength(1);
		expect(calls).toHaveLength(1);

		// Clicking "Go to the start page" (`#/`) closes main in-page without calling `replaceState`.
		location.hash = '#/';
		target.dispatchEvent(new Event('hashchange'));
		await waitFor(() => {
			expect(calls.at(-1)).toEqual(['app-close', {}]);
			expect(sections.syncSection).toHaveBeenCalledTimes(2);
		});
		expect(replaced).toEqual([]);

		// Disposing the router detaches the hashchange listener cleanly.
		router.dispose();
		const routedAfterDispose = routed.length;
		const countAfterDispose = calls.length;
		location.hash = '#/acme/~/projects';
		target.dispatchEvent(new Event('hashchange'));
		expect(routed).toHaveLength(routedAfterDispose);
		expect(calls).toHaveLength(countAfterDispose);
	});
});

describe('P2-E8: a route runs journaled commands, only where the state differs', () => {
	it('P2-E8: an app in a project: scope-set, then app-open, then app-route-set, and one replace', async () => {
		const { commands, moves, host, sync } = await fixture();
		await sync.navigated({
			kind: 'app',
			workspace: 'acme',
			project: 'atlas',
			instance: 'hello',
			rest: ['a b', 'c'],
		});
		// The switch and the open are one call, which the kernel refuses whole (N4).
		expect(commands()).toEqual([
			['scope-set', { project: 'atlas', app: 'hello' }],
			['app-route-set', { instance: 'hello', path: 'a b/c' }],
		]);
		expect(host.route).toBe('home');
		await waitFor(() => {
			expect(moves).toEqual([['replace', `${BASE}acme/p/atlas/hello/a%20b/c`]]);
		});
	});

	it("P2-D1: a document's deep link runs document-open, and a path deeper than a document's id names nothing", async () => {
		const { commands, host, sync } = await fixture();
		await sync.navigated({
			kind: 'section',
			workspace: 'acme',
			section: 'documents',
			rest: ['doc_b'],
		});
		expect(commands()).toEqual([['document-open', { document: 'doc_b' }]]);
		expect(host.route).toBe('home');
		await sync.navigated({
			kind: 'section',
			workspace: 'acme',
			section: 'documents',
			rest: ['doc_b', 'more'],
		});
		expect(commands()).toEqual([['document-open', { document: 'doc_b' }]]);
		expect(host.route).toBe('not-found');
	});

	it.each(['DOCUMENT_GONE', 'APP_DISABLED', 'APP_NOT_FOUND'])(
		"D263: a link to a document its app does not open shows the project's documents, and says so: %s",
		async (code) => {
			const link = {
				kind: 'section',
				workspace: 'acme',
				project: 'atlas',
				section: 'documents',
				rest: ['doc_b'],
			} as const;
			const unread = {
				code,
				message: 'Shelf does not open this document',
				suggestion: 'Bring it back there, or move it to the trash here',
				details: { kept: true },
			};
			const gone = await fixture('', {}, { unread });
			await gone.sync.navigated({ ...link, rest: [...link.rest] });
			expect(gone.commands()).toEqual([
				['scope-set', { project: 'atlas' }],
				['document-open', { document: 'doc_b' }],
				[
					'toast-show',
					{
						message:
							'Shelf does not open this document. Bring it back there, or move it to the trash here',
					},
				],
				['section-open', { section: 'documents', path: '' }],
			]);
			expect(gone.host.route).toBe('home');
			// One that nobody has is still not found, and so is one of an app that Loam does not list for.
			const missing = await fixture('', {}, { unread: { ...unread, details: {} } });
			await missing.sync.navigated({ ...link, rest: [...link.rest] });
			expect(missing.host.route).toBe('not-found');
		}
	);

	it('P2-E8: runs nothing for what already holds, and opens a project home as the projects section', async () => {
		const { commands, sync } = await fixture('acme/hello/x', { active: 'hello', path: 'x' });
		await sync.navigated({ kind: 'app', workspace: 'acme', instance: 'hello', rest: ['x'] });
		expect(commands()).toEqual([]);
		await sync.navigated({ kind: 'project', workspace: 'acme', project: 'atlas' });
		expect(commands()).toEqual([
			['scope-set', { project: 'atlas' }],
			['section-open', { section: 'projects', path: '' }],
		]);
	});

	it.each<[string, Partial<MainStateV1>]>([
		['an app open', { active: 'hello' }],
		['a section open', { section: 'projects' }],
	])('P2-E8: Back to / with %s closes main, so the landing shows', async (_name, initial) => {
		const { commands, host, sync } = await fixture('acme/x', initial);
		await sync.navigated({ kind: 'root' });
		expect(commands()).toEqual([['app-close', {}]]);
		expect(host.route).toBe('home');
	});

	it('P2-E8: Back to /<workspace> leaves the project and closes main; with nothing open, nothing runs', async () => {
		const atlas = { scope: { project: ATLAS.id }, project: ATLAS, active: 'hello' };
		const { commands, sync } = await fixture('acme/p/atlas/hello', atlas);
		await sync.navigated({ kind: 'workspace', workspace: 'acme' });
		expect(commands()).toEqual([
			['scope-set', { project: null }],
			['app-close', {}],
		]);
		const idle = await fixture('acme/x');
		await idle.sync.navigated({ kind: 'root' });
		expect(idle.commands()).toEqual([]);
	});

	it.each<[string, RouteV1]>([
		['another workspace', { kind: 'workspace', workspace: 'elsewhere' }],
		['an app that does not exist', { kind: 'app', workspace: 'acme', instance: 'nope', rest: [] }],
		[
			'a workspace-only app in a project',
			{ kind: 'app', workspace: 'acme', project: 'atlas', instance: 'counter', rest: [] },
		],
		['a disabled app', { kind: 'app', workspace: 'acme', instance: 'off', rest: [] }],
		[
			'a failed app',
			{ kind: 'app', workspace: 'acme', project: 'atlas', instance: 'broken', rest: [] },
		],
		['not-found', { kind: 'not-found' }],
	])('P2-E8: %s is "Nothing here", with no command', async (_name, route) => {
		const { commands, host, sync } = await fixture();
		await sync.navigated(route);
		expect(commands()).toEqual([]);
		expect(host.route).toBe('not-found');
	});

	it('P2-E8: a slug the kernel refuses is "Nothing here", and nothing after it runs', async () => {
		const { commands, flush, host, moves, sync } = await fixture();
		await sync.navigated({
			kind: 'app',
			workspace: 'acme',
			project: 'vault',
			instance: 'hello',
			rest: [],
		});
		expect(commands()).toEqual([['scope-set', { project: 'vault', app: 'hello' }]]);
		expect(host.route).toBe('not-found');
		await flush();
		expect(moves).toEqual([]);
	});

	it('P2-E8: a navigation before the boot waits for it, and runs after its route', async () => {
		const { commands, flush, sync } = await fixture('', {}, { booted: false });
		const early = sync.navigated({ kind: 'app', workspace: 'acme', instance: 'hello', rest: [] });
		await flush();
		expect(commands()).toEqual([]);
		await sync.boot();
		await early;
		expect(commands()).toEqual([['app-open', { instance: 'hello' }]]);
	});

	it('P2-E8: after the late commands failed, a navigation runs nothing and keeps what main shows', async () => {
		const { commands, host, sync } = await fixture('', {}, { booted: false, lateFailure: true });
		await sync.navigated({
			kind: 'app',
			workspace: 'acme',
			project: 'atlas',
			instance: 'hello',
			rest: [],
		});
		expect(commands()).toEqual([]);
		expect(host.route).toBe('home');
	});
});

describe('P2-E8: a command moves the URL', () => {
	it('P2-E8: pushes or replaces as mainChanged says, and not while a route is being applied', async () => {
		const { kernel, moves, sync } = await fixture('acme/hello', { active: 'hello' });
		const call = kernel.call;
		// Each of the route's own commands reports as the kernel does, before its call returns.
		kernel.call = async (name, input) => {
			const result = await call(name, input);
			sync.changed(event({ command: name, scopeChanged: {} as never, mainChanged: 'push' }));
			return result;
		};
		await sync.navigated({ kind: 'project', workspace: 'acme', project: 'atlas' });
		expect(moves).toEqual([]);
		// Compared once at the end, and replaced, so a traverse never pushes between its commands.
		await waitFor(() => {
			expect(moves).toEqual([['replace', `${BASE}acme/p/atlas`]]);
		});
		kernel.call = call;
		moves.length = 0;
		await call('app-open', { instance: 'hello' });
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves).toEqual([['push', `${BASE}acme/p/atlas/hello`]]);
		});
		await call('app-route-set', { instance: 'hello', path: 'x' });
		// An app's own route replaces, as the kernel says for a port's call.
		sync.changed(event({ command: 'app-route-set', caller: 'hello', mainChanged: 'replace' }));
		await waitFor(() => {
			expect(moves).toEqual([
				['push', `${BASE}acme/p/atlas/hello`],
				['replace', `${BASE}acme/p/atlas/hello/x`],
			]);
		});
	});

	it('P2-E9: the projects section follows the state once main shows it, and not before', async () => {
		sections.syncSection.mockClear();
		const { flush, kernel, readState, sync } = await fixture('acme/hello', { active: 'hello' });
		const reads = readState.mock.calls.length;
		await kernel.call('app-open', { instance: 'hello' });
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(readState).toHaveBeenCalledTimes(reads + 1);
		});
		await flush();
		expect(sections.syncSection).not.toHaveBeenCalled();
		await kernel.call('section-open', { section: 'projects', path: '' });
		sync.changed(event({ command: 'section-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(sections.syncSection).toHaveBeenCalledTimes(1);
		});
		// Once shown, every later state is the section's to follow, so it can leave main.
		await kernel.call('app-open', { instance: 'hello' });
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(sections.syncSection).toHaveBeenCalledTimes(2);
		});
	});

	it('P2-E8: ignores a failure, and an event that changes neither scope nor main', async () => {
		const { flush, moves, sync } = await fixture('', { active: 'hello' }, { booted: false });
		await sync.boot();
		moves.length = 0;
		sync.changed(event({ success: false, mainChanged: 'push' }));
		sync.changed(event({ command: 'layout-set' }));
		await flush();
		expect(moves).toEqual([]);
	});

	it("P2-E8: keeps the URL where it is for an app's path with a dot segment", async () => {
		const { flush, moves, readState, sync } = await fixture('acme/hello', {
			active: 'hello',
			path: 'a/../b',
		});
		const reads = readState.mock.calls.length;
		sync.changed(event({ command: 'app-route-set', mainChanged: 'push' }));
		await waitFor(() => {
			expect(readState).toHaveBeenCalledTimes(reads + 1);
		});
		await flush();
		expect(moves).toEqual([]);
	});

	it('P2-E8: an app reopened from "Nothing here" brings main and the URL back to it', async () => {
		const { host, moves, sync } = await fixture(
			'acme/p/nowhere',
			{ active: 'hello' },
			{ booted: false, route: { kind: 'not-found' } }
		);
		host.route = 'not-found';
		await sync.boot();
		expect(moves).toEqual([]);
		// `app-open` of the active app reports `mainChanged` though nothing in `loam.apps` changed.
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves).toEqual([['push', `${BASE}acme/hello`]]);
		});
		expect(host.route).toBe('home');
		// Where the URL already names it, main shows it again.
		host.route = 'not-found';
		sync.changed(event({ command: 'app-open', mainChanged: 'push' }));
		await waitFor(() => {
			expect(host.route).toBe('home');
		});
	});
});

describe('P2-E8: the boot (6.3)', () => {
	it("P2-E8: journals stage A's choice first, with the active project's id", async () => {
		const { commands, sync } = await fixture(
			'acme/p/atlas',
			{ scope: { project: ATLAS.id }, project: ATLAS, pending: true, section: 'projects' },
			{ booted: false, route: { kind: 'project', workspace: 'acme', project: 'atlas' } }
		);
		await sync.boot();
		expect(commands()).toEqual([['scope-set', { project: ATLAS.id }]]);
	});

	it('P2-E8: a reload refused its project: scope-set { project: null }, and a not-found route applies nothing', async () => {
		const { commands, host, moves, sync } = await fixture(
			'acme/p/vault',
			{ pending: true },
			{ booted: false, route: { kind: 'project', workspace: 'acme', project: 'vault' } }
		);
		host.route = 'not-found';
		await sync.boot();
		expect(commands()).toEqual([['scope-set', { project: null }]]);
		expect(host.route).toBe('not-found');
		expect(moves).toEqual([]);
	});

	it("P2-E8: an app route that cannot open puts the scope back to the record's, not stage A's", async () => {
		const bogus: RouteV1 = {
			kind: 'app',
			workspace: 'acme',
			project: 'atlas',
			instance: 'bogus',
			rest: [],
		};
		const inAtlas = { scope: { project: ATLAS.id }, project: ATLAS, pending: true };
		const { commands, host, moves, sync } = await fixture('acme/p/atlas/bogus', inAtlas, {
			booted: false,
			route: bogus,
			record: BEACON.id,
		});
		await sync.boot();
		expect(commands()).toEqual([
			['view-state-get', { id: 'loam.scope' }],
			['scope-set', { project: BEACON.id }],
		]);
		expect(host.route).toBe('not-found');
		expect(moves).toEqual([]);
		// The record's project, refused to this actor now: the workspace.
		const refused = await fixture('acme/p/atlas/bogus', inAtlas, {
			booted: false,
			route: bogus,
			record: BEACON.id,
			refused: [BEACON.id],
		});
		await refused.sync.boot();
		expect(refused.commands().slice(1)).toEqual([
			['scope-set', { project: BEACON.id }],
			['scope-set', { project: null }],
		]);
	});

	it("P2-E8: stops when the kernel refuses stage B's scope-set, and applies nothing against stale state", async () => {
		const { commands, host, moves, sync } = await fixture(
			'acme/p/atlas/hello',
			{ scope: { project: ATLAS.id }, project: ATLAS, pending: true },
			{
				booted: false,
				refused: [ATLAS.id],
				route: { kind: 'app', workspace: 'acme', project: 'atlas', instance: 'hello', rest: [] },
			}
		);
		await sync.boot();
		expect(commands()).toEqual([['scope-set', { project: ATLAS.id, app: 'hello' }]]);
		// Main says the URL names nothing it can show, rather than show what the URL does not name.
		expect(host.route).toBe('not-found');
		expect(moves).toEqual([]);
	});

	it('P2-E8: leaves / and /<workspace> alone while the state names nothing, and replaces / for an app', async () => {
		for (const path of ['', 'index.html', 'acme']) {
			const { moves, sync } = await fixture(path, {}, { booted: false });
			await sync.boot();
			expect(moves).toEqual([]);
		}
		const { commands, moves, sync } = await fixture('', { active: 'hello' }, { booted: false });
		await sync.boot();
		// The boot's `/` restores what is persisted, so it closes nothing.
		expect(commands()).toEqual([]);
		expect(moves).toEqual([['replace', `${BASE}acme/hello`]]);
	});
});

describe('P2-E8: a URL chunk loaded again after it failed', () => {
	const inAtlas = { scope: { project: ATLAS.id }, project: ATLAS, pending: true, active: 'hello' };

	it("P2-E8: journals stage A's choice once, then runs the navigation that loaded it, and no boot route", async () => {
		const { commands, moves, sync } = await fixture('acme/hello', inAtlas, {
			booted: false,
			urlBooted: true,
			route: { kind: 'app', workspace: 'acme', instance: 'hello', rest: [] },
		});
		await sync.navigated({
			kind: 'app',
			workspace: 'acme',
			project: 'atlas',
			instance: 'hello',
			rest: ['x'],
		});
		expect(commands()).toEqual([
			['scope-set', { project: ATLAS.id }],
			['app-route-set', { instance: 'hello', path: 'x' }],
		]);
		await waitFor(() => {
			expect(moves).toEqual([['replace', `${BASE}acme/p/atlas/hello/x`]]);
		});
	});

	it('P2-E8: journals nothing once the scope has moved, and an event then moves the URL', async () => {
		const { commands, moves, sync } = await fixture(
			'acme/hello',
			{ ...inAtlas, pending: false },
			{ booted: false, urlBooted: true }
		);
		sync.changed(event({ command: 'scope-set', scopeChanged: {} as never, mainChanged: 'push' }));
		await waitFor(() => {
			expect(moves).toEqual([['push', `${BASE}acme/p/atlas/hello`]]);
		});
		expect(commands()).toEqual([]);
	});
});

describe('P2-E8: what a URL may hold', () => {
	const base: MainStateV1 = {
		scope: {},
		workspace: { id: 'acme' },
		project: null,
		section: null,
		path: '',
		active: null,
	};

	it('P2-E8: names no project the actor may not see, by name or by id', () => {
		expect(routeOf({ ...base, scope: { project: 'prj_vault' }, project: null })).toBeUndefined();
	});

	it('P2-E8: formats each state as its shape', () => {
		expect(routeOf(base)).toEqual({ kind: 'root' });
		const atlas = { ...base, scope: { project: 'prj_atlas' }, project: ATLAS };
		expect(routeOf(atlas)).toEqual({ kind: 'project', workspace: 'acme', project: 'atlas' });
		expect(routeOf({ ...atlas, section: 'projects' })).toEqual({
			kind: 'project',
			workspace: 'acme',
			project: 'atlas',
		});
		expect(routeOf({ ...atlas, section: 'documents', path: 'doc_1' })).toEqual({
			kind: 'section',
			workspace: 'acme',
			project: 'atlas',
			section: 'documents',
			rest: ['doc_1'],
		});
		expect(routeOf({ ...base, section: 'projects' })).toEqual({
			kind: 'section',
			workspace: 'acme',
			section: 'projects',
			rest: [],
		});
		expect(routeOf({ ...base, active: 'hello', path: 'a/b' })).toEqual({
			kind: 'app',
			workspace: 'acme',
			instance: 'hello',
			rest: ['a', 'b'],
		});
	});
});

describe("P2-E8: an app the kernel will not open in the route's project (N4)", () => {
	it('P2-E8: an in-page navigation switches nothing when scope-set { app } is refused', async () => {
		const { commands, host, sync } = await fixture('acme', {}, { unopenable: ['work'] });
		await sync.navigated({
			kind: 'app',
			workspace: 'acme',
			project: 'beacon',
			instance: 'work',
			rest: [],
		});
		expect(commands()).toEqual([['scope-set', { project: 'beacon', app: 'work' }]]);
		expect(host.route).toBe('not-found');
	});

	it("P2-E8: the boot goes back to the record's scope when the route's app cannot open there", async () => {
		const { commands, host, sync } = await fixture(
			'acme/p/beacon/work',
			{ scope: { project: BEACON.id }, project: BEACON, pending: true },
			{
				booted: false,
				record: null,
				unopenable: ['work'],
				route: { kind: 'app', workspace: 'acme', project: 'beacon', instance: 'work', rest: [] },
			}
		);
		await sync.boot();
		expect(commands()).toEqual([
			['scope-set', { project: BEACON.id, app: 'work' }],
			['view-state-get', { id: 'loam.scope' }],
			['scope-set', { project: null }],
		]);
		expect(host.route).toBe('not-found');
	});
});

describe('P2-E8: Navigation API promise rejections', () => {
	it('silences AbortError when a later navigation supersedes an earlier one', async () => {
		const { flush, host, sync } = await fixture('acme', {
			scope: { project: ATLAS.id },
			project: ATLAS,
			section: 'projects',
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			const navigate = vi.fn(() => ({
				committed: Promise.reject(new DOMException('Navigation was aborted', 'AbortError')),
				finished: Promise.reject(new DOMException('Navigation was aborted', 'AbortError')),
			}));
			const view = host.ownerDocument.defaultView as unknown as {
				navigation: { navigate: typeof navigate };
			};
			view.navigation.navigate = navigate;
			await host.kernel?.call('scope-set', { project: BEACON.id });
			sync.changed(event({ command: 'scope-set', scopeChanged: {} as never, mainChanged: 'push' }));
			await waitFor(() => {
				expect(navigate).toHaveBeenCalledTimes(1);
			});
			await flush();
			expect(unhandled).toEqual([]);
			expect(reported).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('reports non-AbortError navigation rejections once through reportError', async () => {
		const { host, sync } = await fixture('acme', {
			scope: { project: ATLAS.id },
			project: ATLAS,
			section: 'projects',
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			const failure = new DOMException('Navigation blocked', 'SecurityError');
			const navigate = vi.fn(() => ({
				committed: Promise.reject(failure),
				finished: Promise.reject(failure),
			}));
			const view = host.ownerDocument.defaultView as unknown as {
				navigation: { navigate: typeof navigate };
			};
			view.navigation.navigate = navigate;
			await host.kernel?.call('scope-set', { project: BEACON.id });
			sync.changed(event({ command: 'scope-set', scopeChanged: {} as never, mainChanged: 'push' }));
			await waitFor(() => {
				expect(navigate).toHaveBeenCalledTimes(1);
				expect(reported).toEqual([failure]);
			});
			reported.length = 0;
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});
});
