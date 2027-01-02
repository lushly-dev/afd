/**
 * @fileoverview `health-dashboard-main`: native Loam main surface for Health report-1.3 audit reports.
 * Dispatches every mutation and read through the app's AFD commands (`health-report-*`,
 * `health-verdict-get`) and renders strictly via FAST bindings (zero `innerHTML`).
 */
import { FASTElement, html, observable, repeat, when } from '@lushly-dev/fast-element';
import type { AppContextV1, LoamSurfaceElementV1 } from '@lushly-dev/loam-sdk';
import type {
	GetReportResult,
	GetVerdictResult,
	ImportReportResult,
	ListReportsResult,
	RemoveReportResult,
} from '../handlers.js';
import {
	type HealthReportSummary,
	type Measure,
	type Outcome,
	type ReportTarget,
	type ReportVerdictStatus,
	STATUSES,
	type Status,
} from '../report/types.js';
import { MAX_REPORT_BYTES } from '../report/validate.js';
import {
	type BadgeAppearance,
	type BadgeColor,
	countStatuses,
	DEFAULT_QUERY,
	DIRECTION_LABEL,
	describeEvidence,
	describeRemediation,
	type EvidenceItem,
	formatGeneratedAt,
	type OutcomeQuery,
	plural,
	SEVERITY_LABEL,
	SORT_COLUMN,
	SORT_OPTIONS,
	type SortKey,
	STATUS_PRESENTATION,
	type StatusFilter,
	selectOutcomes,
} from '../report/view.js';
import { healthStyles } from './styles.js';

interface ValueTarget {
	value?: string;
	checked?: boolean;
}

interface SelectOption {
	value: string;
	label: string;
}

interface SummaryRow {
	status: Status;
	count: number;
}

function eventValue(event: Event): string {
	return String((event.target as ValueTarget | null)?.value ?? '');
}

function eventChecked(event: Event): boolean {
	return Boolean((event.target as ValueTarget | null)?.checked);
}

function verdictBadgeMeta(status: ReportVerdictStatus): {
	label: string;
	color: BadgeColor;
	appearance: BadgeAppearance;
} {
	switch (status) {
		case 'passed':
			return { label: 'Passing', color: 'success', appearance: 'filled' };
		case 'not_passed':
			return { label: 'Not passing', color: 'danger', appearance: 'filled' };
		case 'no_required_checks':
			return { label: 'No required checks', color: 'warning', appearance: 'outline' };
	}
}

const optionTemplate = html<SelectOption>`<violet-option value="${(x) => x.value}"
	>${(x) => x.label}</violet-option
>`;

const summaryItemTemplate = html<SummaryRow>`
	<li class="summary-item" data-status="${(x) => x.status}">
		<violet-badge
			color="${(x) => STATUS_PRESENTATION[x.status].color}"
			appearance="${(x) => STATUS_PRESENTATION[x.status].appearance}"
			>${(x) => STATUS_PRESENTATION[x.status].label}</violet-badge
		>
		<span class="summary-count">${(x) => x.count}</span>
	</li>
`;

const targetRowTemplate = html<ReportTarget>`
	<tr>
		<th scope="row"><code>${(x) => x.id}</code></th>
		<td>${(x) => x.language}</td>
		<td>
			<code>${(x) => x.path}</code>
			${when(
				(x) => Boolean(x.repository_root),
				html<ReportTarget>`<div class="meta">
					Repository: <code>${(x) => x.repository_root ?? ''}</code>
				</div>`
			)}
		</td>
	</tr>
`;

const evidenceItemTemplate = html<EvidenceItem>`
	<div class="evidence-item">
		<dt>${(x) => x.label}</dt>
		${repeat((x) => x.values, html<string>`<dd><code>${(x) => x}</code></dd>`)}
	</div>
`;

const outcomeRowTemplate = html<Outcome>`
	<tr data-status="${(x) => x.status}" data-target="${(x) => x.target}">
		<td>
			<violet-badge
				color="${(x) => STATUS_PRESENTATION[x.status].color}"
				appearance="${(x) => STATUS_PRESENTATION[x.status].appearance}"
				>${(x) => STATUS_PRESENTATION[x.status].label}</violet-badge
			>
		</td>
		<th scope="row"><code>${(x) => x.check_id}</code></th>
		<td>${(x) => x.target}</td>
		<td>${(x) => SEVERITY_LABEL[x.severity]}</td>
		<td>${(x) => x.message}</td>
		<td>
			${when(
				(x) => describeEvidence(x.evidence).length > 0,
				html<Outcome>`<dl class="evidence-list">
					${repeat((x) => describeEvidence(x.evidence), evidenceItemTemplate)}
				</dl>`
			)}
		</td>
		<td>${(x) => describeRemediation(x)}</td>
	</tr>
`;

