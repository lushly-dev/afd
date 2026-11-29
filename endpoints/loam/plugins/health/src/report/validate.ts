/**
 * @fileoverview Turn untrusted JSON text or objects into a validated Health report-1.3 or an
 * actionable failure, separating verdict mismatches (`verdict-mismatch` -> `HEALTH_VERDICT_MISMATCH`)
 * from schema and structural validation errors (`VALIDATION_ERROR`).
 */
import { SUPPORTED_SCHEMA_VERSION, validateReportSchema } from './schema.js';
import { type HealthReport, STATUSES, type Status } from './types.js';
import { deriveVerdict, expectedReportVerdict } from './verdict.js';

/** Health reports are small; anything larger is almost certainly the wrong file. */
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;
const MAX_DETAILS = 8;
const MAX_WALK_DEPTH = 64;
const TEXT_ENCODER = new TextEncoder();

export const REDACTED_PATH = '<redacted>';

export type FailureKind =
	| 'too-large'
	| 'not-json'
	| 'not-a-report'
	| 'unsupported-version'
	| 'schema-mismatch'
	| 'verdict-mismatch'
	| 'inconsistent';

export interface ParseFailure {
	ok: false;
	source: string;
	kind: FailureKind;
	code: 'VALIDATION_ERROR' | 'HEALTH_VERDICT_MISMATCH';
	title: string;
	message: string;
	suggestion: string;
	details: string[];
}

export interface ParsedReport {
	ok: true;
	source: string;
	report: HealthReport;
}

export type ParseResult = ParsedReport | ParseFailure;

export { SUPPORTED_SCHEMA_VERSION };

const AUDIT_COMMAND = 'python -m lushly_health audit --output-dir <directory>';

function makeFailure(
	source: string,
	kind: FailureKind,
	details: string[] = [],
	found?: string
): ParseFailure {
	const rerun = `Regenerate the report with \`${AUDIT_COMMAND}\` and import it again.`;
	switch (kind) {
		case 'too-large':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Report is too large',
				message: `${source} exceeds the ${MAX_REPORT_BYTES / 1024 / 1024} MB limit and was rejected.`,
				suggestion:
					'Select a Health report-1.3 JSON file under 10 MB (commands sent through the Loam kernel are additionally capped by the kernel inputBytes limit, ~256 KiB JSON).',
				details: details.slice(0, MAX_DETAILS),
			};
		case 'not-json':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Not valid JSON',
				message: `${source} is not valid JSON.`,
				suggestion: `Check that the JSON payload is complete, or regenerate it with \`${AUDIT_COMMAND}\`.`,
				details: details.slice(0, MAX_DETAILS),
			};
		case 'not-a-report':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Not a Health report',
				message: `${source} is not a Health report: it has no schema_version field.`,
				suggestion: `Pass a report-1.3 JSON payload written by \`${AUDIT_COMMAND}\`.`,
				details: details.slice(0, MAX_DETAILS),
			};
		case 'unsupported-version':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Unsupported report version',
				message: `${source} declares schema ${found ?? 'with an unknown version'}, but this app only supports schema ${SUPPORTED_SCHEMA_VERSION}.`,
				suggestion: `Generate the report with a Health version that writes schema ${SUPPORTED_SCHEMA_VERSION}.`,
				details: details.slice(0, MAX_DETAILS),
			};
		case 'schema-mismatch':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Report does not match report-1.3 schema',
				message: `${source} declares schema ${SUPPORTED_SCHEMA_VERSION} but failed schema validation.`,
				suggestion: rerun,
				details: details.slice(0, MAX_DETAILS),
			};
		case 'verdict-mismatch':
			return {
				ok: false,
				source,
				kind,
				code: 'HEALTH_VERDICT_MISMATCH',
				title: 'Report verdict disagrees with outcomes',
				message: `${source} declares a verdict that does not match the recomputed verdict from its outcomes.`,
				suggestion: `Do not edit report verdict fields manually. ${rerun}`,
				details: details.slice(0, MAX_DETAILS),
			};
		case 'inconsistent':
			return {
				ok: false,
				source,
				kind,
				code: 'VALIDATION_ERROR',
				title: 'Report contents are internally inconsistent',
				message: `${source} matches the schema, but its targets, policy, measures, or summary counts disagree.`,
				suggestion: rerun,
				details: details.slice(0, MAX_DETAILS),
			};
	}
}

