/**
 * @fileoverview Reading a `deployment.json` in stage B (phase 2 specification, 2.2; phase 1
 * specification, 9.4), in a chunk of its own, so no first paint loads this or the reader. It also
 * explains a projection `readBoot` could not read at all, for "Loam cannot start". What the schema refuses is
 * mapped by the manifest's `refusals`, which loads only then (#3143).
 */

import type { AppsLoad } from '@lushly-dev/loam-kernel';
import { checkProjection } from '@lushly-dev/loam-manifest/validate';
import { type MountChunk, type ViewChunk, webPorts } from './ports.js';

/** The reader's verdict on `raw`: the validated projection with its ports, or its refusal. */
export async function readOrNotice(
	raw: unknown,
	document: Document,
	base: string,
	loadView: () => Promise<ViewChunk>,
	loadMount: () => Promise<MountChunk>
): Promise<AppsLoad> {
	const check = checkProjection(raw);
	const read =
		'schemaErrors' in check
			? (await import('@lushly-dev/loam-manifest/refusals')).projectionRefused(check)
			: check;
	if (read.ok) {
		const ports = webPorts(
			document,
			base,
			read.projection.sandbox_origin,
			loadView,
			loadMount,
			read.projection.host?.kind === 'desktop',
			read.projection.host?.kind === 'hosted'
		);
		return { deployment: read.projection, ports };
	}
	const first = read.refusals[0];
	return {
		refused: `Its deployment.json is refused: ${first?.message ?? 'it is not a deployment'} (DEPLOYMENT_INVALID). ${first?.suggestion ?? 'Rewrite the deployment with loam deployment write.'}`,
	};
}
