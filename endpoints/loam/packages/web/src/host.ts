/**
 * @fileoverview The browser host's kernel (phase 0 specification, 6.6): IndexedDB stores, the
 * journal's writer lock, `local` mode's `LocalAuthAdapter` and `matchMedia` as the environment. A second tab whose
 * writer lock is refused gets no kernel, so the page can show "Loam is open in another tab". On the desktop the
 * store file the Rust host owns comes first, from a chunk of its own (phase 6 specification, 10.5).
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { JournalSink } from '@lushly-dev/afd-core';
import {
	IndexedDbJournalError,
	IndexedDbJournalSink,
	type IndexedDbJournalSinkOptions,
} from '@lushly-dev/afd-core/journal-indexeddb';
import {
	createKernelParts,
	type KernelEnvironment,
	type KernelOptions,
	type KernelParts,
	type LoamKernel,
} from '@lushly-dev/loam-kernel';
import { LocalAuthAdapter } from '@lushly-dev/loam-kernel/local-auth';

import type { DataAdapter } from '@lushly-dev/local-db';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import type { DesktopInvoke } from './desktop-ipc.js';
import { type LocalWorkspacePorts, localWorkspaceBackup } from './local-workspace.js';

/** The databases the browser host owns (6.4, 6.6). */
export const STORE_NAME = 'loam-store';
export const JOURNAL_NAME = 'loam-journal';

export const OTHER_TAB_NOTICE = {
	heading: 'Loam is open in another tab',
	message:
		'Loam keeps one journal per browser profile. Use the other tab, or close it and this tab will open.',
} as const;

/** `window.matchMedia` as the kernel's environment. */
export function mediaEnvironment(view: Pick<Window, 'matchMedia'>): KernelEnvironment {
	return {
		matches: (query) => view.matchMedia(query).matches,
		onChange(query, listener) {
			const list = view.matchMedia(query);
			list.addEventListener('change', listener);
			return () => list.removeEventListener('change', listener);
		},
	};
}

export interface HostKernelOptions {
	environment: KernelEnvironment;
	/** Passed to the IndexedDB classes, for tests over `fake-indexeddb`. */
	indexedDB?: IDBFactory;
	/** The Web Locks API, for tests; the platform's by default. */
	locks?: IndexedDbJournalSinkOptions['locks'];
	/**
	 * How long to keep asking for a writer lock that is held, in milliseconds, before deciding
	 * another tab has it. A reload's previous document can still hold it for a moment while it
	 * unloads. Default 1,000.
	 */
	lockPatienceMs?: number;
	/**
	 * What `readBoot` read of `deployment.json`, and what stage B reads: the kernel resolves after stage
	 * A, the same for every deployment (phase 2 specification, 2.2).
	 */
	boot?: KernelOptions['boot'];
	appsLoader?: KernelOptions['appsLoader'];
	/** The URL's project, by slug, or `null` for workspace level (phase 2 specification, 6.3). */
	initialScope?: KernelOptions['initialScope'];
	/**
	 * A `provider` deployment's adapter, membership and ports, from the probe (phase 3 specification, 4.2). Absent:
	 * `local`, with a `LocalAuthAdapter` per page (D162).
	 */
	auth?: AuthAdapter;
	localWorkspace?: LocalWorkspacePorts;
	membership?: KernelOptions['membership'];
	identityPorts?: KernelOptions['identityPorts'];
	/** The deployment's copilot providers and the host's runner (phase 5 specification, 3.2 and 4.1). */
	copilot?: KernelOptions['copilot'];
	/** What the shell answers for `popover-open`'s anchors once it renders (phase 4 specification, 6.3). */
	overlayAnchors?: KernelOptions['overlayAnchors'];
	/** Tauri's `invoke`, on the desktop: the store file first (phase 6 specification, 10.5). */
	desktop?: DesktopInvoke | null;
}

const LOCK_RETRY_MS = 100;

/** What the browser host's IndexedDB path answers: a kernel, or the writer lock another tab holds. */
export type BrowserHostKernel =
	| {
			kind: 'ready';
			kernel: LoamKernel;
			/** The journal, which the page closes on leaving (a no-op on the desktop's store file). */
			journal: JournalSink & { close(): Promise<void> };
			/** What the desktop's inbound dispatcher reads (phase 6 specification, 10.8). */
			inboundCommands: KernelParts['inboundCommands'];
	  }
	| {
			kind: 'locked';
			error: IndexedDbJournalError;
			/**
			 * Keep a blocking Web Lock request until the writer lock is free, then try again to open the host kernel
			 * (#1634). Resolves to `'ready'`, or `'locked'` again if another tab won the race.
			 */
			waitForLock(signal?: AbortSignal): Promise<BrowserHostKernel>;
	  };

