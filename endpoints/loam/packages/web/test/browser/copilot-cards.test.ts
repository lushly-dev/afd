/**
 * P5-A8's cards in Chromium (phase 5 specification, 3.2, 6.1, 6.2): the panel's approval and suggestion cards, drawn
 * from `copilot-session-get`'s records alone, every value as text; Confirm, Decline and "Run it" answering only a
 * person's own press, on the panel's kernel (the palette interface, the person's); and axe in light, dark and high
 * contrast. The built shell defines the panel; a second one, over a kernel that records every call and answers the
 * session's records, is put beside it, since the page's test provider has no script that asks. The kernel's records
 * themselves are P5-A5's (`kernel/src/copilot/enforce.test.ts`); a stop within 250 ms is S3's (`copilot.test.ts`).
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from './harness';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	site = await serveDeployment({
		config: [
			'deployment_version = 4',
			'',
			deploymentEntry('tally', await packApp('tally')),
			'',
			'[copilot]',
			'default = "scripted"',
			'',
			'[[copilot.providers]]',
			'id = "scripted"',
			'kind = "test"',
			'model = "script"',
		].join('\n'),
		sandbox: true,
	});
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** The records the fake kernel answers: one waiting confirmation, whose header holds markup, and one suggestion. */
const RECORDS = {
	session: { id: 'cps_00000000000000aa', taint: [] },
	turns: [{ seq: 1, state: 'done' }],
	confirmations: [
		{
			id: 'ntf_aaaaaaaaaaaaaaaa',
			state: 'pending',
			title: 'Create a project',
			header: 'Copilot, for <b>you</b>',
			prompt: 'Your autonomy setting asks before agents run this.',
			command: 'project-create',
			input: { name: '<img src=x onerror=alert(1)>' },
			scope: { workspace: 'personal' },
			danger: false,
			asked: {
				mode: 'ask',
				reason: 'policy',
				sources: [],
				chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
			},
			// A mounted server's preview (7.2), changed since the person looked, its content marked up by a stranger.
			preview: {
				command: 'mail-draft-show',
				digest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
				changed: true,
				labels: 'per-part',
				data: {
					draft: 'drf_1',
					content: { trust: 'content', body: '<img src=y onerror=alert(2)>' },
				},
			},
			expiresAt: Date.now() + 600_000,
		},
	],
	suggestions: [
		{
			id: 'sug_00000000000000aa',
			command: 'tally-reset',
			input: {},
			scope: { workspace: 'personal' },
			reasons: ['policy'],
			sources: [],
			expiresAt: Date.now() + 600_000,
			ran: false,
		},
	],
};

/** Put a second panel beside the shell's, over a kernel that records what it is called with, and draw its cards. */
async function mountCards(page: Page, records: unknown = RECORDS): Promise<void> {
	await agentCall(page, 'layout-set', { panel: { open: true } });
	await page.waitForFunction(() => Boolean(customElements.get('loam-copilot-panel')));
	// The shell's own panel goes again, so the one under test is the page's only "Copilot" landmark.
	await agentCall(page, 'layout-set', { panel: { open: false } });
	await page.evaluate(async (given) => {
		const rec = given as { session: { id: string } };
		const calls: Array<{ name: string; input: unknown }> = [];
		(window as unknown as { cardCalls: typeof calls }).cardCalls = calls;
		const kernel = {
			async call(name: string, input?: unknown) {
				calls.push({ name, input });
				if (name === 'copilot-session-start')
					return { success: true, data: { session: { id: rec.session.id } } };
				if (name === 'copilot-session-get') return { success: true, data: rec };
				if (name === 'copilot-provider-list')
					return { success: true, data: { providers: [{ id: 'scripted' }] } };
				if (name === 'copilot-message-send') return { success: true, data: { turn: { seq: 1 } } };
				return { success: true, data: {} };
			},
		};
		const holder = document.createElement('div');
		holder.id = 'cards-test';
		holder.setAttribute('role', 'complementary');
		holder.setAttribute('aria-label', 'Cards under test');
		holder.style.cssText =
			'position:fixed;inset-inline-end:0;inset-block-start:0;inline-size:360px;block-size:600px;background:var(--violet-color-surface-page)';
		const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
			kernel: unknown;
			submit(text: string): Promise<void>;
			refresh(): Promise<void>;
		};
		panel.kernel = kernel;
		holder.append(panel);
		document.body.append(holder);
		// The first message starts the session; with no host, no run streams, so the cards are read at once.
		void panel.submit('Hello');
		await new Promise((resolve) => setTimeout(resolve, 50));
		await panel.refresh();
	}, records);
	await surfacesIdle(page);
}