/** Verdict mismatch check separated so tampered verdicts always map to `HEALTH_VERDICT_MISMATCH`. */
function verdictMismatchDetails(report: HealthReport): string[] {
	const expected = expectedReportVerdict(deriveVerdict(report.outcomes));
	const details: string[] = [];
	for (const key of ['status', 'required_count', 'blocking_count'] as const) {
		if (report.verdict[key] !== expected[key]) {
			details.push(
				`verdict.${key} is ${report.verdict[key]}, but the outcomes give ${expected[key]}.`
			);
		}
	}
	return details;
}

/** Non-verdict cross-field contradictions the JSON Schema alone cannot express. */
function structuralConsistencyDetails(report: HealthReport): string[] {
	const details: string[] = [];
	const targets = new Set<string>();
	for (const target of report.targets) {
		if (targets.has(target.id)) details.push(`Target ${target.id} is listed more than once.`);
		targets.add(target.id);
	}
	const checks = new Set(report.policy.check_ids);
	const disabled = new Set(report.policy.disabled);
	const counts = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<
		Status,
		number
	>;
	report.outcomes.forEach((outcome, index) => {
		counts[outcome.status]++;
		if (!targets.has(outcome.target))
			details.push(`outcomes[${index}] names target ${outcome.target}, which isn't in targets.`);
		if (!checks.has(outcome.check_id))
			details.push(
				`outcomes[${index}] names check ${outcome.check_id}, which isn't in policy.check_ids.`
			);
		if ((outcome.status === 'disabled') !== disabled.has(outcome.check_id))
			details.push(
				outcome.status === 'disabled'
					? `outcomes[${index}] is disabled, but policy.disabled doesn't list ${outcome.check_id}.`
					: `outcomes[${index}] is ${outcome.status}, but policy.disabled lists ${outcome.check_id}.`
			);
	});
	const seenMeasures = new Set<string>();
	report.measures.forEach((measure, index) => {
		if (measure.target !== undefined && !targets.has(measure.target))
			details.push(`measures[${index}] names target ${measure.target}, which isn't in targets.`);
		const identity = `${measure.key}\0${measure.target ?? ''}`;
		if (seenMeasures.has(identity))
			details.push(
				measure.target !== undefined
					? `Measure ${measure.key} for target ${measure.target} is listed more than once.`
					: `Measure ${measure.key} is listed more than once.`
			);
		seenMeasures.add(identity);
	});
	for (const status of STATUSES) {
		if (report.summary[status] !== counts[status]) {
			details.push(
				`summary.${status} is ${report.summary[status]}, but ${counts[status]} outcomes have status ${status}.`
			);
		}
	}
	return details;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Estimates the UTF-8 JSON byte length of an already-parsed value without allocating a full
 * serialized string, stopping as soon as the byte budget or nesting depth is exceeded.
 */
function exceedsSerializedByteLimit(value: unknown, limit: number): boolean {
	let bytes = 0;
	const active = new WeakSet<object>();

	const addBytes = (delta: number): boolean => {
		bytes += delta;
		return bytes > limit;
	};

	const addStringBytes = (text: string): boolean => {
		// Fast O(1) lower-bound reject: every UTF-16 code unit encodes to at least 1 UTF-8 byte.
		if (text.length + 2 > limit - bytes) return true;
		return addBytes(2 + TEXT_ENCODER.encode(text).byteLength);
	};

	const walk = (node: unknown, depth: number): boolean => {
		if (depth > MAX_WALK_DEPTH) return true;
		if (node === null || node === undefined) return addBytes(4);
		switch (typeof node) {
			case 'boolean':
				return addBytes(node ? 4 : 5);
			case 'number':
				return addBytes(Number.isFinite(node) ? String(node).length : 4);
			case 'string':
				return addStringBytes(node);
			case 'object': {
				if (active.has(node)) return true;
				active.add(node);
				try {
					if (Array.isArray(node)) {
						if (addBytes(2)) return true;
						for (let index = 0; index < node.length; index++) {
							if (index > 0 && addBytes(1)) return true;
							if (walk(node[index], depth + 1)) return true;
						}
						return false;
					}
					if (addBytes(2)) return true;
					const keys = Object.keys(node as Record<string, unknown>);
					for (let index = 0; index < keys.length; index++) {
						const key = keys[index] as string;
						if (index > 0 && addBytes(1)) return true;
						if (addStringBytes(key)) return true;
						if (addBytes(1)) return true;
						if (walk((node as Record<string, unknown>)[key], depth + 1)) return true;
					}
					return false;
				} finally {
					active.delete(node);
				}
			}
			default:
				return addBytes(4);
		}
	};

	return walk(value, 0);
}

/** Validates an already-parsed unknown value against `report-1.3.json` and recomputed verdict rules. */
export function validateHealthReportData(
	data: unknown,
	source: string,
	options?: { sizeChecked?: boolean }
): ParseResult {
	if (!options?.sizeChecked && exceedsSerializedByteLimit(data, MAX_REPORT_BYTES)) {
		return makeFailure(source, 'too-large');
	}
	if (!isObject(data) || !Object.hasOwn(data, 'schema_version')) {
		return makeFailure(source, 'not-a-report');
	}
	const version = data.schema_version;
	if (version !== SUPPORTED_SCHEMA_VERSION) {
		return makeFailure(
			source,
			'unsupported-version',
			[],
			typeof version === 'string' ? version : undefined
		);
	}
	const schemaResult = validateReportSchema(data);
	if (!schemaResult.ok) {
		return makeFailure(
			source,
			'schema-mismatch',
			schemaResult.errors.map((error) => error.message)
		);
	}
	const report = data as unknown as HealthReport;
	const verdictProblems = verdictMismatchDetails(report);
	if (verdictProblems.length > 0) {
		return makeFailure(source, 'verdict-mismatch', verdictProblems);
	}
	const structuralProblems = structuralConsistencyDetails(report);
	if (structuralProblems.length > 0) {
		return makeFailure(source, 'inconsistent', structuralProblems);
	}
	return { ok: true, source, report };
}

/** Parses and validates a raw JSON string into a verified Health report-1.3. */
export function parseHealthReport(text: string, source: string): ParseResult {
	if (text.length > MAX_REPORT_BYTES || TEXT_ENCODER.encode(text).byteLength > MAX_REPORT_BYTES) {
		return makeFailure(source, 'too-large');
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return makeFailure(source, 'not-json', [
			error instanceof Error ? error.message : String(error),
		]);
	}
	return validateHealthReportData(data, source, { sizeChecked: true });
}

/**
 * Applies the import privacy toggle to target paths.
 * When `stripPaths` is true, caller-local `path` becomes `<redacted>` and `repository_root` is omitted.
 * When `stripPaths` is false, local paths are kept and `hasLocalPaths` flags whether any target carries them.
 */
export function applyPathPrivacy(
	report: HealthReport,
	stripPaths: boolean
): { report: HealthReport; pathsStripped: boolean; hasLocalPaths: boolean } {
	const cloned = structuredClone(report);
	if (stripPaths) {
		cloned.targets = cloned.targets.map((target) => {
			const sanitized = {
				id: target.id,
				path: REDACTED_PATH,
				language: target.language,
			};
			return sanitized;
		});
		return { report: cloned, pathsStripped: true, hasLocalPaths: false };
	}
	const hasLocalPaths = cloned.targets.some(
		(target) =>
			(target.path.length > 0 && target.path !== REDACTED_PATH) ||
			target.repository_root !== undefined
	);
	return { report: cloned, pathsStripped: false, hasLocalPaths };
}
