/**
 * @fileoverview The `kit-editors` chunk (phase 7 specification, 13.1, D229): the shell's own editors for a kit
 * document type, loaded when the first kit document opens, never in first paint (14.1). `loam-kit-text-editor` is a
 * `violet-text-area` filling the editor area, as `apps/notes`' editor wraps one; `loam-kit-table-editor` is a
 * `violet-data-grid` with one column per property of the row schema, in its order, each cell edited in the grid's own
 * editor for its type (text, number, a select for an `enum`, a checkbox for a boolean), with Add row and Delete row. Both write through `document-content-set` at the revision they read: the area saves 1,000 ms
 * after the last change and on close, and the tab stays dirty until the save answers. A stale save keeps the person's
 * text, shows the stored content beside it and says so in the status line; nothing is merged, and the next edit writes
 * over the stored revision. A value the schema refuses shows its field invalid and is not saved. A document whose app
 * is gone, or whose type's kit changed, draws read-only from the stored content and descriptor.
 */

import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/data-grid/define';
import '@lushly-dev/violet-elements/text-area/define';
import { css, FASTElement, html, observable, ref, when } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type {
	DocumentChangeV1,
	DocumentRecordV1,
	DocumentTypeV1,
	KitContentV1,
	KitRowSchemaV1,
	LoamEditorElementV1,
} from '@lushly-dev/loam-sdk';
import type {
	VioletDataGridChangeDetail,
	VioletDataGridColumn,
	VioletDataGridRow,
} from '@lushly-dev/violet-elements/data-grid';
import type { LoamEditorFrame } from './editor-frame.js';
import { blankRow, type Cell, columnsOf, type Row, tableSchemaOf } from './kit-rows.js';

/** The SDK's dirty event (5.6), written here so this chunk shares no module with the `editor` chunk. */
const EDITOR_DIRTY_EVENT = 'loam-editor-dirty';

/** What `document-content-get` answers (13.4), with the stored descriptor of a table. */
export interface KitRead {
	document: string;
	kit: 'text' | 'table';
	revision: number;
	content: KitContentV1;
	rowSchema?: KitRowSchemaV1;
}

/** How long after the last change a kit editor saves (13.1). */
export const KIT_AUTOSAVE_MS = 1_000;

const CONFLICT =
	'This document changed elsewhere. Your version is kept; the stored one is shown below, and your next change saves over it.';

/** A refusal as a rejection, with its code and suggestion, so the area's toast says them (5.5). */
function refusal(error: { code?: string; message?: string; suggestion?: string } | undefined) {
	return Object.assign(new Error(error?.message ?? 'The document could not be saved'), {
		code: error?.code,
		suggestion: error?.suggestion,
	});
}

