/**
 * narrowFastHydration: a Vite plugin for Loam's client-only shell build that replaces
 * `@lushly-dev/fast-element`'s SSR hydration helper modules (`markers.js`, `diagnostics.js`,
 * `repeat-ranges.js`) with fail-closed stubs. Loam never loads `HydrationController` or hydrates
 * server-rendered HTML, so `repeat.ts`'s hydration branch is unreachable in the browser shell,
 * while `@lushly-dev/fast-element` itself keeps full public `HydratableView` compatibility.
 */

const HYDRATION_MARKERS =
	/[\\/]fast-element[\\/]dist[\\/]esm[\\/]hydration[\\/]markers\.js(\?.*)?$/;
const HYDRATION_REPEAT_RANGES =
	/[\\/]fast-element[\\/]dist[\\/]esm[\\/]hydration[\\/]repeat-ranges\.js(\?.*)?$/;

export function narrowHydrationMarkers(source) {
	if (!source.includes('getHydrationMarkers')) {
		throw new Error(
			'narrow-fast-hydration: fast-element hydration/markers.js changed shape; review scripts/narrow-fast-hydration.mjs'
		);
	}
	return [
		'export const HydrationMarkup = undefined;',
		'export function getHydrationMarkers() { throw new Error("narrow-fast-hydration: SSR hydration is disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowHydrationRepeatRanges(source) {
	if (!source.includes('collectHydrationRepeatRanges')) {
		throw new Error(
			'narrow-fast-hydration: fast-element hydration/repeat-ranges.js changed shape; review scripts/narrow-fast-hydration.mjs'
		);
	}
	return 'export function collectHydrationRepeatRanges() { throw new Error("narrow-fast-hydration: SSR hydration is disabled in Loam web"); }\n';
}

export function narrowFastHydration() {
	return {
		name: 'loam-narrow-fast-hydration',
		enforce: 'pre',
		transform(code, id) {
			if (HYDRATION_MARKERS.test(id)) {
				return { code: narrowHydrationMarkers(code), map: null, moduleSideEffects: false };
			}
			if (HYDRATION_REPEAT_RANGES.test(id)) {
				return { code: narrowHydrationRepeatRanges(code), map: null, moduleSideEffects: false };
			}
			return null;
		},
	};
}