const cards = (page: Page) => page.locator('#cards-test loam-copilot-panel .cards');
const calls = (page: Page) =>
	page.evaluate(() =>
		(window as unknown as { cardCalls: Array<{ name: string; input: unknown }> }).cardCalls.filter(
			(call) =>
				call.name === 'notification-act' ||
				call.name === 'confirmation-group-act' ||
				call.name === 'palette-run'
		)
	);

describe('P5-A8: the panel’s cards, from the kernel’s records (6.2)', () => {
	it('draws a confirmation and a suggestion as text, answering only a person’s own press', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await mountCards(page);
		const region = cards(page);
		await region.locator('violet-approval-card').waitFor();
		// Every value is text: the header's markup and the input's are shown, never parsed.
		expect(await region.locator('.card-header').textContent()).toBe('Copilot, for <b>you</b>');
		expect(await region.locator('violet-approval-card .card-input').textContent()).toBe(
			'name: "<img src=x onerror=alert(1)>"'
		);
		// The preview as text (7.2): what changed first, the server's facts, and its content marked as others'.
		expect(await region.locator('violet-approval-card .card-preview').allTextContents()).toEqual([
			'Changed since you looked.',
			'What mail-draft-show shows it will do:',
			'draft: drf_1',
			'(written by others) content.body: <img src=y onerror=alert(2)>',
		]);
		expect(await region.locator('img').count()).toBe(0);
		expect(await region.locator('.card-why').first().textContent()).toContain('the default');
		expect(await region.locator('.suggestion .card-title').textContent()).toBe(
			'Suggested: tally-reset'
		);
		// A script's click answers nothing.
		await page.evaluate(() => {
			const region = document
				.querySelector('#cards-test loam-copilot-panel')
				?.shadowRoot?.querySelector('.cards');
			for (const button of region?.querySelectorAll('violet-button') ?? [])
				(button as HTMLElement).click();
		});
		expect(await calls(page)).toEqual([]);
		// A person's press does, on the panel's kernel.
		await region.getByText('Confirm Create a project').click();
		await region.getByText('Run it').click();
		await page.waitForFunction(
			() => (window as unknown as { cardCalls: unknown[] }).cardCalls.length > 0
		);
		expect(await calls(page)).toEqual([
			{
				name: 'notification-act',
				input: { notification: 'ntf_aaaaaaaaaaaaaaaa', answer: 'confirm' },
			},
			{
				name: 'palette-run',
				input: { command: 'tally-reset', suggestion: 'sug_00000000000000aa' },
			},
		]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('passes axe with the cards drawn, in light, dark and high contrast', async () => {
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			const opened = await openShell(browser, site.origin, {
				viewport: { width: 1600, height: 900 },
				reducedMotion: 'reduce',
			});
			const { page } = opened;
			await agentCall(page, 'appearance-set', { theme });
			await mountCards(page);
			await cards(page).locator('violet-approval-card').waitFor();
			expect(await axe(page), theme).toEqual([]);
			await opened.context.close();
		}
	});

	it('P5-B5: renders confirmation group controls, enforces trusted gestures, disables confirm-all with reason when blocked, chunks >20 decline, and passes axe in all themes', async () => {
		const policyAsk = (
			id: string,
			group: string,
			title: string,
			extra: Record<string, unknown> = {}
		) => ({
			id,
			state: 'pending',
			title,
			header: 'Copilot',
			prompt: 'Your autonomy setting asks before agents run this.',
			command: 'hello-greet',
			input: { name: title },
			scope: { workspace: 'personal' },
			danger: false,
			group,
			asked: {
				mode: 'ask',
				reason: 'policy',
				sources: [],
				chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
			},
			expiresAt: Date.now() + 600_000,
			...extra,
		});

		const groupRecords = {
			session: { id: 'cps_00000000000000bb', taint: [] },
			turns: [{ seq: 1, state: 'waiting' }],
			confirmations: [
				policyAsk('ntf_group00000000001', 'cps_00000000000000bb/1', 'Greet Ada'),
				policyAsk('ntf_group00000000002', 'cps_00000000000000bb/1', 'Greet Bea'),
				policyAsk('ntf_taint00000000001', 'cps_00000000000000bb/2', 'Create project', {
					asked: {
						mode: 'ask',
						reason: 'taint',
						sources: ['mailfix'],
						chain: [{ id: 'taint', mode: 'ask', as: 'ceiling' }],
					},
				}),
				policyAsk('ntf_taint00000000002', 'cps_00000000000000bb/2', 'Update doc'),
			],
			suggestions: [],
		};

		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await mountCards(page, groupRecords);
		const region = cards(page);
		await region.locator('.confirmation-group-header').first().waitFor();

		const cleanHeader = region.locator('[data-confirmation-group="cps_00000000000000bb/1"]');
		const taintedHeader = region.locator('[data-confirmation-group="cps_00000000000000bb/2"]');
		expect(await cleanHeader.locator('.group-reason').count()).toBe(0);
		expect(await taintedHeader.locator('.group-reason').textContent()).toContain('tainted');
		expect(
			await taintedHeader.getByText('Confirm all 2').evaluate((el) => el.hasAttribute('disabled'))
		).toBe(true);

		// Script click does nothing (`event.isTrusted`).
		await page.evaluate(() => {
			const regionEl = document
				.querySelector('#cards-test loam-copilot-panel')
				?.shadowRoot?.querySelector('.cards');
			for (const btn of regionEl?.querySelectorAll('.confirmation-group-header violet-button') ??
				[])
				(btn as HTMLElement).click();
		});
		expect(await calls(page)).toEqual([]);

		// Trusted click on Confirm all 2 & Decline all 2 invokes confirmation-group-act.
		await cleanHeader.getByText('Confirm all 2').click();
		await taintedHeader.getByText('Decline all 2').click();
		await page.waitForFunction(
			() =>
				(window as unknown as { cardCalls: Array<{ name: string }> }).cardCalls.filter(
					(c) => c.name === 'confirmation-group-act'
				).length === 2
		);
		expect(await calls(page)).toEqual([
			{
				name: 'confirmation-group-act',
				input: {
					group: 'cps_00000000000000bb/1',
					confirmations: ['ntf_group00000000001', 'ntf_group00000000002'],
					answer: 'confirm',
				},
			},
			{
				name: 'confirmation-group-act',
				input: {
					group: 'cps_00000000000000bb/2',
					confirmations: ['ntf_taint00000000001', 'ntf_taint00000000002'],
					answer: 'decline',
				},
			},
		]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();

		// > 20 pending items disables Confirm all and offers Decline first 20 of 21.
		const manyRecords = {
			session: { id: 'cps_00000000000000cc', taint: [] },
			turns: [{ seq: 1, state: 'waiting' }],
			confirmations: Array.from({ length: 21 }, (_, idx) =>
				policyAsk(
					`ntf_many${String(idx + 1).padStart(12, '0')}`,
					'cps_00000000000000cc/1',
					`Step ${idx + 1}`
				)
			),
			suggestions: [],
		};
		const openedMany = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await mountCards(openedMany.page, manyRecords);
		const manyHeader = cards(openedMany.page).locator(
			'[data-confirmation-group="cps_00000000000000cc/1"]'
		);
		await manyHeader.waitFor();
		expect(await manyHeader.locator('.group-reason').textContent()).toContain('up to 20');
		expect(
			await manyHeader.getByText('Confirm all 21').evaluate((el) => el.hasAttribute('disabled'))
		).toBe(true);
		await manyHeader.getByText('Decline first 20 of 21').click();
		await openedMany.page.waitForFunction(
			() =>
				(window as unknown as { cardCalls: Array<{ name: string }> }).cardCalls.filter(
					(c) => c.name === 'confirmation-group-act'
				).length === 1
		);
		const manyCalls = await calls(openedMany.page);
		expect(manyCalls).toHaveLength(1);
		const firstMany = manyCalls[0]?.input as
			| { confirmations?: string[]; answer?: string }
			| undefined;
		expect(firstMany?.confirmations).toHaveLength(20);
		expect(firstMany?.answer).toBe('decline');
		await openedMany.context.close();

		// Axe in light, dark, and high-contrast with both enabled and blocked group headers rendered.
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			const openedTheme = await openShell(browser, site.origin, {
				viewport: { width: 1600, height: 900 },
				reducedMotion: 'reduce',
			});
			await agentCall(openedTheme.page, 'appearance-set', { theme });
			await mountCards(openedTheme.page, groupRecords);
			await cards(openedTheme.page).locator('.confirmation-group-header').first().waitFor();
			expect(await axe(openedTheme.page), theme).toEqual([]);
			await openedTheme.context.close();
		}
	});

	it('keeps partial batch runtime failure visible with zero pending cards and preserves outer refusal after redraw', async () => {
		// Two-item batch where item 1 succeeds and item 2 fails at runtime (0 pending cards left after refresh):
		// the failure message must stay visible on the failed card even after the group header disappears.
		const openedPartial = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await agentCall(openedPartial.page, 'layout-set', { panel: { open: true } });
		await openedPartial.page.waitForFunction(() =>
			Boolean(customElements.get('loam-copilot-panel'))
		);
		await agentCall(openedPartial.page, 'layout-set', { panel: { open: false } });
		await openedPartial.page.evaluate(async () => {
			let settled = false;
			const makeCard = (id: string, title: string) => ({
				id,
				state: settled ? 'confirmed' : 'pending',
				title,
				header: 'Copilot',
				prompt: 'Ask',
				command: 'tally-add',
				input: { delta: 1 },
				scope: { workspace: 'personal' },
				danger: false,
				group: 'cps_00000000000000dd/1',
				asked: {
					mode: 'ask',
					reason: 'policy',
					sources: [],
					chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
				},
				expiresAt: Date.now() + 600_000,
			});
			const kernel = {
				async call(name: string) {
					if (name === 'copilot-session-start')
						return { success: true, data: { session: { id: 'cps_00000000000000dd' } } };
					if (name === 'copilot-session-get')
						return {
							success: true,
							data: {
								session: { id: 'cps_00000000000000dd', taint: [] },
								turns: [{ seq: 1, state: settled ? 'done' : 'waiting' }],
								confirmations: [
									makeCard('ntf_part00000000001', 'First'),
									makeCard('ntf_part00000000002', 'Second'),
								],
								suggestions: [],
							},
						};
					if (name === 'copilot-provider-list')
						return { success: true, data: { providers: [{ id: 'scripted' }] } };
					if (name === 'copilot-message-send') return { success: true, data: { turn: { seq: 1 } } };
					if (name === 'confirmation-group-act') {
						settled = true;
						return {
							success: true,
							data: {
								group: 'cps_00000000000000dd/1',
								answer: 'confirm',
								results: [
									{ confirmation: 'ntf_part00000000001', state: 'confirmed' },
									{
										confirmation: 'ntf_part00000000002',
										state: 'failed',
										error: {
											code: 'COMMAND_FAILED',
											message: 'Disk quota exceeded',
											suggestion: 'Free space and retry',
										},
									},
								],
							},
						};
					}
					return { success: true, data: {} };
				},
			};
			const holder = document.createElement('div');
			holder.id = 'cards-test';
			holder.style.cssText =
				'position:fixed;inset-inline-end:0;inset-block-start:0;inline-size:360px;block-size:600px';
			const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
				kernel: unknown;
				submit(text: string): Promise<void>;
				refresh(): Promise<void>;
			};
			panel.kernel = kernel;
			holder.append(panel);
			document.body.append(holder);
			void panel.submit('Hello');
			await new Promise((resolve) => setTimeout(resolve, 50));
			await panel.refresh();
		});
		await surfacesIdle(openedPartial.page);
		const partRegion = cards(openedPartial.page);
		await partRegion.getByText('Confirm all 2').click();
		const failedCard = partRegion.locator('[data-notification="ntf_part00000000002"]');
		await failedCard.locator('.card-error').waitFor();
		expect(await failedCard.locator('.card-error').textContent()).toContain('Disk quota exceeded');
		expect(await partRegion.locator('.confirmation-group-header').count()).toBe(0);
		await openedPartial.context.close();

		// Outer refusal arriving after a redraw while the group submit is in flight must re-enable the
		// replacement buttons and show the error instead of discarding it.
		const openedRefusal = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		await agentCall(openedRefusal.page, 'layout-set', { panel: { open: true } });
		await openedRefusal.page.waitForFunction(() =>
			Boolean(customElements.get('loam-copilot-panel'))
		);
		await agentCall(openedRefusal.page, 'layout-set', { panel: { open: false } });
		await openedRefusal.page.evaluate(async () => {
			let resolveGroup!: (value: unknown) => void;
			const makeCard = (id: string, title: string) => ({
				id,
				state: 'pending',
				title,
				header: 'Copilot',
				prompt: 'Ask',
				command: 'tally-add',
				input: { delta: 1 },
				scope: { workspace: 'personal' },
				danger: false,
				group: 'cps_00000000000000ee/1',
				asked: {
					mode: 'ask',
					reason: 'policy',
					sources: [],
					chain: [{ id: 'default', mode: 'ask', as: 'mode' }],
				},
				expiresAt: Date.now() + 600_000,
			});
			const kernel = {
				async call(name: string) {
					if (name === 'copilot-session-start')
						return { success: true, data: { session: { id: 'cps_00000000000000ee' } } };
					if (name === 'copilot-session-get')
						return {
							success: true,
							data: {
								session: { id: 'cps_00000000000000ee', taint: [] },
								turns: [{ seq: 1, state: 'waiting' }],
								confirmations: [
									makeCard('ntf_refl00000000001', 'One'),
									makeCard('ntf_refl00000000002', 'Two'),
								],
								suggestions: [],
							},
						};
					if (name === 'copilot-provider-list')
						return { success: true, data: { providers: [{ id: 'scripted' }] } };
					if (name === 'copilot-message-send') return { success: true, data: { turn: { seq: 1 } } };
					if (name === 'confirmation-group-act') {
						return new Promise((resolve) => {
							resolveGroup = resolve;
						});
					}
					return { success: true, data: {} };
				},
			};
			const holder = document.createElement('div');
			holder.id = 'cards-test';
			holder.style.cssText =
				'position:fixed;inset-inline-end:0;inset-block-start:0;inline-size:360px;block-size:600px';
			const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
				kernel: unknown;
				submit(text: string): Promise<void>;
				refresh(): Promise<void>;
			};
			panel.kernel = kernel;
			holder.append(panel);
			document.body.append(holder);
			void panel.submit('Hello');
			await new Promise((resolve) => setTimeout(resolve, 50));
			await panel.refresh();
			(
				window as unknown as {
					redrawAndRefuse: () => Promise<void>;
				}
			).redrawAndRefuse = async () => {
				// Simulate a 2 s poll redrawing the header while the group submit is still in flight.
				await panel.refresh();
				resolveGroup({
					success: false,
					error: {
						code: 'CONFIRMATION_GROUP_CHANGED',
						message: 'Group changed while answering',
						suggestion: 'Review and try again',
					},
				});
			};
		});
		await surfacesIdle(openedRefusal.page);
		const refRegion = cards(openedRefusal.page);
		await refRegion.getByText('Confirm all 2').click();
		await openedRefusal.page.evaluate(() =>
			(window as unknown as { redrawAndRefuse: () => Promise<void> }).redrawAndRefuse()
		);
		const refHeader = refRegion.locator('[data-confirmation-group="cps_00000000000000ee/1"]');
		await refHeader.locator('.card-error').waitFor();
		expect(await refHeader.locator('.card-error').textContent()).toContain(
			'Group changed while answering'
		);
		expect(
			await refHeader.getByText('Confirm all 2').evaluate((el) => el.hasAttribute('disabled'))
		).toBe(false);
		expect(
			await refHeader.getByText('Decline all 2').evaluate((el) => el.hasAttribute('disabled'))
		).toBe(false);
		await openedRefusal.context.close();
	});

	it('names taint sources by human-readable instance titles from app-list (#3579)', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await agentCall(page, 'layout-set', { panel: { open: true } });
		await page.waitForFunction(() => Boolean(customElements.get('loam-copilot-panel')));
		await agentCall(page, 'layout-set', { panel: { open: false } });
		await page.evaluate(async () => {
			const records = {
				session: {
					id: 'cps_00000000000000ff',
					taint: [{ source: 'mail-work' }, { source: 'mail-home' }],
				},
				turns: [{ seq: 1, state: 'done' }],
				confirmations: [
					{
						id: 'ntf_ffffffffffffffff',
						state: 'pending',
						title: 'Create a project',
						header: 'Copilot, for Ada',
						prompt: 'Asked because the conversation includes content from Mail (mail-work).',
						command: 'project-create',
						input: { name: 'Roadmap' },
						scope: { workspace: 'personal' },
						danger: false,
						asked: {
							mode: 'ask',
							reason: 'taint',
							sources: ['mail-work'],
							chain: [
								{ id: 'default', mode: 'act', as: 'mode' },
								{ id: 'taint', mode: 'ask', as: 'ceiling' },
							],
						},
						expiresAt: Date.now() + 600_000,
					},
				],
				suggestions: [
					{
						id: 'sug_00000000000000ff',
						command: 'tally-reset',
						input: {},
						scope: { workspace: 'personal' },
						reasons: ['policy'],
						sources: ['mail-work', 'notes-app'],
						expiresAt: Date.now() + 600_000,
						ran: false,
					},
				],
			};
			const kernel = {
				async call(name: string) {
					if (name === 'copilot-session-start')
						return { success: true, data: { session: { id: records.session.id } } };
					if (name === 'copilot-session-get') return { success: true, data: records };
					if (name === 'copilot-provider-list')
						return { success: true, data: { providers: [{ id: 'scripted' }] } };
					if (name === 'copilot-message-send') return { success: true, data: { turn: { seq: 1 } } };
					if (name === 'app-list')
						return {
							success: true,
							data: {
								apps: [
									{ instance: 'mail-work', title: 'Mail', app: 'mail' },
									{ instance: 'mail-home', title: 'Mail', app: 'mail' },
									{ instance: 'notes-app', title: 'Notes', app: 'notes' },
								],
							},
						};
					return { success: true, data: {} };
				},
			};
			const holder = document.createElement('div');
			holder.id = 'cards-test';
			holder.style.cssText =
				'position:fixed;inset-inline-end:0;inset-block-start:0;inline-size:360px;block-size:600px';
			const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
				kernel: unknown;
				submit(text: string): Promise<void>;
				refresh(): Promise<void>;
			};
			panel.kernel = kernel;
			holder.append(panel);
			document.body.append(holder);
			void panel.submit('Hello');
			await new Promise((resolve) => setTimeout(resolve, 50));
			await panel.refresh();
		});
		await surfacesIdle(page);
		const region = cards(page);
		await region.locator('violet-approval-card').waitFor();
		expect(await region.locator('violet-approval-card .card-why').allTextContents()).toContain(
			'Asked because the conversation includes content from Mail (mail-work)'
		);
		expect(await region.locator('.suggestion .card-why').textContent()).toBe(
			'This answer may repeat text from Mail (mail-work), Notes'
		);
		expect(await region.locator('.taint').textContent()).toBe(
			'This answer may repeat text from Mail (mail-work), Mail (mail-home)'
		);
		await opened.context.close();
	});

	it('caches app-list across refreshes for known taint sources (#3579)', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await agentCall(page, 'layout-set', { panel: { open: true } });
		await page.waitForFunction(() => Boolean(customElements.get('loam-copilot-panel')));
		await agentCall(page, 'layout-set', { panel: { open: false } });
		const callsAfterPolls = await page.evaluate(async () => {
			let appListCalls = 0;
			const records = {
				session: { id: 'cps_00000000000000fe', taint: [{ source: 'mail-work' }] },
				turns: [{ seq: 1, state: 'done' }],
				confirmations: [],
				suggestions: [],
			};
			const kernel = {
				async call(name: string) {
					if (name === 'copilot-session-start')
						return { success: true, data: { session: { id: records.session.id } } };
					if (name === 'copilot-session-get') return { success: true, data: records };
					if (name === 'copilot-provider-list')
						return { success: true, data: { providers: [{ id: 'scripted' }] } };
					if (name === 'copilot-message-send') return { success: true, data: { turn: { seq: 1 } } };
					if (name === 'app-list') {
						appListCalls += 1;
						return {
							success: true,
							data: { apps: [{ instance: 'mail-work', title: 'Work Mail', app: 'mail' }] },
						};
					}
					return { success: true, data: {} };
				},
			};
			const holder = document.createElement('div');
			holder.id = 'cards-test';
			const panel = document.createElement('loam-copilot-panel') as HTMLElement & {
				kernel: unknown;
				submit(text: string): Promise<void>;
				refresh(): Promise<void>;
			};
			panel.kernel = kernel;
			holder.append(panel);
			document.body.append(holder);
			void panel.submit('Hello');
			await new Promise((resolve) => setTimeout(resolve, 50));
			await panel.refresh();
			await panel.refresh();
			await panel.refresh();
			return appListCalls;
		});
		expect(callsAfterPolls).toBe(1);
		await opened.context.close();
	});
});