const measureRowTemplate = html<Measure>`
	<tr>
		<th scope="row"><code>${(x) => x.key}</code></th>
		<td>${(x) => x.label}</td>
		<td class="mono">${(x) => `${x.value} ${x.unit}`}</td>
		<td>${(x) => DIRECTION_LABEL[x.direction]}</td>
		<td>${(x) => x.target ?? 'Repository'}</td>
		<td>${(x) => x.source ?? 'Unspecified'}</td>
	</tr>
`;

function pathBadgeMeta(item: Pick<HealthReportSummary, 'pathsStripped' | 'hasLocalPaths'>): {
	label: string;
	color: BadgeColor;
	appearance: BadgeAppearance;
} {
	if (item.pathsStripped) {
		return { label: 'Paths stripped', color: 'neutral', appearance: 'subtle' };
	}
	if (item.hasLocalPaths) {
		return { label: 'Local paths present', color: 'warning', appearance: 'outline' };
	}
	return { label: 'No local paths', color: 'neutral', appearance: 'subtle' };
}

const reportListItemTemplate = html<HealthReportSummary, HealthDashboardMain>`
	<li
		class="report-item"
		data-report-id="${(item) => item.id}"
		data-selected="${(item, c) => String(c.parent.selectedId === item.id)}"
		aria-current="${(item, c) => (c.parent.selectedId === item.id ? 'true' : null)}"
	>
		<div class="report-info">
			<div class="report-title-row">
				<span class="report-title">${(item) => item.source}</span>
				<violet-badge
					color="${(item) => verdictBadgeMeta(item.verdict.status).color}"
					appearance="${(item) => verdictBadgeMeta(item.verdict.status).appearance}"
					>${(item) => verdictBadgeMeta(item.verdict.status).label}</violet-badge
				>
				<violet-badge
					color="${(item) => pathBadgeMeta(item).color}"
					appearance="${(item) => pathBadgeMeta(item).appearance}"
					>${(item) => pathBadgeMeta(item).label}</violet-badge
				>
			</div>
			<p class="meta">
				${(item) => formatGeneratedAt(item.generated_at)} ·
				${(item) => plural(item.targetCount, 'target', 'targets')} ·
				${(item) => `${item.verdict.required_count} required`} ·
				${(item) => `${item.verdict.blocking_count} blocking`} ·
				${(item) => plural(item.measureCount, 'measure', 'measures')}
			</p>
		</div>
		<div class="actions-row">
			<violet-button
				class="inspect-report"
				appearance="secondary"
				:ariaLabel="${(item) => `Inspect ${item.source}`}"
				aria-pressed="${(item, c) => String(c.parent.selectedId === item.id)}"
				?disabled="${(_item, c) => c.parent.busy}"
				@click="${(item, c) => c.parent.inspectReport(item.id)}"
				>Inspect</violet-button
			>
			<violet-button
				class="remove-report"
				appearance="danger"
				:ariaLabel="${(item) => `Remove ${item.source}`}"
				?disabled="${(_item, c) => c.parent.busy}"
				@click="${(item, c) => c.parent.removeReport(item.id)}"
				>Remove</violet-button
			>
		</div>
	</li>
`;

