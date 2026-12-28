/**
 * @fileoverview What waiting for a connected app takes (D271): its answer may come after a minute, when the person has long
 * gone on to something else. Nothing opens or takes focus for them then, and meanwhile they are told that it is being done.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';

/** How long an answer may take before the person is told that it is waited for. */
export const SOON_MS = 1_000;

/** Whether the person still waits: not once they have pressed a key or a button, until `end`. */
export function waits(): { goesOn(): boolean; end(): void } {
	const gone = new AbortController();
	const pressed = (event: Event) => {
		// A key still down from what was asked is nothing new.
		if (!(event as KeyboardEvent).repeat) gone.abort();
	};
	for (const type of ['pointerdown', 'keydown'])
		window.addEventListener(type, pressed, { capture: true, signal: gone.signal });
	return { goesOn: () => !gone.signal.aborted, end: () => gone.abort() };
}

/** `work`, with a toast that says `words` from when it has taken a while until it is done. */
export async function whileWaiting<T>(
	call: LoamKernel['call'],
	words: string,
	work: Promise<T>
): Promise<T> {
	let shown: ReturnType<typeof say> | undefined;
	const say = () =>
		call<{ overlayId: string }>('toast-show', { tone: 'info', sticky: true, message: words });
	const timer = setTimeout(() => {
		shown = say();
	}, SOON_MS);
	try {
		return await work;
	} finally {
		clearTimeout(timer);
		void shown?.then(({ data }) => data && call('overlay-dismiss', { overlayId: data.overlayId }));
	}
}
