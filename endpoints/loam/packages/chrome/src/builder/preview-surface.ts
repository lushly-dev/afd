/**
 * @fileoverview The builder stage's console and view of a running preview (phase 7 specification, 7.2), a chunk of its
 * own loaded when a preview's console or view first opens, beside the console's or the view host's own chunk, so the
 * section's `builder` chunk stays within its ceiling (14.10).
 */

import type {
	AppArtifactMetadataV1,
	AppPort,
	LoamKernel,
	WorkerViewBroker,
} from '@lushly-dev/loam-kernel';
import type { LoamClientV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import type { LoamViewFrame } from '../view/view-frame.js';
import { type CheckedManifest, consoleDetail, consoleRows, viewResource } from './words.js';

/** An element whose text is always text. */
function el(tag: string, attributes: Record<string, string> = {}): HTMLElement {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	return element;
}

/**
 * Phase 1's console for the preview (7.2): its commands as forms from their input schemas, each run on the preview
 * copy (`copy: 'preview'`), which only the stage and the builder's session reach. The console's catalog reads are
 * answered from the check, since no catalog lists a preview; every other call is the person's, as written.
 */
export async function previewConsole(
	kernel: LoamKernel,
	record: AppArtifactMetadataV1,
	manifest: CheckedManifest
): Promise<HTMLElement | string> {
	try {
		// The console's own chunk, as an app's console loads it; the desktop's polyfill, where it is kept, ran at boot.
		const { consoleRegistry } = await import('../apps/console.js');
		const registry = await consoleRegistry();
		const listed = consoleRows(manifest);
		const own = new Set(listed.commands.map((row) => row.name as string));
		const client = {
			call: (name: string, input?: unknown, options?: object) => {
				if (name === 'app-get')
					return Promise.resolve({ success: true, data: consoleDetail(manifest, record.title) });
				if (name === 'app-command-list') return Promise.resolve({ success: true, data: listed });
				// A preview keeps no events (D214): the installed copy's, by the same instance, are not its own.
				if (name === 'event-list')
					return Promise.resolve({
						success: false,
						error: {
							code: 'APP_PREVIEW_GRANT_REFUSED',
							message: 'A preview keeps no events of its own',
							suggestion: "Read the preview's console lines with app-draft-log-list",
						},
					});
				return kernel.call(
					name,
					input as Record<string, unknown>,
					own.has(name) ? { ...options, copy: 'preview' } : options
				);
			},
		} as unknown as LoamClientV1;
		// A holder whose shadow root has the console's registry, as `loam-mount` makes one, which this chunk does not
		// import: the chrome's console is trusted, and its elements live in that registry alone (D174).
		const holder = el('div', { role: 'region', 'aria-label': `Console of ${record.title}` });
		const root = holder.attachShadow({
			mode: 'open',
			customElementRegistry: registry,
			// The polyfill's keys, read only where it runs.
			registry,
			customElements: registry,
		} as ShadowRootInit);
		const surface = (
			(globalThis as { __scopedRegistryPolyfillApplied?: boolean })
				.__scopedRegistryPolyfillApplied === true
				? (root as unknown as { createElement(name: string): HTMLElement }).createElement(
						'loam-console'
					)
				: document.createElement('loam-console', {
						customElementRegistry: registry,
					} as ElementCreationOptions)
		) as HTMLElement & { context: unknown; selection: string | null };
		surface.context = { instance: record.instance, client };
		surface.selection = null;
		root.append(surface);
		return holder;
	} catch (cause) {
		reportError(cause);
		return 'The console could not load. Reload to try again.';
	}
}

/**
 * The view of the preview (7.2), once the person confirmed it (3.7): its worker view in a view frame on the preview's broker, which the kernel exposes as
 * `previewView`, its calls in the person's `scope`, drawn in the shell's `theme`.
 */
export async function previewView(
	kernel: LoamKernel,
	record: AppArtifactMetadataV1,
	manifest: CheckedManifest,
	scope: ScopeV1,
	theme: () => 'light' | 'dark',
	failed: (answer: { success: false }) => string
): Promise<HTMLElement | string> {
	const resource = viewResource(manifest);
	if (resource === null) return 'This draft has no view. Run its commands on the console';
	const broker = kernel.previewView(record.id, scope);
	if (!broker || 'success' in broker)
		return broker
			? failed(broker as { success: false })
			: 'The shell has not started yet. Reload to try again';
	try {
		const view = await import('../view/view.js');
		await view.defineViewFrame();
	} catch (cause) {
		reportError(cause);
		return 'The view host could not load. Reload to try again.';
	}
	const frame = document.createElement('loam-view-frame') as LoamViewFrame;
	frame.configure({
		// What the frame reads of an app's port for a worker view: its instance and that its view runs in a worker.
		port: { instance: record.instance, manifest } as unknown as AppPort,
		view: undefined,
		worker: broker as WorkerViewBroker,
		source: undefined as never,
		heading: record.title,
		hostVersion: String(kernel.version),
		resource,
		scope,
		theme,
	});
	return frame;
}