const template = html<HealthDashboardMain>`
	<header class="page-header">
		<h1>Health reports</h1>
		<p class="subtitle">
			Import and verify Health report-1.3 audit payloads with recomputed verdicts and local-path
			privacy controls.
		</p>
	</header>

	<p class="status-banner" role="status">${(x) => x.statusMessage}</p>
	<p class="error-banner" role="alert">${(x) => x.errorMessage}</p>

	<section class="section-card" aria-labelledby="import-heading">
		<div class="section-header">
			<h2 id="import-heading">Import report</h2>
			<violet-switch
				class="privacy-toggle"
				?checked="${(x) => x.stripPaths}"
				@change="${(x, c) => x.setStripPaths(eventChecked(c.event))}"
			>
				Strip local paths before storing
				<span slot="supporting">
					Replaces target paths with &lt;redacted&gt; and removes repository_root.
				</span>
			</violet-switch>
		</div>

		<div class="row">
			<violet-text-field
				class="source-input"
				label="Report label"
				supporting-text="Optional name shown in the stored reports list."
				:value="${(x) => x.sourceInput}"
				@input="${(x, c) => x.setSourceInput(eventValue(c.event))}"
			></violet-text-field>
			<violet-button
				class="pick-file"
				appearance="secondary"
				?disabled="${(x) => x.busy}"
				@click="${(x) => x.triggerFilePicker()}"
				>Choose JSON file</violet-button
			>
			<input
				class="file-input"
				type="file"
				accept=".json,application/json"
				tabindex="-1"
				aria-hidden="true"
				?disabled="${(x) => x.busy}"
				@change="${(x, c) => x.handleFilePicked(c.event)}"
			/>
		</div>

		<violet-text-area
			class="payload-input"
			label="Report JSON payload"
			supporting-text="Paste a report-1.3 JSON document or pick a JSON file above."
			rows="5"
			:value="${(x) => x.payloadInput}"
			@input="${(x, c) => x.setPayloadInput(eventValue(c.event))}"
		></violet-text-area>

		<div class="actions-row">
			<violet-button
				class="import-button"
				appearance="primary"
				?disabled="${(x) => x.busy || x.payloadInput.trim().length === 0}"
				@click="${(x) => x.importFromText()}"
				>Import report</violet-button
			>
			<violet-button
				class="refresh-button"
				appearance="secondary"
				?disabled="${(x) => x.busy}"
				@click="${(x) => x.refresh()}"
				>Refresh</violet-button
			>
		</div>
	</section>

	<section class="section-card" aria-labelledby="stored-heading">
		<div class="section-header">
			<h2 id="stored-heading">Stored reports</h2>
			<p class="meta">${(x) => plural(x.reports.length, 'report', 'reports')} in scope</p>
		</div>

		${when(
			(x) => x.reports.length === 0,
			html<HealthDashboardMain>`
				<violet-empty-state
					class="empty-reports"
					heading="No Health reports stored"
					message="Import a report-1.3 JSON file or paste a payload above to inspect its recomputed verdict."
				></violet-empty-state>
			`
		)}

		${when(
			(x) => x.reports.length > 0,
			html<HealthDashboardMain>`
				<ul class="report-list" aria-label="Stored Health reports">
					${repeat((x) => x.reports, reportListItemTemplate)}
				</ul>
			`
		)}
	</section>

	${when(
		(x) => x.selectedReport !== null && x.selectedVerdict !== null,
		html<HealthDashboardMain>`
			<section class="section-card" aria-labelledby="detail-heading">
				<div class="section-header">
					<div>
						<h2 id="detail-heading">${(x) => x.selectedReport?.source ?? 'Selected report'}</h2>
						<p class="meta">
							Health ${(x) => x.selectedReport?.report.generator.version ?? ''} · schema
							${(x) => x.selectedReport?.report.schema_version ?? ''} · generated
							${(x) =>
								x.selectedReport ? formatGeneratedAt(x.selectedReport.report.generated_at) : ''}
						</p>
					</div>
					<violet-button
						class="remove-selected"
						appearance="danger"
						?disabled="${(x) => x.busy}"
						@click="${(x) => {
							if (x.selectedId) void x.removeReport(x.selectedId);
						}}"
						>Remove report</violet-button
					>
				</div>

				<div
					class="verdict-card"
					data-state="${(x) => x.selectedVerdict?.verdict.state ?? 'no-required-checks'}"
				>
					<div class="verdict-heading">
						<violet-badge
							color="${(x) =>
								verdictBadgeMeta(x.selectedVerdict?.reportVerdict.status ?? 'no_required_checks')
									.color}"
							appearance="${(x) =>
								verdictBadgeMeta(x.selectedVerdict?.reportVerdict.status ?? 'no_required_checks')
									.appearance}"
							>${(x) => x.selectedVerdict?.verdict.label ?? ''}</violet-badge
						>
						<span>
							${(x) =>
								`${x.selectedVerdict?.reportVerdict.required_count ?? 0} required · ${x.selectedVerdict?.reportVerdict.blocking_count ?? 0} blocking`}
						</span>
					</div>
					<ul class="verdict-reasons">
						${repeat((x) => x.selectedVerdict?.verdict.reasons ?? [], html<string>`<li>${(r) => r}</li>`)}
					</ul>
				</div>

				<p
					class="privacy-note"
					data-local-paths="${(x) => String(Boolean(x.selectedReport?.hasLocalPaths))}"
				>
					${(x) =>
						x.selectedReport?.pathsStripped
							? 'Privacy: caller-local paths were redacted on import.'
							: x.selectedReport?.hasLocalPaths
								? 'Privacy warning: this stored report retains caller-local target paths.'
								: 'No caller-local paths recorded in this report.'}
				</p>

				<h3>Status summary</h3>
				<ul class="summary-grid" aria-label="Status counts">
					${repeat((x) => x.summaryRows, summaryItemTemplate)}
				</ul>

				<violet-divider></violet-divider>

				<h3>Targets</h3>
				${when(
					(x) => (x.selectedReport?.report.targets.length ?? 0) === 0,
					html<HealthDashboardMain>`<p class="meta">No targets listed in this report.</p>`
				)}
				${when(
					(x) => (x.selectedReport?.report.targets.length ?? 0) > 0,
					html<HealthDashboardMain>`
						<div class="table-wrap" role="region" tabindex="0" aria-label="Report targets">
							<table class="targets-table">
								<thead>
									<tr>
										<th scope="col">Target</th>
										<th scope="col">Language</th>
										<th scope="col">Path</th>
									</tr>
								</thead>
								<tbody>
									${repeat((x) => x.selectedReport?.report.targets ?? [], targetRowTemplate)}
								</tbody>
							</table>
						</div>
					`
				)}

				<violet-divider></violet-divider>

				<h3>Check outcomes</h3>
				${when(
					(x) => (x.selectedReport?.report.outcomes.length ?? 0) === 0,
					html<HealthDashboardMain>`<p class="meta">This report has no check outcomes.</p>`
				)}
				${when(
					(x) => (x.selectedReport?.report.outcomes.length ?? 0) > 0,
					html<HealthDashboardMain>`
						<div class="controls">
							<violet-select
								class="filter-status"
								label="Status"
								value="${(x) => x.query.status}"
								@change="${(x, c) => x.setStatusFilter(eventValue(c.event))}"
							>
								${repeat((x) => x.statusOptions, optionTemplate)}
							</violet-select>
							<violet-select
								class="filter-target"
								label="Target"
								value="${(x) => x.query.target}"
								@change="${(x, c) => x.setTargetFilter(eventValue(c.event))}"
							>
								${repeat((x) => x.targetOptions, optionTemplate)}
							</violet-select>
							<violet-select
								class="sort-outcomes"
								label="Sort by"
								value="${(x) => x.query.sort}"
								@change="${(x, c) => x.setSort(eventValue(c.event))}"
							>
								${repeat((x) => x.sortOptions, optionTemplate)}
							</violet-select>
						</div>

						<p class="meta" role="status">
							Showing ${(x) => x.filteredOutcomes.length} of
							${(x) =>
								plural(
									x.selectedReport?.report.outcomes.length ?? 0,
									'check outcome',
									'check outcomes'
								)}
						</p>

						${when(
							(x) => x.filteredOutcomes.length === 0,
							html<HealthDashboardMain>`
								<div class="no-match">
									<p>No check outcomes match the current filters.</p>
									<violet-button
										class="clear-filters"
										appearance="secondary"
										?disabled="${(x) => x.busy}"
										@click="${(x) => x.clearFilters()}"
										>Clear filters</violet-button
									>
								</div>
							`
						)}

						${when(
							(x) => x.filteredOutcomes.length > 0,
							html<HealthDashboardMain>`
								<div class="table-wrap" role="region" tabindex="0" aria-label="Check outcomes">
									<table class="outcomes-table">
										<thead>
											<tr>
												<th scope="col" aria-sort="${(x) => x.sortState('status')}">Status</th>
												<th scope="col" aria-sort="${(x) => x.sortState('check')}">Check</th>
												<th scope="col" aria-sort="${(x) => x.sortState('target')}">Target</th>
												<th scope="col" aria-sort="${(x) => x.sortState('severity')}">Severity</th>
												<th scope="col">Message</th>
												<th scope="col">Evidence</th>
												<th scope="col">Remediation</th>
											</tr>
										</thead>
										<tbody>
											${repeat((x) => x.filteredOutcomes, outcomeRowTemplate)}
										</tbody>
									</table>
								</div>
							`
						)}
					`
				)}

				${when(
					(x) => (x.selectedVerdict?.measures.length ?? 0) > 0,
					html<HealthDashboardMain>`
						<violet-divider></violet-divider>
						<h3>Measures (${(x) => x.selectedVerdict?.measuresSummary.count ?? 0})</h3>
						<div class="table-wrap" role="region" tabindex="0" aria-label="Report measures">
							<table class="measures-table">
								<thead>
									<tr>
										<th scope="col">Key</th>
										<th scope="col">Label</th>
										<th scope="col">Value</th>
										<th scope="col">Direction</th>
										<th scope="col">Target</th>
										<th scope="col">Source</th>
									</tr>
								</thead>
								<tbody>
									${repeat((x) => x.selectedVerdict?.measures ?? [], measureRowTemplate)}
								</tbody>
							</table>
						</div>
					`
				)}
			</section>
		`
	)}
`;

