/**
 * @fileoverview Whether an app has a place in the rail (phase 2 specification, 8.3; D272): one rule for the boot record
 * a deployment is written with and for the kernel's own list, so the first frame shows what the second does.
 */

import type { ConnectedDocumentType } from './document-rules.js';
import type { ManifestV6 } from './types.js';

/**
 * A `native` or `view` app has none when it declares documents and no rail, sidebar or main. A connected app that
 * declares no `[ui.surfaces.rail]` has none while New has a line for one of its types, which `offers` says of a type that
 * names `create`: New is the way to it then. `false` for an app that Loam refused, whose types are in no list. One that
 * only lists its documents keeps its place, since nothing else leads to it in an empty project (D263).
 */
export function inRail(
	manifest: ManifestV6 | undefined,
	offers: false | ((type: ConnectedDocumentType) => boolean)
): boolean {
	const { documents, surfaces } = manifest?.ui ?? {};
	if (surfaces?.rail) return true;
	return manifest?.plugin.kind === 'mounted'
		? !offers ||
				!documents?.some((type) => 'create' in type && offers(type as ConnectedDocumentType))
		: !documents || Boolean(surfaces?.sidebar || surfaces?.main);
}

/**
 * The instance that has each document type (documents specification, 2.2), of `apps` in the rail's order: the first that
 * declares it. The kernel's registry of types gives each to the same one.
 */
export function typeHolders(
	apps: Iterable<{ instance: string; manifest?: ManifestV6 | undefined }>
): Map<string, string> {
	const holders = new Map<string, string>();
	// A connected app's type without a list is none (D263).
	for (const { instance, manifest } of apps)
		for (const type of manifest?.ui?.documents ?? [])
			if (!holders.has(type.id) && (manifest?.plugin.kind !== 'mounted' || 'list' in type))
				holders.set(type.id, instance);
	return holders;
}