const shared = css`
	:host {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		box-sizing: border-box;
		block-size: 100%;
		padding: var(--violet-space-layout-page);
		overflow-y: auto;
		color: var(--violet-color-text-primary);
	}
	[hidden] {
		display: none !important;
	}
	p {
		margin: 0;
	}
	.status {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		color: var(--violet-color-text-secondary);
	}
	.status:empty {
		display: none;
	}
	.stored {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		/* A message is its tint and state border, as violet-alert is (Refined, D159). */
		border: 1px solid var(--violet-color-state-warning-border);
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
	@media (forced-colors: active) {
		.stored {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

/** What both editors share: the read, the revision, the save, the conflict and the dirty report. */
abstract class KitEditor extends FASTElement implements LoamEditorElementV1 {
	kernel: LoamKernel | null = null;
	/** The document it edits. */
	/** The document, with its scope: each read and save names it, so a save after the project changes still lands. */
	declare target?: { id: string; title: string; scope?: DocumentRecordV1['scope'] };
	declare readOnly: boolean;
	/** The status line: why it is read-only, or that a save met a newer revision. */
	declare status: string;
	/** The stored content a stale save found, shown beside the person's own until the next save. */
	declare stored: KitContentV1 | null;
	/** The revision the next save writes over. */
	#revision = 0;
	/** The stored revision a conflict read, which the next edit adopts. */
	#adopt: number | null = null;
	/** The content as last read or saved, as JSON: the draft is dirty when it differs. */
	#saved = '';
	/** One save at a time, so two never overlap. */
	#writing: Promise<void> = Promise.resolve();

	constructor() {
		super();
		this.readOnly = false;
		this.status = '';
		this.stored = null;
	}

	/** The draft, as `document-content-set` takes it. */
	abstract draft(): KitContentV1;
	/** Show `content` as the draft. */
	protected abstract show(content: KitContentV1): void;

	get dirty(): boolean {
		return !this.readOnly && JSON.stringify(this.draft()) !== this.#saved;
	}

	/** The first read, from the frame's `document-content-get`. */
	load(read: KitRead): void {
		this.#revision = read.revision;
		this.#saved = JSON.stringify(read.content);
		this.show(read.content);
	}

	/** Each edit: the area's autosave timer restarts on it (5.5), and a conflict's stored revision is adopted. */
	protected edited(): void {
		if (this.#adopt !== null) {
			this.#revision = this.#adopt;
			this.#adopt = null;
		}
		this.dispatchEvent(
			new CustomEvent(EDITOR_DIRTY_EVENT, {
				detail: { dirty: this.dirty },
				bubbles: true,
				composed: true,
			})
		);
	}

	#options(): { scope: NonNullable<KitEditor['target']>['scope'] } | undefined {
		return this.target?.scope ? { scope: this.target.scope } : undefined;
	}

	async #read(): Promise<KitRead | undefined> {
		const id = this.target?.id;
		if (!id || !this.kernel) return undefined;
		const read = await this.kernel.call<KitRead>(
			'document-content-get',
			{ document: id },
			this.#options()
		);
		return read.success ? read.data : undefined;
	}

	/** Write the draft at the revision read; rejecting keeps the tab dirty (5.5). */
	save(): Promise<void> {
		const next = this.#writing.then(() => this.#write());
		this.#writing = next.catch(() => {});
		return next;
	}

	async #write(): Promise<void> {
		const id = this.target?.id;
		if (!id || !this.kernel || !this.dirty) return;
		const content = this.draft();
		const result = await this.kernel.call<{ revision: number }>(
			'document-content-set',
			{
				document: id,
				expectedRevision: this.#revision,
				content,
			},
			this.#options()
		);
		if (result.success && result.data) {
			this.#revision = result.data.revision;
			this.#saved = JSON.stringify(content);
			this.stored = null;
			this.status = '';
			this.edited();
			return;
		}
		if (result.error?.code === 'DOCUMENT_REVISION_CONFLICT') {
			const read = await this.#read();
			if (read) this.#beside(read);
		}
		throw refusal(result.error);
	}

	#beside(read: KitRead): void {
		this.stored = read.content;
		this.#adopt = read.revision;
		this.status = CONFLICT;
	}

	/** Another call changed the document (5.7): a clean draft takes it; a dirty one shows it beside. */
	documentChanged(_change: DocumentChangeV1): void {
		void this.#writing.then(async () => {
			const read = await this.#read();
			if (!read || read.revision === this.#revision) return;
			if (this.dirty) {
				this.#beside(read);
				return;
			}
			this.load(read);
			this.edited();
		});
	}

	dispose(): void {
		this.stored = null;
	}
}
observable(KitEditor.prototype, 'target');
observable(KitEditor.prototype, 'readOnly');
observable(KitEditor.prototype, 'status');
observable(KitEditor.prototype, 'stored');

interface TextArea extends HTMLElement {
	value: string;
}

const textTemplate = html<LoamKitTextEditor>`
	<p class="status" role="status">${(x) => x.status}</p>
	<violet-text-area
		${ref('area')}
		class="text"
		label="${(x) => x.target?.title ?? 'Document'}"
		rows="12"
		?readonly="${(x) => x.readOnly}"
		@input="${(x, c) => x.typed(c.event)}"
	></violet-text-area>
	${when(
		(x) => typeof x.stored === 'string',
		html<LoamKitTextEditor>`<div class="stored">
			<violet-text-area
				class="theirs"
				label="Stored version"
				rows="6"
				readonly
				:value="${(x) => x.stored as string}"
			></violet-text-area>
		</div>`
	)}
