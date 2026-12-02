/**
 * @fileoverview Approval health formatting and rendering for `loam-autonomy-section` (phase 5 specification, 6.3).
 * Loaded lazily when the Autonomy section reads `approval-health-get`, keeping the initial `settings` chunk under its
 * ceiling while rendering counters, rates, and high-approval flags beside each autonomy row and in the summary.
 */

import { type AutonomyRow, rowWords } from './autonomy-words.js';

/** 6.3's counters, as `approval-health-get` gives them per row and in `totals`. */
export interface ApprovalHealthCounters {
	acted: number;
	asked: number;
	confirmed: number;
	declined: number;
	expired: number;
	withdrawn?: number;
	suggested: number;
	ranSuggestion?: number;
}

export interface ApprovalHealthRow extends ApprovalHealthCounters {
	instance: string;
	command: string;
	reason: string;
}

export interface ApprovalHealthFlag {
	code?: string;
	instance: string;
	command: string;
	message: string;
}

/** `approval-health-get`'s answer, as the section reads it (phase 5 specification, 6.3). */
export interface ApprovalHealthRead {
	totals?: ApprovalHealthCounters;
	askRate?: number | null;
	confirmRate?: number | null;
	declineRate?: number | null;
	rows: ApprovalHealthRow[];
	flags: ApprovalHealthFlag[];
}

export interface RowHealthSlot {
	level: 'workspace' | 'project';
	row: Pick<AutonomyRow, 'instance' | 'command'>;
	slot: HTMLElement;
}

interface HealthAnswer {
	success: boolean;
	data?: ApprovalHealthRead;
}

const HEALTH_STYLES = `
	.row-health {
		flex: 1 1 100%;
		display: grid;
		gap: var(--violet-space-stack-tight);
	}
	.row-health[hidden] {
		display: none;
	}
	.flag {
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-state-warning-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
`;

let healthSheet: CSSStyleSheet | undefined;

/** Attach {@link HEALTH_STYLES} once per shadow root via `adoptedStyleSheets` (`style-src 'self'`). */
function adoptHealthStyles(root: ShadowRoot | null | undefined): void {
	if (!root || typeof CSSStyleSheet === 'undefined') return;
	if (!healthSheet) {
		healthSheet = new CSSStyleSheet();
		healthSheet.replaceSync(HEALTH_STYLES);
	}
	if (!root.adoptedStyleSheets.includes(healthSheet)) {
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, healthSheet];
	}
}

const pct = (rate: number | null | undefined, base: string): string =>
	rate == null ? '' : ` (${Math.round(rate * 100)}% of ${base})`;

/** Approval health counters and rates in plain words (phase 5 specification, 6.3). */
export function healthMetricsWords(
	counters: ApprovalHealthCounters,
	rates?: Pick<ApprovalHealthRead, 'askRate' | 'confirmRate' | 'declineRate'>
): string {
	const totalCalls = counters.acted + counters.asked;
	const askRate =
		rates?.askRate !== undefined
			? rates.askRate
			: totalCalls === 0
				? null
				: counters.asked / totalCalls;
	const confirmRate =
		rates?.confirmRate !== undefined
			? rates.confirmRate
			: counters.asked === 0
				? null
				: counters.confirmed / counters.asked;
	const declineRate =
		rates?.declineRate !== undefined
			? rates.declineRate
			: counters.asked === 0
				? null
				: counters.declined / counters.asked;
	const parts = [
		`ran without asking ${counters.acted}`,
		`asked ${counters.asked}${pct(askRate, 'calls')}`,
		`approved ${counters.confirmed}${pct(confirmRate, 'asks')}`,
		`declined ${counters.declined}${pct(declineRate, 'asks')}`,
		`expired ${counters.expired}`,
	];
	if (counters.withdrawn) parts.push(`withdrawn ${counters.withdrawn}`);
	parts.push(
		`suggested ${counters.suggested}${counters.ranSuggestion ? ` (ran ${counters.ranSuggestion})` : ''}`
	);
	return parts.join(', ');
}

/**
 * Approval health metrics and policy flags covering one autonomy row (6.3), or `null` when unused.
 * For app-level rows (`instance` without `command`), commands in `coveredCommands` are omitted from
 * `flags` so a command that already has its own row at the same level does not show the warning twice.
 */
