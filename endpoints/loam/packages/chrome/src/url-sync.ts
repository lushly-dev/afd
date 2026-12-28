/**
 * @fileoverview The URL and the state, both ways (phase 2 specification, 6.3), in a chunk of its own that
 * loads when stage B ends: everything here runs a late command or answers an event of one, so first
 * paint holds only `parseRoute`, the router's interception and stage A's check (2.4). A person's
 * navigation runs journaled commands; a command, from anyone, moves the URL. While a route is being
 * applied, state to URL waits and compares once at the end, so a traverse never pushes between its
 * commands and Forward survives.
 */

import type { AppSummary, KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { LoamShell } from './elements/shell.js';
import { formatRoute } from './route-format.js';
import type { RouterV1, RouteV1 } from './router.js';

/** What the URL shows, from `scope-get` and `section-get`, both unjournaled. */
export interface MainStateV1 {
	scope: { project?: string };
	workspace: { id: string; name?: string };
	/** The active project's record, when the actor may read it: the rail reads its name and icon too. */
	project: { slug: string; name?: string; icon?: string } | null;
	/** Stage A's active scope is not the one `loam.scope` records. */
	pending?: boolean;
	section: string | null;
	path: string;
	active: string | null;
}

/** What the shell gives this chunk: `loam-shell` itself. */
export interface UrlHostV1 {
	readonly kernel: LoamKernel | null;
	readonly base: string;
	readonly ownerDocument: Document;
	readonly router: RouterV1 | null;
	/** The rows `app-list` last gave. */
	readonly appList: readonly AppSummary[];
	/** Stage B's own boot of this chunk was tried: an instance made now, after a failed load, starts late. */
	readonly urlBooted?: boolean;
	readState(): Promise<MainStateV1>;
	/** Main's "Nothing here", or what it shows. */
	route: 'home' | 'not-found';
	/** Main shows what it shows, held busy no more; with `failed`, it says it could not load (2.2). */
	releaseMain?(failed?: boolean): void;
}

interface NavigationLike {
	navigate(
		url: string,
		options: { history: 'push' | 'replace'; info: unknown }
	): { committed?: Promise<unknown>; finished?: Promise<unknown> } | undefined;
}

/** Main's heading when a chunk of its own does not load (2.2), written once. */
const COULD_NOT_LOAD = 'Could not load. Reload to try again.';

/** The router's `STATE_INFO`, repeated so this chunk imports no router at run time. */
const STATE_INFO = 'loam-state';

export interface UrlSyncV1 {
	/** Stage B's half of the boot, once. */
	boot(): Promise<void>;
	/** A person's navigation: the router's `onRoute`. */
	navigated(route: RouteV1): Promise<void>;
	/** A kernel event: one with `scopeChanged` or `mainChanged` moves the URL. */
	changed(event: KernelEvent): void;
}

/**
 * Whether `instance` is an app here that can open, and supports the level the route names: a disabled,
 * failed or refused one fails before any command runs.
 */
export function supports(
	apps: readonly AppSummary[],
	instance: string,
	project: string | undefined
): boolean {
	const app = apps.find((row) => row.instance === instance);
	return (
		(app?.state === 'ready' || app?.state === 'loading') &&
		app.scopeLevels.includes(project === undefined ? 'workspace' : 'project')
	);
}

/** The route that shows `state`, or none while its project is not one the actor may see. */
export function routeOf(state: MainStateV1): RouteV1 | undefined {
	const workspace = state.workspace.id;
	const slug = state.project?.slug;
	if (state.scope.project !== undefined && slug === undefined) return undefined;
	const at = slug === undefined ? { workspace } : { workspace, project: slug };
	const rest = state.path === '' ? [] : state.path.split('/');
	if (state.active !== null) return { kind: 'app', ...at, instance: state.active, rest };
	// A project's home is the projects section in it, with no path (4.3).
	// The account section is the workspace's, whatever project is active (phase 3 specification, 5.1).
	if (state.section === 'account') return { kind: 'section', workspace, section: 'account', rest };
	if (state.section !== null && !(slug && state.section === 'projects' && !state.path)) {
		return { kind: 'section', ...at, section: state.section, rest };
	}
	return slug === undefined ? { kind: 'root' } : { kind: 'project', workspace, project: slug };
}

export function createUrlSync(host: UrlHostV1): UrlSyncV1 {
	const kernel = host.kernel as LoamKernel;
	const router = host.router as RouterV1;
	const { base } = host;
	const view = host.ownerDocument.defaultView ?? window;
	const navigation = (view as unknown as { navigation?: NavigationLike }).navigation;
	const fragment = !/^https?:$/.test(new URL(base).protocol);
	let queue: Promise<void> = Promise.resolve();
	let applying = 0;
	/** Whether the projects section has been shown, so its chunk follows every later state. */
	let sections = false;
	/** Whether the documents section has been shown, so the editor area's chunk follows every later state. */
	let editor = false;
	// Project home also needs the document tree, before any editor has loaded.
	let documents = false;
	/** Whether the account section has been shown, so the `account` chunk follows every later state (5.1). */
	let account = false;
	/** Whether the settings section has been shown, so the `settings` chunk follows every later state (phase 4's 3.5). */
	let settings = false;
	/** Whether the inbox has been shown, so the `inbox` chunk follows every later state (phase 4's 10.3). */
	let inbox = false;
	/** Whether the builder has been shown, so the `builder` chunk follows every later state (phase 7's 7.1). */
	let builder = false;
	/** Whether the kernel ran it. */
	const ran = async (name: string, input?: object) => (await kernel.call(name, input)).success;
	const queued = (task: () => Promise<void>): Promise<void> => {
		queue = queue.then(task).catch(reportError);
		return queue;
	};

	/**
	 * The journaled commands that make state what `route` names, each only where it differs: `scope-set`,
	 * then `app-open` and `app-route-set`, or `section-open`. A person's navigation to `/` or `/<workspace>`
	 * closes main, by `app-close`, so Back to the session's first entry shows the landing; at boot, `/` shows
	 * what is persisted. False when the route names nothing here, or the kernel refuses it: a slug that is
	 * missing and one the actor may not enter fail alike.
	 */
	async function apply(route: RouteV1, state: MainStateV1, navigated: boolean): Promise<boolean> {
		if (route.kind === 'not-found') return false;
		if (route.kind !== 'root') {
			if (route.workspace !== state.workspace.id) return false;
			if (route.kind === 'app' && !supports(host.appList, route.instance, route.project)) {
				return false;
			}
			const project = route.kind === 'workspace' ? undefined : route.project;
			const here = state.scope.project === undefined ? undefined : (state.project?.slug ?? '');
			if (project !== here) {
				// An app route switches and opens in one `scope-set`, which the kernel refuses before any
				// switch when the app cannot open there (`canOpen`): an instance that does not list the
				// project, a disabled one (N3, N4).
				const app = route.kind === 'app' ? { app: route.instance } : {};
				if (!(await ran('scope-set', { project: project ?? null, ...app }))) return false;
				state = await host.readState();
			}
		}
		if (route.kind === 'app') {
			let { path } = state;
			if (state.active !== route.instance) {
				if (!(await ran('app-open', { instance: route.instance }))) return false;
				path = '';
			}
			const rest = route.rest.join('/');
			return rest === path || ran('app-route-set', { instance: route.instance, path: rest });
		}
		if (route.kind === 'root' || route.kind === 'workspace') {
			return !navigated || (state.active === null && state.section === null) || ran('app-close');
		}
		const section = route.kind === 'project' ? 'projects' : route.section;
		let rest = route.kind === 'project' ? '' : route.rest.join('/');
		const here = state.active === null && state.section === section && state.path === rest;
		// A document's deep link runs `document-open` (documents specification, 5.1): the documents section's
		// path is its active tab's document, so one already open there runs nothing, as after a reload (6).
		if (section === 'documents' && rest !== '') {
			if (here || rest.includes('/')) return here;
			const { success, error } = await kernel.call('document-open', { document: rest });
			if (!error?.details?.kept) return success;
			// The project's list still has it, and its app does not open it: gone from there, turned off or removed. So that
			// list, and why.
			void kernel.call('toast-show', {
				message: `${error.message}. ${error.suggestion}`.slice(0, 200),
			});
			rest = '';
		}
		return here || ran('section-open', { section, path: rest });
	}

	/**
	 * Run `task` with state to URL suspended, and show "Nothing here" when it found nothing. `undefined`
	 * leaves what main shows as it was.
	 */
	async function under(task: () => Promise<boolean | undefined>): Promise<boolean | undefined> {
		applying++;
		let found: boolean | undefined = false;
		try {
			found = await task();
		} finally {
			applying--;
			if (found !== undefined) host.route = found ? 'home' : 'not-found';
		}
		return found;
	}

	/** Stage B's half of the boot (6.3). */
	async function boot(): Promise<void> {
		let state = await host.readState();
		// A route stage A found nothing for applies nothing, so a refused project journals no refusal.
		const route: RouteV1 = host.route === 'home' ? router.route : { kind: 'not-found' };
		// An app here that cannot open, or not at this level: as 6.3's `not-found`, the scope goes back to the
		// record's rather than stage A's choice being journaled, as an in-page navigation checks first.
		let refused = route.kind === 'app' && !supports(host.appList, route.instance, route.project);
		const found = await under(async () => {
			if (state.pending) {
				// What stage A chose in memory is journaled, with the persisted record as its `previous` (10).
				let to = state.scope.project ?? null;
				// An app route asks the kernel to switch and open in one call; refused, the switch never
				// happened, and the scope goes back to the record's as for any app that cannot open (N4).
				if (route.kind === 'app' && !refused) {
					const both = await kernel.call('scope-set', { project: to, app: route.instance });
					if (both.success) {
						state = await host.readState();
						return apply(route, state, false);
					}
					// A project the kernel refuses stops here, as any refused scope-set does; the app's refusal
					// is the record's scope again.
					if (both.error?.code === 'PROJECT_NOT_FOUND') return false;
					refused = true;
				}
				if (refused) {
					const record = await kernel.call<{ state: { project: string | null } }>(
						'view-state-get',
						{
							id: 'loam.scope',
						}
					);
					to = record.data?.state.project ?? null;
				}
				let set = await ran('scope-set', { project: to });
				// The record's project, refused to this actor now: the workspace, as stage A would have chosen.
				if (!set && refused && to !== null) {
					set = await ran('scope-set', { project: null });
				}
				// Never apply a route against a state the kernel did not take: main says so, as the URL does.
				if (!set) return false;
				state = await host.readState();
			}
			return !refused && apply(route, state, false);
		});
		if (found) await follow('replace');
	}

	/**
	 * Move the URL to what the state names, when it differs, by a navigation whose `info` the router passes
	 * over, or `history.replaceState` where the Navigation API is absent. `/` and `/<workspace>` stay while the state
	 * names nothing.
	 */
	async function follow(history: 'push' | 'replace'): Promise<void> {
		const state = await host.readState();
		// Lazy section chunks loaded once shown, each resetting on load failure so the next change retries. Each reads
		// its export off the module (`m.sync…`): Vite wraps a destructured `then` in a longer preload (#4668). The
		// `catch` below sits outside `load()`, so a failed preload still reaches it. A sync call's own error now also
		// raises `vite:preloadError`: a listener for that event must not cancel it, or this `catch` never runs.
		const syncChunk = (
			active: boolean,
			when: boolean,
			set: (v: boolean) => void,
			load: () => Promise<unknown>
		) => {
			if (!active && !when) return;
			set(true);
			void load().catch((cause) => {
				set(false);
				(host as unknown as LoamShell).landing = COULD_NOT_LOAD;
				reportError(cause);
			});
		};
		const shell = host as unknown as LoamShell;
		// Main's projects section follows the same state, from a chunk of its own, loaded once it shows (7.7, 2.4).
		syncChunk(
			sections,
			state.section === 'projects' && state.active === null,
			(v) => (sections = v),
			() => import('./sections/sections.js').then((m) => m.syncSection(shell))
		);
		// The editor area the same way, from its own chunk, loaded on the first document opened, restored or
		// routed to (documents specification, 1 and 5.1). Awaited, so stage B's boot holds main busy until the
		// area owns it, and a restored session shows no landing on the way (6).
		if (editor || (state.section === 'documents' && state.active === null)) {
			editor = true;
			const failed = (cause: unknown) => {
				editor = false;
				shell.landing = COULD_NOT_LOAD;
				host.releaseMain?.(true);
				reportError(cause);
			};
			// Destructured, so `failed` stays outside Vite's preload and the editor chunk keeps only what it exports here.
			await import('./editor/editor.js').then(({ syncEditor }) => syncEditor(shell), failed);
		}
		if (documents || editor || (state.scope.project && state.active === null)) {
			documents = true;
			// Then the section's tree and, with no tab, its list, from a chunk of their own (8). Its failure is its
			// own: main says it could not load, the editor area and its chunk stay as they are, and the next change
			// of scope or of main tries the chunk again. Held apart from its `then`, so Vite's preload does not wrap the
			// handler (#4668).
			const documentsChunk = import('./sections/documents.js');
			void documentsChunk.then(
				(m) => m.syncDocuments(shell),
				(cause) => {
					const root = shell.shadowRoot;
					const main = root?.querySelector<HTMLElement>('loam-main');
					if (
						state.section !== 'documents' ||
						main?.querySelector<HTMLElement & { empty?: boolean }>('loam-editor-area')?.empty ===
							false
					) {
						// A tab shows: the editor keeps main, and the sidebar, the tree's place, says so.
						const empty = root?.querySelector<HTMLElement>('loam-sidebar loam-empty-state');
						empty?.setAttribute('message', COULD_NOT_LOAD);
						if (empty) empty.hidden = false;
					} else {
						// Where the list would be: main's landing, which the editor area's next sync covers again.
						shell.landing = COULD_NOT_LOAD;
						if (main) delete main.dataset.section;
					}
					reportError(cause);
				}
			);
		}
		// Account (phase 3, 5.1), settings (phase 4, 3.5), inbox (phase 4, 10.3) and builder (phase 7, 7.1) sections.
		syncChunk(
			account,
			state.section === 'account' && state.active === null,
			(v) => (account = v),
			() => import('./identity/account.js').then((m) => m.syncAccount(shell))
		);
		syncChunk(
			settings,
			state.section === 'settings' && state.active === null,
			(v) => (settings = v),
			() => import('./settings/settings.js').then((m) => m.syncSettings(shell))
		);
		syncChunk(
			inbox,
			state.section === 'inbox' && state.active === null,
			(v) => (inbox = v),
			() => import('./inbox/inbox.js').then((m) => m.syncInbox(shell))
		);
		syncChunk(
			builder,
			state.section === 'builder' && state.active === null,
			(v) => (builder = v),
			() => import('./builder/builder.js').then((m) => m.syncBuilder(shell))
		);
		// Main held busy for a persisted documents section that the route then left shows what it shows (6).
		if (state.active === null && state.section !== 'documents') {
			host.releaseMain?.();
		}
		const wanted = routeOf(state);
		if (!wanted) return;
		const hash = view.location.hash ?? '';
		// On a custom scheme (`loam:`), the route is document-relative in the fragment; on http(s), only settings' key is (3.5).
		const here = fragment
			? hash
			: view.location.origin +
				view.location.pathname +
				(wanted.kind === 'section' && wanted.section === 'settings' ? hash : '');
		let url: string;
		try {
			url = formatRoute(wanted, base);
		} catch {
			// An app's route with a dot segment: the URL stays where it is (6.1).
			return;
		}
		const workspace = formatRoute({ kind: 'workspace', workspace: state.workspace.id }, base);
		// The URL already names the state: main shows it, so not "Nothing here", as after an app reopened
		// from there.
		if (
			url === here ||
			(wanted.kind === 'root' &&
				(fragment
					? ['', '#/', workspace].includes(here)
					: [base, `${base}index.html`, workspace].includes(here)))
		) {
			host.route = 'home';
			return;
		}
		// Without the API, only a replace: a pushed entry would need a `popstate` listener in first paint,
		// and Back and Forward across whole documents load each URL as a deep link does.
		if (navigation) {
			const result = navigation.navigate(url, { history, info: STATE_INFO });
			// A later command's navigation can supersede an in-flight one; silence its AbortError,
			// and report any other failure once (finished rejects alongside committed).
			result?.committed?.catch(() => {});
			result?.finished?.catch((cause: unknown) => {
				if ((cause as { name?: string } | null)?.name !== 'AbortError') reportError(cause);
			});
		} else view.history.replaceState(null, '', url);
		host.route = 'home';
	}

	// A person's navigation and an event wait for the boot's own route, which stage B starts (6.3).
	let booted: () => void = () => {};
	const bootStarted = new Promise<void>((resolve) => {
		booted = resolve;
	});

	/**
	 * The start of an instance made after stage B's own boot was tried, because this chunk failed to load
	 * then. What stage A chose in memory is journaled now if `loam.scope` still differs, as `pending` says at
	 * this moment, so it never runs twice or against a scope that has moved since. No route is applied: the
	 * navigation or the event that loaded this chunk runs next, and does its own.
	 */
	async function resume(): Promise<void> {
		const state = await host.readState();
		if (!state.pending) return;
		await under(async () => {
			return (await ran('scope-set', { project: state.scope.project ?? null })) ? undefined : false;
		});
	}
	if (host.urlBooted) {
		void queued(resume);
		booted();
	}

	async function navigated(route: RouteV1): Promise<void> {
		await kernel.appsReady;
		// "Could not load" stays: without the late commands, no route can be applied.
		if (kernel.lateFailure) return;
		await bootStarted;
		return queued(async () => {
			// Once this navigation has finished, so the write does not abort it: the URL follows the state.
			if (await under(async () => apply(route, await host.readState(), true))) {
				setTimeout(() => void queued(() => follow('replace')));
			}
		});
	}

	return {
		boot() {
			const done = queued(boot);
			booted();
			return done;
		},
		navigated,
		changed(event) {
			// A change of actor moves the scope before a call that may then fail (3.4): the URL follows it all
			// the same, and a failed call's `mainChanged` alone moved nothing.
			const moved = event.scopeChanged !== undefined || (event.success && event.mainChanged);
			if (!moved || applying > 0) return;
			const history = event.mainChanged ?? 'push';
			void bootStarted.then(() => queued(() => follow(history)));
		},
	};
}
