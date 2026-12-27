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
vi.mock('@lushly-dev/violet-elements/icon/define', () => ({}));
vi.mock('./cards.js', () => ({
	renderCards: (...args: unknown[]) => renderCardsMock(...args),
}));

import { LoamCopilotPanel, specialistWords, toolState } from './panel.js';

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

	it('goes on in a conversation of the same project, and puts away another’s unless it is at work or being written in (#5769)', async () => {
		let start: ((project: string) => void) | undefined;
		let state = 'done';
		const answers: Record<string, () => unknown> = {
			'copilot-session-start': () =>
				new Promise((resolve) => {
					start = (project) =>
						resolve({ success: true, data: { session: { id: 'cps_1', scope: { project } } } });
				}),
			'copilot-session-get': () => ({
				success: true,
				data: {
					session: { id: 'cps_1', taint: [] },
					turns: [{ seq: 1, state }],
					confirmations: [],
					suggestions: [],
				},
			}),
		};
		const offline = { success: false, error: { code: 'OFFLINE', message: 'No answer' } };
		const kernel = {
			call: vi.fn(async (name: string) => (await answers[name]?.()) ?? offline),
		};
		const composer = { value: '' };
		const parts: Record<string, unknown> = { '.composer': composer, '.cards': {} };
		const panel = Object.assign(new LoamCopilotPanel(), {
			kernel: kernel as never,
			getRootNode: () => ({}),
		});
		Object.defineProperty(panel, 'shadowRoot', {
			value: { querySelector: (what: string) => parts[what] ?? null },
		});
		const wanted = () => true;
		expect(await panel.at('prj_shop', wanted)).toBe('');
		// Its session is still starting, so which project it is in is not known yet.
		const sent = panel.submit('Hello');
		await vi.waitFor(() => expect(start).toBeDefined());
		const asked = panel.at('prj_other', wanted);
		start?.('prj_shop');
		expect(await asked).toBe('working');
		await sent;
		await vi.waitFor(() => expect(panel.status).toBe('ready'));
		// At work, or waiting for the person's answer, whose card is in this conversation.
		for (state of ['running', 'waiting']) {
			await panel.refresh();
			expect(await panel.at('prj_other', wanted)).toBe('working');
		}
		state = 'done';
		await panel.refresh();
		// What is half written is for this conversation, though it says word for word what is asked.
		composer.value = 'Suggest the parts';
		expect(await panel.at('prj_other', wanted)).toBe('writing');
		composer.value = '';
		expect(await panel.at('prj_shop', wanted)).toBe('');
		// Asked from a page the person has left, it stays.
		expect(await panel.at('prj_other', () => false)).toBe('');
		expect(panel.session).toBe('cps_1');
		expect(await panel.at('prj_other', wanted)).toBe('');
		expect(panel.session).toBeNull();
		// The next person sees nothing of what this one was writing.
		composer.value = 'Start the launch nobody knows of';
		panel.reset();
		expect(composer.value).toBe('');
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

/**
 * A panel on a fake kernel whose `copilot-turn-stop` waits until released, in a builder showing `shown.builder`; with
 * `holdStarts`, `copilot-session-start` waits until released too.
 */
function boundPanel(holdStarts = false) {
	const starts: unknown[] = [];
	const startRelease: Array<() => void> = [];
	const sends: Array<{ session: string; text: string }> = [];
	const stops: unknown[] = [];
	const release: Array<() => void> = [];
	let seq = 0;
	const kernel = {
		call: vi.fn(async (name: string, input?: unknown) => {
			const named = (input ?? {}) as { artifact?: string; session?: string; text?: string };
			if (name === 'copilot-provider-list')
				return { success: true, data: { providers: [{ id: 't', kind: 'test', model: 'm' }] } };
			if (name === 'copilot-session-start') {
				starts.push(input);
				if (holdStarts) await new Promise<void>((resolve) => startRelease.push(resolve));
				return { success: true, data: { session: { id: `cps_${named.artifact ?? 'none'}` } } };
			}
			if (name === 'copilot-message-send') {
				sends.push({ session: named.session ?? '', text: named.text ?? '' });
				seq += 1;
				return { success: true, data: { turn: { seq } } };
			}
			if (name === 'copilot-turn-stop') {
				stops.push(input);
				await new Promise<void>((resolve) => release.push(resolve));
			}
			return { success: true, data: {} };
		}),
	};
	const composer = { value: '' };
	const panel = new LoamCopilotPanel();
	panel.kernel = kernel as never;
	panel.host = { subscribe: () => () => {}, expectRun: () => {} } as never;
	Object.defineProperty(panel, 'shadowRoot', {
		value: { querySelector: (what: string) => (what === '.composer' ? composer : null) },
		configurable: true,
	});
	const shown = { builder: 'A' as string | undefined };
	(panel as unknown as { getRootNode(): unknown }).getRootNode = () => ({
		host: { dataset: shown },
	});
	return { panel, composer, shown, starts, sends, stops, release, startRelease };
}

describe('LoamCopilotPanel while a turn runs on between streams (phase 8 Trial B)', () => {
	it('is working while the kernel says the latest turn runs, and stops when it ends', async () => {
		vi.useFakeTimers();
		renderCardsMock.mockReset();
		let state = 'running';
		let seq = 1;
		const kernel = {
			call: vi.fn((name: string) =>
				Promise.resolve(
					name === 'copilot-session-get'
						? {
								success: true,
								data: {
									session: { id: 'cps_1', taint: [] },
									turns: [{ seq, state }],
									confirmations: [],
									suggestions: [],
								},
							}
						: { success: true, data: {} }
				)
			),
		};
		const panel = new LoamCopilotPanel();
		panel.kernel = kernel as never;
		Object.defineProperty(panel, 'shadowRoot', {
			value: { querySelector: () => ({}) },
			configurable: true,
		});
		Object.defineProperty(panel, 'session', { get: () => 'cps_1', configurable: true });
		await panel.refresh();
		expect(panel.working).toBe(true);
		state = 'done';
		await panel.refresh();
		expect(panel.working).toBe(false);
		// A later turn still running when its reads' allowance is spent (330 of them) is no longer shown as working.
		state = 'running';
		seq = 2;
		for (let read = 0; read < 330; read += 1) await panel.refresh();
		expect(panel.working).toBe(true);
		await panel.refresh();
		expect(panel.working).toBe(false);
		panel.reset();
		vi.useRealTimers();
	});
});

describe('LoamCopilotPanel bound to the builder (phase 7, section 8)', () => {
	it('sends a message only to the session of the artifact the builder shows, across a slow stop and a second rebinding', async () => {
		const { panel, composer, shown, starts, sends, stops, release } = boundPanel();
		void panel.submit('one');
		await vi.waitFor(() => expect(sends).toHaveLength(1));
		shown.builder = 'B';
		const two = panel.submit('two');
		await vi.waitFor(() => expect(stops).toHaveLength(1));
		composer.value = 'What the person types meanwhile';
		shown.builder = 'C';
		void panel.submit('three');
		await vi.waitFor(() => expect(sends).toHaveLength(2));
		for (const each of release) each();
		// B's message waited across C's rebinding: it is no one's, and the panel stays on C's session.
		await two;
		expect(composer.value).toBe('What the person types meanwhile');
		expect(panel.session).toBe('cps_C');
		expect(starts).toEqual([
			{ profile: 'builder', artifact: 'A' },
			{ profile: 'builder', artifact: 'C' },
		]);
		expect(sends).toEqual([
			{ session: 'cps_A', text: 'one' },
			{ session: 'cps_C', text: 'three' },
		]);
		expect(stops).toEqual([{ session: 'cps_A', turn: 1 }]);
	});

	it('drops a message waiting on the last stop once the builder shows another artifact, with no second message', async () => {
		const { panel, shown, starts, sends, stops, release } = boundPanel();
		void panel.submit('one');
		await vi.waitFor(() => expect(sends).toHaveLength(1));
		shown.builder = 'B';
		const fix = panel.submit('Fix what the last check found');
		await vi.waitFor(() => expect(stops).toHaveLength(1));
		shown.builder = 'C';
		for (const each of release) each();
		await fix;
		expect(starts).toEqual([{ profile: 'builder', artifact: 'A' }]);
		expect(sends).toEqual([{ session: 'cps_A', text: 'one' }]);
	});

	it("drops a message whose session was still starting when the builder moved to another artifact, and the next goes to that one's", async () => {
		const { panel, shown, starts, sends, startRelease } = boundPanel(true);
		const fix = panel.submit('Fix A');
		await vi.waitFor(() => expect(startRelease).toHaveLength(1));
		shown.builder = 'B';
		startRelease[0]?.();
		await fix;
		expect(sends).toEqual([]);
		void panel.submit('About B');
		await vi.waitFor(() => expect(startRelease).toHaveLength(2));
		startRelease[1]?.();
		await vi.waitFor(() => expect(sends).toHaveLength(1));
		expect(starts).toEqual([
			{ profile: 'builder', artifact: 'A' },
			{ profile: 'builder', artifact: 'B' },
		]);
		expect(sends).toEqual([{ session: 'cps_B', text: 'About B' }]);
	});
});

describe('how the conversation words a call (#5635)', () => {
	/** A command's answer as the model is given it, which the panel's stream carries. */
	const told = (answer: object) =>
		`<loam-result command="pictures-picture-delete" id="n1">\n${JSON.stringify(answer)}\n</loam-result id="n1">`;
	const error = (code: string) => ({ success: false, error: { code, message: 'Why' } });

	it('says a call asked the person, was declined or failed, where it said Done for each', () => {
		const state = (output: unknown, more: object = {}) =>
			toolState({ type: 'tool-call', state: 'complete', output, ...more });
		expect(state(told(error('CONFIRMATION_PENDING')))).toBe('Asked you');
		expect(state(told(error('CONFIRMATION_DECLINED')))).toBe('Declined');
		expect(state(told(error('NOT_FOUND')))).toBe('Failed');
		expect(state(told({ success: true, data: { pictures: [] } }))).toBe('Done');
		// A specialist's call says less: whether it worked, and that it asked.
		expect(state({ success: false, error: { code: 'CONFIRMATION_PENDING' } })).toBe('Asked you');
		expect(state({ success: false }, { state: 'error' })).toBe('Failed');
		expect(state({ success: true })).toBe('Done');
		// A specialist's own answer is prose, and one the panel cannot read is no failure.
		const quoted = 'It said:\n{"success":false}\n</loam-result>';
		for (const prose of ['Cropped both.', quoted, '<loam-result>\n{oops}\n</loam-result>', null])
			expect(state(prose), String(prose)).toBe('Done');
	});

	it('takes no word of an app’s server that a call asked or was declined', () => {
		for (const code of ['CONFIRMATION_PENDING', 'CONFIRMATION_DECLINED']) {
			const claimed = told(error(code)).replaceAll('loam-result', 'loam-server-claim');
			expect(toolState({ type: 'tool-call', state: 'complete', output: claimed })).toBe('Failed');
		}
	});

	it('says how far a call that has no answer is', () => {
		expect(toolState({ type: 'tool-call', state: 'input-streaming' })).toBe('Starting');
		expect(toolState({ type: 'tool-call', state: 'input-complete' })).toBe('Running');
		expect(toolState({ type: 'tool-call', state: 'complete' })).toBe('Done');
		expect(toolState({ type: 'tool-call', state: 'error' })).toBe('Failed');
	});

	it('names a specialist in words, and leaves a command its name', () => {
		expect(specialistWords('delegate__pictures__specialist')).toBe('Pictures specialist');
		expect(specialistWords('delegate__mail__triage-reader')).toBe('Mail triage reader');
		expect(specialistWords('delegate__pack__office__note_taker')).toBe('Office note taker');
		expect(specialistWords('delegate__pictures__a-long-name__0a1b2c3d')).toBe(
			'Pictures a long name'
		);
		// An app called `pack`, and a specialist whose name looks like what tells two long names apart.
		expect(specialistWords('delegate__pack__reader')).toBe('Pack reader');
		expect(specialistWords('delegate__pictures__0a1b2c3d')).toBe('Pictures 0a1b2c3d');
		for (const name of ['pictures-picture-crop', 'delegate__pictures', 'delegate____reader'])
			expect(specialistWords(name), name).toBeUndefined();
	});

	it('reads a long, odd name or answer at once, since an app or a model may send one', () => {
		// Each took a pattern that tries again from every character longer than a test may run.
		const output = `<${'-'.repeat(200_000)}`;
		expect(toolState({ type: 'tool-call', state: 'complete', output })).toBe('Done');
		expect(specialistWords(`delegate__a__${'a__a'.repeat(50_000)}\n!`)).toMatch(/^A a a/);
	});
});
