/**
 * The panel's card words (phase 5 specification, 6.2, 3.4): why the copilot asked, in words, the input one line per
 * field, how a confirmation ended, and the taint mark. The cards themselves, their presses and axe are P5-A8's
 * Chromium tests (`web/test/browser/copilot-cards.test.ts`).
 */

import { readFileSync } from 'node:fs';
import type { CopilotConfirmationCardV1 } from '@lushly-dev/loam-kernel/copilot';
import { describe, expect, it } from 'vitest';
import { inputWords } from '../preview-words.js';
import {
	askedWords,
	CONFIRMATION_GROUP_MAX,
	endedWords,
	groupConfirmBlocker,
	renderCards,
	taintWords,
	unitFailureWords,
} from './cards.js';

describe('the panel’s card words (6.2)', () => {
	it('says why it asked: the chain of rows, a destructive command, and taint’s sources', () => {
		expect(
			askedWords({
				asked: {
					mode: 'ask',
					reason: 'policy',
					sources: [],
					chain: [
						{ id: 'workspace/-/*/*', mode: 'act', as: 'mode' },
						{ id: 'destructive', mode: 'ask', as: 'ceiling' },
					],
				},
			})
		).toEqual([
			"Act, from the workspace's rule for every app and command",
			'Asked because it cannot be undone',
		]);
		expect(
			askedWords({
				asked: {
					mode: 'ask',
					reason: 'taint',
					sources: ['mail'],
					chain: [
						{ id: 'default', mode: 'act', as: 'mode' },
						{ id: 'taint', mode: 'ask', as: 'ceiling' },
					],
				},
			})
		).toEqual([
			// Taint's bound is its own line, never a row's words (5.3).
			expect.stringContaining('the default'),
			'Asked because the conversation includes content from mail',
		]);
		expect(askedWords({})).toEqual([]);
	});

	it.each([
		['sends', 'Asked because it sends something out'],
		['unsaid', 'Asked because the app does not say what it changes'],
		['outside', 'Asked because an agent outside Loam is using an app that is not trusted'],
		[
			'unlisted',
			'Asked because an agent outside Loam is using a command that its app does not list',
		],
		['target', 'Asked because Loam could not tell which project it acts on'],
	])('says why a connected app’s command asked: %s (#5633)', (id, words) => {
		const chain = [
			{ id: 'default', mode: 'act' as const, as: 'mode' as const },
			{ id, mode: 'ask' as const, as: 'ceiling' as const },
		];
		expect(askedWords({ asked: { mode: 'ask', reason: 'policy', sources: [], chain } })).toEqual([
			expect.stringContaining('the default'),
			words,
		]);
	});

	it('shows the input one line per field, and the end and the taint mark in words', () => {
		expect(inputWords({ name: 'Garden', size: 2 })).toBe('name: "Garden"\nsize: 2');
		expect(inputWords({})).toBe('No input');
		expect(inputWords({ truncated: true, bytes: 4096 })).toBe('truncated: true\nbytes: 4096');
		expect(endedWords('expired')).toBe('Expired: no one answered within 10 minutes');
		expect(endedWords('pending')).toBe('Waiting for you');
		expect(taintWords([])).toBe('');
		expect(taintWords(['mail', 'counter'])).toBe('This answer may repeat text from mail, counter');
		const titles = (id: string) => ({ mail: 'Mail', counter: 'Counter' })[id] ?? id;
		expect(taintWords(['mail', 'confirmation'], titles)).toBe(
			'This answer may repeat text from Mail, confirmation'
		);
		expect(
			askedWords(
				{
					asked: {
						mode: 'ask',
						reason: 'taint',
						sources: ['mail'],
						chain: [
							{ id: 'default', mode: 'act', as: 'mode' },
							{ id: 'taint', mode: 'ask', as: 'ceiling' },
						],
					},
				},
				titles
			)
		).toContain('Asked because the conversation includes content from Mail');
	});

	it('allows batch confirm only for <= 20 untainted, non-destructive, non-approval policy asks (9.5, T40, D180)', () => {
		const policyCard = (
			id: string,
			overrides: Partial<CopilotConfirmationCardV1> = {}
		): CopilotConfirmationCardV1 => ({
			id,
			state: 'pending',
			title: 'Greet',
			header: 'Copilot',
			prompt: 'Ask',
			command: 'hello-greet',
			input: { name: 'Ada' },
			scope: { workspace: 'personal' },
			danger: false,
			group: 'cps_1/1',
			asked: {
				mode: 'ask',
				reason: 'policy',
				sources: [],
				chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
			},
			expiresAt: 1_000,
			...overrides,
		});

		expect(groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2')])).toBeNull();
		expect(
			groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2', { danger: true })])
		).toContain('destructive');
		expect(
			groupConfirmBlocker([
				policyCard('ntf_1'),
				policyCard('ntf_2', {
					asked: {
						mode: 'ask',
						reason: 'policy',
						sources: [],
						chain: [{ id: 'approval', mode: 'ask', as: 'ceiling' }],
					},
				}),
			])
		).toContain('approval-held');
		expect(
			groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2', { asked: undefined })])
		).toContain('approval-held');
		expect(
			groupConfirmBlocker([
				policyCard('ntf_1'),
				policyCard('ntf_2', {
					asked: {
						mode: 'ask',
						reason: 'taint',
						sources: ['mailfix'],
						chain: [{ id: 'taint', mode: 'ask', as: 'ceiling' }],
					},
				}),
			])
		).toContain('tainted');
		expect(
			groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2', { heldBy: 'destructive' })])
		).toContain('destructive');
		expect(
			groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2', { heldBy: 'approval' })])
		).toContain('approval-held');
		expect(
			groupConfirmBlocker([policyCard('ntf_1'), policyCard('ntf_2', { declaredPrompt: true })])
		).toContain('approval-held');
		expect(
			groupConfirmBlocker([
				policyCard('ntf_1'),
				policyCard('ntf_2', {
					asked: {
						mode: 'ask',
						reason: 'unit',
						sources: [],
						chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
					},
				}),
			])
		).toContain('individual-only');
		const many = Array.from({ length: CONFIRMATION_GROUP_MAX + 1 }, (_, i) =>
			policyCard(`ntf_${i}`)
		);
		expect(groupConfirmBlocker(many)).toContain(`up to ${CONFIRMATION_GROUP_MAX}`);
	});

	it('words a failed unit in fixed panel copy without leaking untrusted text (#3584)', () => {
		expect(unitFailureWords('mailfix-replyset-next', 'UNIT_INVALID')).toBe(
			'Could not compose mailfix-replyset-next (UNIT_INVALID): the unit was invalid or blocked by your autonomy setting.'
		);
		expect(unitFailureWords('mailfix-replyset-next', 'AUTONOMY_SUGGEST_ONLY')).toBe(
			'Could not compose mailfix-replyset-next (AUTONOMY_SUGGEST_ONLY).'
		);
		expect(unitFailureWords('mailfix-replyset-next', 'UNIT_SUBMIT_FAILED')).toBe(
			'Could not compose mailfix-replyset-next (UNIT_SUBMIT_FAILED).'
		);
		expect(unitFailureWords('mailfix-replyset-next', undefined)).toBe(
			'Could not compose mailfix-replyset-next.'
		);
	});

	it('renders failed unit cards on settled turns and skips actively composing running turns (#3584)', () => {
		interface FakeEl {
			tag: string;
			className: string;
			textContent: string;
			attrs: Record<string, string>;
			dataset: Record<string, string>;
			children: FakeEl[];
			hidden?: boolean;
			setAttribute(name: string, value: string): void;
			toggleAttribute(name: string, on: boolean): void;
			append(...nodes: FakeEl[]): void;
			replaceChildren(...nodes: FakeEl[]): void;
		}
		const makeEl = (tag: string): FakeEl => {
			const el: FakeEl = {
				tag,
				className: '',
				textContent: '',
				attrs: {},
				dataset: {},
				children: [],
				setAttribute(name, value) {
					el.attrs[name] = value;
				},
				toggleAttribute(name, on) {
					if (on) el.attrs[name] = '';
					else delete el.attrs[name];
				},
				append(...nodes) {
					el.children.push(...nodes);
				},
				replaceChildren(...nodes) {
					el.children = [...nodes];
				},
			};
			return el;
		};
		const doc = { createElement: (tag: string) => makeEl(tag) };
		const region = Object.assign(makeEl('div'), { ownerDocument: doc, hidden: true });
		const kernel = { call: async () => ({ success: true }) };
		const render = (turns: NonNullable<Parameters<typeof renderCards>[1]>['turns']) =>
			renderCards(
				region as unknown as HTMLElement,
				{
					session: { id: 'cps_1', taint: [] },
					turns,
					confirmations: [],
					suggestions: [],
				},
				kernel as never,
				() => {}
			);
		// A running turn with an in-progress composing unit must not flash a false error card.
		render([
			{
				seq: 1,
				state: 'running',
				calls: [
					{
						command: 'mailfix-replyset-next',
						unit: { id: 'u1', state: 'failed', reason: 'UNIT_INVALID' },
					},
				],
			},
		]);
		expect(region.children).toHaveLength(0);
		expect(region.hidden).toBe(true);
		// A settled turn renders failed unit cards (with and without reason) and skips composed units.
		render([
			{
				seq: 1,
				state: 'done',
				calls: [
					{ command: 'mailfix-replyset-next', unit: { id: 'u-ok', state: 'composed' } },
					{
						command: 'mailfix-replyset-next',
						unit: { id: 'u-inv', state: 'failed', reason: 'UNIT_INVALID' },
					},
					{
						command: 'mailfix-replyset-next',
						unit: { id: 'u-sug', state: 'failed', reason: 'AUTONOMY_SUGGEST_ONLY' },
					},
					{ command: 'mailfix-replyset-next', unit: { id: 'u-none', state: 'failed' } },
				],
			},
		]);
		expect(region.hidden).toBe(false);
		// Failures alone wait on nobody: the region is not named as if they did (phase 8's Trial B), nor given their room.
		expect(region.attrs['aria-label']).toBe('About this conversation');
		expect(region.attrs).not.toHaveProperty('data-waits');
		expect(region.children).toHaveLength(3);
		expect(region.children.map((c) => c.className)).toEqual([
			'card unit-failure',
			'card unit-failure',
			'card unit-failure',
		]);
		expect(region.children.map((c) => c.attrs.role)).toEqual(['status', 'status', 'status']);
		expect(region.children.map((c) => c.dataset)).toEqual([
			{ unitFailure: 'mailfix-replyset-next', unitReason: 'UNIT_INVALID' },
			{ unitFailure: 'mailfix-replyset-next', unitReason: 'AUTONOMY_SUGGEST_ONLY' },
			{ unitFailure: 'mailfix-replyset-next' },
		]);
		expect(region.children.map((c) => c.children[0]?.textContent)).toEqual([
			'Could not compose mailfix-replyset-next (UNIT_INVALID): the unit was invalid or blocked by your autonomy setting.',
			'Could not compose mailfix-replyset-next (AUTONOMY_SUGGEST_ONLY).',
			'Could not compose mailfix-replyset-next.',
		]);
	});

	it('preserves preview whitespace with pre-wrap in both copilot panel and inbox stylesheets (#3582)', () => {
		const panelSource = readFileSync(new URL('./panel.ts', import.meta.url), 'utf8');
		const inboxSource = readFileSync(new URL('../inbox/inbox.ts', import.meta.url), 'utf8');
		expect(panelSource).toMatch(/\.card-preview\s*\{[^}]*white-space:\s*pre-wrap;/);
		expect(inboxSource).toMatch(/\.body\s*\{[^}]*white-space:\s*pre-wrap;/);
		expect(inboxSource).not.toContain('white-space: pre-line;');
	});
});
