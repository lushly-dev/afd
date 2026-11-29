/** One render for `specimen-pattern-save`: resolve a target, extract a region, or remount a copy. */
import type {
	CopyRenderRequest,
	CopyRenderResult,
	RegionExtract,
	RegionExtractRequest,
} from './pattern-save-types.js';
import type { PointCaptureMeta } from './point-run.js';
import type { Observation, SpecimenContext, Target } from './types.js';

/** The slice of the runtime's capture a copy render uses. */
export type CopyCapture = (
	request: {
		id: string;
		checkpoint: string;
		context?: Partial<SpecimenContext>;
		screenshot?: string;
		timeoutMs: number;
	},
	options: {
		resolveTarget?: Target;
		extract?: RegionExtractRequest;
		remount?: string;
		isolated?: boolean;
	}
) => Promise<{
	observation: Observation | null;
	pointMeta: PointCaptureMeta;
	region: RegionExtract | null;
}>;

export async function renderForCopy(
	ensureOpen: () => void,
	capture: CopyCapture,
	timeoutMs: number,
	request: CopyRenderRequest
): Promise<CopyRenderResult> {
	ensureOpen();
	const { observation, pointMeta, region } = await capture(
		{
			id: request.id,
			checkpoint: request.checkpoint ?? 'mount',
			...(request.context ? { context: request.context } : {}),
			...(request.screenshot ? { screenshot: request.screenshot } : {}),
			timeoutMs,
		},
		{
			...(request.target ? { resolveTarget: request.target as Target } : {}),
			...(request.extract ? { extract: request.extract } : {}),
			...(request.remount !== undefined ? { remount: request.remount } : {}),
			...(request.isolated ? { isolated: true } : {}),
		}
	);
	const limitations = observation?.completeness.visual.reasons ?? [];
	return {
		ref: pointMeta.resolvedTargetRef,
		region,
		elements: observation?.channels.elements ?? [],
		errors: observation?.channels.console.errors ?? [],
		ready: observation?.manifest.checkpoint.ready.outcome ?? null,
		rolesRead: !limitations.some((item: string) => item.includes("no element's role is recorded")),
		screenshot: observation?.channels.visual.path ?? null,
	};
}
