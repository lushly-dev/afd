/**
 * @fileoverview AFD command handlers for `@lushly-dev/loam-app-health`.
 * Pure over `AppCallContextV1`: zero DOM, zero Node builtins, deterministic under replay.
 */
import {
	type AppCallContextV1,
	type AppCommandHandlerV1,
	type AppStoreV1,
	type CommandResult,
	failure,
	success,
} from '@lushly-dev/loam-sdk';
import type {
	HealthReport,
	HealthReportSummary,
	Measure,
	Outcome,
	ReportVerdict,
	ReportVerdictStatus,
	StoredHealthReport,
	Summary,
} from './report/types.js';
import {
	applyPathPrivacy,
	parseHealthReport,
	validateHealthReportData,
} from './report/validate.js';
import { deriveVerdict, expectedReportVerdict, type Verdict } from './report/verdict.js';
import {
	extractFailingAndWarningOutcomes,
	type MeasuresSummary,
	summarizeMeasures,
} from './report/view.js';

const REPORT_PREFIX = 'report/';
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 12;
export const ID_ATTEMPTS = 32;
export const REPORT_ID_PATTERN = /^hr_[a-z0-9]{12}$/;

export interface ImportReportInput {
	id?: string;
	importedAt?: number;
	payload?: string;
	report?: Record<string, unknown>;
	source?: string;
	stripPaths?: boolean;
}

export interface ImportReportResult {
	id: string;
	source: string;
	generated_at: string;
	importedAt: number;
	targetCount: number;
	outcomeCount: number;
	measureCount: number;
	verdict: ReportVerdict;
	derivedVerdict: Verdict;
	pathsStripped: boolean;
	hasLocalPaths: boolean;
}

export interface ListReportsInput {
	verdict?: ReportVerdictStatus;
}

export interface ListReportsResult {
	reports: HealthReportSummary[];
	total: number;
}

export interface GetReportInput {
	id: string;
}

export interface GetReportResult {
	id: string;
	source: string;
	importedAt: number;
	pathsStripped: boolean;
	hasLocalPaths: boolean;
	report: HealthReport;
	verdict: Verdict;
	reportVerdict: ReportVerdict;
}

export interface GetVerdictInput {
	id?: string;
}

export interface GetVerdictResult {
	id: string;
	source: string;
	generated_at: string;
	importedAt: number;
	pathsStripped: boolean;
	hasLocalPaths: boolean;
	verdict: Verdict;
	reportVerdict: ReportVerdict;
	summary: Summary;
	failingOutcomes: Outcome[];
	warningOutcomes: Outcome[];
	measures: Measure[];
	measuresSummary: MeasuresSummary;
}

export interface RemoveReportInput {
	id: string;
}

export interface RemoveReportResult {
	removed: true;
	id: string;
	source: string;
}

function reportKey(id: string): string {
	return `${REPORT_PREFIX}${id}`;
}

function generateReportId(random: () => number): string {
	let suffix = '';
	for (let index = 0; index < ID_LENGTH; index++) {
		const raw = random();
		const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999) : 0;
		const charIndex = Math.floor(clamped * ID_ALPHABET.length);
		suffix += ID_ALPHABET[charIndex] ?? '0';
	}
	return `hr_${suffix}`;
}

function requireStore(context: AppCallContextV1): AppStoreV1 | CommandResult<never> {
	if (!context.store) {
		return failure({
			code: 'APP_GRANT_MISSING',
			message: 'The `store` grant is required to access Health reports.',
			suggestion: 'Grant `store` to the Health app in the deployment configuration.',
		});
	}
	return context.store;
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isStoredReport(value: unknown): value is StoredHealthReport {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as StoredHealthReport).id === 'string' &&
		typeof (value as StoredHealthReport).source === 'string' &&
		typeof (value as StoredHealthReport).importedAt === 'number' &&
		typeof (value as StoredHealthReport).report === 'object' &&
		(value as StoredHealthReport).report !== null
	);
}

function sortStoredNewestFirst(records: StoredHealthReport[]): StoredHealthReport[] {
	return [...records].sort(
		(a, b) =>
			b.importedAt - a.importedAt ||
			compareCodeUnits(b.report.generated_at, a.report.generated_at) ||
			compareCodeUnits(a.id, b.id)
	);
}

