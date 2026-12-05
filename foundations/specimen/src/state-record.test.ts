import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeState, recordState } from './browser/state.js';

// How the `state` channel serializes a value it compares (spec section 4.1).
describe('describeState', () => {
	const file = (name: string, text: string, type: string) => new File([text], name, { type });

	it('compares a File by its name, size and type, not its contents', () => {
		expect(describeState(file('a.txt', 'abc', 'text/plain'))).toEqual({
			file: { name: 'a.txt', size: 3, type: 'text/plain' },
		});
		expect(describeState(file('a.txt', 'abc', 'text/plain'))).toEqual(
			describeState(file('a.txt', 'xyz', 'text/plain'))
		);
		expect(describeState(file('a.txt', 'abc', 'text/plain'))).not.toEqual(
			describeState(file('b.txt', 'abc', 'text/plain'))
		);
	});

	it('reads Files inside a list or a plain object, as a form entry or a detail holds them', () => {
		expect(
			describeState({ value: [file('a.png', 'ab', 'image/png')], at: new Date(0), none: undefined })
		).toEqual({
			value: [{ file: { name: 'a.png', size: 2, type: 'image/png' } }],
			at: '[date 1970-01-01T00:00:00.000Z]',
			none: '[undefined]',
		});
		expect(describeState(new Date(Number.NaN))).toBe('[date invalid]');
	});

	it('gives a value of a class, and a cycle, as the capture describes them', () => {
		const loop: Record<string, unknown> = { name: 'loop' };
		loop.self = loop;
		expect(describeState(loop)).toMatchObject({ name: 'loop', self: { name: 'loop' } });
		expect(JSON.stringify(describeState(loop))).toContain('[circular]');
		expect(describeState(() => 1)).toBe('[function anonymous]');
		expect(describeState(new Map([['a', 1]]))).toEqual({});
	});
});

// A `script` window's read of the form, with stand-ins for the page's classes.
describe('recordState', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('reads every entry of the form, so a value submitted under another name counts', async () => {
		class Form {}
		vi.stubGlobal('HTMLFormElement', Form);
		vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
		class Field {
			static formAssociated = true;
			localName = 'x-field';
			form = new Form();
			value = 'a';
			getAttribute = (name: string) => (name === 'name' ? 'crop' : null);
			addEventListener() {}
			removeEventListener() {}
		}
		const field = new Field();
		// Like `FormData`: what the field submits, here under `crop-choice` rather than `crop`.
		class Entries {
			getAll = (name: string) => (name === 'crop-choice' ? [field.value] : []);
			*[Symbol.iterator]() {
				yield ['crop-choice', field.value];
			}
		}
		const recorder = recordState(
			{ 'x-field': { watched: ['change'], properties: ['value'], controls: ['value'] } },
			Entries as unknown as typeof FormData
		);
		try {
			await (
				globalThis as unknown as {
					__specimenState: { script(e: unknown, p: string, v: unknown): Promise<void> };
				}
			).__specimenState.script(field, 'value', 'b');
		} finally {
			recorder.dispose();
		}
		expect(recorder.records).toEqual([
			expect.objectContaining({
				kind: 'script',
				before: 'a',
				after: 'b',
				form: { before: [['crop-choice', 'a']], after: [['crop-choice', 'b']] },
			}),
		]);
	});
});