`;

const textStyles = css`
	.text {
		flex: 1 1 auto;
		min-block-size: calc(var(--violet-size-target-natural) * 3);
	}
	.text::part(field),
	.text::part(control-frame) {
		block-size: 100%;
	}
	.text::part(field) {
		display: flex;
		flex-direction: column;
	}
	.text::part(control-frame) {
		flex: 1 1 auto;
	}
	.text::part(control) {
		box-sizing: border-box;
		block-size: 100%;
		resize: none;
	}
`;

/** `text`: the content is the text area's string. */
export class LoamKitTextEditor extends KitEditor {
	declare area: TextArea;
	#pending = '';

	draft(): string {
		return this.area?.value ?? this.#pending;
	}

	protected show(content: KitContentV1): void {
		const text = typeof content === 'string' ? content : '';
		this.#pending = text;
		if (this.area) this.area.value = text;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		if (this.area && this.area.value !== this.#pending) this.area.value = this.#pending;
	}

	override focus(options?: FocusOptions): void {
		this.area?.shadowRoot?.querySelector('textarea')?.focus(options);
	}

	typed(event: Event): boolean {
		// The text area's own event; the native one, composed out of its shadow root, is the same edit. The draft is
		// kept here too, so a move between groups, which connects the editor again, shows it as typed.
		this.#pending = this.area?.value ?? this.#pending;
		if (event instanceof CustomEvent) this.edited();
		return true;
	}
}

interface Grid extends HTMLElement {
	rows: VioletDataGridRow<Row>[];
	columns: VioletDataGridColumn<Row>[];
}

const tableTemplate = html<LoamKitTableEditor>`
	<p class="status" role="status">${(x) => x.status}</p>
	<div class="actions" ?hidden="${(x) => x.readOnly}">
		<violet-button appearance="secondary" class="add" @click="${(x) => x.addRow()}"
			>Add row</violet-button
		>
		<violet-button
			appearance="secondary"
			class="delete"
			?disabled="${(x) => x.activeRow === null}"
			@click="${(x) => x.deleteRow()}"
			>Delete row</violet-button
		>
	</div>
	<violet-data-grid
		${ref('grid')}
		class="table"
		aria-label="${(x) => x.target?.title ?? 'Table'}"
		focus-mode="cell"
		density="comfortable"
		sticky-header
		:columns="${(x) => x.columns}"
		:rows="${(x) => x.rows}"
		@cell-change="${(x, c) => x.changed((c.event as CustomEvent<VioletDataGridChangeDetail>).detail)}"
		@active-cell-change="${(x, c) => x.activated((c.event as CustomEvent<{ rowId?: string } | null>).detail)}"
	>
		<div slot="empty" class="empty">
			<p>No rows yet</p>
			<!-- The grid draws no header without a row, so an empty table names its columns here (13.1). -->
			<p class="columns">
				${(x) => `Columns: ${x.columns.map((column) => column.label).join(', ')}`}
			</p>
		</div>
	</violet-data-grid>
	${when(
		(x) => x.stored !== null && typeof x.stored !== 'string',
		html<LoamKitTableEditor>`<div class="stored">
			<violet-data-grid
				class="theirs"
				aria-label="Stored version"
				:columns="${(x) => columnsOf(x.schema, true)}"
				:rows="${(x) => x.rowsOf(x.stored)}"
			></violet-data-grid>
		</div>`
	)}
`;

const tableStyles = css`
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.table {
		flex: 1 1 auto;
		min-block-size: calc(var(--violet-size-target-natural) * 4);
	}
	.empty {
		display: grid;
		gap: var(--violet-space-stack-tight);
		color: var(--violet-color-text-secondary);
	}
	.columns {
		color: var(--violet-color-text-primary);
	}
