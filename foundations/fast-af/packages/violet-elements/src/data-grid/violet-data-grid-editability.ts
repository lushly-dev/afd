import type { VioletDataGridBounds, VioletDataGridColumn } from "./violet-data-grid-types";

/** Whether a cell can be edited and, when it cannot, why, if the column says. */
export interface VioletDataGridCellEditability {
  editable: boolean;
  /** `null` while the cell is editable or its column gives no reason. */
  reason: string | null;
}

type EditabilitySource<RowData> = Pick<VioletDataGridColumn<RowData>, "editable" | "editableFor">;

/** Whether any cell of `column` may be editable. `editable: false` wins over `editableFor`. */
export function isEditableColumn<RowData>(column: EditabilitySource<RowData>): boolean {
  return column.editable ?? Boolean(column.editableFor);
}

/**
 * Whether the cell of `column` in the row holding `rowData` can be edited. The grid asks this before
 * it edits, pastes into or fills a cell. An application with its own commands that change cells,
 * such as cut, clear or undo, can ask it too, so that they refuse the same cells.
 */
export function resolveCellEditability<RowData>(
  column: Pick<VioletDataGridColumn<RowData>, "editable" | "editableFor">,
  rowData: RowData,
): VioletDataGridCellEditability {
  const answer =
    isEditableColumn(column) && (column.editableFor ? column.editableFor(rowData) : true);
  const { editable, reason } =
    typeof answer === "object" && answer ? answer : { editable: answer, reason: null };
  return editable
    ? { editable: true, reason: null }
    : { editable: false, reason: reason?.trim() || null };
}

/** Whether `bounds` holds a cell that can be edited. Asks each row only where a column needs it. */
export function hasEditableCellWithin(
  rows: readonly { data: unknown }[],
  columns: readonly { source: EditabilitySource<unknown> }[],
  bounds: VioletDataGridBounds,
): boolean {
  return columns
    .slice(bounds.columnStart, bounds.columnEnd + 1)
    .some(({ source }) =>
      source.editableFor
        ? rows
            .slice(bounds.rowStart, bounds.rowEnd + 1)
            .some((row) => resolveCellEditability(source, row.data).editable)
        : source.editable,
    );
}
