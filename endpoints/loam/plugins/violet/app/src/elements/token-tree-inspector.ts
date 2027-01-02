/**
 * @fileoverview `token-tree-inspector`: displays the selected token's lineage, value field with
 * CSSOM swatch, and batched pending change preview with Apply and Cancel (spec §7.5, U3).
 */
import {
	css,
	FASTElement,
	html,
	observable,
	repeat,
	Updates,
	when,
} from '@lushly-dev/fast-element';
import type {
	AppContextV1,
	DocumentChangeV1,
	DocumentRefV1,
	LoamEditorElementV1,
} from '@lushly-dev/loam-sdk';
import { sameValue } from '../same-value.js';
import {
	cancelStaged,
	editsFor,
	enqueue,
	hasDraft,
	type NodeEdits,
	type StagedChange,
	type StagedEntry,
	sameEntries,
	setStaged,
	settleApplied,
	stagedEntries,
	type TokenEdit,
} from './drafts.js';
import { FocusKeeper } from './focus-keeper.js';
import {
	type ReadOnlyValue,
	readOnlyValue,
	type ValueGroup,
	type ValuePart,
	valueSummary,
} from './read-only-value.js';
import { getSelection, subscribeSelection } from './selection-bus.js';
import { formatTokenValue, isColorValue, paintSwatches, sharedStyles } from './styles.js';

const MAX_PENDING_CHANGES = 50;

export interface LineageEntry {
	node: string;
	operation: string;
	valueText: string;
	swatch: string;
}

export interface PendingChange {
	token: string;
	value: string | number;
	conflict: boolean;
}

/** What `violet-change-preview` lists when a token moved after its change was worked out. */
interface Conflict {
	token: string;
}

/** A preview, and the staged changes it was made of. */
interface Preview {
	summary: PreviewSummary;
	input: Record<string, unknown>;
	entries: StagedEntry[];
}

/** What went wrong: reading the value, the staged changes as a whole, or the last one asked for. */
type Problem = 'value' | 'changes' | 'attempt';

interface PreviewSummary {
	changed: number;
	shielded: number;
	violationsIntroduced: number;
}

const styles = css`
	${sharedStyles}
	:host {
		display: grid;
		align-content: start;
		gap: var(--violet-space-stack-section);
		padding: var(--violet-space-layout-panel);
		background: var(--violet-color-surface-card);
		block-size: 100%;
		box-sizing: border-box;
		overflow-y: auto;
	}
	h2 {
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	.section {
		display: grid;
		gap: var(--violet-space-stack-tight);
	}
	.lineage {
		display: grid;
		gap: var(--violet-space-stack-tight);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.lineage-item {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-tight);
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-page);
	}
	.value-editor {
		display: flex;
		align-items: end;
		gap: var(--violet-space-inline-tight);
	}
	.value-editor violet-text-field {
		flex: 1 1 auto;
		min-inline-size: 0;
	}
	h2,
	.part,
	.lineage-item {
		overflow-wrap: anywhere;
	}
	h4 {
		margin: 0;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.groups {
		display: grid;
		gap: var(--violet-space-stack-section);
	}
	.parts {
		display: grid;
		gap: var(--violet-space-stack-tight);
		margin: 0;
	}
	.part {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		column-gap: var(--violet-space-inline-tight);
	}
	.part dd {
		margin: 0;
	}
	.pending-box {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-strong);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
	}
	.pending-list {
		display: grid;
		gap: var(--violet-space-stack-tight);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.pending-item,
	.conflict {
		display: grid;
		justify-items: start;
		gap: var(--violet-space-stack-tight);
		overflow-wrap: anywhere;
	}
	.visually-hidden {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	@media (forced-colors: active) {
		.lineage-item,
		.pending-box {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

const summaryText = (summary: PreviewSummary | null): string =>
	`${summary?.changed ?? 0} changed, ${summary?.shielded ?? 0} shielded, ${summary?.violationsIntroduced ?? 0} violations introduced`;

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** A failed command as one line: what went wrong, then what to do. */
function errorText(error: { message: string; suggestion?: string } | undefined, fallback: string) {
	const hint = error?.suggestion ? ` — ${error.suggestion}` : '';
	return `${error?.message ?? fallback}${hint}`;
}

const TREE_CHANGED = 'The tree changed. Check the new summary, then apply again.';

/** The parts of a value there is no field for, and why. Focusable, so a keyboard can scroll them. */
const readOnlyTemplate = html<TokenTreeInspector>`
	<h3>Value</h3>
	<div class="groups" role="group" aria-label="Value parts" aria-describedby="why-read-only" tabindex="0">${repeat(
		(x) => x.readOnlyValue?.groups ?? [],
		html<ValueGroup>`<div class="section">
			${when(
				(group) => group.heading !== '',
				html<ValueGroup>`<h4>${(group) => group.heading}</h4>`
			)}
			<dl class="parts">
				${repeat(
					(group) => group.parts,
					html<ValuePart>`<div class="part">
						<dt>${(part) => part.label}</dt>
						<dd class="value-cell">
							${when(
								(part) => part.swatch !== '',
								html<ValuePart>`<span
									class="swatch"
									data-swatch="${(part) => part.swatch}"
									aria-hidden="true"
								></span>`
							)}
							<span class="mono">${(part) => part.valueText}</span>
						</dd>
					</div>`
				)}
			</dl>
		</div>`
	)}</div>
	<p class="muted" id="why-read-only">${(x) => x.readOnlyValue?.reason}</p>
