import type { AxeOutcome, BrowserObservation, Completeness, Observation } from './types.js';

function coverage(
	status: Completeness['status'],
	scope: string,
	reasons: string[] = []
): Completeness {
	return { status, scope, reasons };
}

/** What a host capture covers of each channel, from the page's own limitations. */
export function captureCompleteness(
	captured: Pick<BrowserObservation, 'limitations' | 'events'>,
	axe: AxeOutcome | null | undefined,
	screenshot: string | null
): Observation['completeness'] {
	const { limitations, events } = captured;
	// Layout and styles observed under a context other than the manifest's are not evidence for it.
	const contextual = [
		...limitations.filter((value) => value.includes('time-dependent')),
		...limitations.filter((value) => value.startsWith('Context mismatch')),
	];
	const closed = limitations.filter((value) => value.toLowerCase().includes('closed'));
	return {
		dom: coverage(
			closed.length ? 'partial' : 'complete',
			'light DOM and accessible open shadow roots',
			closed
		),
		a11y:
			axe && axe.status !== 'not-run'
				? coverage('complete', 'ARIA snapshot and axe', [])
				: coverage('partial', 'ARIA snapshot; axe not run', ['AXE_NOT_RUN']),
		layout: coverage(
			contextual.length ? 'partial' : 'complete',
			'boxes and scroll extents of accessible elements; pseudo-element geometry excluded',
			contextual
		),
		styles: coverage(
			contextual.length ? 'partial' : 'complete',
			'versioned selected computed CSS properties on accessible elements',
			contextual
		),
		tokens: coverage('unsupported', 'token dependencies', ['TOKEN_DETECTOR_NOT_IMPLEMENTED']),
		events: events.declared.length
			? coverage(
					events.unresolved.length ? 'partial' : 'complete',
					'declared events on their targets and roots',
					events.unresolved.map((target) => `Declared event target '${target}' did not resolve.`)
				)
			: coverage('not-requested', 'declared event history', ['NO_EVENTS_DECLARED']),
		visual: coverage(screenshot ? 'partial' : 'not-requested', 'appearance', [
			...limitations,
			...(screenshot ? ['PIXEL_COMPARISON_NOT_IMPLEMENTED'] : ['SCREENSHOT_NOT_REQUESTED']),
		]),
	};
}
