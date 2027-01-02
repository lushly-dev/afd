import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSpecimenBench } from './bench.js';
import { listDesignCards, readCardRecord } from './cards.js';
import { decisionGetResultSchema } from './decision-schema.js';
import { getDecision, listDecisions, recordDecision } from './decisions.js';
import { panelRunFilePath } from './panel-review.js';
import type { PanelReviewRunRecord } from './panel-review-types.js';
import type { PanelWalkDriver } from './panel-types.js';
import { recordDesignRelease } from './releases.js';
import { readReviewPageData, runReview } from './review.js';
import { writeCaptureSet } from './sets.js';
import {
	CAPTURE_VERSION,
	NORMALIZATION_VERSION,
	type Observation,
	type SpecimenContext,
} from './types.js';

const tempDirs: string[] = [];

async function makeWorkspace(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	await mkdir(join(dir, 'scenarios'), { recursive: true });
	await mkdir(join(dir, 'specimens', 'changes'), { recursive: true });
	await writeFile(
		join(dir, 'scenarios', 'checkout-out-of-stock.scenario.yaml'),
		`name: Checkout out of stock
description: Verify substitutes and clear recovery when an item is out of stock.
steps:
  - description: Open checkout screen with out-of-stock item
    command: cart-open
  - description: Confirm substitute suggestion
    command: checkout-confirm
`
	);
	await writeFile(
		join(dir, 'scenarios', 'book-search.scenario.yaml'),
		`name: Book search
description: Search for a book and review matching results.
steps:
  - description: Enter query
    command: catalog-search
`
	);
	await writeFile(
		join(dir, 'specimens', 'changes', 'checkout-authored-by-caller.json'),
		JSON.stringify({ change: 'checkout-authored-by-caller', author: 'author-alice' }, null, '\t')
	);
	await writeFile(
		join(dir, 'specimens', 'changes', 'checkout-substitutes-layout.json'),
		JSON.stringify({ change: 'checkout-substitutes-layout', author: 'author-bob' }, null, '\t')
	);
	await writeFile(
		join(dir, 'specimen.config.json'),
		JSON.stringify(
			{
				commandManifest: './commands.json',
				panel: {
					scenariosDir: './scenarios',
					memberCostUsd: 0.5,
					personas: [
						{ id: 'rev-1', modality: 'pointer', family: 'anthropic' },
						{ id: 'rev-2', modality: 'keyboard', family: 'openai' },
						{ id: 'rev-3', modality: 'screen-reader', family: 'google' },
						{ id: 'rev-4', modality: 'low-vision', family: 'anthropic' },
						{ id: 'rev-5', modality: 'pointer', family: 'openai' },
					],
				},
			},
			null,
			'\t'
		)
	);
	await writeFile(
		join(dir, 'commands.json'),
		JSON.stringify({ commands: ['cart-open', 'checkout-confirm', 'catalog-search'] })
	);
	return dir;
}

const lightContext: SpecimenContext = {
	viewport: { width: 1280, height: 800 },
	theme: 'light',
	locale: 'en-US',
	reducedMotion: 'no-preference',
	motion: 'natural',
};

const defaultCheckpoint = {
	name: 'mount',
	actionMode: 'none' as const,
	baseline: {
		clock: 'real' as const,
		random: { source: 'seeded' as const, seed: 1 },
		storage: 'empty' as const,
	},
};

function makeObservation(id: string, gap: string): Observation {
	const complete = { status: 'complete' as const, scope: 'root', reasons: [] };
	const domText = `<violet-box data-id="${id}"></violet-box>`;
	return {
		manifest: {
			captureVersion: CAPTURE_VERSION,
			normalizationVersion: NORMALIZATION_VERSION,
			specimenId: id,
			capturedUtc: '2026-11-24T00:00:00.000Z',
			bench: { name: '@lushly-dev/specimen', version: '2.2.0', plugins: [] },
			driver: { name: 'host', emulates: [] },
			checkpoint: {
				name: 'mount',
				actionMode: 'none',
				ready: { steps: ['upgrade', 'fonts', 'frame'], outcome: 'ready', deadlineMs: 10_000 },
				baseline: defaultCheckpoint.baseline,
			},
			source: { revision: 'a1b2c3d', digest: 'src', dirty: false },
			dependencies: 'lock',
			browser: { name: 'chromium', version: '130', platform: 'linux-x64', build: null },
			context: {
				...lightContext,
				pixelRatio: 1,
				observed: {
					width: 1280,
					height: 800,
					media: false,
					colorScheme: 'light',
					contrast: 'no-preference',
					reducedMotion: 'no-preference',
					language: 'en-US',
					devicePixelRatio: 1,
				},
				resources: { fonts: [], remote: [] },
			},
		},
		channels: {
			dom: { raw: domText, normalized: domText },
			a11y: {
				snapshot: `- region "${id}"`,
				axe: {
					status: 'passed',
					policy: 'error',
					violations: [],
					incomplete: 0,
					incompleteChecks: [],
					exceptions: [],
				},
			},
			events: { declared: [], history: [] },
			evidence: {
				expectations: [],
				claims: [],
				commands: [],
				formData: [],
				validity: [],
				attributesSet: [],
			},
			elements: [
				{
					ref: 'root/violet-box:1',
					tag: 'violet-box',
					attributes: {},
					box: { x: 0, y: 0, width: 400, height: 40 },
					scroll: { width: 400, height: 40, clientWidth: 400, clientHeight: 40 },
					styles: { gap },
					state: {},
				},
			],
			console: { errors: [], warnings: [] },
			visual: { path: null },
		},
		completeness: {
			dom: complete,
			a11y: complete,
			layout: complete,
			styles: complete,
			tokens: { ...complete, status: 'unsupported' },
			events: { ...complete, status: 'unsupported' },
			visual: { ...complete, status: 'not-requested' },
		},
	};
}

async function writeGapCaptureSet(
	root: string,
	entries: ReadonlyArray<{ id: string; gap: string }>
) {
	return writeCaptureSet(root, {
		kind: 'capture',
		context: lightContext,
		checkpoint: defaultCheckpoint,
		browser: { name: 'chromium', version: '130' },
		axe: true,
		revision: 'a1b2c3d',
		dirty: false,
		skipped: { jobs: 0, gates: 0 },
		entries: entries.map(({ id, gap }) => ({
			key: id,
			id,
			status: 'captured' as const,
			observation: makeObservation(id, gap),
		})),
	});
}