`;

const fieldTemplate = html<TokenTreeInspector>`
	<div class="value-editor">
		<violet-text-field
			label="Token value"
			:value="${(x) => x.draftValue}"
			?readonly="${(x) => x.document?.readOnly === true || x.holdsNumber === undefined}"
			@input="${(x, c) => x.onValueInput(c.event)}"
		></violet-text-field>
		${when(
			(x) => isColorValue(x.draftValue),
			html<TokenTreeInspector>`<span
				class="swatch"
				data-swatch="${(x) => x.draftValue}"
				aria-hidden="true"
			></span>`
		)}
	</div>
	${when(
		(x) => x.conflict,
		html<TokenTreeInspector>`<div class="conflict">
			<p>This token changed while you were editing.</p>
			<violet-button
				appearance="secondary"
				?disabled="${(x) => x.applying}"
				@click="${(x) => x.loadNewValue(x.selectedToken)}"
				>Load the new value</violet-button
			>
		</div>`
	)}
	<div class="actions" ?hidden="${(x) => x.document?.readOnly === true}">
		<violet-button
			appearance="secondary"
			?disabled="${(x) => x.applying || x.conflict || x.holdsNumber === undefined}"
			@click="${(x) => x.stageChange()}"
			>Stage change</violet-button
		>
		${when(
			(x) => x.canDiscard,
			html<TokenTreeInspector>`<violet-button
				appearance="quiet"
				@click="${(x) => x.discardDraft()}"
				>Discard edit</violet-button
			>`
		)}
	</div>
`;

const template = html<TokenTreeInspector>`
	<p class="error-banner" role="alert">${(x) => x.error}</p>
	<p
		class="${(x) => (x.status === '' || x.conflict || x.pending.length > 0 ? 'visually-hidden' : 'status-banner')}"
		role="status"
	>${(x) => x.status}</p>
	${when(
		(x) => !x.selectedToken,
		html<TokenTreeInspector>`
			<violet-empty-state
				data-heading
				tabindex="-1"
				heading="No token selected"
				message="Select a token in the editor to inspect its lineage and stage changes."
			></violet-empty-state>
		`
	)}
	${when(
		(x) => Boolean(x.selectedToken),
		html<TokenTreeInspector>`
			<section class="section" aria-label="Selected token">
				<h2 data-heading tabindex="-1">${(x) => x.selectedToken}</h2>
				<p class="muted">${(x) => `${x.selectedNode} · from ${x.resolvedFrom || x.selectedNode}`}</p>
			</section>
			<section class="section" aria-label="Value">
				${when((x) => x.readOnlyValue === null, fieldTemplate)}
				${when((x) => x.readOnlyValue !== null, readOnlyTemplate)}
			</section>
			<section class="section" aria-label="Lineage">
				<h3>Lineage</h3>
				<ol class="lineage">
					${repeat(
						(x) => x.lineage,
						html<LineageEntry>`<li class="lineage-item">
							<span class="mono">${(row) => row.node}</span>
							<span class="value-cell">
								<violet-badge size="sm">${(row) => row.operation}</violet-badge>
								${when(
									(row) => row.swatch !== '',
									html<LineageEntry>`<span
										class="swatch"
										data-swatch="${(row) => row.swatch}"
										aria-hidden="true"
									></span>`
								)}
								<span class="mono">${(row) => row.valueText}</span>
							</span>
						</li>`
					)}
				</ol>
			</section>
		`
	)}
	${when(
		(x) => x.pending.length > 0,
		html<TokenTreeInspector>`
			<section class="pending-box" aria-label="Pending changes">
				<h3 data-pending tabindex="-1">Pending changes (${(x) => x.pending.length})</h3>
				<ul class="pending-list">
					${repeat(
						(x) => x.pending,
						html<PendingChange, TokenTreeInspector>`<li class="pending-item">
							<span class="mono">${(item) => `${item.token} = ${item.value}`}</span>
							${when(
								(item, c) => item.conflict && item.token !== c.parent.selectedToken,
								html<PendingChange, TokenTreeInspector>`<div class="conflict">
									<p>This token changed while you were editing.</p>
									<violet-button
										appearance="secondary"
										aria-description="${(item) => item.token}"
										?disabled="${(_item, c) => c.parent.applying}"
										@click="${(item, c) => c.parent.loadNewValue(item.token)}"
										>Load the new value</violet-button
									>
								</div>`
							)}
						</li>`
					)}
				</ul>
				${when(
					(x) => x.previewSummary !== null,
					html<TokenTreeInspector>`
						<p class="muted">${(x) => summaryText(x.previewSummary)}</p>
					`
				)}
				<div class="actions">
					<violet-button
						appearance="primary"
						?disabled="${(x) => x.applying || x.staging || x.previewSummary === null}"
						@click="${(x) => x.applyPending()}"
						>Apply</violet-button
					>
					<violet-button
						appearance="secondary"
						?disabled="${(x) => x.applying}"
						@click="${(x) => x.cancelPending()}"
						>Cancel</violet-button
					>
				</div>
			</section>
		`
	)}