`;

/** `table`: the content is the grid's rows, each a row of the schema. */
export class LoamKitTableEditor extends KitEditor {
	declare grid: Grid;
	declare rows: VioletDataGridRow<Row>[];
	declare columns: VioletDataGridColumn<Row>[];
	/** The row of the active cell, which Delete row removes. */
	declare activeRow: string | null;
	schema: KitRowSchemaV1 = { type: 'object', properties: {}, additionalProperties: false };
	#next = 0;

	constructor() {
		super();
		this.rows = [];
		this.columns = [];
		this.activeRow = null;
	}

	readOnlyChanged(): void {
		// The base's constructor sets `readOnly` before this class's fields exist.
		if (this.schema) this.columns = columnsOf(this.schema, this.readOnly);
	}

	/** The rows of `content` with ids for the grid, each labelled by its first text cell. */
	rowsOf(content: KitContentV1 | null): VioletDataGridRow<Row>[] {
		const rows = content && typeof content === 'object' ? content.rows : [];
		const named = Object.keys(this.schema.properties).find(
			(name) => this.schema.properties[name]?.type === 'string'
		);
		return rows.map((data, index) => ({
			id: `row-${this.#next++}`,
			label: (named && typeof data[named] === 'string' && data[named]) || `Row ${index + 1}`,
			data: { ...data },
		}));
	}

	draft(): KitContentV1 {
		return { rows: this.rows.map((row) => row.data) };
	}

	protected show(content: KitContentV1): void {
		this.columns = columnsOf(this.schema, this.readOnly);
		this.rows = this.rowsOf(content);
		this.activeRow = null;
	}

	override focus(options?: FocusOptions): void {
		this.grid?.focus(options);
	}

	changed(detail: VioletDataGridChangeDetail): boolean {
		if (this.readOnly) return true;
		this.rows = this.rows.map((row) =>
			row.id === detail.rowId
				? { ...row, data: { ...row.data, [detail.columnId]: detail.value as Cell } }
				: row
		);
		this.edited();
		return true;
	}

	activated(detail: { rowId?: string } | null): boolean {
		this.activeRow = detail?.rowId ?? null;
		return true;
	}

	addRow(): void {
		const [row] = this.rowsOf({ rows: [blankRow(this.schema)] });
		if (!row) return;
		row.label = `Row ${this.rows.length + 1}`;
		this.rows = [...this.rows, row];
		this.edited();
	}

	deleteRow(): void {
		const id = this.activeRow;
		if (id === null) return;
		this.rows = this.rows.filter((row) => row.id !== id);
		this.activeRow = null;
		this.edited();
	}
}
observable(LoamKitTableEditor.prototype, 'rows');
observable(LoamKitTableEditor.prototype, 'columns');
observable(LoamKitTableEditor.prototype, 'activeRow');

let defined: Promise<unknown> | undefined;
/** The chunk's two elements, defined once. */
export function defineKitEditors(): Promise<unknown> {
	defined ??= Promise.all(
		(
			[
				[LoamKitTextEditor, 'loam-kit-text-editor', textTemplate, textStyles],
				[LoamKitTableEditor, 'loam-kit-table-editor', tableTemplate, tableStyles],
			] as const
		).map(([type, name, template, styles]) =>
			customElements.get(name)
				? undefined
				: (type as unknown as typeof FASTElement).define({
						name,
						template,
						styles: [shared, styles],
					} as never)
		)
	);
	return defined;
}

/**
 * Open a kit document in `frame`: the editor for the stored content's kit, read-only when no type is registered for
 * it or the type's kit is not the content's (13.1), a table with the stored descriptor's columns.
 */
export async function openKit(
	frame: LoamEditorFrame,
	kernel: LoamKernel,
	record: DocumentRecordV1,
	read: KitRead,
	type: DocumentTypeV1 | undefined
): Promise<void> {
	await defineKitEditors();
	const readOnly = type?.kit !== read.kit;
	const editor = frame.ownerDocument.createElement(
		read.kit === 'text' ? 'loam-kit-text-editor' : 'loam-kit-table-editor'
	) as LoamKitTextEditor | LoamKitTableEditor;
	editor.kernel = kernel;
	editor.target = { id: record.id, title: record.title, scope: record.scope };
	if (read.kit === 'table')
		(editor as LoamKitTableEditor).schema =
			tableSchemaOf(read, type) ?? (editor as LoamKitTableEditor).schema;
	editor.readOnly = readOnly;
	editor.status = !readOnly
		? ''
		: type
			? `Its type now uses the ${type.kit ?? type.editorKind} editor, so this content opens read-only.`
			: 'The app that declared this document type is not installed, so it opens read-only.';
	editor.load(read);
	frame.autosaveMs = readOnly ? undefined : KIT_AUTOSAVE_MS;
	frame.openKit(editor);
}
