import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	paletteDefine: vi.fn<() => Promise<void>>(),
	resizeDefine: vi.fn<() => Promise<void>>(),
}));

vi.mock('./palette.js', () => ({
	LoamPalette: { define: state.paletteDefine },
	paletteDefinition: { name: 'loam-palette' },
}));

vi.mock('./resize-handle.js', () => ({
	LoamResizeHandle: { define: state.resizeDefine },
	resizeHandleDefinition: { name: 'loam-resize-handle' },
}));

import { definePalette } from './palette-loader.js';

describe('definePalette', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		state.paletteDefine.mockReset();
		state.resizeDefine.mockReset();
	});

	it('clears its cached promise on failure so a later call retries (#3109)', async () => {
		const defined = new Set<string>();
		vi.stubGlobal('customElements', {
			get: (name: string) => (defined.has(name) ? {} : undefined),
		});

		state.paletteDefine
			.mockRejectedValueOnce(new Error('transient chunk failure'))
			.mockImplementation(async () => {
				defined.add('loam-palette');
			});
		state.resizeDefine.mockImplementation(async () => {
			defined.add('loam-resize-handle');
		});

		await expect(definePalette()).rejects.toThrow('transient chunk failure');
		// Second call retries instead of returning the cached rejection.
		await expect(definePalette()).resolves.toBeUndefined();
		expect(state.paletteDefine).toHaveBeenCalledTimes(2);
		expect(state.resizeDefine).toHaveBeenCalledTimes(1);

		// Once resolved, subsequent calls reuse the cached promise.
		await expect(definePalette()).resolves.toBeUndefined();
		expect(state.paletteDefine).toHaveBeenCalledTimes(2);
	});
});
