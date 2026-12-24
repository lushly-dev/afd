import { nextFrame, realClearTimeout, realDelay, realNow, realSetTimeout } from './real-timers.js';

/** Frames in a row with no change that count as quiet. */
const QUIET_FRAMES = 2;

/** The root and every open shadow root inside it. */
function composedRoots(root: ParentNode): ParentNode[] {
	const roots: ParentNode[] = [root];
	for (const each of roots)
		for (const element of each.querySelectorAll('*'))
			if (element.shadowRoot) roots.push(element.shadowRoot);
	return roots;
}

/**
 * Whether an element is rendered and its box reaches the viewport, where Chromium starts a lazy
 * image's load; one in a hidden subtree has no box and never starts.
 */
function inViewport(element: Element): boolean {
	if (!element.getClientRects().length) return false;
	const box = element.getBoundingClientRect();
	return box.bottom >= 0 && box.right >= 0 && box.top <= innerHeight && box.left <= innerWidth;
}

/**
 * Images, in light or shadow DOM, still loading. A lazy one counts when it reaches the viewport,
 * as violet-image's does (#4035); one further out may never start, so it is not awaited.
 */
function loadingImages(roots: readonly ParentNode[]): HTMLImageElement[] {
	return roots.flatMap((root) =>
		[...root.querySelectorAll('img')].filter(
			(image) =>
				(image.src !== '' || image.srcset !== '') &&
				!image.complete &&
				(image.loading !== 'lazy' || inViewport(image))
		)
	);
}

/**
 * Wait until what `root` shows stops changing: no image in it, light or shadow, still loading, and
 * `QUIET_FRAMES` frames in a row with no mutation of it or of any open shadow root inside it. A
 * component that changes on an image's `load` or `error` event, or over several frames, shows its
 * final state; one that never stops changing is taken as it is at `limitMs`. A change a component
 * starts later, from a timer with nothing changing before it, is not waited for (#4035).
 *
 * `quietly` runs Specimen's own listener registrations, so a page's listener ledger, which counts
 * the handlers a remount binds again, never counts these.
 */
export async function untilQuiet(
	root: ParentNode,
	limitMs: number,
	quietly: <T>(operation: () => T) => T = (operation) => operation()
): Promise<void> {
	let expired = false;
	let expire = () => {};
	const deadline = new Promise<void>((resolve) => {
		expire = resolve;
	});
	const limit = realSetTimeout(() => {
		expired = true;
		expire();
	}, limitMs);
	const listening = new AbortController();
	let changed = false;
	const observer = new MutationObserver(() => {
		changed = true;
	});
	const observed = new Set<ParentNode>();
	/** Observes each root not yet observed, and says whether one appeared after the first pass. */
	const observeAll = (): { roots: ParentNode[]; added: boolean } => {
		const roots = composedRoots(root);
		let added = false;
		for (const each of roots) {
			if (observed.has(each)) continue;
			if (observed.size) added = true;
			observed.add(each);
			observer.observe(each, {
				subtree: true,
				childList: true,
				attributes: true,
				characterData: true,
			});
		}
		return { roots, added };
	};
	const settled = (image: HTMLImageElement) =>
		new Promise<void>((resolve) => {
			if (image.complete) return resolve();
			const options = { once: true, signal: listening.signal };
			quietly(() => {
				image.addEventListener('load', () => resolve(), options);
				image.addEventListener('error', () => resolve(), options);
			});
		});
	let frame = 0;
	try {
		let quiet = 0;
		while (!expired && quiet < QUIET_FRAMES) {
			const { roots, added } = observeAll();
			if (added) quiet = 0;
			const images = loadingImages(roots);
			if (images.length) {
				quiet = 0;
				await Promise.race([Promise.all(images.map(settled)), deadline]);
				continue;
			}
			changed = false;
			await Promise.race([
				new Promise<void>((resolve) => {
					frame = requestAnimationFrame(() => resolve());
				}),
				deadline,
			]);
			// Records still queued count as a change, even before their callback runs.
			if (observer.takeRecords().length || changed) quiet = 0;
			else quiet += 1;
		}
	} finally {
		cancelAnimationFrame(frame);
		listening.abort();
		observer.disconnect();
		realClearTimeout(limit);
	}
}

/** How long an animation has left, or `Infinity` for one that is not on its way to an end. */
export function remainingMs({
	playState,
	playbackRate,
	currentTime,
	effect,
}: Pick<Animation, 'playState' | 'playbackRate' | 'currentTime'> & {
	effect: Pick<AnimationEffect, 'getComputedTiming'> | null;
}): number {
	const end = effect?.getComputedTiming().endTime;
	// A scroll-driven animation counts in percentages, and ends with the scrolling.
	if (playState !== 'running' || typeof currentTime !== 'number' || typeof end !== 'number')
		return Number.POSITIVE_INFINITY;
	if (playbackRate === 0) return Number.POSITIVE_INFINITY;
	return (playbackRate < 0 ? currentTime : end - currentTime) / Math.abs(playbackRate);
}

/**
 * Wait for the transitions and animations in the document, light or shadow, that end within
 * `limitMs`, and for those their end starts, so that a component fading to its colours is seen in
 * them. One that would end after that, such as a spinner, is not waited for.
 */
export async function untilAnimationsEnd(limitMs: number): Promise<void> {
	const endAt = realNow() + limitMs;
	const deadline = realDelay(limitMs);
	for (;;) {
		const left = endAt - realNow();
		const roots = composedRoots(document) as (Document | ShadowRoot)[];
		const ending = roots
			.flatMap((root) => root.getAnimations())
			.filter((animation) => remainingMs(animation) <= left);
		if (left <= 0 || !ending.length) return;
		// Cancelling an animation, as removing its element does, rejects `finished`. A component can
		// answer an end on its next frame, which comes after the first one asked for here.
		const ended = Promise.allSettled(ending.map(({ finished }) => finished));
		await Promise.race([ended.then(nextFrame).then(nextFrame), deadline]);
	}
}
