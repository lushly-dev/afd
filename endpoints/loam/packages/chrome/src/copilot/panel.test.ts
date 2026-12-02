/**
 * Regression test for concurrent `LoamCopilotPanel.refresh()` calls (#3579): rapid refreshes share one in-flight
 * `app-list` lookup so taint source titles resolve to instance titles instead of getting stuck on raw IDs.
 */

import { describe, expect, it, vi } from 'vitest';

const renderCardsMock = vi.fn();

vi.mock('@lushly-dev/fast-element', () => ({
	FASTElement: class {
		static define = vi.fn();
		connectedCallback(): void {}
	},
	css: () => '',
	html: () => '',
	observable: () => {},
}));
vi.mock('@lushly-dev/violet-elements/conversation-thread/define', () => ({}));
vi.mock('@lushly-dev/violet-elements/message/define', () => ({}));
vi.mock('@lushly-dev/violet-elements/message-text/define', () => ({}));
vi.mock('@lushly-dev/violet-elements/chat-composer/define', () => ({}));
vi.mock('@lushly-dev/violet-elements/approval-card/define', () => ({}));
vi.mock('@lushly-dev/violet-elements/button/define', () => ({}));
vi.mock('./cards.js', () => ({
	renderCards: (...args: unknown[]) => renderCardsMock(...args),
}));

import { LoamCopilotPanel } from './panel.js';

describe('LoamCopilotPanel.refresh() concurrent app-list lookup (#3579)', () => {
	it('resolves taint source titles even when a second refresh() overlaps the initial app-list call', async () => {
		renderCardsMock.mockReset();

		let resolveApps!: (value: unknown) => void;
		const appListCalls: unknown[] = [];
		const kernel = {
			call: vi.fn((name: string, input?: unknown) => {
				if (name === 'copilot-session-get') {
					return Promise.resolve({
						success: true,
						data: {
							session: { id: 'cps_1', taint: ['mailfix'] },
							turns: [{ seq: 1, state: 'done' }],
							confirmations: [],
							suggestions: [],
						},
					});
				}
				if (name === 'app-list') {
					expect(input).toBeUndefined();
					appListCalls.push(name);
					return new Promise((resolve) => {
						resolveApps = resolve;
					});
				}
				return Promise.resolve({ success: true, data: {} });
			}),
		};

		const panel = new LoamCopilotPanel();
		panel.kernel = kernel as never;
		Object.defineProperty(panel, 'shadowRoot', {
			value: { querySelector: () => ({}) },
			configurable: true,
		});
		Object.defineProperty(panel, 'session', {
			get: () => 'cps_1',
			configurable: true,
		});

		const first = panel.refresh();
		// Let first refresh pass `copilot-session-get` and enter the `app-list` await.
		await Promise.resolve();
		await Promise.resolve();

		const second = panel.refresh();
		await Promise.resolve();
		await Promise.resolve();

		// Release the single in-flight `app-list` response.
		resolveApps({
			success: true,
			data: { apps: [{ instance: 'mailfix', title: 'Mailfix' }] },
		});
		await Promise.all([first, second]);

		expect(appListCalls).toHaveLength(1);
		expect(renderCardsMock).toHaveBeenCalledTimes(1);
		const titleOf = renderCardsMock.mock.calls[0]?.[4] as ((id: string) => string) | undefined;
		expect(titleOf).toBeTypeOf('function');
		expect(titleOf?.('mailfix')).toBe('Mailfix');
	});

	it('ignores a pre-reset in-flight app-list resolution after reset() on the same kernel', async () => {
		renderCardsMock.mockReset();

		const resolvers: Array<(value: unknown) => void> = [];
		const kernel = {
			call: vi.fn((name: string) => {
				if (name === 'copilot-session-get') {
					return Promise.resolve({
						success: true,
						data: {
							session: { id: 'cps_1', taint: ['mailfix'] },
							turns: [{ seq: 1, state: 'done' }],
							confirmations: [],
							suggestions: [],
						},
					});
				}
				if (name === 'app-list') {
					return new Promise((resolve) => {
						resolvers.push(resolve);
					});
				}
				return Promise.resolve({ success: true, data: {} });
			}),
		};

		const panel = new LoamCopilotPanel();
		panel.kernel = kernel as never;
		Object.defineProperty(panel, 'shadowRoot', {
			value: { querySelector: () => ({}) },
			configurable: true,
		});
		Object.defineProperty(panel, 'session', {
			get: () => 'cps_1',
			configurable: true,
		});

		// Start initial refresh (in-flight app-list #1).
		const beforeReset = panel.refresh();
		await Promise.resolve();
		await Promise.resolve();

		// Reset on the same kernel (e.g. person switch) before app-list #1 settles.
		panel.reset();
		renderCardsMock.mockReset();

		// Now resolve stale app-list #1 with old-person title.
		resolvers[0]?.({
			success: true,
			data: { apps: [{ instance: 'mailfix', title: 'Stale Mail' }] },
		});
		await beforeReset;

		// Next refresh must issue a fresh app-list #2 instead of reusing the stale #apps/#triedApps.
		const afterReset = panel.refresh();
		await Promise.resolve();
		await Promise.resolve();
		expect(resolvers).toHaveLength(2);
		resolvers[1]?.({
			success: true,
			data: { apps: [{ instance: 'mailfix', title: 'Fresh Mail' }] },
		});
		await afterReset;

		const titleOf = renderCardsMock.mock.calls.at(-1)?.[4] as ((id: string) => string) | undefined;
		expect(titleOf?.('mailfix')).toBe('Fresh Mail');
	});
});
