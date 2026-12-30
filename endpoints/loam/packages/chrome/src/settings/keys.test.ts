/** The Keys section's words (app keys amendment, 8; #6509). What a person does there is `web/test/browser/apps/model-keys.test.ts`. */

import type { ModelKeyListV1 } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import { takeKey } from './trusted-apps.js';

// The section extends `HTMLElement`, which Node has none of: only its words are read here.
vi.stubGlobal('HTMLElement', class {});
const { appWords, savedWords } = await import('./keys.js');

const SERVICES: ModelKeyListV1['services'] = [
	{ id: 'anthropic', title: 'Anthropic', saved: null, checked: false },
	{ id: 'gemini', title: 'Google Gemini', saved: '2026-12-29T12:00:00.000Z', checked: true },
	{ id: 'openai', title: 'OpenAI', saved: null, checked: false },
];
const app = (services: string[], over: Partial<ModelKeyListV1['apps'][number]> = {}) => ({
	instance: 'pictures',
	services,
	use: 'make pictures',
	uses: null,
	picked: false,
	lent: true,
	...over,
});

describe('the Keys section (#6509)', () => {
	it('says when a key was saved, and when it is not tested yet', () => {
		expect(savedWords({ saved: null, checked: false })).toBe('Not added');
		expect(savedWords({ saved: '2026-12-29T12:00:00.000Z', checked: true })).toMatch(
			/^Saved .*2026/
		);
		expect(savedWords({ saved: '2026-12-29T12:00:00.000Z', checked: false })).toMatch(
			/^Saved .*2026, not tested yet$/
		);
		expect(savedWords({ saved: 'some day', checked: true })).toBe('Saved');
	});

	it('offers an app the keys there are, and names the one it needs', () => {
		expect(appWords(app(['anthropic', 'gemini']), SERVICES)).toEqual({
			note: 'Asks for a key to make pictures. Works with Anthropic or Google Gemini.',
			choices: [SERVICES[1]],
		});
		expect(appWords(app(['openai']), SERVICES)).toEqual({
			note: 'Asks for a key to make pictures. Needs an OpenAI key.',
			choices: [],
		});
		expect(appWords(app(['anthropic', 'openai']), SERVICES).note).toBe(
			'Asks for a key to make pictures. Needs a key from Anthropic or OpenAI.'
		);
		expect(appWords(app(['gemini'], { lent: false }), SERVICES)).toMatchObject({
			note: expect.stringContaining('It runs outside Loam, so it can’t use the keys here.'),
			choices: [],
		});
	});
});

describe('an owner stops trusting an app (#6509)', () => {
	const host = (answer: object) => {
		const choose = vi.fn(async () => answer);
		// A store that is locked can't be read, and None is written down all the same.
		const read = vi.fn(async () => ({ success: false }));
		return { choose, modelKeys: async () => ({ read, choose }) as never };
	};

	it('takes its key away, also one it would get later, whether or not the keys can be read', async () => {
		const { choose, modelKeys } = host({ success: true });
		expect(await takeKey(modelKeys, 'pictures')).toBe(' It uses none of your keys.');
		expect(choose.mock.calls).toEqual([['pictures', null]]);
	});

	it('says nothing of an app that asks for no key, or where there are none', async () => {
		const { modelKeys } = host({ success: false, error: { code: 'REQUEST_NOT_ALLOWED' } });
		expect(await takeKey(modelKeys, 'mail')).toBe('');
		expect(await takeKey(undefined, 'pictures')).toBe('');
	});

	it('says so when it could not', async () => {
		const { modelKeys } = host({ success: false, error: { code: 'KEY_UNREADABLE' } });
		expect(await takeKey(modelKeys, 'pictures')).toContain('look in Keys');
		expect(
			await takeKey(async () => {
				throw new Error('gone');
			}, 'pictures')
		).toContain('look in Keys');
	});
});
