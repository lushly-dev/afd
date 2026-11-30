import { describe, expect, it } from 'vitest';
import { parsePackCheckRequest } from './pack-fingerprints.js';
import { packCheckRequestSchema } from './schema.js';
import { parsePackRequest } from './validate.js';

/** `specimen-pack-check`'s request (`spec.md` §5.4): `fingerprintsOnly` alone, and never on a pack. */
describe('fingerprintsOnly requests', () => {
	it('is a pack check option alone, and specimen-pack refuses it', () => {
		expect(parsePackCheckRequest({ fingerprintsOnly: true })).toEqual({ fingerprintsOnly: true });
		// A field given as undefined is not given.
		expect(parsePackCheckRequest({ fingerprintsOnly: true, component: undefined })).toEqual({
			fingerprintsOnly: true,
		});
		expect(
			packCheckRequestSchema.safeParse({ fingerprintsOnly: true, component: undefined }).success
		).toBe(true);
		expect(parsePackCheckRequest({ fingerprintsOnly: false, workers: 2 })).toEqual({
			fingerprintsOnly: false,
			workers: 2,
		});
		expect(parsePackCheckRequest({ component: 'example-field' })).toEqual({
			component: 'example-field',
		});
		expect(() => parsePackCheckRequest({ fingerprintsOnly: true, component: 'x' })).toThrow(
			/fingerprintsOnly takes no other field/
		);
		expect(() => parsePackCheckRequest({ fingerprintsOnly: 'yes' })).toThrow(/true or false/);
		expect(() => parsePackRequest({ fingerprintsOnly: true })).toThrow();
		expect(packCheckRequestSchema.safeParse({ fingerprintsOnly: true }).success).toBe(true);
		expect(
			packCheckRequestSchema.safeParse({ fingerprintsOnly: true, allowFailed: ['a'] }).success
		).toBe(false);
	});
});
