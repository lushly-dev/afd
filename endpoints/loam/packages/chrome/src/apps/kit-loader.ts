/**
 * @fileoverview `kit.define` (phase 1 specification, 5.2 and 5.4): each kit element loads through a
 * dynamic deep import, and its FAST definition is defined in the app's registry. The element's own
 * shadow root stays on the global registry, where its module also defined it and its inner elements.
 */

import { FASTElementDefinition } from '@lushly-dev/fast-element';
import type { KitElementNameV1, KitV1 } from '@lushly-dev/loam-sdk';

type Loader = (sandboxOrigin: string | null) => Promise<unknown>;

/** The shell has defined it already, and a dynamic import of it would split the first-paint chunk. */
const loaded: Loader = () => Promise.resolve();

const LOADERS: Readonly<Record<KitElementNameV1, Loader>> = {
	'violet-alert': () => import('@lushly-dev/violet-elements/alert/define'),
	'violet-badge': () => import('@lushly-dev/violet-elements/badge/define'),
	'violet-button': () => import('@lushly-dev/violet-elements/button/define'),
	'violet-checkbox': () => import('@lushly-dev/violet-elements/checkbox/define'),
	'violet-dialog': () => import('@lushly-dev/violet-elements/dialog/define'),
	'violet-divider': () => import('@lushly-dev/violet-elements/divider/define'),
	'violet-empty-state': loaded,
	'violet-icon': loaded,
	'violet-icon-button': () => import('@lushly-dev/violet-elements/icon-button/define'),
	'violet-option': () => import('@lushly-dev/violet-elements/option/define'),
	'violet-segment': () => import('@lushly-dev/violet-elements/segment/define'),
	'violet-segmented-control': () => import('@lushly-dev/violet-elements/segmented-control/define'),
	'violet-select': () => import('@lushly-dev/violet-elements/select/define'),
	'violet-slider': () => import('@lushly-dev/violet-elements/slider/define'),
	'violet-spinner': () => import('@lushly-dev/violet-elements/spinner/define'),
	'violet-switch': () => import('@lushly-dev/violet-elements/switch/define'),
	'violet-text-area': () => import('@lushly-dev/violet-elements/text-area/define'),
	'violet-text-field': () => import('@lushly-dev/violet-elements/text-field/define'),
	'loam-list': loaded,
	'loam-status-item': loaded,
	// A chunk of its own, loaded by the first editor that embeds (documents specification, 9.2).
	'loam-embed': () => import('../editor/embed.js').then((module) => module.defined),
	// A chunk of its own, loaded by apps that review a batch (Mail step F9, BR1).
	// Also ensures the inner `violet-listbox` and `violet-option` elements are defined globally.
	'loam-batch-review': () =>
		Promise.all([
			import('@lushly-dev/violet-elements/listbox/define'),
			import('@lushly-dev/violet-elements/option/define'),
			import('./batch-review.js').then((module) => module.defined),
		]),
	// A chunk of its own, loaded by apps that show HTML from someone else (D256; Mail's N1).
	'loam-content-frame': (sandboxOrigin) =>
		import('./content-frame.js').then((module) => {
			module.useSandbox(sandboxOrigin);
			return module.defined;
		}),
};

/** Define one kit element in `registry`, which is idempotent per registry. */
async function defineKitElement(
	name: KitElementNameV1,
	registry: CustomElementRegistry,
	sandboxOrigin: string | null
) {
	const loader = LOADERS[name];
	if (!loader) throw new TypeError(`'${String(name)}' is not a kit element of SDK 1`);
	await loader(sandboxOrigin);
	// Each module also defines its element globally, where its own shadow root looks.
	const type = customElements.get(name);
	const definition = type && FASTElementDefinition.getByType(type);
	if (!definition) throw new TypeError(`The kit element '${name}' has no definition`);
	definition.define(registry);
}

/** `sandboxOrigin` is the deployment's, for an element that shows a frame on it. */
export function createKit(
	registry: CustomElementRegistry,
	sandboxOrigin: string | null = null
): KitV1 {
	return {
		async define(names) {
			await Promise.all(names.map((name) => defineKitElement(name, registry, sandboxOrigin)));
		},
	};
}
