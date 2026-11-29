/** What the native host returns for one render, as the bench runtime reads it. */
import type { JobDriverResult } from './plugin.js';
import type * as pointRun from './point-run.js';
import type {
	AxeOutcome,
	BrowserObservation,
	GateOutcome,
	ProfileSample,
	SpecimenContext,
	StoryOutcome,
} from './types.js';

/** A sample's measurements, as the page and host report them, before its console counts. */
export type PageMeasurements = Omit<ProfileSample, 'consoleErrors' | 'consoleWarnings'>;

export interface HostCheckpointCapture {
	key: string | null;
	name: string;
	step: number | null;
	captured: BrowserObservation & { normalized: string };
	snapshot: string;
	screenshot: string | null;
	accessibility?: AxeOutcome | null;
	console?: { errors: string[]; warnings: string[] };
}

/** What the native host returns for one render. */
export interface HostRender extends pointRun.PointRenderFields {
	/** The page's capture, with its DOM normalized in the page by `normalizeDom`. */
	/** `null` when a suite's capture mode left this story without one. */
	captured: (BrowserObservation & { normalized: string }) | null;
	snapshot: string;
	screenshot: string | null;
	console: { errors: string[]; warnings: string[] };
	/** `file:digest` for every bundle file the page loaded, sorted. */
	loaded: string[];
	browser: string;
	/** The context the page rendered in; a retained story settles its own. */
	context: SpecimenContext;
	/** A retained story's or synthesized gate's run outcome, at the after-run checkpoint. */
	outcome: StoryOutcome | GateOutcome | null;
	/** An accessibility check the request asked for. */
	accessibility?: AxeOutcome | null;
	/** The page's measurements at the checkpoint, when the request asked for them. */
	profile?: PageMeasurements | null;
	/** Multiple kept checkpoints captured during a single fresh pass. */
	captures?: HostCheckpointCapture[] | null;
	/** Final step outcomes returned by an in-page job driver. */
	jobOutcome?: JobDriverResult | null;
}
