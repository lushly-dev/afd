import { describe, expect, it, vi } from 'vitest';
import { ShellPalette } from './palette-host.js';

describe('ShellPalette', () => {
	it('clears its cached promise on define failure so a later prepare() retries (#3109)', async () => {
		const palette = { host: undefined as unknown };
		const shell = {
			kernel: { call: vi.fn() },
			palette,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];
		const define = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error('transient palette chunk failure'))
			.mockResolvedValueOnce(undefined);

		const host = new ShellPalette(shell, define);
		await expect(host.prepare()).rejects.toThrow('transient palette chunk failure');

		// A later prepare() retries define() instead of returning the cached rejection.
		await expect(host.prepare()).resolves.toBe(palette);
		expect(define).toHaveBeenCalledTimes(2);
		expect(palette.host).toBeDefined();

		// Once resolved, subsequent calls reuse the cached promise.
		await expect(host.prepare()).resolves.toBe(palette);
		expect(define).toHaveBeenCalledTimes(2);
	});
});
