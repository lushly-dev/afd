import { type Dirent, existsSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareCodeUnits, DECISION_ID_PATTERN } from './decisions-store.js';
import { PANEL_RUNS_DIR, type PanelReviewRunRecord, RUN_ID_PATTERN } from './panel-review-types.js';
import {
	assertRealContained,
	assertRealFileContained,
	specimenDataDir,
	writeFileAtomic,
} from './sets.js';
import type { AnswerDecisionRecord, DecisionRecord } from './types.js';

export function isProvisionalPanelAnswer(record: DecisionRecord): record is AnswerDecisionRecord {
	return (
		record.kind === 'answer' && record.provisional === true && record.decidedBy.kind === 'panel'
	);
}

export function isWithdrawnPanelAnswer(
	record: AnswerDecisionRecord,
	withdrawnPanelDecisionIds: ReadonlySet<string>
): boolean {
	return (
		isProvisionalPanelAnswer(record) &&
		(record.withdrawn === true || withdrawnPanelDecisionIds.has(record.id))
	);
}

export function panelRunsDir(root: string): string {
	return join(specimenDataDir(root), PANEL_RUNS_DIR);
}

export function panelRunFilePath(root: string, runId: string): string {
	return join(panelRunsDir(root), `${runId}.json`);
}

export async function readAllPanelRuns(root: string): Promise<PanelReviewRunRecord[]> {
	const dir = panelRunsDir(root);
	if (!existsSync(dir)) return [];
	await assertRealContained(root, dir, `Panel runs directory escapes workspace root: ${dir}`);
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
	const files = entries
		.filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith('.json'))
		.map((e) => e.name)
		.sort(compareCodeUnits);
	const runs: PanelReviewRunRecord[] = [];
	for (const name of files) {
		const runId = name.slice(0, -5);
		if (!RUN_ID_PATTERN.test(runId)) continue;
		const filePath = join(dir, name);
		try {
			await assertRealFileContained(root, filePath, `Panel run escapes workspace root: ${name}`);
			const parsed = JSON.parse(await readFile(filePath, 'utf8')) as PanelReviewRunRecord;
			if (parsed?.version === 1 && parsed.run === runId && Array.isArray(parsed.provisionalItems)) {
				runs.push(parsed);
			}
		} catch {
			// Skip unreadable or non-conforming scratch run records.
		}
	}
	return runs;
}

export async function readPanelRun(
	root: string,
	runId: string
): Promise<PanelReviewRunRecord | undefined> {
	if (!RUN_ID_PATTERN.test(runId)) return undefined;
	const filePath = panelRunFilePath(root, runId);
	if (!existsSync(filePath)) return undefined;
	await assertRealFileContained(root, filePath, `Panel run file escapes workspace root: ${runId}`);
	const parsed = JSON.parse(await readFile(filePath, 'utf8')) as PanelReviewRunRecord;
	if (parsed?.version !== 1 || parsed.run !== runId || !Array.isArray(parsed.provisionalItems)) {
		return undefined;
	}
	return parsed;
}

export async function writePanelRun(root: string, record: PanelReviewRunRecord): Promise<void> {
	const dir = panelRunsDir(root);
	await assertRealContained(root, dir, `Panel runs directory escapes workspace root: ${dir}`);
	await mkdir(dir, { recursive: true });
	const filePath = panelRunFilePath(root, record.run);
	await assertRealContained(root, filePath, `Panel run file escapes workspace root: ${record.run}`);
	await writeFileAtomic(filePath, `${JSON.stringify(record, null, '\t')}\n`);
}

/**
 * Collect decision ids referenced by withdrawn panel runs or withdrawn provisional items,
 * excluding any decision id still referenced by an active (non-withdrawn) panel run item.
 * Callers must still verify that a matching decision is a provisional panel answer before
 * ignoring it so a scratch run record can never suppress a person-made decision.
 */
export async function readWithdrawnPanelDecisionIds(root: string): Promise<Set<string>> {
	const runs = await readAllPanelRuns(root);
	const activeIds = new Set<string>();
	const withdrawnIds = new Set<string>();
	for (const run of runs) {
		if (!Array.isArray(run.provisionalItems)) continue;
		for (const item of run.provisionalItems) {
			if (!item || typeof item !== 'object') continue;
			if (typeof item.decisionId !== 'string' || !DECISION_ID_PATTERN.test(item.decisionId)) {
				continue;
			}
			if (run.status === 'withdrawn' || item.withdrawn === true) {
				withdrawnIds.add(item.decisionId);
			} else {
				activeIds.add(item.decisionId);
			}
		}
	}
	for (const activeId of activeIds) {
		withdrawnIds.delete(activeId);
	}
	return withdrawnIds;
}