function makeMode3Recorder(root: string, actorId: string) {
	return async (input: {
		items: string[];
		chosen: 'accept' | 'reject';
		reason: string;
		reviewers: string[];
		split: string;
		changeAuthor: string;
	}) => {
		const res = await recordDecision(
			root,
			{
				items: input.items,
				chosen: input.chosen,
				reason: input.reason,
				provisional: true,
				panel: { reviewers: input.reviewers, split: input.split },
			},
			{ actorId, changeAuthor: input.changeAuthor }
		);
		return 'decision' in res ? { decision: res.decision } : undefined;
	};
}

const personOptions = {
	decidedBy: { kind: 'person' as const, id: 'human-owner', channel: 'mcp-relay' as const },
	humanConfirmed: true,
	invokingActorKind: 'person' as const,
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10 });
	}
});

describe('Phase C3 — panel-review and panel-calibrate', () => {
	it('satisfies Scenario 05: server-derived AUTHOR_CANNOT_REVIEW, BUDGET_EXCEEDED, 5-member panel split-3-to-2 escalation, provisional queue hiding, withdraw preserving decided cards, and RUN_NOT_FOUND', async () => {
		const root = await makeWorkspace('specimen-c3-s05-');
		const bench = await createSpecimenBench({ root });

		// Driver: rev-1 & rev-2 flag a 3-to-2 split on checkout substitutes layout; rev-3..rev-5 pass cleanly.
		const splitDriver: PanelWalkDriver = async (ctx) => {
			const flagsSplit = ctx.persona.id === 'rev-1' || ctx.persona.id === 'rev-2';
			return {
				transcript: `Walk for ${ctx.job} by ${ctx.persona.id}\nDone.`,
				actions: 2,
				journal: [
					{ command: 'cart-open', success: true },
					{ command: 'checkout-confirm', success: true },
				],
				findings: flagsSplit
					? [
							{
								summary: 'Substitute card pushes primary confirmation button below fold.',
								evidence: 'observed',
								where: 'checkout-substitutes-banner',
							},
						]
					: [],
			};
		};

		try {
			// Step 1: Author derived server-side cannot run panel-review (`AUTHOR_CANNOT_REVIEW`, suggestion contains 'independent')
			await expect(
				bench.panelReview(
					{
						change: 'checkout-authored-by-caller',
						jobs: ['checkout-out-of-stock'],
						target: 'http://127.0.0.1:4181/?screen=checkout',
						appDate: '2030-05-12',
					},
					{ actorId: 'author-alice', driver: splitDriver }
				)
			).rejects.toMatchObject({
				code: 'AUTHOR_CANNOT_REVIEW',
				suggestion: expect.stringContaining('independent'),
			});

			// Absent actorId also fails closed with AUTHOR_CANNOT_REVIEW unless allowUnverifiedLocal is enabled
			await expect(
				bench.panelReview(
					{
						change: 'checkout-substitutes-layout',
						jobs: ['checkout-out-of-stock'],
						target: 'http://127.0.0.1:4181/?screen=checkout',
						appDate: '2030-05-12',
					},
					{ driver: splitDriver }
				)
			).rejects.toMatchObject({ code: 'AUTHOR_CANNOT_REVIEW' });

			// Spoofing optional input `author` against server-derived author is also refused
			await expect(
				bench.panelReview(
					{
						change: 'checkout-authored-by-caller',
						author: 'someone-else',
						jobs: ['checkout-out-of-stock'],
						target: 'http://127.0.0.1:4181/?screen=checkout',
						appDate: '2030-05-12',
					},
					{ actorId: 'independent-carol', driver: splitDriver }
				)
			).rejects.toMatchObject({ code: 'AUTHOR_CANNOT_REVIEW' });

			// Step 2: Pre-flight budget refusal (`BUDGET_EXCEEDED`, suggestion contains 'design-card-list')
			await expect(
				bench.panelReview(
					{
						change: 'checkout-substitutes-layout',
						jobs: ['checkout-out-of-stock'],
						target: 'http://127.0.0.1:4181/?screen=checkout',
						appDate: '2030-05-12',
						budget: { maxRounds: 0, maxCostUsd: 0 },
					},
					{ actorId: 'independent-carol', driver: splitDriver }
				)
			).rejects.toMatchObject({
				code: 'BUDGET_EXCEEDED',
				suggestion: expect.stringContaining('design-card-list'),
			});

			// Unknown job fails pre-flight with JOB_NOT_FOUND
			await expect(
				bench.panelReview(
					{
						change: 'checkout-substitutes-layout',
						jobs: ['nonexistent-job'],
						target: 'http://127.0.0.1:4181/?screen=checkout',
						appDate: '2030-05-12',
					},
					{ actorId: 'independent-carol', driver: splitDriver }
				)
			).rejects.toMatchObject({ code: 'JOB_NOT_FOUND' });

			// Step 3: Independent 5-member panel settles agreed items provisionally & escalates 3-2 split with evidenceForBothSides
			const review = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['checkout-out-of-stock'],
					target: 'http://127.0.0.1:4181/?screen=checkout',
					appDate: '2030-05-12',
					panelSize: 5,
					budget: { maxRounds: 2, maxCostUsd: 10 },
				},
				{ actorId: 'independent-carol', driver: splitDriver }
			);
			if ('withdrawn' in review) throw new Error('Expected panel review run result');
			expect(review.run).toMatch(/^run-[0-9a-hjkmnp-tv-z]{12}$/);
			expect(review.round).toBe(1);
			expect(review.panelSize).toBe(5);
			expect(review.walks).toHaveLength(5);
			expect(review.overlap.families).toEqual(['anthropic', 'google', 'openai']);
			expect(review.overlap.sharedFindings).toBe(1);
			expect(review.provisional.length).toBeGreaterThanOrEqual(1);
			expect(review.provisional[0]).toMatchObject({
				provisional: true,
				decidedBy: { kind: 'panel' },
			});
			expect(review.escalated).toHaveLength(1);
			expect(review.escalated[0]).toMatchObject({
				card: expect.stringMatching(/^card-/),
				trigger: 'split-3-to-2',
				split: '3-2',
			});
			expect(review.escalated[0]?.evidenceForBothSides.for.length).toBeGreaterThan(0);
			expect(review.escalated[0]?.evidenceForBothSides.against.length).toBeGreaterThan(0);
			expect(review.nextSteps[0]).toContain('design-card-list');
			expect(review.unmeasured.some((u) => u.area === 'forced-colors')).toBe(true);

			// Step 4: design-card-list hides provisional items by default and shows the escalated open card
			const queue = await listDesignCards(root, { scope: 'all' });
			expect(queue.cards).toHaveLength(1);
			expect(queue.cards[0]).toMatchObject({
				card: review.escalated[0]?.card,
				status: 'open',
				why: {
					trigger: 'split-3-to-2',
				},
			});
			expect(queue.cards[0]?.why.evidenceForBothSides?.for.length).toBeGreaterThan(0);
			expect(queue.cards[0]?.why.evidenceForBothSides?.against.length).toBeGreaterThan(0);

			// End-to-end Phase C exit criterion: person approves the escalated card and cuts a release!
			const approvedCard = await recordDecision(
				root,
				{
					card: review.escalated[0]?.card,
					chosen: 'approve',
					reason: 'Keep compact substitute card above the fold.',
				},
				personOptions
			);
			const decId = 'decision' in approvedCard ? approvedCard.decision : '';
			expect(decId).toMatch(/^dec-/);

			const release = await recordDesignRelease(
				root,
				{ release: '1.0.0', decisions: [decId] },
				personOptions
			);
			expect(release.release).toBe('1.0.0');

			// Withdraw mode preserves already person-decided cards and removes provisional items from calibration
			const withdrawn = await bench.panelReview({
				action: 'withdraw',
				run: review.run,
				reason: 'Clean up test run after approval',
			});
			if (!('withdrawn' in withdrawn)) throw new Error('Expected withdraw result');
			expect(withdrawn.withdrawn).toBe(true);
			expect(withdrawn.preservedDecidedCards).toEqual([review.escalated[0]?.card]);
			expect(withdrawn.withdrawnProvisional).toBe(review.provisional.length);
			expect((await readCardRecord(root, review.escalated[0]?.card ?? '')).status).toBe('approved');

			// Step 6: Withdrawing an unknown run id fails with RUN_NOT_FOUND suggesting panel-review
			await expect(
				bench.panelReview({
					action: 'withdraw',
					run: 'run-000000000000',
					reason: 'Wrong target port',
				})
			).rejects.toMatchObject({
				code: 'RUN_NOT_FOUND',
				suggestion: expect.stringContaining('panel-review'),
			});
		} finally {
			await bench.close();
		}
	});

	it('satisfies Scenario 08: NOTHING_TO_SAMPLE, blind sampling omitting panelVerdict, server-side disagreementRate + reopenedCards, PERSON_REQUIRED, SAMPLE_NOT_FOUND, and mid-flight budget stop', async () => {
		const root = await makeWorkspace('specimen-c3-s08-');
		const bench = await createSpecimenBench({ root });

		const cleanDriver: PanelWalkDriver = async (ctx) => ({
			transcript: `Clean walk for ${ctx.job} by ${ctx.persona.id}\nDone.`,
			actions: 2,
			journal:
				ctx.job === 'checkout-out-of-stock'
					? [
							{ command: 'cart-open', success: true },
							{ command: 'checkout-confirm', success: true },
						]
					: [{ command: 'catalog-search', success: true }],
			findings: [],
		});

		try {
			// Step 1: Sampling before any provisional agreements exist fails with NOTHING_TO_SAMPLE
			await expect(bench.panelCalibrate({ action: 'sample', count: 5 })).rejects.toMatchObject({
				code: 'NOTHING_TO_SAMPLE',
				suggestion: expect.stringContaining('panel-review'),
			});

			// Generate two provisional panel agreements across two jobs (mid-flight budget stops after quorum on both!)
			const partialBudgetRun = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['checkout-out-of-stock', 'book-search'],
					target: 'http://127.0.0.1:4181/?screen=checkout',
					appDate: '2030-05-12',
					panelSize: 5,
					// 9 walks * $0.50 = $4.50 -> completes 5/5 for job 1 + 4/5 (quorum >= 3) for job 2, then stops on budget
					budget: { maxRounds: 2, maxCostUsd: 4.5 },
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in partialBudgetRun) throw new Error('Expected run result');
			expect(partialBudgetRun.stoppedBy).toBe('budget');
			expect(partialBudgetRun.walks).toHaveLength(9);
			expect(partialBudgetRun.provisional).toHaveLength(2);

			// Step 2: Blind sample returns 2 items with walk evidence and strictly omits panelVerdict
			const sample = await bench.panelCalibrate({ action: 'sample', count: 2, seed: 7 });
			expect(sample.sample).toMatch(/^cal-[0-9a-hjkmnp-tv-z]{12}$/);
			expect(sample.items).toHaveLength(2);
			expect(sample.items[0]?.evidence.walk).toMatch(/^walk-/);
			expect(sample.items[0]?.panelVerdict).toBeUndefined();
			expect(sample.items[1]?.panelVerdict).toBeUndefined();

			// Non-person actor is refused with PERSON_REQUIRED on record
			await expect(
				bench.panelCalibrate(
					{
						action: 'record',
						sample: sample.sample,
						judgements: [{ item: sample.items[0]?.item ?? '', verdict: 'accept' }],
					},
					{ invokingActorKind: 'agent' }
				)
			).rejects.toMatchObject({ code: 'PERSON_REQUIRED' });

			// Step 3: Person records independent verdicts (1 agrees, 1 disagrees) -> disagreementRate 0.5, 1 reopened card
			const recorded = await bench.panelCalibrate(
				{
					action: 'record',
					sample: sample.sample,
					judgements: [
						{ item: sample.items[0]?.item ?? '', verdict: 'accept' },
						{
							item: sample.items[1]?.item ?? '',
							verdict: 'reject',
							reason: 'Focus order still skips the cancel button',
						},
					],
				},
				{ humanConfirmed: true, invokingActorKind: 'person', actorId: 'human-owner' }
			);
			expect(recorded.recorded).toBe(2);
			expect(recorded.disagreed).toBe(1);
			expect(recorded.disagreementRate).toBe(0.5);
			expect(recorded.reopenedCards).toHaveLength(1);
			expect(recorded.reopenedCards?.[0]).toMatch(/^card-/);
			// panelVerdict is now revealed after recording
			expect(recorded.items[0]?.panelVerdict).toBe('accept');

			// Reopened card is open in design-card-list
			const reopenedCard = await readCardRecord(root, recorded.reopenedCards?.[0] ?? '');
			expect(reopenedCard.status).toBe('open');
			expect(reopenedCard.why.findings[0]?.summary).toContain('cancel button');

			// Step 4: Unknown sample id fails with SAMPLE_NOT_FOUND suggesting panel-calibrate
			await expect(
				bench.panelCalibrate(
					{ action: 'record', sample: 'cal-000000000000', judgements: [] },
					{ humanConfirmed: true, invokingActorKind: 'person' }
				)
			).rejects.toMatchObject({
				code: 'SAMPLE_NOT_FOUND',
				suggestion: expect.stringContaining('panel-calibrate'),
			});
		} finally {
			await bench.close();
		}
	});

	it('enforces fail-closed authorship, per-job quorum, all 5 escalation triggers, full withdraw preservation + budget retention, withdrawn-sample invalidation, baseline comparison, and symlink confinement', async () => {
		const root = await makeWorkspace('specimen-c3-hardening-');
		// Structured change records for remaining 4 triggers
		await writeFile(
			join(root, 'specimens', 'changes', 'guidance-update.json'),
			JSON.stringify({
				author: 'author-bob',
				guidanceChange: true,
				touches: ['specimens/patterns/error-recovery/pattern.json'],
			})
		);
		await writeFile(
			join(root, 'specimens', 'changes', 'irreversible-delete.json'),
			JSON.stringify({ author: 'author-bob', irreversible: true })
		);
		await writeFile(
			join(root, 'specimens', 'changes', 'novel-flow.json'),
			JSON.stringify({ author: 'author-bob', noPrecedent: true })
		);
		await writeFile(
			join(root, 'specimens', 'changes', 'conflict-change.json'),
			JSON.stringify({ author: 'author-bob', touches: ['checkout-banner'] })
		);

		const cleanDriver: PanelWalkDriver = async (ctx) => ({
			transcript: `Clean walk for ${ctx.job}\nDone.`,
			actions: 2,
			journal:
				ctx.job === 'checkout-out-of-stock'
					? [
							{ command: 'cart-open', success: true },
							{ command: 'checkout-confirm', success: true },
						]
					: [{ command: 'catalog-search', success: true }],
			findings: [],
		});
		const failedDriver: PanelWalkDriver = async (ctx) => ({
			transcript: `Failed walk for ${ctx.job}\nStopped — broken button.`,
			actions: 1,
			journal: [{ command: 'cart-open', success: false }],
			findings: [],
		});

		const bench = await createSpecimenBench({ root });
		try {
			// 1. Fail-closed when no authoritative server author exists (and prototype key safety)
			await expect(
				bench.panelReview(
					{
						change: 'unregistered-change',
						author: 'someone-else',
						jobs: ['book-search'],
						target: 'http://127.0.0.1:4181/?screen=search',
						appDate: '2030-05-12',
					},
					{ actorId: 'independent-carol', driver: cleanDriver }
				)
			).rejects.toMatchObject({ code: 'AUTHOR_CANNOT_REVIEW' });

			await expect(
				bench.panelReview(
					{
						change: 'constructor',
						jobs: ['book-search'],
						target: 'http://127.0.0.1:4181/?screen=search',
						appDate: '2030-05-12',
					},
					{ actorId: 'independent-carol', driver: cleanDriver }
				)
			).rejects.toMatchObject({ code: 'AUTHOR_CANNOT_REVIEW' });

			// 2. Per-job quorum: budget stop after 1/5 walks on job 2 leaves job 2 unsettled (only 1 provisional item!)
			const quorumRun = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['checkout-out-of-stock', 'book-search'],
					target: 'http://127.0.0.1:4181/?screen=checkout',
					appDate: '2030-05-12',
					panelSize: 5,
					budget: { maxRounds: 2, maxCostUsd: 3.0 }, // 6 walks: 5 for job 1, 1 for job 2 (< quorum 3)
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in quorumRun) throw new Error('Expected run result');
			expect(quorumRun.stoppedBy).toBe('budget');
			expect(quorumRun.provisional).toHaveLength(1);

			// 3. Draw sample, refuse empty judgements, then withdraw run -> recording pre-drawn sample MUST fail!
			const preWithdrawSample = await bench.panelCalibrate({ action: 'sample', count: 1, seed: 1 });
			await expect(
				bench.panelCalibrate(
					{ action: 'record', sample: preWithdrawSample.sample, judgements: [] },
					{ humanConfirmed: true, invokingActorKind: 'person' }
				)
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

			await bench.panelReview({
				action: 'withdraw',
				run: quorumRun.run,
				reason: 'Misconfigured run withdrawn before calibration.',
			});
			await expect(
				bench.panelCalibrate(
					{
						action: 'record',
						sample: preWithdrawSample.sample,
						judgements: [{ item: preWithdrawSample.items[0]?.item ?? '', verdict: 'accept' }],
					},
					{ humanConfirmed: true, invokingActorKind: 'person' }
				)
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

			// Budget retention: withdrawn run still counts toward maxRounds & maxCostUsd!
			await expect(
				bench.panelReview(
					{
						change: 'checkout-substitutes-layout',
						jobs: ['book-search'],
						target: 'http://127.0.0.1:4181/?screen=search',
						appDate: '2030-05-12',
						budget: { maxRounds: 1, maxCostUsd: 10 },
					},
					{ actorId: 'independent-carol', driver: cleanDriver }
				)
			).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });

			// 4. Structured triggers: guidance-change, irreversible-or-default, no-precedent, conflicts-recorded-decision
			const guidanceRev = await bench.panelReview(
				{
					change: 'guidance-update',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in guidanceRev) throw new Error('Expected run result');
			expect(guidanceRev.escalated[0]?.trigger).toBe('guidance-change');

			// Withdraw preserves person-decided `changes-requested` and `deferred` cards!
			const guidanceCardId = guidanceRev.escalated[0]?.card ?? '';
			await recordDecision(
				root,
				{
					card: guidanceCardId,
					chosen: 'request-changes',
					reason: 'Need clearer wording.',
				},
				personOptions
			);
			const guidanceWithdraw = await bench.panelReview({
				action: 'withdraw',
				run: guidanceRev.run,
				reason: 'Retracting run after person requested changes.',
			});
			if (!('withdrawn' in guidanceWithdraw)) throw new Error('Expected withdraw result');
			expect(guidanceWithdraw.preservedDecidedCards).toEqual([guidanceCardId]);
			expect((await readCardRecord(root, guidanceCardId)).status).toBe('changes-requested');

			const irrevRev = await bench.panelReview(
				{
					change: 'irreversible-delete',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in irrevRev) throw new Error('Expected run result');
			expect(irrevRev.escalated[0]?.trigger).toBe('irreversible-or-default');
			const irrevCardId = irrevRev.escalated[0]?.card ?? '';
			await recordDecision(
				root,
				{ card: irrevCardId, chosen: 'defer', reason: 'Wait for next sprint.' },
				personOptions
			);
			const irrevWithdraw = await bench.panelReview({
				action: 'withdraw',
				run: irrevRev.run,
				reason: 'Retracting run after person deferred.',
			});
			if (!('withdrawn' in irrevWithdraw)) throw new Error('Expected withdraw result');
			expect(irrevWithdraw.preservedDecidedCards).toEqual([irrevCardId]);
			expect((await readCardRecord(root, irrevCardId)).status).toBe('deferred');

			const novelRev = await bench.panelReview(
				{
					change: 'novel-flow',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in novelRev) throw new Error('Expected run result');
			expect(novelRev.escalated[0]?.trigger).toBe('no-precedent');

			// Approve novel card targeting `checkout-banner` so next change triggers `conflicts-recorded-decision`
			await recordDecision(
				root,
				{
					card: novelRev.escalated[0]?.card,
					chosen: 'approve',
					reason: 'Approve baseline checkout-banner behavior.',
					meantToFix: { job: 'checkout-out-of-stock', target: 'checkout-banner' },
				},
				personOptions
			);
			const conflictRev = await bench.panelReview(
				{
					change: 'conflict-change',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{
					actorId: 'independent-carol',
					driver: async (ctx) => ({
						transcript: `Walk ${ctx.job}\nDone.`,
						actions: 1,
						journal: [{ command: 'cart-open', success: true }],
						findings: [
							{ summary: 'Banner altered', evidence: 'observed', where: 'checkout-banner' },
						],
					}),
				}
			);
			if ('withdrawn' in conflictRev) throw new Error('Expected run result');
			expect(conflictRev.escalated[0]?.trigger).toBe('conflicts-recorded-decision');

			// 5. Failed walks do NOT falsely settle as `verdict: 'accept'` and stop with `gate-regression`,
			//    and baseline run comparison wires baselineWalk into runPanelWalk!
			const failedRev = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
					baseline: quorumRun.run,
					budget: { maxRounds: 5, maxCostUsd: 20 },
				},
				{ actorId: 'independent-carol', driver: failedDriver }
			);
			if ('withdrawn' in failedRev) throw new Error('Expected run result');
			expect(failedRev.stoppedBy).toBe('gate-regression');
			expect(failedRev.provisional).toHaveLength(0);

			// 6. Symlink escape in specimens/changes/ is refused
			const outsideDir = await mkdtemp(join(tmpdir(), 'specimen-c3-escape-'));
			tempDirs.push(outsideDir);
			await writeFile(join(outsideDir, 'secret.json'), JSON.stringify({ author: 'other' }));
			await symlink(
				join(outsideDir, 'secret.json'),
				join(root, 'specimens', 'changes', 'escaped-change.json')
			);
			await expect(
				bench.panelReview(
					{
						change: 'escaped-change',
						jobs: ['book-search'],
						target: 'http://127.0.0.1:4181/?screen=search',
						appDate: '2030-05-12',
					},
					{ actorId: 'independent-carol', driver: cleanDriver }
				)
			).rejects.toThrow(/escapes/);
		} finally {
			await bench.close();
		}

		// 7. allowUnverifiedLocal: true permits absent actorId and records `reviewer-identity` in `unmeasured`
		const localRoot = await makeWorkspace('specimen-c3-unverified-');
		await writeFile(
			join(localRoot, 'specimen.config.json'),
			JSON.stringify({
				commandManifest: './commands.json',
				panel: { scenariosDir: './scenarios', allowUnverifiedLocal: true },
			})
		);
		const localBench = await createSpecimenBench({ root: localRoot });
		try {
			const res = await localBench.panelReview(
				{
					change: 'unregistered-local',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 1,
				},
				{ driver: cleanDriver }
			);
			if ('withdrawn' in res) throw new Error('Expected run result');
			expect(res.unmeasured.some((u) => u.area === 'reviewer-identity')).toBe(true);

			// 8. Stopped walks with 1 finding never settle as provisional accept; 1-1 tie escalates; touches patterns escalates cleanly
			const stoppedDriver: PanelWalkDriver = async (ctx) => ({
				transcript: `Stopped for ${ctx.persona.id}\nStopped: stuck on modal.`,
				actions: 1,
				journal: [],
				findings:
					ctx.persona.id === 'rev-1'
						? [{ summary: 'Modal traps focus', where: 'checkout.modal', evidence: 'observed' }]
						: [],
			});
			const stoppedRes = await localBench.panelReview(
				{
					change: 'stopped-with-finding',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{ driver: stoppedDriver }
			);
			if ('withdrawn' in stoppedRes) throw new Error('Expected run result');
			expect(stoppedRes.provisional).toHaveLength(0);

			let tieIdx = 0;
			const tieDriver: PanelWalkDriver = async () => {
				tieIdx += 1;
				return {
					transcript: 'Done.',
					actions: 1,
					journal: [{ command: 'catalog-search', success: true }],
					findings:
						tieIdx === 1
							? [{ summary: 'Split layout concern', where: 'search.bar', evidence: 'observed' }]
							: [],
				};
			};
			const tieRes = await localBench.panelReview(
				{
					change: 'two-walk-tie',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 2,
				},
				{ driver: tieDriver }
			);
			if ('withdrawn' in tieRes) throw new Error('Expected run result');
			expect(tieRes.escalated.some((e) => e.trigger === 'split-3-to-2')).toBe(true);
			expect(tieRes.provisional.some((p) => p.summary.includes('search.bar'))).toBe(false);

			await writeFile(
				join(localRoot, 'specimens', 'changes', 'touches-pattern-clean.json'),
				JSON.stringify({
					author: 'author-bob',
					touches: ['specimens/patterns/error-recovery/pattern.json'],
				})
			);
			const touchesRes = await localBench.panelReview(
				{
					change: 'touches-pattern-clean',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					panelSize: 3,
				},
				{ actorId: 'independent-carol', driver: cleanDriver }
			);
			if ('withdrawn' in touchesRes) throw new Error('Expected run result');
			expect(touchesRes.escalated).toHaveLength(1);
			expect(touchesRes.escalated[0]?.trigger).toBe('guidance-change');
			expect(touchesRes.provisional).toHaveLength(0);
		} finally {
			await localBench.close();
		}
	});

	it('reopens questions answered only by a withdrawn panel run while keeping person-answered questions settled', async () => {
		const root = await makeWorkspace('specimen-c3-withdraw-reopen-');
		const before = await writeGapCaptureSet(root, [
			{ id: 'toolbar--dense', gap: '4px' },
			{ id: 'dialog--body', gap: '4px' },
			{ id: 'card--footer', gap: '4px' },
		]);
		const after = await writeGapCaptureSet(root, [
			{ id: 'toolbar--dense', gap: '8px' },
			{ id: 'dialog--body', gap: '12px' },
			{ id: 'card--footer', gap: '16px' },
		]);

		const initialReview = await runReview(root, {
			before: before.run.set,
			after: after.run.set,
		});
		expect(initialReview.open).toHaveLength(3);
		const toolbarItem = initialReview.open.find((o) => o.ids.includes('toolbar--dense'))?.item;
		const dialogItem = initialReview.open.find((o) => o.ids.includes('dialog--body'))?.item;
		const cardItem = initialReview.open.find((o) => o.ids.includes('card--footer'))?.item;
		if (!toolbarItem || !dialogItem || !cardItem) {
			throw new Error('Expected all three review items to be open');
		}

		// Person settles `dialog--body` before the panel runs.
		const personBefore = await recordDecision(
			root,
			{ items: [dialogItem], chosen: 'accept', reason: 'Dialog spacing approved by designer.' },
			personOptions
		);
		const personBeforeId = 'decision' in personBefore ? personBefore.decision : '';

		const cleanDriver: PanelWalkDriver = async () => ({
			transcript: 'Completed walk.\nDone.',
			actions: 1,
			journal: [{ command: 'catalog-search', success: true }],
			findings: [],
		});

		const bench = await createSpecimenBench({ root });
		try {
			const panelRun = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=search',
					appDate: '2030-05-12',
					captures: { before: before.run.set, after: after.run.set },
					panelSize: 3,
				},
				{
					actorId: 'independent-carol',
					driver: cleanDriver,
					recordProvisional: makeMode3Recorder(root, 'independent-carol'),
				}
			);
			if ('withdrawn' in panelRun) throw new Error('Expected panel review run result');

			const runRecord = JSON.parse(
				await readFile(panelRunFilePath(root, panelRun.run), 'utf8')
			) as PanelReviewRunRecord;
			const panelDecisionId = runRecord.provisionalItems[0]?.decisionId;
			expect(panelDecisionId).toMatch(/^dec-/);

			// Before withdrawal, all three questions are settled (1 by person + 2 by panel).
			const beforeWithdraw = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(beforeWithdraw.open).toHaveLength(0);
			expect(beforeWithdraw.settled.answered).toBe(3);

			// Person independently answers `card--footer`, which the panel had also answered provisionally.
			const personOverlap = await recordDecision(
				root,
				{ items: [cardItem], chosen: 'accept', reason: 'Card footer spacing confirmed by person.' },
				personOptions
			);
			const personOverlapId = 'decision' in personOverlap ? personOverlap.decision : '';

			// Withdraw the panel run.
			const withdrawn = await bench.panelReview({
				action: 'withdraw',
				run: panelRun.run,
				reason: 'Panel ran against the wrong build.',
			});
			if (!('withdrawn' in withdrawn)) throw new Error('Expected withdraw result');
			expect(withdrawn.withdrawn).toBe(true);
			expect(withdrawn.withdrawnProvisional).toBe(panelRun.provisional.length);

			// Only `toolbar--dense` (answered solely by the panel) reopens; both person-answered questions stay settled.
			const afterWithdraw = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(afterWithdraw.open.map((o) => o.item)).toEqual([toolbarItem]);
			expect(afterWithdraw.settled.answered).toBe(2);

			// Review page data matches: matchedAnswers only carries the two person answers.
			const pageData = await readReviewPageData(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(pageData.open.map((o) => o.item)).toEqual([toolbarItem]);
			expect(pageData.matchedAnswers.map((m) => m.decision).sort()).toEqual(
				[personBeforeId, personOverlapId].sort()
			);

			// decision-list omits the withdrawn provisional answer while preserving person answers.
			const listedAnswers = await listDecisions(root, { kind: 'answer' });
			expect(listedAnswers.decisions.map((d) => d.decision).sort()).toEqual(
				[personBeforeId, personOverlapId].sort()
			);

			// decision-get preserves audit history with withdrawn metadata and passes strict schema validation.
			const withdrawnDecision = await getDecision(root, { decision: panelDecisionId as string });
			expect(decisionGetResultSchema.safeParse(withdrawnDecision).success).toBe(true);
			expect(withdrawnDecision).toMatchObject({
				kind: 'answer',
				provisional: true,
				withdrawn: true,
				withdrawnReason: 'Panel ran against the wrong build.',
			});

			// Even if local `.specimen/panel-runs/` is absent (e.g., fresh checkout), the committed
			// withdrawn decision file keeps the question open.
			await rm(join(root, '.specimen', 'panel-runs'), { recursive: true, force: true });
			const withoutLocalRuns = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(withoutLocalRuns.open.map((o) => o.item)).toEqual([toolbarItem]);
			expect(withoutLocalRuns.settled.answered).toBe(2);
		} finally {
			await bench.close();
		}
	});

	it('does not change another panel run’s provisional answers when withdrawing a different run', async () => {
		const root = await makeWorkspace('specimen-c3-withdraw-isolation-');
		await writeFile(
			join(root, 'specimens', 'changes', 'second-change.json'),
			JSON.stringify({ change: 'second-change', author: 'author-bob' }, null, '\t')
		);
		const before1 = await writeGapCaptureSet(root, [{ id: 'banner--promo', gap: '4px' }]);
		const after1 = await writeGapCaptureSet(root, [{ id: 'banner--promo', gap: '10px' }]);
		const before2 = await writeGapCaptureSet(root, [{ id: 'sidebar--nav', gap: '4px' }]);
		const after2 = await writeGapCaptureSet(root, [{ id: 'sidebar--nav', gap: '14px' }]);

		const initial1 = await runReview(root, { before: before1.run.set, after: after1.run.set });
		const initial2 = await runReview(root, { before: before2.run.set, after: after2.run.set });
		expect(initial1.open).toHaveLength(1);
		expect(initial2.open).toHaveLength(1);

		const cleanDriver: PanelWalkDriver = async () => ({
			transcript: 'Completed walk.\nDone.',
			actions: 1,
			journal: [{ command: 'catalog-search', success: true }],
			findings: [],
		});

		const bench = await createSpecimenBench({ root });
		try {
			const run1 = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=banner',
					appDate: '2030-05-12',
					captures: { before: before1.run.set, after: after1.run.set },
					panelSize: 3,
				},
				{
					actorId: 'independent-carol',
					driver: cleanDriver,
					recordProvisional: makeMode3Recorder(root, 'independent-carol'),
				}
			);
			const run2 = await bench.panelReview(
				{
					change: 'second-change',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=sidebar',
					appDate: '2030-05-12',
					captures: { before: before2.run.set, after: after2.run.set },
					panelSize: 3,
				},
				{
					actorId: 'independent-carol',
					driver: cleanDriver,
					recordProvisional: makeMode3Recorder(root, 'independent-carol'),
				}
			);
			if ('withdrawn' in run1 || 'withdrawn' in run2) {
				throw new Error('Expected panel review run results');
			}

			expect(
				(await runReview(root, { before: before1.run.set, after: after1.run.set })).open
			).toEqual([]);
			expect(
				(await runReview(root, { before: before2.run.set, after: after2.run.set })).open
			).toEqual([]);

			// Even if run 1's scratch record carries a conflicting reference to active run 2's
			// provisional decision, withdrawing run 1 must neither mutate nor suppress run 2's answer.
			const run1Path = panelRunFilePath(root, run1.run);
			const run1Record = JSON.parse(await readFile(run1Path, 'utf8')) as PanelReviewRunRecord;
			const run2Record = JSON.parse(
				await readFile(panelRunFilePath(root, run2.run), 'utf8')
			) as PanelReviewRunRecord;
			const run2DecisionId = run2Record.provisionalItems[0]?.decisionId as string;
			expect(run2DecisionId).toMatch(/^dec-/);
			await writeFile(
				run1Path,
				`${JSON.stringify(
					{
						...run1Record,
						provisionalItems: [
							...run1Record.provisionalItems,
							{
								item: 'item-conflict-run2',
								summary: 'Conflicting reference to active run 2 decision.',
								verdict: 'accept',
								decidedBy: { kind: 'panel', reviewers: ['rev-1'], split: '1-0' },
								evidence: {},
								decisionId: run2DecisionId,
							},
						],
					},
					null,
					'\t'
				)}\n`
			);

			await bench.panelReview({
				action: 'withdraw',
				run: run1.run,
				reason: 'First run used stale fixture.',
			});

			// Run 1's question is open again; Run 2's question stays settled and its decision untouched.
			const review1After = await runReview(root, {
				before: before1.run.set,
				after: after1.run.set,
			});
			expect(review1After.open.map((o) => o.item)).toEqual([initial1.open[0]?.item]);
			expect(review1After.settled.answered).toBe(0);

			const review2After = await runReview(root, {
				before: before2.run.set,
				after: after2.run.set,
			});
			expect(review2After.open).toEqual([]);
			expect(review2After.settled.answered).toBe(1);

			const run2DecisionAfter = await getDecision(root, { decision: run2DecisionId });
			expect(run2DecisionAfter.kind).toBe('answer');
			expect(
				'withdrawn' in run2DecisionAfter ? run2DecisionAfter.withdrawn : undefined
			).toBeUndefined();
			const listedAfter = await listDecisions(root, { kind: 'answer' });
			expect(listedAfter.decisions.map((d) => d.decision)).toEqual([run2DecisionId]);
		} finally {
			await bench.close();
		}
	});

	it('reopens provisionally rejected items on withdraw and ignores legacy withdrawn run records without touching person answers', async () => {
		const root = await makeWorkspace('specimen-c3-withdraw-reject-legacy-');
		const before = await writeGapCaptureSet(root, [
			{ id: 'modal--header', gap: '4px' },
			{ id: 'toast--body', gap: '4px' },
		]);
		const after = await writeGapCaptureSet(root, [
			{ id: 'modal--header', gap: '12px' },
			{ id: 'toast--body', gap: '16px' },
		]);

		const initial = await runReview(root, { before: before.run.set, after: after.run.set });
		const modalItem = initial.open.find((o) => o.ids.includes('modal--header'))?.item;
		const toastItem = initial.open.find((o) => o.ids.includes('toast--body'))?.item;
		if (!modalItem || !toastItem) throw new Error('Expected both items open');

		// Person answers `toast--body`.
		const personRes = await recordDecision(
			root,
			{ items: [toastItem], chosen: 'accept', reason: 'Person accepted toast spacing.' },
			personOptions
		);
		const personDecId = 'decision' in personRes ? personRes.decision : '';

		// Unanimous panel flags a finding -> provisional reject on `modal--header`.
		const rejectDriver: PanelWalkDriver = async () => ({
			transcript: 'Flagged modal spacing.\nDone.',
			actions: 1,
			journal: [{ command: 'catalog-search', success: true }],
			findings: [
				{
					summary: 'Modal header spacing clips title.',
					evidence: 'observed',
					where: 'modal.header',
				},
			],
		});

		const bench = await createSpecimenBench({ root });
		try {
			const rejectRun = await bench.panelReview(
				{
					change: 'checkout-substitutes-layout',
					jobs: ['book-search'],
					target: 'http://127.0.0.1:4181/?screen=modal',
					appDate: '2030-05-12',
					captures: { before: before.run.set, after: after.run.set },
					panelSize: 3,
				},
				{
					actorId: 'independent-carol',
					driver: rejectDriver,
					recordProvisional: makeMode3Recorder(root, 'independent-carol'),
				}
			);
			if ('withdrawn' in rejectRun) throw new Error('Expected run result');

			// Before withdraw, `modal--header` is blocking (rejected) and `toast--body` is settled.
			const beforeWithdraw = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(beforeWithdraw.blocking).toHaveLength(1);
			expect(beforeWithdraw.blocking[0]?.kind).toBe('rejected');
			expect(beforeWithdraw.open).toEqual([]);

			// Simulate a legacy withdrawn run record that also references a person's decision id:
			// review must ignore the provisional panel answer and NEVER ignore the person's decision.
			const runPath = panelRunFilePath(root, rejectRun.run);
			const runRecord = JSON.parse(await readFile(runPath, 'utf8')) as PanelReviewRunRecord;
			const legacyRecord: PanelReviewRunRecord = {
				...runRecord,
				status: 'withdrawn',
				withdrawnAt: '2026-11-24T01:00:00.000Z',
				withdrawnReason: 'Legacy withdrawal before decision status field.',
				provisionalItems: [
					...runRecord.provisionalItems.map((p) => ({ ...p, withdrawn: true })),
					{
						item: 'item-spoofed-person',
						summary: 'Should never touch a person answer.',
						verdict: 'accept',
						decidedBy: { kind: 'panel', reviewers: ['rev-1'], split: '1-0' },
						evidence: {},
						decisionId: personDecId,
						withdrawn: true,
					},
				],
			};
			await writeFile(runPath, `${JSON.stringify(legacyRecord, null, '\t')}\n`);

			const afterLegacyWithdraw = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(afterLegacyWithdraw.blocking).toEqual([]);
			expect(afterLegacyWithdraw.open.map((o) => o.item)).toEqual([modalItem]);
			expect(afterLegacyWithdraw.settled.answered).toBe(1);

			// Calling withdraw on the run still marks the provisional answer withdrawn and leaves person's untouched.
			await bench.panelReview({
				action: 'withdraw',
				run: rejectRun.run,
				reason: 'Clean up provisional reject.',
			});
			const rejectDecId = runRecord.provisionalItems[0]?.decisionId as string;
			const rejectAfter = await getDecision(root, { decision: rejectDecId });
			expect(rejectAfter).toMatchObject({
				kind: 'answer',
				provisional: true,
				withdrawn: true,
				withdrawnReason: 'Clean up provisional reject.',
			});
			const personAfter = await getDecision(root, { decision: personDecId });
			expect(personAfter.kind).toBe('answer');
			expect('withdrawn' in personAfter ? personAfter.withdrawn : undefined).toBeUndefined();

			// Malformed scratch run files missing `provisionalItems` or containing null entries are
			// skipped rather than crashing `runReview` or `listDecisions`.
			await writeFile(
				panelRunFilePath(root, 'run-111111111111'),
				JSON.stringify({ version: 1, run: 'run-111111111111' })
			);
			await writeFile(
				panelRunFilePath(root, 'run-222222222222'),
				JSON.stringify({ version: 1, run: 'run-222222222222', provisionalItems: [null] })
			);
			const reviewWithMalformedScratch = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(reviewWithMalformedScratch.open.map((o) => o.item)).toEqual([modalItem]);
			const listedWithMalformedScratch = await listDecisions(root, { kind: 'answer' });
			expect(listedWithMalformedScratch.decisions.map((d) => d.decision)).toEqual([personDecId]);
		} finally {
			await bench.close();
		}
	});

	it('rolls back a newly recorded provisional answer when run publication fails while preserving existing decisions', async () => {
		const root = await makeWorkspace('specimen-c3-publication-rollback-');
		const before = await writeGapCaptureSet(root, [
			{ id: 'drawer--body', gap: '4px' },
			{ id: 'footer--links', gap: '4px' },
		]);
		const after = await writeGapCaptureSet(root, [
			{ id: 'drawer--body', gap: '10px' },
			{ id: 'footer--links', gap: '16px' },
		]);

		const initial = await runReview(root, { before: before.run.set, after: after.run.set });
		const drawerItem = initial.open.find((o) => o.ids.includes('drawer--body'))?.item;
		const footerItem = initial.open.find((o) => o.ids.includes('footer--links'))?.item;
		if (!drawerItem || !footerItem) throw new Error('Expected both items open');

		// Existing person decision must survive a later failed panel-review publication.
		const existingPerson = await recordDecision(
			root,
			{ items: [footerItem], chosen: 'accept', reason: 'Footer spacing approved by person.' },
			personOptions
		);
		const existingPersonId = 'decision' in existingPerson ? existingPerson.decision : '';

		const cleanDriver: PanelWalkDriver = async () => ({
			transcript: 'Completed walk.\nDone.',
			actions: 1,
			journal: [{ command: 'catalog-search', success: true }],
			findings: [],
		});

		const baseRecorder = makeMode3Recorder(root, 'independent-carol');
		let recordedProvisionalId: string | undefined;
		const bench = await createSpecimenBench({ root });
		try {
			await expect(
				bench.panelReview(
					{
						change: 'checkout-substitutes-layout',
						jobs: ['book-search'],
						target: 'http://127.0.0.1:4181/?screen=drawer',
						appDate: '2030-05-12',
						captures: { before: before.run.set, after: after.run.set },
						panelSize: 3,
					},
					{
						actorId: 'independent-carol',
						driver: cleanDriver,
						recordProvisional: async (input) => {
							const recorded = await baseRecorder(input);
							recordedProvisionalId = recorded?.decision;
							// Block `.specimen/panel-runs` directory creation so `writePanelRun` fails after
							// the provisional answer decision has already been written.
							await writeFile(join(root, '.specimen', 'panel-runs'), 'not-a-directory');
							return recorded;
						},
					}
				)
			).rejects.toThrow();

			expect(recordedProvisionalId).toMatch(/^dec-/);
			await expect(
				getDecision(root, { decision: recordedProvisionalId as string })
			).rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' });

			// Remove the injected blocker file so `runReview` can inspect state cleanly.
			await rm(join(root, '.specimen', 'panel-runs'), { force: true });

			const afterFailure = await runReview(root, {
				before: before.run.set,
				after: after.run.set,
			});
			expect(afterFailure.open.map((o) => o.item)).toEqual([drawerItem]);
			expect(afterFailure.settled.answered).toBe(1);

			const listed = await listDecisions(root, { kind: 'answer' });
			expect(listed.decisions.map((d) => d.decision)).toEqual([existingPersonId]);
		} finally {
			await bench.close();
		}
	});
});