export function rowHealthFor(
	row: Pick<AutonomyRow, 'instance' | 'command'>,
	health: ApprovalHealthRead,
	coveredCommands?: ReadonlySet<string>
): { metrics: string; flags: string[] } | null {
	const matched = health.rows.filter(
		(each) =>
			(row.instance === undefined || each.instance === row.instance) &&
			(row.command === undefined || each.command === row.command)
	);
	if (matched.length === 0) return null;
	const sum: Required<ApprovalHealthCounters> = {
		acted: 0,
		asked: 0,
		confirmed: 0,
		declined: 0,
		expired: 0,
		withdrawn: 0,
		suggested: 0,
		ranSuggestion: 0,
	};
	for (const each of matched) {
		sum.acted += each.acted;
		sum.asked += each.asked;
		sum.confirmed += each.confirmed;
		sum.declined += each.declined;
		sum.expired += each.expired;
		sum.withdrawn += each.withdrawn ?? 0;
		sum.suggested += each.suggested;
		sum.ranSuggestion += each.ranSuggestion ?? 0;
	}
	const flags =
		row.instance === undefined
			? []
			: row.command !== undefined
				? health.flags
						.filter((flag) => flag.instance === row.instance && flag.command === row.command)
						.map((flag) => flag.message)
				: health.flags
						.filter((flag) => flag.instance === row.instance && !coveredCommands?.has(flag.command))
						.map((flag) => `${flag.command}: ${flag.message}`);
	return {
		metrics: healthMetricsWords(sum, row.instance === undefined ? health : undefined),
		flags,
	};
}

/** Populate per-row approval health slots and the scope summary section (6.3). */
export function renderApprovalHealth(options: {
	root?: ShadowRoot | null;
	rowSlots: ReadonlyArray<RowHealthSlot>;
	summary: HTMLElement;
	workspaceRead: HealthAnswer;
	projectRead?: HealthAnswer;
	titleOf: (instance: string) => string;
	el: (
		tag: string,
		attrs?: Record<string, string>,
		...children: Array<Node | string>
	) => HTMLElement;
}): void {
	const { el, root } = options;
	adoptHealthStyles(root);
	const workspaceData = options.workspaceRead.success ? options.workspaceRead.data : undefined;
	const projectData = options.projectRead?.success ? options.projectRead.data : undefined;
	const coveredByLevel = new Map<string, Set<string>>();
	for (const { level, row } of options.rowSlots) {
		if (row.instance !== undefined && row.command !== undefined) {
			const key = `${level}\0${row.instance}`;
			let set = coveredByLevel.get(key);
			if (!set) {
				set = new Set();
				coveredByLevel.set(key, set);
			}
			set.add(row.command);
		}
	}
	const labelWorkspaceScope = options.projectRead !== undefined;
	for (const { level, row, slot } of options.rowSlots) {
		const data = level === 'project' ? projectData : workspaceData;
		const covered =
			row.instance !== undefined && row.command === undefined
				? coveredByLevel.get(`${level}\0${row.instance}`)
				: undefined;
		const summary = data ? rowHealthFor(row, data, covered) : null;
		if (summary) {
			slot.hidden = false;
			const metrics =
				level === 'workspace' && labelWorkspaceScope
					? `All projects: ${summary.metrics}`
					: summary.metrics;
			slot.replaceChildren(
				el('p', { class: 'note' }, metrics),
				...summary.flags.map((message) => el('p', { class: 'flag', role: 'note' }, message))
			);
		} else {
			slot.hidden = true;
			slot.replaceChildren();
		}
	}
	const activeRead = options.projectRead ?? options.workspaceRead;
	const heading = el('h3', {}, 'How often agents asked');
	if (!activeRead.success || !activeRead.data) {
		options.summary.replaceChildren(heading, el('p', { class: 'note' }, 'It could not be read.'));
		return;
	}
	const { rows, flags, totals } = activeRead.data;
	const lines = rows.map((row) => {
		const flag =
			row.reason === 'policy'
				? flags.find((each) => each.instance === row.instance && each.command === row.command)
				: undefined;
		return el(
			'li',
			{},
			`${rowWords({ instance: row.instance, command: row.command }, options.titleOf)}${
				row.reason === 'policy' ? '' : ` (asked for ${row.reason})`
			}: ${healthMetricsWords(row)}`,
			...(flag ? [el('p', { class: 'flag', role: 'note' }, flag.message)] : [])
		);
	});
	options.summary.replaceChildren(
		heading,
		...(lines.length === 0
			? [el('p', { class: 'note' }, 'No agent has called a command in the last 90 days.')]
			: [
					...(totals
						? [
								el(
									'p',
									{ class: 'note' },
									`Overall: ${healthMetricsWords(totals, activeRead.data)}`
								),
							]
						: []),
					el('ul', { class: 'health' }, ...lines),
				])
	);
}
