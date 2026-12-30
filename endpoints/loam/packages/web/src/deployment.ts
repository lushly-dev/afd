/**
 * @fileoverview Reading a `deployment.json` in stage B (phase 2 specification, 2.2; phase 1
 * specification, 9.4), in a chunk of its own, so no first paint loads this or the reader. It also
 * explains a projection `readBoot` could not read at all, for "Loam cannot start". What the schema refuses is
 * mapped by the manifest's `refusals`, which loads only then (#3143).
 */

import type { AppsLoad, LoamKernel } from '@lushly-dev/loam-kernel';
import { checkProjection } from '@lushly-dev/loam-manifest/validate';
import type { DesktopInvoke } from './desktop-ipc.js';
import { type MountChunk, type ViewChunk, webPorts } from './ports.js';

let lastLoaded: (Extract<AppsLoad, { deployment: unknown }> & { baseUrl: string }) | undefined;

/** The validated projection, ports and base URL stage B loaded, for the desktop's lazy `inbound` chunk (phase 8, 2.2). */
export function loadedDeployment():
	| (Extract<AppsLoad, { deployment: unknown }> & { baseUrl: string })
	| undefined {
	return lastLoaded;
}

/** How long the page's readiness for agents outside Loam waits for the log of what they do. */
const LOG_WAIT_MS = 2_000;

/**
 * Hears what agents outside Loam do, from before the first call (#5745), and answers with what tells the desktop's host
 * that the page is ready for their calls. The host answers `true` when it serves such agents, and only then have they a
 * place in the panel. A log that is slow to load holds up no agent. Here for the `inbound` chunk, as `loadedDeployment`
 * is: that chunk is at its size limit. `heard` is for the page to say that an agent connected or ran a tool (#5682).
 */
export async function readyForAgents(
	kernel: LoamKernel,
	invoke: DesktopInvoke,
	report: (error: unknown) => void,
	wait: (ms: number) => Promise<void>
): Promise<{ ready(): Promise<unknown>; heard(): void }> {
	const log = import('@lushly-dev/loam-chrome/agent-log')
		.then(async ({ agentLogOf }) => {
			const made = agentLogOf(kernel);
			await made.listen();
			return made;
		})
		.catch(report);
	await Promise.race([log, wait(LOG_WAIT_MS)]);
	return {
		async ready() {
			const answer = await invoke('inbound_reply', { ready: true });
			if (answer === true) void log.then((made) => made?.serve());
			return answer;
		},
		heard: () => void log.then((made) => made?.connected()),
	};
}

/** The reader's verdict on `raw`: the validated projection with its ports, or its refusal. */
export async function readOrNotice(
	raw: unknown,
	document: Document,
	base: string,
	loadView: () => Promise<ViewChunk>,
	loadMount: () => Promise<MountChunk>,
	invoke: DesktopInvoke | null = null
): Promise<AppsLoad> {
	lastLoaded = undefined;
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
			read.projection.host?.kind === 'hosted',
			invoke,
			(read.projection.host as { keys?: boolean } | undefined)?.keys === true
		);
		lastLoaded = {
			deployment: read.projection,
			ports,
			baseUrl: ports.baseUrl,
		};
		return { deployment: read.projection, ports };
	}
	const first = read.refusals[0];
	return {
		refused: `Its deployment.json is refused: ${first?.message ?? 'it is not a deployment'} (DEPLOYMENT_INVALID). ${first?.suggestion ?? 'Rewrite the deployment with loam deployment write.'}`,
	};
}