export class HealthDashboardMain extends FASTElement implements LoamSurfaceElementV1 {
	context?: AppContextV1;
	declare busy: boolean;
	declare stripPaths: boolean;
	declare sourceInput: string;
	declare payloadInput: string;
	declare statusMessage: string;
	declare errorMessage: string;
	declare reports: HealthReportSummary[];
	declare selectedId: string | null;
	declare selectedReport: GetReportResult | null;
	declare selectedVerdict: GetVerdictResult | null;
	declare query: OutcomeQuery;
	declare filteredOutcomes: Outcome[];
	declare summaryRows: SummaryRow[];
	declare statusOptions: SelectOption[];
	declare targetOptions: SelectOption[];
	readonly sortOptions: SelectOption[] = SORT_OPTIONS.map((item) => ({
		value: item.value,
		label: item.label,
	}));
	#busyDepth = 0;

	constructor() {
		super();
		this.busy = false;
		this.stripPaths = true;
		this.sourceInput = '';
		this.payloadInput = '';
		this.statusMessage = '';
		this.errorMessage = '';
		this.reports = [];
		this.selectedId = null;
		this.selectedReport = null;
		this.selectedVerdict = null;
		this.query = { ...DEFAULT_QUERY };
		this.filteredOutcomes = [];
		this.summaryRows = [];
		this.statusOptions = [{ value: 'all', label: 'All statuses' }];
		this.targetOptions = [{ value: 'all', label: 'All targets' }];
	}