function toSummary(record: StoredHealthReport): HealthReportSummary {
	const verdict = expectedReportVerdict(deriveVerdict(record.report.outcomes));
	return {
		id: record.id,
		source: record.source,
		generated_at: record.report.generated_at,
		importedAt: record.importedAt,
		targetCount: record.report.targets.length,
		outcomeCount: record.report.outcomes.length,
		measureCount: record.report.measures.length,
		verdict,
		pathsStripped: record.pathsStripped,
		hasLocalPaths: record.hasLocalPaths,
	};
}

async function listAllStored(store: AppStoreV1): Promise<StoredHealthReport[]> {
	const rows = await store.list(REPORT_PREFIX);
	const records: StoredHealthReport[] = [];
	for (const row of rows) {
		if (isStoredReport(row.value)) records.push(row.value);
	}
	return sortStoredNewestFirst(records);
}

function notFoundResult(id: string): CommandResult<never> {
	return failure({
		code: 'HEALTH_REPORT_NOT_FOUND',
		message: `Health report '${id}' was not found in this scope.`,
		suggestion: 'Call health-report-list to see stored report ids in this scope.',
	});
}

async function allocateReportId(
	store: AppStoreV1,
	random: () => number
): Promise<string | undefined> {
	for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
		const candidate = generateReportId(random);
		if ((await store.get(reportKey(candidate))) === undefined) {
			return candidate;
		}
	}
	return undefined;
}

async function handleImport(
	input: ImportReportInput,
	context: AppCallContextV1
): Promise<CommandResult<ImportReportResult>> {
	const store = requireStore(context);
	if (!('get' in store)) return store;
	if (!context.now) {
		return failure({
			code: 'APP_GRANT_MISSING',
			message: 'The `clock` grant is required to timestamp imported Health reports.',
			suggestion: 'Grant `clock` to the Health app in the deployment configuration.',
		});
	}
	if (input.id === undefined && input.importedAt !== undefined) {
		return failure({
			code: 'VALIDATION_ERROR',
			message: 'An import time (`importedAt`) was given without the `id` of a removed report.',
			suggestion:
				'Leave out `importedAt` to import a new report; it is only used with `id` to restore a removed report.',
		});
	}
	if (input.id === undefined && !context.random) {
		return failure({
			code: 'APP_GRANT_MISSING',
			message: 'The `random` grant is required to assign Health report ids.',
			suggestion: 'Grant `random` to the Health app in the deployment configuration.',
		});
	}

	if (input.id !== undefined) {
		if (!REPORT_ID_PATTERN.test(input.id)) {
			return failure({
				code: 'VALIDATION_ERROR',
				message: `Health report id '${input.id}' does not match expected format hr_<12 lowercase alphanumeric characters>.`,
				suggestion:
					'Leave out `id` to import a new report; `id` is only used to restore a removed report.',
			});
		}
		if ((await store.get(reportKey(input.id))) !== undefined) {
			return failure({
				code: 'HEALTH_REPORT_EXISTS',
				message: `Health report '${input.id}' already exists in this scope.`,
				suggestion:
					'Leave out `id` to import a new report; `id` only names a removed report to undo its removal.',
			});
		}
	}

	const hasPayload = typeof input.payload === 'string';
	const hasReport = input.report !== undefined;
	if (hasPayload === hasReport) {
		return failure({
			code: 'VALIDATION_ERROR',
			message: 'Provide exactly one of `payload` (JSON string) or `report` (JSON object).',
			suggestion:
				'Pass either `payload` containing Health report-1.3 JSON text or `report` as a parsed report-1.3 object.',
		});
	}

	const source = input.source?.trim() || 'health-report.json';
	const parsed = hasPayload
		? parseHealthReport(input.payload as string, source)
		: validateHealthReportData(input.report, source);

	if (!parsed.ok) {
		const detailText = parsed.details.length > 0 ? ` ${parsed.details.join(' ')}` : '';
		return failure({
			code: parsed.code,
			message: `${parsed.message}${detailText}`,
			suggestion: parsed.suggestion,
			details: {
				source: parsed.source,
				kind: parsed.kind,
				errors: parsed.details,
			},
		});
	}

	const stripPaths = input.stripPaths ?? true;
	const { report, pathsStripped, hasLocalPaths } = applyPathPrivacy(parsed.report, stripPaths);
	const id = input.id ?? (await allocateReportId(store, context.random as () => number));
	if (id === undefined) {
		return failure({
			code: 'HEALTH_REPORT_ID_UNAVAILABLE',
			message: `No free Health report id was found in ${ID_ATTEMPTS} tries.`,
			suggestion: 'Call health-report-import again to draw a new report id.',
		});
	}
	const importedAt = input.importedAt ?? context.now();
	const stored: StoredHealthReport = {
		id,
		source,
		importedAt,
		pathsStripped,
		hasLocalPaths,
		report,
	};

	await store.put(reportKey(id), stored);

	const derivedVerdict = deriveVerdict(report.outcomes);
	const verdict = expectedReportVerdict(derivedVerdict);
	return success({
		id,
		source,
		generated_at: report.generated_at,
		importedAt,
		targetCount: report.targets.length,
		outcomeCount: report.outcomes.length,
		measureCount: report.measures.length,
		verdict,
		derivedVerdict,
		pathsStripped,
		hasLocalPaths,
	});
}