`;

function parseSelection(raw: unknown): { node: string; token: string } {
	const id =
		typeof raw === 'string'
			? raw
			: raw &&
					typeof raw === 'object' &&
					'id' in raw &&
					typeof (raw as { id?: unknown }).id === 'string'
				? (raw as { id: string }).id
				: '';
	const hash = id.lastIndexOf('#');
	if (hash === -1) return { node: id, token: '' };
	return { node: id.slice(0, hash), token: id.slice(hash + 1) };
}

const NUMERIC_TYPES = new Set(['number', 'fontWeight', 'opacity', 'z-index']);
const STRING_TYPES = new Set([
	'color',
	'dimension',
	'fontFamily',
	'duration',
	'string',
	'spacing',
	'radius',
	'motion',
	'shadow',
	'border',
	'transition',
	'gradient',
	'cubicBezier',
	'strokeStyle',
]);

/** Whether text in the value field parses as a finite number. */
function isNumberText(text: string): boolean {
	return text.trim() !== '' && Number.isFinite(Number(text));
}

/** What a stored value from a failed lineage read tells us about numeric parsing. */
function storedNumberKind(stored: {
	value: unknown;
	type?: string;
	holdsNumber?: boolean;
}): boolean | 'unknown' {
	if (typeof stored.value === 'number' || stored.holdsNumber) return true;
	if (stored.type && NUMERIC_TYPES.has(stored.type)) return true;
	if (stored.type && STRING_TYPES.has(stored.type)) return false;
	return 'unknown';
}

/** The value the field's text stands for: a number again when the token holds one and the text is one. */
function parseDraft(text: string, holdsNumber: boolean): string | number {
	return holdsNumber && isNumberText(text) ? Number(text) : text;
}

export class TokenTreeInspector extends FASTElement implements LoamEditorElementV1 {
	context?: AppContextV1;
	declare document?: DocumentRefV1;
	declare selection?: string | null;

	declare selectedNode: string;
	declare selectedToken: string;
	declare resolvedFrom: string;
	declare draftValue: string;
	declare readOnlyValue: ReadOnlyValue | null;
	declare lineage: LineageEntry[];
	declare pending: PendingChange[];
	declare previewSummary: PreviewSummary | null;
	declare applying: boolean;
	declare status: string;
	declare error: string;
	/** A change of the selected node waits for its preview, so Apply would not hold it. */
	declare staging: boolean;
	/** The selected token moved under the person's edit. */
	declare conflict: boolean;
	/** The field holds text that is not staged. */
	declare canDiscard: boolean;
	/** Whether the selected token holds a number; `'unknown'` for an untyped unresolved alias; `undefined` while its value is not known. */
	declare holdsNumber: boolean | 'unknown' | undefined;

	/** The edits kept for the selected node. */
	#edits: NodeEdits | null = null;
	/** The selected token's stored value. */
	#stored: unknown;
	/** What Apply would send. */
	#preview: Preview | null = null;
	/** The preview whose summary has been on screen, until there is none to apply. */
	#seen: Preview | null = null;
	/** The node this inspector is applying to, which may no longer be the selected one. */
	#mine: NodeEdits | null = null;
	readonly #onWritten = (written: ReadonlyMap<string, unknown>): void => {
		if (written.has(this.selectedToken)) {
			// What is typed from here on is an edit over the value just written, and a read begun
			// before the write is out of date.
			this.#stored = written.get(this.selectedToken);
			this.#turn++;
		}
		if (this.#mine !== this.#edits) this.#refresh(true);
	};
	#problems: Partial<Record<Problem, string>> = {};
	/** A conflict was found that the status line has not told of. */
	#untold = false;
	/** The refresh that waits its turn, so that a burst of changes asks for one. */
	#waiting: { edits: NodeEdits; readValue: boolean } | null = null;
	#turn = 0;
	readonly #focus = new FocusKeeper(this, (section) =>
		section === 'Value'
			? [
					'[aria-label="Value"] .conflict violet-button:not([disabled])',
					'violet-text-field, [role="group"]',
					'[data-heading]',
				]
			: ['.conflict violet-button:not([disabled])', '[data-pending]', '[data-heading]']
	);
	#unsubscribeSelection: (() => void) | null = null;

	constructor() {
		super();
		this.selectedNode = '';
		this.selectedToken = '';
		this.resolvedFrom = '';
		this.draftValue = '';
		this.readOnlyValue = null;
		this.lineage = [];
		this.pending = [];
		this.previewSummary = null;
		this.applying = false;
		this.status = '';
		this.error = '';
		this.staging = false;
		this.conflict = false;
		this.canDiscard = false;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#focus.connect();
		this.#bindSelectionBus();
		this.syncSelection();
		this.#edits?.watchers.add(this.#onWritten);
		this.#refresh(false);
	}

	override disconnectedCallback(): void {
		this.#unsubscribeSelection?.();
		this.#unsubscribeSelection = null;
		// A value read before closing may be old by the time it arrives.
		this.#turn++;
		this.#edits?.watchers.delete(this.#onWritten);
		super.disconnectedCallback();
	}

	selectionChanged(): void {
		this.syncSelection();
	}

	documentChanged(_change: DocumentChangeV1): void {
		this.#bindSelectionBus();
		this.#bindEdits();
		// An apply reads its own node again when it is done.
		if (!this.#mine || this.#mine !== this.#edits) this.#refresh(true);
	}

	#bindSelectionBus(): void {
		this.#unsubscribeSelection?.();
		this.#unsubscribeSelection = null;
		const docId = this.document?.id;
		if (!docId) return;
		this.#unsubscribeSelection = subscribeSelection(docId, (next) => {
			this.#applySelection(next);
		});
	}

	syncSelection(): void {
		const raw =
			this.selection ?? (this.document?.id ? (getSelection(this.document.id) ?? null) : null);
		this.#applySelection(raw);
	}

	#applySelection(raw: unknown): void {
		const { node, token } = parseSelection(raw);
		const moved = node !== this.selectedNode || token !== this.selectedToken;
		this.selectedNode = node;
		this.selectedToken = token;
		this.#bindEdits();
		if (moved) {
			this.status = '';
			this.#report('attempt', '');
			this.#report('value', '');
			this.#clearValue();
			this.#show();
		}
		void this.loadLineage();
	}

	/** Nothing is known of the selected token's value: it is still to be read, or could not be. */
	#clearValue(): void {
		this.#stored = undefined;
		this.holdsNumber = undefined;
		this.lineage = [];
		this.resolvedFrom = '';
		this.draftValue = this.#edits?.tokens.get(this.selectedToken)?.text ?? '';
		this.readOnlyValue = null;
		void this.#focus.check();
	}

	/** Show the edits kept for the selected node, previewing its staged changes again. */
	#bindEdits(): void {
		const docId = this.document?.id;
		const edits = docId && this.selectedNode ? editsFor(docId, this.selectedNode) : null;
		if (edits === this.#edits) return;
		this.#edits?.watchers.delete(this.#onWritten);
		this.#edits = edits;
		if (this.isConnected) edits?.watchers.add(this.#onWritten);
		this.#untold = false;
		this.#report('changes', '');
		this.#setPreview(null);
		this.#show();
		// An apply another inspector asked for writes the value this one is about to read.
		this.#refresh(edits?.applying === true);
	}

	#show(): void {
		const edits = this.#edits;
		const edit = edits?.tokens.get(this.selectedToken);
		this.applying = edits?.applying === true || edits?.canceling === true;
		this.staging = (edits?.staging ?? 0) > 0;
		this.conflict = edit?.conflict === true;
		this.canDiscard =
			hasDraft(edit) && (!this.conflict || (this.#stored === undefined && !!this.#problems.value));
		this.pending = edits
			? stagedEntries(edits).map(([token, { conflict }, { value }]) => ({
					token,
					value,
					conflict: conflict === true,
				}))
			: [];
		void this.#focus.check();
	}

	#setPreview(preview: Preview | null): void {
		this.#preview = preview;
		this.previewSummary = preview?.summary ?? null;
		if (!preview) this.#seen = null;
		// The second frame starts once the first, which draws the summary, has been shown.
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				if (this.#preview === preview) this.#seen = preview;
			})
		);
		void this.#focus.check();
	}

	#report(problem: Problem, text: string): void {
		this.#problems[problem] = text;
		this.error = [...new Set(Object.values(this.#problems))].filter(Boolean).join(' ');
	}

	/** Say what was done, and name every token of the node that moved when one more did. */
	#announce(done = ''): void {
		const moved = this.#edits
			? [...this.#edits.tokens].filter(([, edit]) => edit.conflict).map(([token]) => token)
			: [];
		const news =
			this.#untold && moved.length > 0 ? `${moved.join(', ')} changed while you were editing.` : '';
		this.#untold = false;
		const said = [done, news].filter(Boolean).join(' ');
		if (said) this.status = said;
	}

	onValueInput(event: Event): boolean {
		const field = event.currentTarget as (HTMLElement & { value?: string }) | null;
		const text = field?.value ?? '';
		this.draftValue = text;
		const tokens = this.#edits?.tokens;
		if (tokens && this.holdsNumber !== undefined) {
			const edit = tokens.get(this.selectedToken);
			const asStored = text === formatTokenValue(this.#stored);
			if (edit) edit.text = text;
			else if (!asStored) tokens.set(this.selectedToken, { text, original: this.#stored });
			if (edit && asStored && !edit.staged && !edit.conflict) tokens.delete(this.selectedToken);
			this.#show();
		}
		void Updates.next().then(() => paintSwatches(this.shadowRoot));
		return true;
	}

	async loadLineage(): Promise<void> {
		await this.#readValue();
		this.#announce();
	}

	async #readValue(load?: { token: string; edit: TokenEdit; text: string }): Promise<boolean> {
		if (!this.isConnected) return false;
		const docId = this.document?.id;
		const token = load?.token ?? this.selectedToken;
		// A pending row must not supersede the field's own read.
		const turn = token === this.selectedToken ? ++this.#turn : this.#turn;
		if (!docId || !this.context || !this.selectedNode || !token) {
			this.#clearValue();
			this.#report('value', '');
			this.#show();
			return false;
		}
		const res = await this.context.client.call<{
			token: string;
			value: unknown;
			type?: string;
			resolvedType: 'number' | 'string' | 'object';
			from: string;
			chain: Array<{ node: string; operation: string; value?: unknown }>;
		}>('violet-token-lineage', {
			document: docId,
			node: this.selectedNode,
			token,
		});
		if (turn !== this.#turn || this.document?.id !== docId) return false;
		// An unresolved alias still has a stored value we can load.
		const stored = res.error?.details?.stored as
			| { value: unknown; type?: string; holdsNumber?: boolean }
			| undefined;
		if (load) {
			const edits = this.#edits;
			if (!edits || edits.tokens.get(token) !== load.edit || load.edit.text !== load.text)
				return false;
			if ((!res.success || !res.data) && !stored) {
				this.#report(
					token === this.selectedToken ? 'value' : 'attempt',
					errorText(res.error, 'Could not read token lineage')
				);
				if (token === this.selectedToken) {
					this.#clearValue();
					this.#show();
				}
				return false;
			}
			this.#report('attempt', '');
			if (token !== this.selectedToken) this.#leaveButton('[data-pending]');
			edits.tokens.delete(token);
			this.#show();
			if (token !== this.selectedToken) return true;
		}
		if (!res.success || !res.data) {
			this.#report('value', errorText(res.error, 'Could not read token lineage'));
			this.#clearValue();
			if (stored) {
				this.#stored = stored.value;
				const edit = this.#checkDraft();
				this.readOnlyValue = edit ? null : readOnlyValue(stored.value, stored.type);
				if (!edit && !this.readOnlyValue) this.draftValue = formatTokenValue(stored.value);
				this.holdsNumber = storedNumberKind(stored);
				void this.#focus.check();
			} else {
				this.#show();
			}
			void Updates.next().then(() => paintSwatches(this.shadowRoot));
			return !!stored;
		}
		this.#report('value', '');
		this.resolvedFrom = res.data.from;
		this.#stored = res.data.value;
		const edit = this.#checkDraft();
		this.draftValue = edit?.text ?? formatTokenValue(res.data.value);
		this.readOnlyValue = edit ? null : readOnlyValue(res.data.value, res.data.type);
		void this.#focus.check();
		// The chain too: a weight given by name, or stored as text, goes back to a number.
		this.holdsNumber =
			res.data.resolvedType === 'number' ||
			res.data.chain.some((step) => typeof step.value === 'number');
		this.lineage = res.data.chain.map((step) => ({
			node: step.node,
			operation: step.operation,
			valueText: step.value !== undefined ? valueSummary(step.value) : 'inherits',
			swatch: step.value !== undefined && isColorValue(step.value) ? step.value.trim() : '',
		}));
		void Updates.next().then(() => paintSwatches(this.shadowRoot));
		return true;
	}

	/** The selected token's edit, held against the value just read. */
	#checkDraft(): TokenEdit | undefined {
		const edits = this.#edits;
		const token = this.selectedToken;
		const edit = edits?.tokens.get(token);
		if (!edits || !edit || edits.applying) return edit;
		const moved = !sameValue(edit.original, this.#stored);
		// Moved back: the staged changes have no preview since it moved.
		if (!moved && edit.conflict && edit.staged) this.#refresh(false);
		this.#markConflicts(edits, new Set(moved ? [token] : []), [[token, edit]]);
		return edit;
	}

	/** Record which of the edits `checked` moved. What is staged has no preview while one has. */
	#markConflicts(
		edits: NodeEdits,
		moved: ReadonlySet<string>,
		checked: Iterable<readonly [string, TokenEdit, ...unknown[]]>
	): void {
		for (const [token, edit] of checked) {
			if (edits.tokens.get(token) !== edit) continue;
			if (moved.has(token) && !edit.conflict && this.#edits === edits) this.#untold = true;
			edit.conflict = moved.has(token);
		}
		if (this.#edits !== edits) return;
		if (stagedEntries(edits).some(([, { conflict }]) => conflict)) this.#setPreview(null);
		this.#show();
	}

	/** Preview changes, and record which of their tokens moved. `moved` is null when none did. */
	async #ask(edits: NodeEdits, entries: readonly StagedEntry[]) {
		const result = await (this.context as AppContextV1).client.call<{
			summary: PreviewSummary;
			apply: { command: string; input: Record<string, unknown> };
		}>('violet-change-preview', {
			document: edits.document,
			node: edits.node,
			changes: entries.map(([token, { original }, { value }]) => ({
				operation: 'override',
				token,
				value,
				original,
			})),
		});
		const details = result.error?.details as { conflicts?: Conflict[] } | undefined;
		const moved = details?.conflicts?.length
			? new Set(details.conflicts.map(({ token }) => token))
			: null;
		if (result.success || moved) this.#markConflicts(edits, moved ?? new Set(), entries);
		return { result, moved };
	}

	/** Preview the staged changes again, until the preview is of what is staged by then. */
	async #previewStaged(edits: NodeEdits): Promise<void> {
		while (this.#edits === edits && this.context) {
			const entries = stagedEntries(edits);
			if (entries.length === 0) {
				this.#setPreview(null);
				this.#report('changes', '');
				return;
			}
			const { result, moved } = await this.#ask(edits, entries);
			if (this.#edits !== edits) return;
			if (!sameEntries(entries, stagedEntries(edits))) continue;
			const { data } = result;
			this.#setPreview(
				result.success && data ? { summary: data.summary, input: data.apply.input, entries } : null
			);
			const known = result.success || moved;
			this.#report('changes', known ? '' : errorText(result.error, 'Preview failed'));
			return;
		}
	}

	/** Preview what is staged again, and read the value too if asked, once the work before is done. */
	#refresh(readValue: boolean): void {
		const edits = this.#edits;
		if (!edits) return;
		if (this.#waiting?.edits === edits) {
			this.#waiting.readValue ||= readValue;
			return;
		}
		const request = { edits, readValue };
		this.#waiting = request;
		void enqueue(edits, async () => {
			if (this.#waiting === request) this.#waiting = null;
			if (this.#edits !== edits || !this.isConnected) return;
			this.#show();
			if (request.readValue) await this.#readValue();
			await this.#previewStaged(edits);
			if (this.#edits === edits) this.#announce();
		});
	}

	async stageChange(overrideValue?: string): Promise<void> {
		const edits = this.#edits;
		const token = this.selectedToken;
		const { holdsNumber } = this;
		if (!edits || !this.context || !token || holdsNumber === undefined) return;
		if (this.applying || this.conflict || this.readOnlyValue) return;
		const text = overrideValue ?? this.draftValue;
		if (holdsNumber === 'unknown' && isNumberText(text)) {
			this.#refused(
				edits,
				token,
				'Cannot tell whether this token holds a number or text while its alias does not resolve — point it at an existing token or use violet-token-override.'
			);
			return;
		}
		const edit: TokenEdit = edits.tokens.get(token) ?? { text, original: this.#stored };
		const attempt: StagedChange = { text, value: parseDraft(text, holdsNumber === true) };
		edit.text = text;
		edit.attempt = attempt;
		edits.tokens.set(token, edit);
		this.draftValue = text;
		edits.staging++;
		this.#report('attempt', '');
		this.#show();
		await enqueue(edits, async () => {
			try {
				await this.#stage(edits, token, edit, attempt);
			} finally {
				edits.staging--;
				if (edit.attempt === attempt) edit.attempt = undefined;
				if (this.#edits === edits) this.#show();
			}
		});
	}

	async #stage(
		edits: NodeEdits,
		token: string,
		edit: TokenEdit,
		attempt: StagedChange
	): Promise<void> {
		const wanted = () => edits.tokens.get(token) === edit && edit.attempt === attempt;
		if (!wanted()) return;
		let entries = stagedEntries(edits);
		if (!edit.staged && entries.length >= MAX_PENDING_CHANGES) {
			this.#refused(
				edits,
				token,
				`At most ${MAX_PENDING_CHANGES} changes can be batched in one preview; apply or cancel before adding another.`
			);
			return;
		}
		const change: StagedEntry = [token, edit, attempt];
		entries = edit.staged
			? entries.map((entry) => (entry[0] === token ? change : entry))
			: [...entries, change];
		let asked = await this.#ask(edits, entries);
		// Others that moved hide whether this change is a good one: ask again without them.
		while (wanted() && asked.moved && !asked.moved.has(token)) {
			const { moved } = asked;
			entries = entries.filter(([other]) => !moved.has(other));
			asked = await this.#ask(edits, entries);
		}
		const { result, moved } = asked;
		const shown = this.#edits === edits;
		if (!wanted()) return;
		if (moved) {
			if (shown) this.#announce();
			return;
		}
		if (!result.success || !result.data) {
			// The preview of what is already staged stands.
			this.#refused(edits, token, errorText(result.error, 'Preview failed'));
			if (shown) this.#announce();
			return;
		}
		setStaged(edits, token, attempt);
		if (!shown) return;
		const { summary, apply } = result.data;
		const whole = sameEntries(entries, stagedEntries(edits));
		this.#setPreview(whole ? { summary, input: apply.input, entries } : null);
		if (whole) this.#report('changes', '');
		this.#show();
		const waiting = this.pending.filter(({ conflict }) => conflict).map((item) => item.token);
		this.#untold = false;
		this.status = `Staged ${token} as ${attempt.text}. ${
			waiting.length > 0
				? `Not ready to apply: ${waiting.join(', ')} changed while you were editing.`
				: `${summaryText(summary)}.`
		}`;
	}

	/** Say why a change was not staged, and which one when the person has gone on to another. */
	#refused(edits: NodeEdits, token: string, why: string): void {
		const where = this.#edits === edits ? '' : ` on ${edits.node}`;
		const here = !where && token === this.selectedToken;
		this.#report('attempt', here ? why : `${token} was not staged${where}. ${why}`);
	}

	/** Say what was done to a node, by name when the person has gone on to another. */
	#finish(edits: NodeEdits, done: string): void {
		if (this.#edits === edits) this.#announce(done && `${done}.`);
		else if (done) this.status = `${done} on ${edits.node}.`;
	}

	/** Move focus from a button that goes away once pressed. */
	#leaveButton(selector: string): void {
		if (this.shadowRoot?.activeElement?.localName !== 'violet-button') return;
		this.shadowRoot.querySelector<HTMLElement>(selector)?.focus();
	}

	async applyPending(): Promise<void> {
		const edits = this.#edits;
		const pressed = this.#preview;
		const { context } = this;
		if (!edits || !context || !pressed || edits.applying || edits.canceling || edits.staging > 0)
			return;
		if (this.#seen && !sameValue(this.#seen.summary, pressed.summary)) {
			// The press was meant for the summary this one is just replacing.
			this.#report('attempt', TREE_CHANGED);
			return;
		}
		this.#leaveButton('[data-heading]');
		edits.applying = true;
		this.#mine = edits;
		this.#report('attempt', '');
		this.#show();
		await enqueue(edits, async () => {
			const { entries } = pressed;
			let applied: Awaited<ReturnType<typeof context.client.call>> | undefined;
			try {
				// Send the preview the person saw. Its revision refuses it if the tree has moved on.
				if (sameEntries(entries, stagedEntries(edits))) {
					applied = await context.client.call('violet-change-apply', pressed.input);
				}
				if (applied?.success) settleApplied(edits, entries);
			} finally {
				edits.applying = false;
				if (this.#mine === edits) this.#mine = null;
				if (this.#edits === edits) this.#show();
			}
			const done = applied?.success ? `Applied ${plural(entries.length, 'change')}` : '';
			const stale = !applied || applied.error?.code === 'OPERATION_NOT_ALLOWED';
			const problem = done ? '' : stale ? TREE_CHANGED : errorText(applied?.error, 'Apply failed');
			this.#finish(edits, done);
			if (this.#edits === edits) {
				await this.#readValue();
				await this.#previewStaged(edits);
			}
			if (this.#edits !== edits) {
				if (problem) this.#report('attempt', `Nothing was applied to ${edits.node}. ${problem}`);
			} else if (problem && !this.pending.some(({ conflict }) => conflict)) {
				this.#report('attempt', problem);
			}
			this.#finish(edits, '');
		});
	}

	async cancelPending(): Promise<void> {
		const edits = this.#edits;
		if (!edits || edits.applying || edits.canceling) return;
		this.#leaveButton('[data-heading]');
		edits.canceling = true;
		this.#show();
		await enqueue(edits, async () => {
			edits.canceling = false;
			const count = cancelStaged(edits);
			if (this.#edits === edits) {
				this.#setPreview(null);
				this.#report('changes', '');
				this.#report('attempt', '');
				this.#show();
			}
			this.#finish(edits, `Canceled ${plural(count, 'staged change')}`);
			if (this.#edits === edits) await this.loadLineage();
		});
	}

	/** Put the field back to what is staged for the token, or else to its stored value. */
	async discardDraft(): Promise<void> {
		const edits = this.#edits;
		const edit = edits?.tokens.get(this.selectedToken);
		if (!edits || !edit) return;
		edit.attempt = undefined;
		if (edit.staged) edit.text = edit.staged.text;
		else edits.tokens.delete(this.selectedToken);
		const stored = this.#stored === undefined ? '' : formatTokenValue(this.#stored);
		this.draftValue = edit.staged?.text ?? stored;
		this.#report('attempt', '');
		this.#show();
		await Updates.next();
		paintSwatches(this.shadowRoot);
	}

	/** Remove the conflicting edit only once its replacement is available. */
	async loadNewValue(token: string): Promise<void> {
		const edits = this.#edits;
		const edit = edits?.tokens.get(token);
		if (!edits || edits.applying || !edit) return;
		const load = { token, edit, text: edit.text };
		const selected = this.selectedToken;
		await enqueue(edits, async () => {
			if (
				this.#edits !== edits ||
				this.document?.id !== edits.document ||
				this.selectedToken !== selected
			)
				return;
			if (edits.tokens.get(token) !== edit || edit.text !== load.text) return;
			if (!(await this.#readValue(load))) return;
			const loaded = this.#turn;
			await this.#previewStaged(edits);
			if (this.#edits !== edits || loaded !== this.#turn) return;
			this.#announce(`Loaded the new value of ${token}. Your edit was removed.`);
		});
	}
}

observable(TokenTreeInspector.prototype, 'document');
observable(TokenTreeInspector.prototype, 'selection');
observable(TokenTreeInspector.prototype, 'selectedNode');
observable(TokenTreeInspector.prototype, 'selectedToken');
observable(TokenTreeInspector.prototype, 'resolvedFrom');
observable(TokenTreeInspector.prototype, 'draftValue');
observable(TokenTreeInspector.prototype, 'readOnlyValue');
observable(TokenTreeInspector.prototype, 'lineage');
observable(TokenTreeInspector.prototype, 'holdsNumber');
observable(TokenTreeInspector.prototype, 'pending');
observable(TokenTreeInspector.prototype, 'previewSummary');
observable(TokenTreeInspector.prototype, 'applying');
observable(TokenTreeInspector.prototype, 'status');
observable(TokenTreeInspector.prototype, 'error');
observable(TokenTreeInspector.prototype, 'staging');
observable(TokenTreeInspector.prototype, 'conflict');
observable(TokenTreeInspector.prototype, 'canDiscard');

export const tokenTreeInspectorDefinition = {
	name: 'token-tree-inspector',
	template,
	styles,
} as const;