export type HostKernel =
	| BrowserHostKernel
	| {
			/** The desktop's store could not be used (10.5): its notice, in place of the kernel. */
			kind: 'notice';
			notice: { heading: string; message: string };
	  };

/** Take the journal's writer lock, then create the kernel over the IndexedDB stores. */
export async function createHostKernel(options: HostKernelOptions): Promise<HostKernel> {
	// The desktop's store file first (phase 6 specification, 10.5), from a chunk of its own, which falls back to IndexedDB.
	if (options.desktop) {
		return (await import('./desktop-store.js')).desktopKernel(
			options as HostKernelOptions & { desktop: DesktopInvoke },
			ready,
			createBrowserKernel
		);
	}
	return createBrowserKernel(options);
}

/** IndexedDB's path: the journal's writer lock, then the kernel over the IndexedDB stores. */
async function createBrowserKernel(options: HostKernelOptions): Promise<BrowserHostKernel> {
	const locks = options.locks ?? globalThis.navigator?.locks;
	const journal = new IndexedDbJournalSink({
		name: JOURNAL_NAME,
		...(options.indexedDB ? { indexedDB: options.indexedDB } : {}),
		...(options.locks ? { locks: options.locks } : {}),
	});
	const deadline = Date.now() + (options.lockPatienceMs ?? 1_000);
	for (;;) {
		try {
			await journal.lock();
			break;
		} catch (error) {
			if (!(error instanceof IndexedDbJournalError) || error.code !== 'JOURNAL_LOCKED') throw error;
			if (Date.now() >= deadline) {
				await journal.close();
				return {
					kind: 'locked',
					error,
					async waitForLock(signal?: AbortSignal): Promise<BrowserHostKernel> {
						const checkAborted = (): void => {
							if (signal?.aborted) {
								throw signal.reason ?? new DOMException('Aborted', 'AbortError');
							}
						};
						checkAborted();
						if (locks) {
							if (signal) await locks.request(journal.lockName, { signal }, () => undefined);
							else await locks.request(journal.lockName, () => undefined);
						}
						checkAborted();
						// Back on IndexedDB: the desktop's store was decided once, at this page load's `store_open`.
						const next = await createBrowserKernel(options);
						if (signal?.aborted) {
							if (next.kind === 'ready') await next.journal.close();
							throw signal.reason ?? new DOMException('Aborted', 'AbortError');
						}
						return next;
					},
				};
			}
			await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
		}
	}
	const store = new IndexedDbAdapter({
		name: STORE_NAME,
		...(options.indexedDB ? { indexedDB: options.indexedDB } : {}),
	});
	return ready(
		options,
		store,
		'indexeddb',
		journal,
		// Built only in `local` mode: it asks for persistent storage as it is made.
		options.auth ? undefined : localWorkspaceBackup(store, options.localWorkspace)
	);
}

/** The kernel over `store` and `journal`, which the desktop's chunk calls for the store file too. */
export async function ready(
	options: HostKernelOptions,
	store: DataAdapter,
	storeKind: KernelOptions['storeKind'],
	journal: JournalSink & { close(): Promise<void> },
	localWorkspace: KernelOptions['localWorkspace']
): Promise<BrowserHostKernel & { kind: 'ready' }> {
	const { kernel, inboundCommands } = await createKernelParts({
		store,
		...(localWorkspace ? { localWorkspace } : {}),
		storeKind,
		journal,
		auth: options.auth ?? new LocalAuthAdapter(),
		...(options.membership ? { membership: options.membership } : {}),
		...(options.identityPorts ? { identityPorts: options.identityPorts } : {}),
		environment: options.environment,
		host: 'browser',
		// With `boot`, stage B, the late commands and the apps, runs after the first frame (2.2).
		...(options.boot ? { boot: options.boot } : {}),
		...(options.appsLoader ? { appsLoader: options.appsLoader } : {}),
		...(options.initialScope ? { initialScope: options.initialScope } : {}),
		...(options.copilot ? { copilot: options.copilot } : {}),
		...(options.overlayAnchors ? { overlayAnchors: options.overlayAnchors } : {}),
		// `app-check`'s check, from a chunk of its own when the command first runs (phase 7 specification, D213).
		appCheck: () => import('./app-check.js'),
	});
	return { kind: 'ready', kernel, journal, inboundCommands };
}