async function handleList(
	input: ListReportsInput,
	context: AppCallContextV1
): Promise<CommandResult<ListReportsResult>> {
	const store = requireStore(context);
	if (!('get' in store)) return store;

	const records = await listAllStored(store);
	let summaries = records.map(toSummary);
	if (input?.verdict !== undefined) {
		summaries = summaries.filter((item) => item.verdict.status === input.verdict);
	}
	return success({
		reports: summaries,
		total: summaries.length,
	});
}

async function handleGet(
	input: GetReportInput,
	context: AppCallContextV1
): Promise<CommandResult<GetReportResult>> {
	const store = requireStore(context);
	if (!('get' in store)) return store;

	const record = await store.get<StoredHealthReport>(reportKey(input.id));
	if (!isStoredReport(record)) {
		return notFoundResult(input.id);
	}

	const verdict = deriveVerdict(record.report.outcomes);
	const reportVerdict = expectedReportVerdict(verdict);
	return success({
		id: record.id,
		source: record.source,
		importedAt: record.importedAt,
		pathsStripped: record.pathsStripped,
		hasLocalPaths: record.hasLocalPaths,
		report: record.report,
		verdict,
		reportVerdict,
	});
}

async function handleVerdictGet(
	input: GetVerdictInput,
	context: AppCallContextV1
): Promise<CommandResult<GetVerdictResult>> {
	const store = requireStore(context);
	if (!('get' in store)) return store;

	let record: StoredHealthReport | undefined;
	if (input?.id !== undefined) {
		const loaded = await store.get<StoredHealthReport>(reportKey(input.id));
		if (!isStoredReport(loaded)) {
			return notFoundResult(input.id);
		}
		record = loaded;
	} else {
		const all = await listAllStored(store);
		record = all[0];
		if (!record) {
			return failure({
				code: 'HEALTH_REPORT_NOT_FOUND',
				message: 'No Health reports are stored in this scope.',
				suggestion: 'Import a Health report first with health-report-import.',
			});
		}
	}

	const verdict = deriveVerdict(record.report.outcomes);
	const reportVerdict = expectedReportVerdict(verdict);
	const { failingOutcomes, warningOutcomes } = extractFailingAndWarningOutcomes(
		record.report.outcomes
	);
	const measuresSummary = summarizeMeasures(record.report.measures);
	return success({
		id: record.id,
		source: record.source,
		generated_at: record.report.generated_at,
		importedAt: record.importedAt,
		pathsStripped: record.pathsStripped,
		hasLocalPaths: record.hasLocalPaths,
		verdict,
		reportVerdict,
		summary: record.report.summary,
		failingOutcomes,
		warningOutcomes,
		measures: record.report.measures,
		measuresSummary,
	});
}

async function handleRemove(
	input: RemoveReportInput,
	context: AppCallContextV1
): Promise<CommandResult<RemoveReportResult>> {
	const store = requireStore(context);
	if (!('get' in store)) return store;

	const record = await store.get<StoredHealthReport>(reportKey(input.id));
	if (!isStoredReport(record)) {
		return notFoundResult(input.id);
	}
	await store.delete(reportKey(input.id));
	return success(
		{
			removed: true,
			id: record.id,
			source: record.source,
		},
		{
			undoCommand: 'health-report-import',
			undoArgs: {
				id: record.id,
				importedAt: record.importedAt,
				report: record.report,
				source: record.source,
				stripPaths: record.pathsStripped,
			},
		}
	);
}

export const handlers: Record<string, AppCommandHandlerV1<never>> = {
	'health-report-import': handleImport as AppCommandHandlerV1<never>,
	'health-report-list': handleList as AppCommandHandlerV1<never>,
	'health-report-get': handleGet as AppCommandHandlerV1<never>,
	'health-verdict-get': handleVerdictGet as AppCommandHandlerV1<never>,
	'health-report-remove': handleRemove as AppCommandHandlerV1<never>,
};
