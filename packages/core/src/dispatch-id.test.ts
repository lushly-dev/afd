import { describe, expect, it, vi } from 'vitest';
import { createDispatchId, tryCreateTraceId } from './dispatch-id.js';

describe('dispatch-id', () => {
	it('formats every byte 0x00..0xff in tryCreateTraceId via the lookup table', () => {
		let block = 0;
		const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
			const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
			for (let i = 0; i < bytes.length; i++) {
				bytes[i] = block * 16 + i;
			}
			block++;
			return array;
		});
		try {
			for (let b = 0; b < 16; b++) {
				const expected = Array.from({ length: 16 }, (_, i) =>
					(b * 16 + i).toString(16).padStart(2, '0')
				).join('');
				expect(tryCreateTraceId()).toBe(expected);
			}
		} finally {
			spy.mockRestore();
		}
	});

	it('retries all-zero draws and returns undefined after 64 zero draws or a throw', () => {
		let calls = 0;
		const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
			calls++;
			const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
			bytes.fill(0);
			if (calls === 3) bytes[15] = 0x0a;
			return array;
		});
		try {
			expect(tryCreateTraceId()).toBe('0000000000000000000000000000000a');
			expect(calls).toBe(3);

			calls = 0;
			spy.mockImplementation((array) => {
				calls++;
				new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(0);
				return array;
			});
			expect(tryCreateTraceId()).toBeUndefined();
			expect(calls).toBe(64);

			spy.mockImplementation(() => {
				throw new Error('entropy unavailable');
			});
			expect(tryCreateTraceId()).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it('encodes 128 bits as 22-character unpadded base64url in createDispatchId', () => {
		const samples = [
			new Uint8Array(16).fill(0x00),
			new Uint8Array(16).fill(0xff),
			Uint8Array.from([
				0xfb, 0xef, 0xbe, 0xfb, 0xff, 0xfe, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09,
				0x03,
			]),
		];
		let idx = 0;
		const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
			const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
			bytes.set(samples[idx++] as Uint8Array);
			return array;
		});
		try {
			for (const sample of samples) {
				const id = createDispatchId();
				expect(id).toHaveLength(22);
				expect(id).toBe(Buffer.from(sample).toString('base64url'));
			}
		} finally {
			spy.mockRestore();
		}
	});
});
