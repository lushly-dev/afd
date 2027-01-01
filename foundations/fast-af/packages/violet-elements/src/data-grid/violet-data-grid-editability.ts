import type { VioletDataGridColumn } from "./violet-data-grid-types";

/** Whether a cell can be edited and, when it cannot, why, if the column says. */
export interface VioletDataGridCellEditability {
  editable: boolean;
  /** `null` while the cell is editable or its column gives no reason. */
  reason: string | null;
}

/**
 * Whether the cell of `column` in the row holding `rowData` can be edited. The grid presents cells
 * by this answer, and `announce-readonly` announces it. An application with its own commands that
 * change cells, such as cut, clear or undo, can ask it too, so that they refuse the same cells.
 */
export function resolveCellEditability<RowData>(
  column: Pick<VioletDataGridColumn<RowData>, "editable">,
  _rowData: RowData,
): VioletDataGridCellEditability {
  return { editable: column.editable ?? false, reason: null };
}
