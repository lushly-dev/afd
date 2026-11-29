/**
 * @fileoverview Manifest v4, command surface, specialist (`health/triage`), scope isolation,
 * privacy controls, and deterministic replay tests for `@lushly-dev/loam-app-health`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appCheck, readAppManifest } from '@lushly-dev/loam-cli';
import type { AppCallContextV1, AppStoreV1 } from '@lushly-dev/loam-sdk';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import {
	type GetReportResult,
	type GetVerdictResult,
	handlers,
	type ImportReportResult,
	type ListReportsResult,
	type RemoveReportResult,
} from '../src/handlers.js';
import { MAX_SCHEMA_ERRORS, validateReportSchema } from '../src/report/schema.js';
import {
	MAX_REPORT_BYTES,
	parseHealthReport,
	REDACTED_PATH,
	validateHealthReportData,
} from '../src/report/validate.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DASHBOARD_REPORTS_DIR = fileURLToPath(
	new URL('../../../../health-dashboard/fixtures/reports', import.meta.url)
);
const DASHBOARD_INVALID_DIR = fileURLToPath(
	new URL('../../../../health-dashboard/fixtures/invalid', import.meta.url)
);

const readValidFixture = (name: string): string =>
	readFileSync(join(DASHBOARD_REPORTS_DIR, name), 'utf8');
const readInvalidFixture = (name: string): string =>
	readFileSync(join(DASHBOARD_INVALID_DIR, name), 'utf8');

async function bootHealth(options: { scope?: { project?: string }; grants?: string[] } = {}) {
	const manifest = await readAppManifest(ROOT);
	return createAppTestKernel({
		manifest,
		definition: () => import('../src/native.js'),
		...(options.scope ? { scope: options.scope } : {}),
		...(options.grants ? { grants: options.grants } : {}),
	});
}

describe('P5-B9: Health native Loam app manifest v4 and specialist', () => {
	it('passes loam app check with zero refusals and declares v4 grants, commands, and health/triage specialist', async () => {
		const report = await appCheck({ dir: ROOT });
		expect(report.refusals).toEqual([]);
		expect(report.ok).toBe(true);

		const manifest = await readAppManifest(ROOT);
		expect(manifest.manifest_version).toBe(4);
		expect(manifest.plugin).toMatchObject({
			id: 'health',
			title: 'Health',
			kind: 'native',
			domains: ['health'],
		});
		expect(manifest.app?.scope_levels).toEqual(['workspace', 'project']);
		expect(manifest.grants?.map(({ name }) => name)).toEqual(['store', 'clock', 'random']);
		for (const grant of manifest.grants ?? []) {
			expect(grant.reason.length).toBeGreaterThan(0);
		}
		expect(manifest.ui?.surfaces?.main?.element).toBe('health-dashboard-main');

		const commands = manifest.commands ?? [];
		expect(commands.map((command) => command.name)).toEqual([
			'health-report-import',
			'health-report-list',
			'health-report-get',
			'health-verdict-get',
			'health-report-remove',
		]);
		for (const command of commands) {
			expect(command.category).toBe('health');
		}
		expect(commands.find((c) => c.name === 'health-report-import')?.effects).toEqual([
			'store-write',
		]);
		expect(commands.find((c) => c.name === 'health-report-remove')?.undoable).toBe(true);
		for (const readName of ['health-report-list', 'health-report-get', 'health-verdict-get']) {
			const cmd = commands.find((c) => c.name === readName);
			expect(cmd?.effects).toEqual(['inspect']);
			expect(cmd?.expose?.apps).toBe(true);
		}

		expect(manifest.agents).toHaveLength(1);
		expect(manifest.agents?.[0]).toMatchObject({
			id: 'triage',
			tools: ['health-report-list', 'health-report-get', 'health-verdict-get'],
		});
		expect(manifest.agents?.[0]?.budget).toMatchObject({
			calls: expect.any(Number),
			rounds: expect.any(Number),
			inputTokens: expect.any(Number),
			outputTokens: expect.any(Number),
			seconds: expect.any(Number),
		});
	});

	it('registers health/triage specialist in the Loam kernel app-get metadata with read-only tool subset', async () => {
		const { kernel } = await bootHealth();
		try {
			const manifest = await readAppManifest(ROOT);
			const readOnlyCommands = new Set(
				(manifest.commands ?? [])
					.filter((cmd) => cmd.effects?.every((effect) => effect === 'inspect'))
					.map((cmd) => cmd.name)
			);
			const detail = await kernel.call<{
				specialists?: Array<{
					id: string;
					title?: string;
					description?: string;
					instructions?: string;
					tools: string[];
				}>;
			}>('app-get', { instance: 'health' });
			expect(detail.success).toBe(true);
			expect(detail.data?.specialists).toHaveLength(1);
			const triage = detail.data?.specialists?.[0];
			expect(triage).toMatchObject({
				id: 'triage',
				title: 'Health triage',
				tools: ['health-report-list', 'health-report-get', 'health-verdict-get'],
			});
			expect(triage?.description?.length).toBeGreaterThan(0);
			expect(manifest.agents?.[0]?.instructions.length).toBeGreaterThan(0);
			for (const tool of triage?.tools ?? []) {
				expect(readOnlyCommands.has(tool)).toBe(true);
			}
			expect(triage?.tools).not.toContain('health-report-import');
			expect(triage?.tools).not.toContain('health-report-remove');
		} finally {
			await kernel.dispose();
		}
	});
});

describe('P5-B9: Health native Loam app commands', () => {
	it('imports, lists, reads, computes verdicts, and removes reports with deterministic replay', async () => {
		const { kernel, replay } = await bootHealth();
		try {
			// Empty state: health-verdict-get returns HEALTH_REPORT_NOT_FOUND with suggestion.
			const emptyVerdict = await kernel.call<GetVerdictResult>('health-verdict-get', {});
			expect(emptyVerdict.success).toBe(false);
			expect(emptyVerdict.error?.code).toBe('HEALTH_REPORT_NOT_FOUND');
			expect(emptyVerdict.error?.suggestion).toContain('health-report-import');

			// Import mixed-status report with default privacy (stripPaths = true).
			const mixedImport = await kernel.call<ImportReportResult>('health-report-import', {
				payload: readValidFixture('mixed-status.report.json'),
				source: 'mixed-status.report.json',
			});
			expect(mixedImport.success).toBe(true);
			expect(mixedImport.data?.id).toMatch(/^hr_[a-z0-9]{12}$/);
			expect(mixedImport.data?.verdict.status).toBe('not_passed');
			expect(mixedImport.data?.verdict.blocking_count).toBeGreaterThan(0);
			expect(mixedImport.data?.pathsStripped).toBe(true);
			expect(mixedImport.data?.hasLocalPaths).toBe(false);

			// Import unit-in-repository report keeping local paths (stripPaths = false).
			const repoImport = await kernel.call<ImportReportResult>('health-report-import', {
				payload: readValidFixture('unit-in-repository.report.json'),
				source: 'unit-in-repository.report.json',
				stripPaths: false,
			});
			expect(repoImport.success).toBe(true);
			expect(repoImport.data?.pathsStripped).toBe(false);
			expect(repoImport.data?.hasLocalPaths).toBe(true);

			// Import with-measures report as parsed JSON object.
			const measuresObject = JSON.parse(readValidFixture('with-measures.report.json')) as Record<
				string,
				unknown
			>;
			const measuresImport = await kernel.call<ImportReportResult>('health-report-import', {
				report: measuresObject,
				source: 'with-measures.report.json',
			});
			expect(measuresImport.success).toBe(true);
			expect(measuresImport.data?.measureCount).toBe(2);
			expect(measuresImport.data?.verdict.status).toBe('passed');

			// List all reports (newest first).
			const listed = await kernel.call<ListReportsResult>('health-report-list', {});
			expect(listed.success).toBe(true);
			expect(listed.data?.total).toBe(3);
			expect(listed.data?.reports.map((item) => item.source)).toEqual([
				'with-measures.report.json',
				'unit-in-repository.report.json',
				'mixed-status.report.json',
			]);

			// Filter list by verdict status.
			const failingOnly = await kernel.call<ListReportsResult>('health-report-list', {
				verdict: 'not_passed',
			});
			expect(failingOnly.success).toBe(true);
			expect(failingOnly.data?.reports.map((item) => item.source)).toEqual([
				'mixed-status.report.json',
			]);

			// Read stripped report: verify path is redacted and repository_root is omitted.
			const mixedId = mixedImport.data?.id as string;
			const mixedGot = await kernel.call<GetReportResult>('health-report-get', { id: mixedId });
			expect(mixedGot.success).toBe(true);
			expect(mixedGot.data?.pathsStripped).toBe(true);
			for (const target of mixedGot.data?.report.targets ?? []) {
				expect(target.path).toBe(REDACTED_PATH);
				expect(target.repository_root).toBeUndefined();
			}

			// Read non-stripped report: verify local path and repository_root are preserved & flagged.
			const repoId = repoImport.data?.id as string;
			const repoGot = await kernel.call<GetReportResult>('health-report-get', { id: repoId });
			expect(repoGot.success).toBe(true);
			expect(repoGot.data?.hasLocalPaths).toBe(true);
			expect(repoGot.data?.report.targets.some((t) => t.path !== REDACTED_PATH)).toBe(true);
			expect(repoGot.data?.report.targets.some((t) => t.repository_root !== undefined)).toBe(true);

			// Read verdict by id for mixed-status: blocking required outcomes (including required warn)
			// vs non-blocking advisory outcomes are partitioned strictly by severity.
			const mixedVerdict = await kernel.call<GetVerdictResult>('health-verdict-get', {
				id: mixedId,
			});
			expect(mixedVerdict.success).toBe(true);
			expect(mixedVerdict.data?.reportVerdict.status).toBe('not_passed');
			expect(mixedVerdict.data?.reportVerdict.blocking_count).toBe(10);
			expect(mixedVerdict.data?.failingOutcomes).toHaveLength(10);
			expect(mixedVerdict.data?.failingOutcomes.length).toBe(
				mixedVerdict.data?.reportVerdict.blocking_count
			);
			expect(
				mixedVerdict.data?.failingOutcomes.every(
					(outcome) =>
						outcome.severity === 'required' &&
						outcome.status !== 'passed' &&
						outcome.status !== 'disabled'
				)
			).toBe(true);
			expect(
				mixedVerdict.data?.failingOutcomes.some(
					(outcome) =>
						outcome.check_id === 'node_version_alignment' &&
						outcome.status === 'warn' &&
						outcome.severity === 'required'
				)
			).toBe(true);
			expect(mixedVerdict.data?.warningOutcomes).toHaveLength(5);
			expect(
				mixedVerdict.data?.warningOutcomes.every(
					(outcome) =>
						outcome.severity === 'advisory' &&
						outcome.status !== 'passed' &&
						outcome.status !== 'disabled'
				)
			).toBe(true);
			expect(
				mixedVerdict.data?.warningOutcomes.some((outcome) => outcome.status === 'failed')
			).toBe(true);
			expect(
				mixedVerdict.data?.warningOutcomes.some((outcome) => outcome.status === 'skipped')
			).toBe(true);

			// Read latest verdict without id (returns with-measures, latest imported).
			const latestVerdict = await kernel.call<GetVerdictResult>('health-verdict-get', {});
			expect(latestVerdict.success).toBe(true);
			expect(latestVerdict.data?.source).toBe('with-measures.report.json');
			expect(latestVerdict.data?.measuresSummary.count).toBe(2);
			expect(latestVerdict.data?.measuresSummary.byDirection).toEqual({
				higher_is_better: 1,
				lower_is_better: 1,
				neutral: 0,
			});

			// Agent read-only tools (matching health/triage specialist tool set) work identically.
			const agentVerdict = await kernel.agent.call<GetVerdictResult>('health-verdict-get', {
				id: mixedId,
			});
			expect(agentVerdict.success).toBe(true);
			expect(agentVerdict.data?.reportVerdict).toEqual(mixedVerdict.data?.reportVerdict);

			// Remove one report, verify undo metadata, and verify subsequent get fails with HEALTH_REPORT_NOT_FOUND.
			const removed = await kernel.call<RemoveReportResult>('health-report-remove', {
				id: repoId,
			});
			expect(removed.success).toBe(true);
			expect(removed.data).toEqual({
				removed: true,
				id: repoId,
				source: 'unit-in-repository.report.json',
			});
			expect(removed.undoCommand).toBe('health-report-import');
			expect(removed.undoArgs).toMatchObject({
				id: repoId,
				source: 'unit-in-repository.report.json',
				stripPaths: false,
			});

			const missingGet = await kernel.call<GetReportResult>('health-report-get', { id: repoId });
			expect(missingGet.success).toBe(false);
			expect(missingGet.error?.code).toBe('HEALTH_REPORT_NOT_FOUND');
			expect(missingGet.error?.suggestion).toContain('health-report-list');

			// Execute the undo command to restore the removed report with its exact id and contents.
			const restored = await kernel.call<ImportReportResult>(
				removed.undoCommand as string,
				removed.undoArgs as Record<string, unknown>
			);
			expect(restored.success).toBe(true);
			expect(restored.data?.id).toBe(repoId);
			expect(restored.data?.source).toBe('unit-in-repository.report.json');
			expect(restored.data?.pathsStripped).toBe(false);
			expect(restored.data?.hasLocalPaths).toBe(true);

			const restoredGot = await kernel.call<GetReportResult>('health-report-get', { id: repoId });
			expect(restoredGot.success).toBe(true);
			expect(restoredGot.data?.report).toEqual(repoGot.data?.report);

			// Re-running the undo while the id already exists refuses cleanly with HEALTH_REPORT_EXISTS.
			const duplicateUndo = await kernel.call<ImportReportResult>(
				removed.undoCommand as string,
				removed.undoArgs as Record<string, unknown>
			);
			expect(duplicateUndo.success).toBe(false);
			expect(duplicateUndo.error?.code).toBe('HEALTH_REPORT_EXISTS');
			expect(duplicateUndo.error?.suggestion).toBeTruthy();

			const missingRemove = await kernel.call<RemoveReportResult>('health-report-remove', {
				id: 'hr_doesnotexist',
			});
			expect(missingRemove.success).toBe(false);
			expect(missingRemove.error?.code).toBe('HEALTH_REPORT_NOT_FOUND');
			expect(missingRemove.error?.suggestion).toContain('health-report-list');

			// Deterministic replay check (including remove + undo restore): zero divergences.
			const replayed = await replay();
			expect(replayed.report.diverged).toBe(false);
			expect(replayed.report.different).toBe(0);
			expect(replayed.report.errors).toBe(0);
		} finally {
			await kernel.dispose();
		}
	});

	it('refuses invalid imports (verdict mismatch, schema, not-json, unsupported-version, inconsistent, missing/both inputs)', async () => {
		const { kernel } = await bootHealth();
		try {
			const verdictMismatch = await kernel.call('health-report-import', {
				payload: readInvalidFixture('verdict-mismatch.json'),
				source: 'verdict-mismatch.json',
			});
			expect(verdictMismatch.success).toBe(false);
			expect(verdictMismatch.error?.code).toBe('HEALTH_VERDICT_MISMATCH');
			expect(verdictMismatch.error?.suggestion).toBeTruthy();

			const schemaViolation = await kernel.call('health-report-import', {
				payload: readInvalidFixture('schema-violation.json'),
				source: 'schema-violation.json',
			});
			expect(schemaViolation.success).toBe(false);
			expect(schemaViolation.error?.code).toBe('VALIDATION_ERROR');
			expect(schemaViolation.error?.suggestion).toBeTruthy();

			const notJson = await kernel.call('health-report-import', {
				payload: readInvalidFixture('not-json.json'),
				source: 'not-json.json',
			});
			expect(notJson.success).toBe(false);
			expect(notJson.error?.code).toBe('VALIDATION_ERROR');
			expect(notJson.error?.suggestion).toBeTruthy();

			const unsupportedVersion = await kernel.call('health-report-import', {
				payload: readInvalidFixture('unsupported-version.json'),
				source: 'unsupported-version.json',
			});
			expect(unsupportedVersion.success).toBe(false);
			expect(unsupportedVersion.error?.code).toBe('VALIDATION_ERROR');
			expect(unsupportedVersion.error?.suggestion).toBeTruthy();

			const inconsistent = await kernel.call('health-report-import', {
				payload: readInvalidFixture('inconsistent-summary.json'),
				source: 'inconsistent-summary.json',
			});
			expect(inconsistent.success).toBe(false);
			expect(inconsistent.error?.code).toBe('VALIDATION_ERROR');
			expect(inconsistent.error?.suggestion).toBeTruthy();

			const missingBoth = await kernel.call('health-report-import', {});
			expect(missingBoth.success).toBe(false);
			expect(missingBoth.error?.code).toBe('VALIDATION_ERROR');
			expect(missingBoth.error?.suggestion).toBeTruthy();

			const validText = readValidFixture('all-passed.report.json');
			const bothProvided = await kernel.call('health-report-import', {
				payload: validText,
				report: JSON.parse(validText) as Record<string, unknown>,
			});
			expect(bothProvided.success).toBe(false);
			expect(bothProvided.error?.code).toBe('VALIDATION_ERROR');
			expect(bothProvided.error?.suggestion).toBeTruthy();

			const listed = await kernel.call<ListReportsResult>('health-report-list', {});
			expect(listed.data?.total).toBe(0);
		} finally {
			await kernel.dispose();
		}
	});

	it('enforces input size bounds on oversized payload strings, oversized report objects, and schema errors', async () => {
		const oversizedPayload = 'x'.repeat(MAX_REPORT_BYTES + 1);
		const parsedOversized = parseHealthReport(oversizedPayload, 'huge.json');
		expect(parsedOversized.ok).toBe(false);
		if (!parsedOversized.ok) {
			expect(parsedOversized.kind).toBe('too-large');
			expect(parsedOversized.code).toBe('VALIDATION_ERROR');
			expect(parsedOversized.suggestion).toContain('inputBytes');
		}

		const oversizedObject = {
			schema_version: '1.3',
			filler: 'a'.repeat(MAX_REPORT_BYTES + 1),
		};
		const validatedOversized = validateHealthReportData(oversizedObject, 'huge-object.json');
		expect(validatedOversized.ok).toBe(false);
		if (!validatedOversized.ok) {
			expect(validatedOversized.kind).toBe('too-large');
			expect(validatedOversized.code).toBe('VALIDATION_ERROR');
			expect(validatedOversized.suggestion).toContain('inputBytes');
		}

		// Direct handler invocation also rejects oversized payload and report object before storing.
		const backing = new Map<string, unknown>();
		const store: AppStoreV1 = {
			async get<T>(key: string) {
				return backing.get(key) as T | undefined;
			},
			async put(key: string, value: unknown) {
				backing.set(key, value);
			},
			async delete(key: string) {
				backing.delete(key);
			},
			async list() {
				return [];
			},
		};
		const ctx: AppCallContextV1 = {
			traceId: 'trc_bounds',
			now: () => 1_700_000_000_000,
			random: () => 0.5,
			store,
			config: {},
			client: {
				call: async () => ({ success: false }),
			},
			scope: { workspace: 'personal' },
		};

		const importHandler = handlers['health-report-import'] as (
			input: unknown,
			context: AppCallContextV1
		) => Promise<{ success: boolean; error?: { code: string; suggestion?: string } }>;
		const payloadTooBig = await importHandler({ payload: oversizedPayload }, ctx);
		expect(payloadTooBig.success).toBe(false);
		expect(payloadTooBig.error?.code).toBe('VALIDATION_ERROR');
		expect(payloadTooBig.error?.suggestion).toContain('inputBytes');

		const objectTooBig = await importHandler({ report: oversizedObject }, ctx);
		expect(objectTooBig.success).toBe(false);
		expect(objectTooBig.error?.code).toBe('VALIDATION_ERROR');
		expect(objectTooBig.error?.suggestion).toContain('inputBytes');
		expect(backing.size).toBe(0);

		// Malformed report with many invalid outcomes caps schema error collection at MAX_SCHEMA_ERRORS.
		const manyBadOutcomes = Array.from({ length: 100 }, () => ({ invalid: true }));
		const schemaResult = validateReportSchema({
			schema_version: '1.3',
			outcomes: manyBadOutcomes,
		});
		expect(schemaResult.ok).toBe(false);
		expect(schemaResult.errors.length).toBeLessThanOrEqual(MAX_SCHEMA_ERRORS);
	});

	it('returns APP_GRANT_MISSING when store, clock, or random grants are withheld', async () => {
		const validPayload = readValidFixture('all-passed.report.json');

		// Missing store grant is rejected by the kernel at boot (because of store-write effects),
		// and handlers also refuse directly with APP_GRANT_MISSING when context.store is absent.
		await expect(bootHealth({ grants: ['clock', 'random'] })).rejects.toThrow(/store/);
		const noStoreCtx: AppCallContextV1 = {
			traceId: 'trc_no_store',
			now: () => 1_700_000_000_000,
			random: () => 0.5,
			config: {},
			client: { call: async () => ({ success: false }) },
			scope: { workspace: 'personal' },
		};
		const listHandler = handlers['health-report-list'] as (
			input: unknown,
			context: AppCallContextV1
		) => Promise<{ success: boolean; error?: { code: string; suggestion?: string } }>;
		const importHandler = handlers['health-report-import'] as (
			input: unknown,
			context: AppCallContextV1
		) => Promise<{ success: boolean; error?: { code: string; suggestion?: string } }>;
		const noStoreList = await listHandler({}, noStoreCtx);
		expect(noStoreList.success).toBe(false);
		expect(noStoreList.error?.code).toBe('APP_GRANT_MISSING');
		expect(noStoreList.error?.suggestion).toBeTruthy();
		const noStoreImport = await importHandler({ payload: validPayload }, noStoreCtx);
		expect(noStoreImport.success).toBe(false);
		expect(noStoreImport.error?.code).toBe('APP_GRANT_MISSING');

		// Missing clock grant refuses import.
		const noClock = await bootHealth({ grants: ['store', 'random'] });
		try {
			const imported = await noClock.kernel.call('health-report-import', {
				payload: validPayload,
			});
			expect(imported.success).toBe(false);
			expect(imported.error?.code).toBe('APP_GRANT_MISSING');
			expect(imported.error?.suggestion).toBeTruthy();
		} finally {
			await noClock.kernel.dispose();
		}

		// Missing random grant refuses new import (without explicit undo id).
		const noRandom = await bootHealth({ grants: ['store', 'clock'] });
		try {
			const imported = await noRandom.kernel.call('health-report-import', {
				payload: validPayload,
			});
			expect(imported.success).toBe(false);
			expect(imported.error?.code).toBe('APP_GRANT_MISSING');
			expect(imported.error?.suggestion).toBeTruthy();
		} finally {
			await noRandom.kernel.dispose();
		}
	});

	it('isolates stored reports across workspace, project A, and project B bidirectionally', async () => {
		const { kernel } = await bootHealth();
		try {
			// Workspace scope: import one workspace report.
			const wsImport = await kernel.call<ImportReportResult>('health-report-import', {
				payload: readValidFixture('all-passed.report.json'),
				source: 'workspace.report.json',
			});
			expect(wsImport.success).toBe(true);

			// Create project A and project B.
			const projectA = await kernel.call<{ id: string }>('project-create', {
				name: 'Alpha',
				slug: 'alpha',
			});
			const projectB = await kernel.call<{ id: string }>('project-create', {
				name: 'Beta',
				slug: 'beta',
			});
			expect(projectA.success).toBe(true);
			expect(projectB.success).toBe(true);
			const idA = projectA.data?.id as string;
			const idB = projectB.data?.id as string;

			// Enter project A: workspace report is not visible; import Alpha report.
			await kernel.call('scope-set', { project: idA });
			expect((await kernel.call<ListReportsResult>('health-report-list', {})).data?.total).toBe(0);
			const alphaImport = await kernel.call<ImportReportResult>('health-report-import', {
				payload: readValidFixture('mixed-status.report.json'),
				source: 'alpha.report.json',
			});
			expect(alphaImport.success).toBe(true);
			expect(
				(await kernel.call<ListReportsResult>('health-report-list', {})).data?.reports.map(
					(item) => item.source
				)
			).toEqual(['alpha.report.json']);

			// Enter project B: neither workspace nor Alpha reports are visible; import Beta report.
			await kernel.call('scope-set', { project: idB });
			expect((await kernel.call<ListReportsResult>('health-report-list', {})).data?.total).toBe(0);
			const betaImport = await kernel.call<ImportReportResult>('health-report-import', {
				payload: readValidFixture('with-measures.report.json'),
				source: 'beta.report.json',
			});
			expect(betaImport.success).toBe(true);
			expect(
				(await kernel.call<ListReportsResult>('health-report-list', {})).data?.reports.map(
					(item) => item.source
				)
			).toEqual(['beta.report.json']);

			// Switch back to project A: only Alpha report is present (Beta does not leak back).
			await kernel.call('scope-set', { project: idA });
			expect(
				(await kernel.call<ListReportsResult>('health-report-list', {})).data?.reports.map(
					(item) => item.source
				)
			).toEqual(['alpha.report.json']);

			// Switch back to workspace scope: only workspace report is present.
			await kernel.call('scope-set', { project: null });
			expect(
				(await kernel.call<ListReportsResult>('health-report-list', {})).data?.reports.map(
					(item) => item.source
				)
			).toEqual(['workspace.report.json']);
		} finally {
			await kernel.dispose();
		}
	});
});
