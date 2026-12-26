/**
 * Formatting and saved-report mapping helpers for `test-sweep` items 3–5 (`lushly-dev/afd#5971`).
 * Report only: nothing blocks a pull request, moves a test, or deletes one.
 */
import {
	DEFAULT_PER_MERGE_BUDGET_MINUTES,
	DEFAULT_SLOW_NEW_TEST_SECONDS,
	MULTI_GROUP_SUGGESTION,
	SLOW_NEW_SUGGESTION,
	TEST_GROUPS,
} from './test-sweep-groups.mjs';

export function mapSavedWhenItRuns(raw) {
	if (!raw || typeof raw !== 'object') return null;
	return {
		configured: Boolean(raw.configured),
		status: raw.status ?? 'unknown',
		branchStatus: raw.branch_status ?? 'read',
		groups: Array.isArray(raw.groups) ? raw.groups : [...TEST_GROUPS],
		counts: {
			'every-merge': Number(raw.counts?.['every-merge'] ?? 0),
			daily: Number(raw.counts?.daily ?? 0),
			'before-release': Number(raw.counts?.['before-release'] ?? 0),
			ungrouped: Number(raw.counts?.ungrouped ?? 0),
			multipleGroups: Number(raw.counts?.multiple_groups ?? 0),
		},
		ungrouped: (raw.ungrouped ?? []).map((u) => ({
			file: u.file,
			area: u.area,
			secondsPerRun: u.seconds_per_run ?? null,
			suggestedGroup: u.suggested_group ?? 'every-merge',
			reason: u.reason ?? '',
		})),
		multipleGroups: (raw.multiple_groups ?? []).map((m) => ({
			file: m.file,
			area: m.area,
			groups: m.groups ?? [],
			suggestion: m.suggestion ?? MULTI_GROUP_SUGGESTION,
		})),
		slowNewTests: (raw.slow_new_tests ?? []).map((s) => ({
			file: s.file,
			area: s.area,
			secondsPerRun: s.seconds_per_run ?? null,
			thresholdSeconds: s.threshold_seconds ?? DEFAULT_SLOW_NEW_TEST_SECONDS,
			currentGroups: s.current_groups ?? [],
			defaultGroup: s.default_group ?? 'daily',
			suggestion: s.suggestion ?? SLOW_NEW_SUGGESTION,
		})),
		newFilesWithoutTiming: raw.new_files_without_timing ?? [],
		settings: {
			slowNewTestSeconds: raw.settings?.slow_new_test_seconds ?? DEFAULT_SLOW_NEW_TEST_SECONDS,
			source: raw.settings?.source ?? 'report',
		},
		warnings: [],
		note: raw.note ?? '',
		base: raw.base ?? null,
	};
}

export function mapSavedPerMergeBudget(raw) {
	if (!raw || typeof raw !== 'object') return null;
	return {
		status: raw.status ?? 'unknown',
		branchStatus: raw.branch_status ?? 'read',
		groupsConfigured: Boolean(raw.groups_configured),
		budgetMinutes: raw.budget_minutes ?? DEFAULT_PER_MERGE_BUDGET_MINUTES,
		totalMinutes: raw.total_minutes ?? null,
		baseTotalMinutes: raw.base_total_minutes ?? null,
		addedMinutes: raw.added_minutes ?? null,
		overBudget: raw.over_budget ?? null,
		pushedOverBudget: raw.pushed_over_budget ?? null,
		perMergeFiles: Number(raw.per_merge_files ?? 0),
		measuredFiles: Number(raw.measured_files ?? 0),
		unknownFiles: Number(raw.unknown_files ?? 0),
		topAdders: (raw.top_adders ?? []).map((a) => ({
			file: a.file,
			area: a.area,
			change: a.change ?? 'unchanged',
			addedSeconds: a.added_seconds ?? null,
			currentSeconds: a.current_seconds ?? null,
			baselineSeconds: a.baseline_seconds ?? null,
			timingStatus: a.timing_status ?? 'unknown',
		})),
		base: raw.base ?? null,
		settingsSource: raw.settings_source ?? 'report',
		message: raw.message ?? '',
	};
}

export function formatItems3To5Sections(report, top = 10) {
	const lines = [];
	const editOnly = report.onlyFailsWhenEdited ?? [];
	const editStatus = report.outcomes?.onlyFailsWhenEditedStatus ?? 'unknown';
	lines.push('', 'Only fails when edited (fixed by changing the test, never source):');
	if (editStatus !== 'evaluated') {
		lines.push('  unknown: no failure or run records available');
	} else if (editOnly.length === 0) {
		lines.push('  none');
	} else {
		for (const item of editOnly.slice(0, top)) {
			lines.push(
				`  ${String(item.testsChangedFailures).padStart(3)} edit-only fail(s)  ${item.path}`,
				`      suggestion: ${item.suggestion}`
			);
		}
	}
	lines.push(...formatPrCheckLines(report, top));
	return lines;
}

export function formatPrCheckLines(report, top = 10) {
	const lines = [];
	const wir = report.whenItRuns;
	if (wir) {
		lines.push(
			'',
			`When-it-runs check (${wir.status}; every-merge ${wir.counts['every-merge']}, daily ${wir.counts.daily}, before-release ${wir.counts['before-release']}, ungrouped ${wir.counts.ungrouped}, multiple ${wir.counts.multipleGroups}):`,
			`  ${wir.note}`
		);
		for (const w of wir.warnings ?? []) {
			lines.push(`  warning: ${w}`);
		}
		for (const u of wir.ungrouped.slice(0, top)) {
			lines.push(`  ungrouped: ${u.file} (suggested: ${u.suggestedGroup})`);
		}
		for (const m of wir.multipleGroups.slice(0, top)) {
			lines.push(`  multiple groups (${m.groups.join(', ')}): ${m.file}`);
		}
		for (const s of wir.slowNewTests.slice(0, top)) {
			lines.push(
				`  slow new (${s.secondsPerRun}s/run >= ${s.thresholdSeconds}s, defaults to daily): ${s.file}`
			);
		}
	}
	const budget = report.perMergeBudget;
	if (budget) {
		lines.push('', `Per-merge time budget (${budget.status}; limit ${budget.budgetMinutes} min):`);
		lines.push(`  ${budget.message}`);
		if (budget.overBudget && budget.topAdders.length > 0) {
			for (const a of budget.topAdders.slice(0, top)) {
				const delta =
					a.addedSeconds !== null
						? `${a.addedSeconds >= 0 ? '+' : ''}${a.addedSeconds}s`
						: 'unknown';
				lines.push(`  ${delta.padStart(9)}  [${a.change}]  ${a.file}`);
			}
		}
	}
	lines.push('  note: Report only; nothing blocks a pull request, moves a test, or deletes one.');
	return lines;
}
