/**
 * The panel's card words (phase 5 specification, 6.2, 3.4): why the copilot asked, in words, the input one line per
 * field, how a confirmation ended, and the taint mark. The cards themselves, their presses and axe are P5-A8's
 * Chromium tests (`web/test/browser/copilot-cards.test.ts`).
 */

import type { CopilotConfirmationCardV1 } from '@lushly-dev/loam-kernel/copilot';
import { describe, expect, it } from 'vitest';
import {
	askedWords,
	CONFIRMATION_GROUP_MAX,
	endedWords,
	groupConfirmBlocker,
	inputWords,
	taintWords,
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

	it('shows the input one line per field, and the end and the taint mark in words', () => {
		expect(inputWords({ name: 'Garden', size: 2 })).toBe('name: "Garden"\nsize: 2');
		expect(inputWords({})).toBe('No input');
		expect(inputWords({ truncated: true, bytes: 4096 })).toBe('truncated: true\nbytes: 4096');
		expect(endedWords('expired')).toBe('Expired: no one answered within 10 minutes');
		expect(endedWords('pending')).toBe('Waiting for you');
		expect(taintWords([])).toBe('');
		expect(taintWords(['mail', 'counter'])).toBe('This answer may repeat text from mail, counter');
		const titleOf = (id: string) => ({ mail: 'Mail', counter: 'Counter' })[id] ?? id;
		expect(taintWords(['mail', 'counter', 'confirmation'], titleOf)).toBe(
			'This answer may repeat text from Mail, Counter, confirmation'
		);
		expect(
			askedWords(
				{
					asked: {
						mode: 'ask',
						reason: 'taint',
						sources: ['mail', 'counter'],
						chain: [
							{ id: 'workspace/-/counter/*', mode: 'act', as: 'mode' },
							{ id: 'taint', mode: 'ask', as: 'ceiling' },
						],
					},
				},
				titleOf
			)
		).toEqual([
			"Act, from the workspace's rule for Counter, every command",
			'Asked because the conversation includes content from Mail, Counter',
		]);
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
});