	override connectedCallback(): void {
		super.connectedCallback();
		void this.refresh();
	}

	setStripPaths(value: boolean): void {
		this.stripPaths = value;
	}

	setSourceInput(value: string): void {
		this.sourceInput = value;
	}

	setPayloadInput(value: string): void {
		this.payloadInput = value;
	}

	triggerFilePicker(): void {
		if (this.busy) return;
		const input = this.shadowRoot?.querySelector<HTMLInputElement>('input.file-input');
		input?.click();
	}

	async handleFilePicked(event: Event): Promise<void> {
		const input = event.target as HTMLInputElement | null;
		const file = input?.files?.[0];
		if (!file) return;
		const source = this.sourceInput.trim() || file.name;
		if (input) input.value = '';
		if (this.busy) return;
		if (file.size > MAX_REPORT_BYTES) {
			this.#setError(
				`${source} exceeds the ${MAX_REPORT_BYTES / 1024 / 1024} MB limit and was rejected. Select a Health report-1.3 JSON file under 10 MB (commands sent through the Loam kernel are additionally capped by the kernel inputBytes limit, ~256 KiB JSON).`
			);
			return;
		}
		this.#beginBusy();
		this.errorMessage = '';
		this.statusMessage = '';
		try {
			let text: string;
			try {
				text = await file.text();
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				this.#setError(`Could not read ${source}: ${detail}`);
				return;
			}
			await this.#importPayload(text, source);
		} finally {
			this.#endBusy();
		}
	}

	async importFromText(): Promise<void> {
		if (this.busy) return;
		const payload = this.payloadInput.trim();
		if (!payload) return;
		await this.#importPayload(payload, this.sourceInput.trim() || 'pasted-report.json');
	}

	async importPayload(payload: string, source: string): Promise<void> {
		if (this.busy) return;
		await this.#importPayload(payload, source);
	}

	async #importPayload(payload: string, source: string): Promise<void> {
		const client = this.context?.client;
		if (!client) return;
		this.#beginBusy();
		this.errorMessage = '';
		this.statusMessage = '';
		try {
			const result = await client.call<ImportReportResult>('health-report-import', {
				payload,
				source,
				stripPaths: this.stripPaths,
			});
			if (!result.success || !result.data) {
				const suggestion = result.error?.suggestion ? ` ${result.error.suggestion}` : '';
				this.#setError(`${result.error?.message ?? 'Could not import report.'}${suggestion}`);
				return;
			}
			this.payloadInput = '';
			this.sourceInput = '';
			this.statusMessage = `Imported ${result.data.source} (${verdictBadgeMeta(result.data.verdict.status).label}).`;
			await this.#refresh(result.data.id, { preserveStatus: true });
		} finally {
			this.#endBusy();
		}
	}

	async refresh(preferredId?: string): Promise<void> {
		if (this.busy) return;
		await this.#refresh(preferredId, { preserveStatus: false });
	}

	async #refresh(preferredId?: string, options?: { preserveStatus?: boolean }): Promise<void> {
		const client = this.context?.client;
		if (!client) return;
		this.#beginBusy();
		this.errorMessage = '';
		if (!options?.preserveStatus) {
			this.statusMessage = '';
		}
		try {
			const listed = await client.call<ListReportsResult>('health-report-list', {});
			if (!listed.success || !listed.data) {
				const suggestion = listed.error?.suggestion ? ` ${listed.error.suggestion}` : '';
				this.#setError(`${listed.error?.message ?? 'Could not list Health reports.'}${suggestion}`);
				return;
			}
			this.reports = listed.data.reports;
			const selectedStillStored =
				this.selectedId !== null && this.reports.some((item) => item.id === this.selectedId);
			if (
				!selectedStillStored &&
				(this.selectedId !== null || this.selectedReport !== null || this.selectedVerdict !== null)
			) {
				this.#clearSelection();
			}
			const nextId =
				preferredId ?? (selectedStillStored ? this.selectedId : (this.reports[0]?.id ?? null));
			if (nextId) {
				await this.#loadDetail(nextId);
			}
		} finally {
			this.#endBusy();
		}
	}

	async inspectReport(id: string): Promise<void> {
		if (this.busy) return;
		this.#beginBusy();
		this.errorMessage = '';
		this.statusMessage = '';
		try {
			await this.#loadDetail(id);
		} finally {
			this.#endBusy();
		}
	}

	async removeReport(id: string): Promise<void> {
		if (this.busy) return;
		const client = this.context?.client;
		if (!client) return;
		this.#beginBusy();
		this.errorMessage = '';
		this.statusMessage = '';
		try {
			const result = await client.call<RemoveReportResult>('health-report-remove', { id });
			if (!result.success || !result.data) {
				if (result.error?.code === 'HEALTH_REPORT_NOT_FOUND') {
					this.#pruneMissingReport(id);
				}
				const suggestion = result.error?.suggestion ? ` ${result.error.suggestion}` : '';
				this.#setError(`${result.error?.message ?? 'Could not remove report.'}${suggestion}`);
				return;
			}
			this.statusMessage = `Removed ${result.data.source}.`;
			this.#pruneMissingReport(id);
			await this.#refresh(undefined, { preserveStatus: true });
		} finally {
			this.#endBusy();
		}
	}

	setStatusFilter(value: string): void {
		const status: StatusFilter =
			value === 'all' || (STATUSES as readonly string[]).includes(value)
				? (value as StatusFilter)
				: 'all';
		this.query = { ...this.query, status };
		this.#recomputeView();
	}

	setTargetFilter(value: string): void {
		this.query = { ...this.query, target: value || 'all' };
		this.#recomputeView();
	}

	setSort(value: string): void {
		const sort: SortKey = SORT_OPTIONS.some((item) => item.value === value)
			? (value as SortKey)
			: 'report';
		this.query = { ...this.query, sort };
		this.#recomputeView();
	}

	clearFilters(): void {
		if (this.busy) return;
		this.query = { ...DEFAULT_QUERY };
		this.#recomputeView();
	}

	sortState(column: string): 'ascending' | 'none' {
		return SORT_COLUMN[this.query.sort] === column ? 'ascending' : 'none';
	}

	#beginBusy(): void {
		this.#busyDepth += 1;
		this.busy = true;
	}

	#endBusy(): void {
		this.#busyDepth = Math.max(0, this.#busyDepth - 1);
		this.busy = this.#busyDepth > 0;
	}

	#setError(message: string): void {
		this.statusMessage = '';
		this.errorMessage = message;
	}

	#clearSelection(): void {
		this.selectedId = null;
		this.selectedReport = null;
		this.selectedVerdict = null;
		this.query = { ...DEFAULT_QUERY };
		this.#recomputeView();
	}

	#pruneMissingReport(id: string): void {
		this.reports = this.reports.filter((item) => item.id !== id);
		if (this.selectedId === id) {
			this.#clearSelection();
		}
	}

	async #loadDetail(id: string): Promise<void> {
		const client = this.context?.client;
		if (!client) return;
		const [reportResult, verdictResult] = await Promise.all([
			client.call<GetReportResult>('health-report-get', { id }),
			client.call<GetVerdictResult>('health-verdict-get', { id }),
		]);
		const missingReport =
			(!reportResult.success && reportResult.error?.code === 'HEALTH_REPORT_NOT_FOUND') ||
			(!verdictResult.success && verdictResult.error?.code === 'HEALTH_REPORT_NOT_FOUND');
		if (missingReport) {
			this.#pruneMissingReport(id);
		}
		if (!reportResult.success || !reportResult.data) {
			const suggestion = reportResult.error?.suggestion ? ` ${reportResult.error.suggestion}` : '';
			this.#setError(`${reportResult.error?.message ?? 'Could not read report.'}${suggestion}`);
			return;
		}
		if (!verdictResult.success || !verdictResult.data) {
			const suggestion = verdictResult.error?.suggestion
				? ` ${verdictResult.error.suggestion}`
				: '';
			this.#setError(
				`${verdictResult.error?.message ?? 'Could not compute verdict.'}${suggestion}`
			);
			return;
		}
		this.selectedId = id;
		this.selectedReport = reportResult.data;
		this.selectedVerdict = verdictResult.data;
		this.query = { ...DEFAULT_QUERY };
		this.#recomputeView();
	}

	#recomputeView(): void {
		const report = this.selectedReport?.report;
		if (!report) {
			this.filteredOutcomes = [];
			this.summaryRows = [];
			this.statusOptions = [{ value: 'all', label: 'All statuses' }];
			this.targetOptions = [{ value: 'all', label: 'All targets' }];
			return;
		}
		const counts = countStatuses(report.outcomes);
		this.summaryRows = STATUSES.map((status) => ({ status, count: counts[status] })).sort(
			(a, b) => STATUS_PRESENTATION[a.status].rank - STATUS_PRESENTATION[b.status].rank
		);
		this.statusOptions = [
			{ value: 'all', label: `All statuses (${report.outcomes.length})` },
			...STATUSES.filter((status) => counts[status] > 0)
				.sort((a, b) => STATUS_PRESENTATION[a].rank - STATUS_PRESENTATION[b].rank)
				.map((status) => ({
					value: status,
					label: `${STATUS_PRESENTATION[status].label} (${counts[status]})`,
				})),
		];
		this.targetOptions = [
			{ value: 'all', label: `All targets (${report.targets.length})` },
			...report.targets.map((target) => ({ value: target.id, label: target.id })),
		];
		this.filteredOutcomes = selectOutcomes(report.outcomes, this.query);
	}
}

observable(HealthDashboardMain.prototype, 'busy');
observable(HealthDashboardMain.prototype, 'stripPaths');
observable(HealthDashboardMain.prototype, 'sourceInput');
observable(HealthDashboardMain.prototype, 'payloadInput');
observable(HealthDashboardMain.prototype, 'statusMessage');
observable(HealthDashboardMain.prototype, 'errorMessage');
observable(HealthDashboardMain.prototype, 'reports');
observable(HealthDashboardMain.prototype, 'selectedId');
observable(HealthDashboardMain.prototype, 'selectedReport');
observable(HealthDashboardMain.prototype, 'selectedVerdict');
observable(HealthDashboardMain.prototype, 'query');
observable(HealthDashboardMain.prototype, 'filteredOutcomes');
observable(HealthDashboardMain.prototype, 'summaryRows');
observable(HealthDashboardMain.prototype, 'statusOptions');
observable(HealthDashboardMain.prototype, 'targetOptions');

export const healthDashboardMainDefinition = {
	name: 'health-dashboard-main',
	template,
	styles: healthStyles,
} as const;
