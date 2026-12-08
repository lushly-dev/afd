export interface CeilingAmendment {
	row: string;
	from: number | null;
	to: number | null;
	measured: number | null;
	reason: string;
	amendment: string;
	approvedBy: 'coordinator' | 'owner';
	approval: string;
	approvedOn: string;
	/**
	 * Planned headroom, granted by an owner decision in `HEADROOM_DECISIONS` that `approval` and `approvedOn` name: a
	 * size row within 1% of `from`, to at most its measurement plus 2% rounded up to 10 bytes, held to the build's own
	 * measurement, one such entry per row in the ledger.
	 */
	headroom?: true;
}
export interface CeilingSource {
	file: string;
	name: string;
}
export interface CheckResult {
	state: 'inert' | 'within' | 'checked';
	notes: string[];
	failures: string[];
}
export const REPO_ROOT: string;
export const DECISIONS: string;
export const SOURCES: readonly CeilingSource[];
export function parseCeilings(
	source: string,
	name: string
): { rows: Record<string, number> } | { error: string };
export function ceilingChanges(
	base: Record<string, number>,
	head: Record<string, number>
): Array<{ row: string; from: number | null; to: number | null }>;
export function decisionRow(decisions: string, id: string): string | null;
export function checkEndDate(endsOn: string | null, decisions: string): string[];
export function checkAmendment(
	entry: unknown,
	context: {
		readRepoFile(path: string): string | null;
		decisions: string;
		today: string;
		headroomDecisions?: readonly HeadroomDecision[];
	}
): string[];
export function checkCeilingRaises(options: {
	endsOn: string | null;
	amendments: readonly unknown[];
	today: string;
	decisions: string;
	readRepoFile(path: string): string | null;
	readHead(file: string): string | null;
	readBase(file: string): string | null;
	sources?: readonly CeilingSource[];
	/** What `budget` measured, by row; a planned headroom raise fails without it. */
	measurements?: Record<string, number>;
	headroomDecisions?: readonly HeadroomDecision[];
}): CheckResult;
export function resolveBase(options?: {
	argv?: string[];
	env?: Record<string, string | undefined>;
	cwd?: string;
}): { sha: string | null; reason: string | null };
export function runCeilingRaiseCheck(options?: {
	argv?: string[];
	env?: Record<string, string | undefined>;
	cwd?: string;
	endsOn?: string | null;
	amendments?: readonly unknown[];
	today?: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
	measurements?: Record<string, number>;
}): number;
export const AMENDMENTS_FILE: string;
/** An owner decision that grants planned headroom, once, to the rows it names (#4669). */
export interface HeadroomDecision {
	approval: string;
	approvedOn: string;
	rows: readonly string[];
}
export const HEADROOM_SOURCE: string;
export const HEADROOM_DECISIONS: readonly HeadroomDecision[];
export function headroomBound(measured: number): number;
export function checkHeadroomMeasured(
	what: string,
	step: CeilingAmendment,
	source: string | undefined,
	measurements: Record<string, number> | undefined
): string[];
/** Whether a ledger entry is a plain object whose own fields are all primitive data properties (#4669). */
export function plainEntry(entry: unknown): boolean;
/** The longest the base's ledger module may take to load before the check fails. */
export const LEDGER_LOAD_TIMEOUT_MS: number;
/** `CEILING_AMENDMENTS` of a ledger's text, loaded as a module in a child process, as the base holds it (#4669). */
export function loadLedger(
	source: string,
	options?: { timeoutMs?: number }
): { amendments: Array<Record<string, unknown>> } | { error: string };
export function parseEndDate(source: string): { endsOn: string | null } | { error: string };
export function checkEndDateChange(
	baseEndsOn: string | null,
	endsOn: string | null,
	decisions: string
): string[];
export function headingAnchor(heading: string): string;
export function sectionText(markdown: string, anchor: string): string | null;
export function coveringEntries(
	amendments: readonly unknown[],
	change: { row: string; from: number | null; to: number | null }
): CeilingAmendment[] | null;
