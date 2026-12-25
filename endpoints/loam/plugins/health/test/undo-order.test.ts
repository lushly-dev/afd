/** @fileoverview Undoing a report's removal leaves the latest report the latest. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import type {
	GetReportResult,
	GetVerdictResult,
	ImportReportResult,
	ListReportsResult,
	RemoveReportResult,
} from '../src/handlers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPORTS = fileURLToPath(
	new URL('../../../../health-dashboard/fixtures/reports', import.meta.url)
);

/** An older report, then a newer one; the test kernel's clock steps forward at each read. */
async function twoReports() {
	const { kernel } = await createAppTestKernel({
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/native.js'),
	});
	const add = async (name: string) => {
		const added = await kernel.call<ImportReportResult>('health-report-import', {
			payload: readFileSync(join(REPORTS, name), 'utf8'),
			source: name,
		});
		return added.data?.id as string;
	};
	const older = await add('unit-in-repository.report.json');
	const newer = await add('with-measures.report.json');
	const latest = async () =>
		(await kernel.call<GetVerdictResult>('health-verdict-get', {})).data?.id;
	const order = async () =>
		(await kernel.call<ListReportsResult>('health-report-list', {})).data?.reports.map(
			(report) => report.id
		);
	return { kernel, older, newer, latest, order };
}

describe('the latest report around an undone removal', () => {
	it('is the last one imported', async () => {
		const { kernel, older, newer, latest, order } = await twoReports();
		expect(await order()).toEqual([newer, older]);
		expect(await latest()).toBe(newer);
		await kernel.dispose();
	});

	it('is still the last one imported after an older removal is undone', async () => {
		const { kernel, older, newer, latest } = await twoReports();
		const removed = await kernel.call<RemoveReportResult>('health-report-remove', { id: older });
		const undone = await kernel.call<ImportReportResult>(
			removed.undoCommand as string,
			removed.undoArgs as Record<string, unknown>
		);
		expect(undone.data?.id).toBe(older);
		expect(await latest(), 'latest report').toBe(newer);
		await kernel.dispose();
	});

	it('keeps the restored report in its place in the list, with its import time', async () => {
		const { kernel, older, newer, order } = await twoReports();
		const time = async () =>
			(await kernel.call<GetReportResult>('health-report-get', { id: older })).data?.importedAt;
		const before = await time();
		const removed = await kernel.call<RemoveReportResult>('health-report-remove', { id: older });
		await kernel.call(removed.undoCommand as string, removed.undoArgs as Record<string, unknown>);
		expect(await order()).toEqual([newer, older]);
		expect(before).toBeTypeOf('number');
		expect(await time()).toBe(before);
		await kernel.dispose();
	});

	it('refuses an import time without the id of a removed report', async () => {
		const { kernel, older, newer, latest, order } = await twoReports();
		const refused = await kernel.call<ImportReportResult>('health-report-import', {
			payload: readFileSync(join(REPORTS, 'all-passed.report.json'), 'utf8'),
			importedAt: 1,
		});
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('VALIDATION_ERROR');
		expect(refused.error?.message).toContain('importedAt');
		expect(refused.error?.suggestion).toContain('Leave out `importedAt`');
		expect(await order()).toEqual([newer, older]);
		expect(await latest()).toBe(newer);
		await kernel.dispose();
	});
});
